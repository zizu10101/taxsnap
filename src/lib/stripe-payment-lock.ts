import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./database.types.ts";

export const STRIPE_PAYMENT_LOCKED_MESSAGE =
  "This payment was made online by card, so it can't be edited or deleted here. Refunds are made in your Stripe Dashboard.";

export const STRIPE_REVERSAL_LOCKED_MESSAGE =
  "This entry mirrors a refund or lost dispute from Stripe, so it can't be edited or deleted here. Refunds and disputes are handled in your Stripe Dashboard.";

export const DRAFT_AFTER_SESSION_MESSAGE =
  "This invoice has been opened for online payment, so it can't go back to draft.";

// A payment that arrived through Stripe is a record of real card money: the
// payment routes refuse to change or remove it. Returns the refusal message, or
// null when the payment is an ordinary manual one (or does not exist - the route's
// own update/delete then simply matches nothing).
export async function stripePaymentLockMessage(
  supabase: SupabaseClient<Database>,
  documentId: string,
  paymentId: string,
): Promise<string | null> {
  const { data } = await supabase
    .from("payments")
    .select("source")
    .eq("id", paymentId)
    .eq("document_id", documentId)
    .maybeSingle();
  if (!data || data.source === "manual") return null;
  return data.source === "stripe_refund" || data.source === "stripe_dispute"
    ? STRIPE_REVERSAL_LOCKED_MESSAGE
    : STRIPE_PAYMENT_LOCKED_MESSAGE;
}

export const DRAFT_WITH_PAYMENTS_MESSAGE =
  "This invoice has payments recorded, so it can't go back to draft. Its status follows its payments.";

// Two reasons an invoice can't go back to draft:
//  1. Payments exist (any source). Status then follows the payments (statusFromPaid); a draft with
//     money behind it contradicts the books, and the UI already hides the dropdown - this closes the
//     same door for a direct API call.
//  2. A Checkout Session was opened: sending it back to draft would let the content change under a
//     live payment link.
// Asking for "draft" on a document that already IS a draft is a no-op and never refused.
export function draftBlockedMessage(
  nextStatus: unknown,
  existing: {
    status: string;
    online_session_opened_at: string | null;
    payments?: readonly unknown[] | null;
  },
): string | null {
  if (nextStatus !== "draft" || existing.status === "draft") return null;
  if ((existing.payments?.length ?? 0) > 0) return DRAFT_WITH_PAYMENTS_MESSAGE;
  if (existing.online_session_opened_at) return DRAFT_AFTER_SESSION_MESSAGE;
  return null;
}
