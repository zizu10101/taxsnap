import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./database.types.ts";

// A progress draw may not take the total billed past the job's contract value. The contract value
// is PRE-TAX and already includes every change order (a change order adds to it), so the rule
// compares pre-tax subtotals: every OTHER draw on the job (any status, drafts included) plus this
// draw's subtotal, against contract_value. Exactly at the contract is fine; a cent over is not.

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function usd(amount: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount);
}

export function overbillingMessageFor(input: {
  contractValue: number | null;
  otherDrawsSubtotal: number;
  thisSubtotal: number;
}): string | null {
  // A job with no contract value isn't progress-billed: nothing to exceed.
  if (input.contractValue === null) return null;
  const billed = round2(input.otherDrawsSubtotal + input.thisSubtotal);
  const over = round2(billed - input.contractValue);
  if (over <= 0.004) return null;
  return `This draw would bring the total billed to ${usd(billed)} before HST, which is ${usd(over)} over the contract value of ${usd(input.contractValue)}. Log a change order first if the scope grew, or lower this draw.`;
}

// Loads the job's contract value and its other draws, then applies the rule. `excludeDocumentId`
// is the draw being edited (its previous subtotal must not count against itself). Returns the
// 400 message, or null when the draw is fine.
export async function drawOverbillingMessage(
  supabase: SupabaseClient<Database>,
  input: { userId: string; jobId: string; thisSubtotal: number; excludeDocumentId?: string },
): Promise<string | null> {
  const { data: job } = await supabase
    .from("jobs")
    .select("contract_value")
    .eq("id", input.jobId)
    .eq("user_id", input.userId)
    .maybeSingle();
  if (!job || job.contract_value === null) return null;

  let query = supabase
    .from("documents")
    .select("subtotal")
    .eq("user_id", input.userId)
    .eq("job_id", input.jobId)
    .eq("type", "invoice")
    .eq("is_progress_draw", true);
  if (input.excludeDocumentId) query = query.neq("id", input.excludeDocumentId);
  const { data: others } = await query;

  const otherDrawsSubtotal = round2((others ?? []).reduce((sum, d) => sum + d.subtotal, 0));
  return overbillingMessageFor({
    contractValue: job.contract_value,
    otherDrawsSubtotal,
    thisSubtotal: input.thisSubtotal,
  });
}
