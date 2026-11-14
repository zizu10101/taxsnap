import { NextResponse } from "next/server";
import { requireProUser } from "@/lib/require-pro";
import { resolveBankAccountId, round2, statusFromPaid } from "@/lib/payments";
import { allocateAcrossDraws } from "@/lib/progress-billing";

// Records one payment against the CONTRACT rather than a specific draw -
// the common case of a client paying down held-back balance across
// several draws at once. Not a new kind of payment record: it's just N
// ordinary payments.insert calls, one per draw touched, fanned out
// oldest-unpaid-first (draw_number ascending - that ordering already
// *is* chronological, draw numbers are assigned sequentially). Zero
// schema changes needed for this reason.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const result = await requireProUser();
  if ("error" in result) {
    return NextResponse.json({ error: result.error, ...("code" in result ? { code: result.code } : {}) }, { status: result.status });
  }
  const { supabase, user } = result;
  const { id: jobId } = await params;

  const { data: job } = await supabase
    .from("jobs")
    .select("id, contract_value, retainage_rate")
    .eq("id", jobId)
    .eq("user_id", user.id)
    .single();

  if (!job || job.contract_value === null) {
    return NextResponse.json(
      { error: "This job isn't progress-billed yet." },
      { status: 404 },
    );
  }

  const body = await request.json();
  const amount = round2(Number(body.amount));
  if (!Number.isFinite(amount) || amount <= 0) {
    return NextResponse.json(
      { error: "Payment amount must be greater than $0." },
      { status: 400 },
    );
  }

  const bank = await resolveBankAccountId(supabase, user.id, body.bank_account_id);
  if ("error" in bank) {
    return NextResponse.json({ error: bank.error }, { status: bank.status });
  }

  const { data: draws } = await supabase
    .from("documents")
    .select("id, document_number, draw_number, total_amount, payments(amount)")
    .eq("job_id", jobId)
    .eq("is_progress_draw", true)
    .order("draw_number", { ascending: true });

  const drawRows = (draws ?? []).map((d) => ({
    id: d.id,
    documentNumber: d.document_number,
    drawNumber: d.draw_number,
    totalAmount: d.total_amount,
    paidSoFar: round2(d.payments.reduce((sum, p) => sum + p.amount, 0)),
  }));

  // hold_back: true pays each draw only up to its OWN net amount (total - retainage % of total,
  // tax-inclusive); anything else (the default, and "Pay in full" / "Bill Retainage") fills each
  // draw to its full total, oldest first. A hold-back payment needs a retainage rate to mean
  // anything. The overpayment guard is the same philosophy as the per-draw payment route, just
  // totaled across every draw - never let a payment exceed what the chosen mode can absorb.
  const holdBack = body.hold_back === true;
  if (holdBack && !job.retainage_rate) {
    return NextResponse.json(
      { error: "This job has no retainage rate, so there is no holdback to apply." },
      { status: 400 },
    );
  }

  const plan = allocateAcrossDraws(
    drawRows.map((d) => ({ id: d.id, total_amount: d.totalAmount, received: d.paidSoFar })),
    amount,
    { holdBack, retainageRate: job.retainage_rate },
  );
  if (!plan.ok) {
    return NextResponse.json({ error: plan.error }, { status: 400 });
  }

  let remaining = amount;
  const allocations: {
    drawId: string;
    documentNumber: number;
    drawNumber: number | null;
    amountApplied: number;
    newStatus: string;
  }[] = [];

  for (const step of plan.allocations) {
    const draw = drawRows.find((d) => d.id === step.drawId)!;
    const applied = step.amountApplied;

    const { error: paymentError } = await supabase.from("payments").insert({
      document_id: draw.id,
      amount: applied,
      paid_date: body.paid_date || undefined,
      method: body.method?.trim() || null,
      note: body.note?.trim() || null,
      bank_account_id: bank.id,
    });
    if (paymentError) {
      return NextResponse.json({ error: paymentError.message }, { status: 500 });
    }

    const newStatus = statusFromPaid(round2(draw.paidSoFar + applied), draw.totalAmount);
    const { error: statusError } = await supabase
      .from("documents")
      .update({ status: newStatus, updated_at: new Date().toISOString() })
      .eq("id", draw.id)
      .eq("user_id", user.id);
    if (statusError) {
      return NextResponse.json({ error: statusError.message }, { status: 500 });
    }

    allocations.push({
      drawId: draw.id,
      documentNumber: draw.documentNumber,
      drawNumber: draw.drawNumber,
      amountApplied: applied,
      newStatus,
    });
    remaining = round2(remaining - applied);
  }

  return NextResponse.json({ allocations, totalApplied: round2(amount - remaining) });
}
