import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  balanceDue,
  canRecordPayment,
  checkPaymentAmount,
  COLLECT_BALANCE_LABEL,
  mergeUpdatedDocument,
  paidToDate,
  percentToAmount,
  prefillBalanceAmount,
  round2,
  collectAmount,
  holdbackAmount,
  retainageRateFor,
  blockArrowStep,
  blockWheelStep,
  NO_NUDGE_CLASS,
} from "./payment-form.ts";

const invoice = (total: number, ...paid: number[]) => ({
  type: "invoice",
  total_amount: total,
  payments: paid.map((amount) => ({ amount })),
});

test("paid to date and balance are in cents, and the balance never goes below zero", () => {
  assert.equal(paidToDate(invoice(100, 33.33, 33.33, 33.33).payments), 99.99);
  assert.equal(balanceDue(invoice(100, 33.33, 33.33, 33.33)), 0.01);
  assert.equal(balanceDue(invoice(100)), 100);
  assert.equal(balanceDue(invoice(100, 100)), 0);
  assert.equal(balanceDue(invoice(100, 120)), 0, "an overpaid invoice has no balance, not a negative one");
});

test("Record payment is offered on an invoice that still has a balance", () => {
  assert.equal(canRecordPayment(invoice(113)), true);
  assert.equal(canRecordPayment(invoice(113, 50)), true);
});

test("Record payment is hidden on a fully paid invoice (and an overpaid one)", () => {
  assert.equal(canRecordPayment(invoice(113, 113)), false);
  assert.equal(canRecordPayment(invoice(113, 60, 53)), false);
  assert.equal(canRecordPayment(invoice(113, 120)), false);
});

test("Record payment is hidden on estimates, whatever their amounts", () => {
  assert.equal(canRecordPayment({ type: "estimate", total_amount: 500, payments: [] }), false);
});

test("float noise below half a cent doesn't count as a balance", () => {
  assert.equal(canRecordPayment(invoice(0.1 + 0.2, 0.3)), false);
});

test("Collect remaining balance prefills the whole unpaid balance, in cents", () => {
  assert.equal(prefillBalanceAmount(invoice(113)), 113);
  assert.equal(prefillBalanceAmount(invoice(113, 50.55)), 62.45);
});

test("percent amounts are of the invoice total, rounded to cents", () => {
  assert.equal(percentToAmount(50, 113), 56.5);
  assert.equal(percentToAmount(33.3, 100), 33.3);
  assert.equal(round2(1.005), 1.01);
});

test("amount check: zero or negative is refused with the $ / % wording", () => {
  const base = { amount: 0, percent: 0, total: 100, effectiveBalance: 100 };
  assert.match(checkPaymentAmount({ ...base, mode: "dollar" }).error!, /greater than \$0/);
  assert.match(checkPaymentAmount({ ...base, mode: "percent" }).error!, /greater than 0%/);
  assert.match(checkPaymentAmount({ ...base, mode: "dollar", amount: -5 }).error!, /greater than \$0/);
});

test("amount check: more than the balance is refused and says by how much", () => {
  const r = checkPaymentAmount({ mode: "dollar", amount: 120, percent: 0, total: 100, effectiveBalance: 100 });
  assert.match(r.error!, /exceed the invoice total by \$20\.00/);
});

test("amount check: exactly the balance passes, and % mode uses the percent of the total", () => {
  assert.deepEqual(checkPaymentAmount({ mode: "dollar", amount: 100, percent: 0, total: 100, effectiveBalance: 100 }), {
    amount: 100,
    error: null,
  });
  assert.deepEqual(checkPaymentAmount({ mode: "percent", amount: 0, percent: 25, total: 200, effectiveBalance: 200 }), {
    amount: 50,
    error: null,
  });
});

test("amount check: editing a payment may re-use its own old amount (effective balance)", () => {
  // $100 invoice, $60 already paid; editing that $60 payment up to $100 is fine because its own $60 is
  // added back. Without that add-back the same edit would be refused.
  assert.equal(
    checkPaymentAmount({ mode: "dollar", amount: 100, percent: 0, total: 100, effectiveBalance: 40 + 60 }).error,
    null,
  );
  assert.ok(checkPaymentAmount({ mode: "dollar", amount: 100, percent: 0, total: 100, effectiveBalance: 40 }).error);
});

test("after saving, the preview's paid amount, balance and status come from the merged document", () => {
  const before = {
    id: "d1",
    status: "sent",
    total_amount: 113,
    payments: [] as { amount: number }[],
    items: [{ id: "i1" }],
  };
  // What the payments API returns: the document WITHOUT its items.
  const afterApi = { id: "d1", status: "partial", total_amount: 113, payments: [{ amount: 50 }] };
  const merged = mergeUpdatedDocument(before, afterApi);
  assert.equal(merged.status, "partial");
  assert.equal(paidToDate(merged.payments), 50);
  assert.equal(balanceDue(merged), 63);
  assert.deepEqual(merged.items, [{ id: "i1" }], "line items are kept");
  assert.equal(canRecordPayment({ ...merged, type: "invoice" }), true);

  const paidInFull = mergeUpdatedDocument(merged, { status: "paid", payments: [{ amount: 50 }, { amount: 63 }] });
  assert.equal(paidInFull.status, "paid");
  assert.equal(balanceDue(paidInFull), 0);
  assert.equal(canRecordPayment({ ...paidInFull, type: "invoice" }), false, "the button goes away once it is paid");
});

// ---- Wiring: one form, used in both places ----

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("there is ONE payment form: the detail page and the preview dialog both render PaymentForm", () => {
  const detail = read("../components/invoices/document-detail.tsx");
  const dialog = read("../components/invoices/record-payment-dialog.tsx");
  assert.match(detail, /<PaymentForm/);
  assert.match(dialog, /<PaymentForm/);
  // No second copy of the fields or the save call anywhere else.
  assert.doesNotMatch(detail, /setPaymentAmount|setPaymentDate|bank_account_id:/);
  assert.doesNotMatch(dialog, /setPaymentAmount|fetch\(|NumberInput/);
  const form = read("../components/invoices/payment-form.tsx");
  assert.match(form, /\/api\/documents\/\$\{doc\.id\}\/payments/);
});

test("the form keeps the future-date warning, the local-date default, the balance prefill and refresh", () => {
  const form = read("../components/invoices/payment-form.tsx");
  assert.match(form, /isFuturePaymentDate\(date\)/);
  assert.match(form, /useState\(\(\) => localIsoDate\(\)\)/);
  assert.doesNotMatch(form, /toISOString\(\)\.slice/);
  // "Collect remaining balance" now goes through collectAmount(): the whole balance on "Pay in full"
  // (and for any invoice without a retainage rate), net of the holdback otherwise.
  assert.match(form, /collectAmount\(doc, retainageRate, /);
  assert.match(form, /COLLECT_BALANCE_LABEL/);
  assert.equal(COLLECT_BALANCE_LABEL, "Collect remaining balance");
  assert.match(form, /router\.refresh\(\)/);
  assert.match(form, /Record anyway/);
  // The future-date step is inline, not a second modal (it also runs inside the dialog).
  assert.doesNotMatch(form, /ConfirmDialog/);
});

test("the preview panel offers Record payment only through canRecordPayment, and opens it in place", () => {
  const ws = read("../components/invoices/document-workstation.tsx");
  assert.match(ws, /canRecordPayment\(doc\) && \(/);
  assert.match(ws, /COLLECT_BALANCE_LABEL/);
  assert.match(ws, /<RecordPaymentDialog/);
  // Updates the paid amount / balance / status on screen, from the saved document.
  assert.match(ws, /mergeUpdatedDocument\(d, updated\)/);
  assert.match(ws, /useSyncedState\(documents\)/);
  const dialog = read("../components/invoices/record-payment-dialog.tsx");
  assert.match(dialog, /prefillBalance/);
});

// --- Retainage: "Collect remaining balance" nets off the holdback ------------------------------
// Draw of 33,900 (30,000 + 13% HST) on a job with 10% retainage.

test("holdback is retainage % of the tax-inclusive total; no rate means none", () => {
  assert.equal(holdbackAmount(33900, 10), 3390);
  assert.equal(holdbackAmount(11300, 10), 1130);
  assert.equal(holdbackAmount(33900, null), 0);
  assert.equal(holdbackAmount(33900, 0), 0);
});

test("collect with a holdback = total - holdback - already paid, floored at 0; in full = the whole balance", () => {
  assert.equal(collectAmount(invoice(33900), 10, true), 30510);
  assert.equal(collectAmount(invoice(33900), 10, false), 33900, "Pay in full");
  assert.equal(collectAmount(invoice(33900, 30510), 10, true), 0, "already at its 90%");
  assert.equal(collectAmount(invoice(33900, 30510), 10, false), 3390, "release the holdback");
  assert.equal(collectAmount(invoice(33900, 30374.4), 10, true), 135.6, "draw 3 of the real data");
  assert.equal(collectAmount(invoice(33900, 30374.4), 10, false), 3525.6);
  assert.equal(collectAmount(invoice(33900, 33900), 10, true), 0, "never negative");
  assert.equal(collectAmount(invoice(33900, 10000), null, true), 23900, "no retainage rate: today's behaviour");
});

test("a typed 90% is exactly 30,510.00 of 33,900; 89.6% is the 30,374.40 seen in the real data", () => {
  assert.equal(percentToAmount(90, 33900), 30510);
  assert.equal(percentToAmount(89.6, 33900), 30374.4);
  // The value only differs because the percent itself changed (a wheel/spinner nudge), never in the rounding:
  assert.notEqual(percentToAmount(89.9, 33900), 30510);
  assert.equal(round2(30374.4 / 33900 * 100), 89.6);
});

// --- Money inputs can't be nudged by the wheel, the spinner or the arrow keys ------------------

test("wheel over a focused amount box blurs it instead of stepping the value", () => {
  let blurred = 0;
  blockWheelStep({ currentTarget: { blur: () => void (blurred += 1) } });
  assert.equal(blurred, 1);
});

test("Up/Down arrow keys are swallowed; every other key still types", () => {
  const press = (key: string) => {
    let prevented = false;
    blockArrowStep({ key, preventDefault: () => void (prevented = true) });
    return prevented;
  };
  assert.equal(press("ArrowUp"), true);
  assert.equal(press("ArrowDown"), true);
  for (const k of ["9", "0", ".", "Backspace", "Tab", "ArrowLeft", "ArrowRight", "Enter"]) {
    assert.equal(press(k), false, k);
  }
});

test("the spinner buttons are hidden (both engines)", () => {
  assert.match(NO_NUDGE_CLASS, /appearance:textfield/);
  assert.match(NO_NUDGE_CLASS, /webkit-inner-spin-button\]:appearance-none/);
  assert.match(NO_NUDGE_CLASS, /webkit-outer-spin-button\]:appearance-none/);
});

test("every money box in the payment screens uses all three guards and no fixed step", () => {
  const form = read("../components/invoices/payment-form.tsx");
  const contract = read("../components/jobs/record-contract-payment-dialog.tsx");
  for (const src of [form, contract]) {
    assert.match(src, /className=\{NO_NUDGE_CLASS\}/);
    assert.match(src, /onWheel=\{blockWheelStep\}/);
    assert.match(src, /onKeyDown=\{blockArrowStep\}/);
    assert.doesNotMatch(src, /step="0\.1"|step="0\.01"/);
  }
  // Both the $ box and the % box of the invoice form are guarded.
  assert.equal((form.match(/onWheel=\{blockWheelStep\}/g) ?? []).length, 2);
});

test("the invoice form and the contract dialog offer Hold back X% / Pay in full and say what is held back", () => {
  const form = read("../components/invoices/payment-form.tsx");
  const contract = read("../components/jobs/record-contract-payment-dialog.tsx");
  for (const src of [form, contract]) {
    assert.match(src, /Hold back \{retainageRate\}%/);
    assert.match(src, /Pay in full/);
    assert.match(src, /Holding back /);
  }
  assert.match(contract, /hold_back: offerHoldback && holdBack/);
  // The retainage release ("Bill Retainage") never offers the holdback choice.
  assert.match(contract, /const offerHoldback = !releaseMode/);
  // Every screen that records a payment on a draw takes the rate from the same helper.
  const detail = read("../components/invoices/document-detail.tsx");
  assert.match(detail, /retainageRate=\{retainageRateFor\(doc\)\}/);
  const workstation = read("../components/invoices/document-workstation.tsx");
  assert.match(workstation, /retainageRate=\{retainageRateFor\(doc\)\}/);
  const previewDialog = read("../components/invoices/record-payment-dialog.tsx");
  assert.match(previewDialog, /retainageRate=\{retainageRate\}/);
});

test("retainageRateFor: only a progress draw on a job with a rate holds anything back", () => {
  const job = { retainage_rate: 10 };
  assert.equal(retainageRateFor({ is_progress_draw: true, job }), 10);
  assert.equal(retainageRateFor({ is_progress_draw: false, job }), null, "an ordinary invoice never holds back");
  assert.equal(retainageRateFor({ is_progress_draw: true, job: { retainage_rate: null } }), null);
  assert.equal(retainageRateFor({ is_progress_draw: true, job: { retainage_rate: 0 } }), null);
  assert.equal(retainageRateFor({ is_progress_draw: true, job: null }), null);
  assert.equal(retainageRateFor({ is_progress_draw: true }), null);
  assert.equal(retainageRateFor({ job }), null);
});
