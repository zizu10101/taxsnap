import type { InvoiceDocument } from "./database.types";

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

type DrawDocument = Pick<InvoiceDocument, "is_progress_draw" | "draw_number" | "subtotal">;

// Sum of subtotal (pre-tax) across a job's progress-draw invoices only -
// deliberately separate from calculateJobRevenue() (job-revenue.ts),
// which is about money actually *received* across every invoice linked
// to a job, draws or not (so it still correctly counts a stray non-draw
// invoice on the same job, e.g. a change order billed separately). This
// is specifically about what's been *billed* against the contract via
// draws. Pre-tax on purpose, matching contract_value - see
// 0030_progress_billing.sql: HST accumulating across draws shouldn't
// make a job look "over-billed" against a contract quoted pre-tax.
export function calculateInvoicedToDate(draws: DrawDocument[]): number {
  const total = draws
    .filter((d) => d.is_progress_draw)
    .reduce((sum, d) => sum + d.subtotal, 0);
  return round2(total);
}

// Generic contractValue-minus-x - the caller decides what "remaining"
// means by what it passes as the second argument: the Progress Billing
// tab's job-level stat passes receivedToDate ("how much is left to
// collect"), while a single progress invoice's own on-document summary
// passes totalBilledToDate ("how much of the contract is left to bill" as
// of that invoice - see document-detail.tsx). Can go negative if a job is
// billed/paid past its original contract value (e.g. an unrecorded change
// order) - callers decide how to display that rather than this function
// hiding it.
export function calculateRemainingBalance(
  contractValue: number,
  amountToDate: number,
): number {
  return round2(contractValue - amountToDate);
}

// --- Money still owed on draws (TAX-INCLUSIVE) ------------------------------------------------
//
// Everything above is PRE-TAX (the contract is quoted pre-tax). Payments, though, are real cash
// and include HST, so "what is still owed on the draws" has to be worked out per draw from
// total_amount (tax-inclusive) minus the payments received on that draw. Never from the
// pre-tax contract minus received: that omits the HST still outstanding.

export interface DrawMoney {
  total_amount: number; // tax-inclusive
  received: number; // sum of payments on this draw, tax-inclusive
}

// What is still owed on one draw, in cents, never below zero.
export function drawOutstanding(totalAmount: number, received: number): number {
  return Math.max(round2(totalAmount - received), 0);
}

// The part of a draw the client holds back: retainage % of the draw's TAX-INCLUSIVE total.
// No rate (null/0) = no holdback.
export function drawHoldback(totalAmount: number, retainageRate: number | null | undefined): number {
  if (!retainageRate || retainageRate <= 0) return 0;
  return round2((totalAmount * retainageRate) / 100);
}

// What is payable on a draw right now, net of its holdback: total - holdback - already received,
// floored at 0.
export function drawPayableNow(
  totalAmount: number,
  received: number,
  retainageRate: number | null | undefined,
): number {
  return Math.max(round2(totalAmount - drawHoldback(totalAmount, retainageRate) - received), 0);
}

// Sum of what is still owed across draws (tax-inclusive). This is the "Bill Retainage" amount once
// everything is invoiced, and exactly the cap the allocator enforces, so paying this amount
// leaves every draw at zero.
export function calculateDrawsOutstanding(draws: DrawMoney[]): number {
  return round2(draws.reduce((sum, d) => sum + drawOutstanding(d.total_amount, d.received), 0));
}

// Sum of what is payable now across draws after each draw's holdback.
export function calculateDrawsPayableNow(
  draws: DrawMoney[],
  retainageRate: number | null | undefined,
): number {
  return round2(
    draws.reduce((sum, d) => sum + drawPayableNow(d.total_amount, d.received, retainageRate), 0),
  );
}

// --- Spreading one contract-level payment across draws ----------------------------------------

export interface AllocatableDraw {
  id: string;
  total_amount: number;
  received: number;
}

export interface DrawAllocation {
  drawId: string;
  amountApplied: number;
  // Received on the draw AFTER this allocation (used to derive the new status).
  receivedAfter: number;
}

export type AllocationResult =
  | { ok: true; allocations: DrawAllocation[] }
  | { ok: false; error: string };

// Oldest draw first (callers pass draws in draw_number order). `holdBack` false: each draw is
// filled to its full total. `holdBack` true: each draw is filled only to its own net amount
// (total - retainage % of total), so a payment can never push a draw past its holdback line.
// The amount may not exceed what the chosen mode can absorb.
export function allocateAcrossDraws(
  draws: AllocatableDraw[],
  amount: number,
  opts: { holdBack: boolean; retainageRate: number | null | undefined },
): AllocationResult {
  const room = (d: AllocatableDraw) =>
    opts.holdBack
      ? drawPayableNow(d.total_amount, d.received, opts.retainageRate)
      : drawOutstanding(d.total_amount, d.received);

  const totalRoom = round2(draws.reduce((sum, d) => sum + room(d), 0));
  if (amount > totalRoom + 0.001) {
    const over = round2(amount - totalRoom);
    return {
      ok: false,
      error: opts.holdBack
        ? `This payment would exceed what is payable after holdback across all draws by $${over.toFixed(2)} — adjust the amount, or choose Pay in full.`
        : `This payment would exceed the total outstanding across all draws by $${over.toFixed(2)} — adjust the amount.`,
    };
  }

  const allocations: DrawAllocation[] = [];
  let remaining = amount;
  for (const draw of draws) {
    if (remaining <= 0.001) break;
    const applied = round2(Math.min(remaining, room(draw)));
    if (applied <= 0.001) continue;
    allocations.push({
      drawId: draw.id,
      amountApplied: applied,
      receivedAfter: round2(draw.received + applied),
    });
    remaining = round2(remaining - applied);
  }
  return { ok: true, allocations };
}

// --- Draw-level running figures, PRE-TAX ------------------------------------------------------

// A payment's pre-tax share: payment x (subtotal / total). The same pro-rating job revenue and the
// HST helper use, so a draw's running "received" is on the same basis as the contract.
export function paymentPreTax(subtotal: number, totalAmount: number, paymentAmount: number): number {
  if (totalAmount <= 0) return 0;
  return round2((subtotal / totalAmount) * paymentAmount);
}
