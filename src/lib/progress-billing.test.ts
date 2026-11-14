import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  allocateAcrossDraws,
  calculateDrawsOutstanding,
  calculateDrawsPayableNow,
  calculateInvoicedToDate,
  calculateRemainingBalance,
  drawHoldback,
  drawOutstanding,
  drawPayableNow,
  paymentPreTax,
} from "./progress-billing.ts";

// The test job: contract $100,000 pre-tax, retainage 10%, HST 13%.
// Draws pre-tax 30,000 / 30,000 / 30,000 / 10,000 -> tax-inclusive 33,900 / 33,900 / 33,900 / 11,300.
const RATE = 10;
const DRAWS = [
  { id: "d1", subtotal: 30000, total_amount: 33900 },
  { id: "d2", subtotal: 30000, total_amount: 33900 },
  { id: "d3", subtotal: 30000, total_amount: 33900 },
  { id: "d4", subtotal: 10000, total_amount: 11300 },
];
const money = (received: number[]) =>
  DRAWS.map((d, i) => ({ total_amount: d.total_amount, received: received[i] }));

const NINETY = [30510, 30510, 30510, 10170]; // each draw paid at exactly 90%

test("holdback is retainage % of the TAX-INCLUSIVE draw total", () => {
  assert.equal(drawHoldback(33900, RATE), 3390);
  assert.equal(drawHoldback(11300, RATE), 1130);
  assert.equal(drawHoldback(33900, null), 0);
  assert.equal(drawHoldback(33900, 0), 0);
});

test("exact 90% payments leave exactly the holdback owed: 11,300 (10,000 + 1,300 HST)", () => {
  assert.equal(calculateDrawsOutstanding(money(NINETY)), 11300);
  assert.equal(calculateDrawsOutstanding(money([0, 0, 0, 0])), 113000);
  // And nothing more is payable now once each draw has its 90%.
  assert.equal(calculateDrawsPayableNow(money(NINETY), RATE), 0);
});

test("payable now = total - holdback - received, floored at 0", () => {
  assert.equal(drawPayableNow(33900, 0, RATE), 30510);
  assert.equal(drawPayableNow(33900, 30510, RATE), 0);
  assert.equal(drawPayableNow(33900, 33900, RATE), 0, "an already fully paid draw never goes negative");
  assert.equal(drawPayableNow(33900, 31000, RATE), 0, "paid past the holdback line: floored at 0");
  assert.equal(drawPayableNow(33900, 10000, null), 23900, "no rate: everything unpaid is payable");
  assert.equal(calculateDrawsPayableNow(money([0, 0, 0, 0]), RATE), 101700);
});

test("REAL DATA: draw 3 paid 30,374.40 leaves 3,525.60; holdback owed 11,435.60 (the button showed 10,120)", () => {
  const received = [30510, 30510, 30374.4, 10170];
  assert.equal(drawOutstanding(33900, 30374.4), 3525.6);
  // Fixed: what is actually still owed on the draws, tax-inclusive.
  assert.equal(calculateDrawsOutstanding(money(received)), 11435.6);
  // The old figure: pre-tax contract minus pre-tax received. It left the outstanding HST out.
  const preTaxReceived = received.reduce(
    (sum, r, i) => sum + paymentPreTax(DRAWS[i].subtotal, DRAWS[i].total_amount, r),
    0,
  );
  assert.equal(calculateRemainingBalance(100000, Math.round(preTaxReceived * 100) / 100), 10120);
  // Net-of-holdback view of draw 3: only 135.60 more would take it to its own 90%.
  assert.equal(drawPayableNow(33900, 30374.4, RATE), 135.6);
});

test("Bill Retainage: paying the outstanding sum fully pays every draw, no leftover", () => {
  const received = [30510, 30510, 30374.4, 10170];
  const plan = allocateAcrossDraws(
    DRAWS.map((d, i) => ({ id: d.id, total_amount: d.total_amount, received: received[i] })),
    11435.6,
    { holdBack: false, retainageRate: RATE },
  );
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.deepEqual(
    plan.allocations.map((a) => [a.drawId, a.amountApplied, a.receivedAfter]),
    [
      ["d1", 3390, 33900],
      ["d2", 3390, 33900],
      ["d3", 3525.6, 33900],
      ["d4", 1130, 11300],
    ],
  );
  // The old, too-small amount would have stranded money on the last draw.
  const short = allocateAcrossDraws(
    DRAWS.map((d, i) => ({ id: d.id, total_amount: d.total_amount, received: received[i] })),
    10120,
    { holdBack: false, retainageRate: RATE },
  );
  assert.equal(short.ok, true);
  if (!short.ok) return;
  const applied = short.allocations.reduce((sum, a) => sum + a.amountApplied, 0);
  assert.equal(Math.round((11435.6 - applied) * 100) / 100, 1315.6, "the old amount stranded 1,315.60 on draws 3-4");
});

test("hold-back mode pays each draw to its OWN net amount, not oldest-first to 100%", () => {
  const plan = allocateAcrossDraws(
    DRAWS.map((d) => ({ id: d.id, total_amount: d.total_amount, received: 0 })),
    101700,
    { holdBack: true, retainageRate: RATE },
  );
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.deepEqual(
    plan.allocations.map((a) => [a.drawId, a.amountApplied]),
    [
      ["d1", 30510],
      ["d2", 30510],
      ["d3", 30510],
      ["d4", 10170],
    ],
  );
  // Compare: the same money oldest-first to 100% would pay draws 1-3 in full and shortchange draw 4.
  const full = allocateAcrossDraws(
    DRAWS.map((d) => ({ id: d.id, total_amount: d.total_amount, received: 0 })),
    101700,
    { holdBack: false, retainageRate: RATE },
  );
  assert.equal(full.ok && full.allocations[0].amountApplied, 33900);
});

test("hold-back mode refuses an amount past what is payable net of holdback", () => {
  const draws = DRAWS.map((d) => ({ id: d.id, total_amount: d.total_amount, received: 0 }));
  const over = allocateAcrossDraws(draws, 101700.01, { holdBack: true, retainageRate: RATE });
  assert.equal(over.ok, false);
  assert.match(!over.ok ? over.error : "", /Pay in full/);
  assert.equal(allocateAcrossDraws(draws, 101700, { holdBack: true, retainageRate: RATE }).ok, true);
  // Full mode still caps at the whole outstanding.
  assert.equal(allocateAcrossDraws(draws, 113000.01, { holdBack: false, retainageRate: RATE }).ok, false);
  assert.equal(allocateAcrossDraws(draws, 113000, { holdBack: false, retainageRate: RATE }).ok, true);
});

test("a partial hold-back payment fills the oldest draws' net amounts first", () => {
  const draws = DRAWS.map((d) => ({ id: d.id, total_amount: d.total_amount, received: 0 }));
  const plan = allocateAcrossDraws(draws, 40000, { holdBack: true, retainageRate: RATE });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.deepEqual(
    plan.allocations.map((a) => [a.drawId, a.amountApplied]),
    [
      ["d1", 30510],
      ["d2", 9490],
    ],
  );
});

test("draw-level running figures are PRE-TAX: a 90% payment is 27,000 of a 30,000 draw", () => {
  assert.equal(paymentPreTax(30000, 33900, 30510), 27000);
  assert.equal(paymentPreTax(10000, 11300, 10170), 9000);
  assert.equal(paymentPreTax(30000, 33900, 33900), 30000, "paid in full = the whole subtotal");
  assert.equal(paymentPreTax(0, 0, 100), 0, "a zero-total draw never divides by zero");
  // Contract left, before HST, after draws 1-2 at 90%: 100,000 - 54,000.
  const running = paymentPreTax(30000, 33900, 30510) * 2;
  assert.equal(calculateRemainingBalance(100000, running), 46000);
});

test("invoiced to date stays pre-tax: 100,000 across the four draws, not 113,000", () => {
  assert.equal(
    calculateInvoicedToDate(DRAWS.map((d, i) => ({ ...d, is_progress_draw: true, draw_number: i + 1 }))),
    100000,
  );
});

// --- the screens use these rules (a regression net for the wiring) -----------------------------

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("the summary's Bill Retainage amount is the tax-inclusive outstanding, and the labels changed", () => {
  const summary = read("../components/jobs/progress-billing-summary.tsx");
  assert.match(summary, /Bill Retainage \(\{formatCurrency\(drawsOutstanding\)\}/);
  assert.match(summary, /drawsOutstanding > 0\.01/);
  assert.doesNotMatch(summary, /Bill Retainage \(\{formatCurrency\(remainingBalance\)\}/);
  assert.match(summary, /label="Still to collect"/);
  assert.match(summary, /billed, unpaid \+/);
  assert.match(summary, /not yet billed/);
  assert.match(summary, /Bill unbilled contract/);
  assert.doesNotMatch(summary, /label="Remaining Balance"/);
  assert.doesNotMatch(summary, /Bill Remaining Balance \(/);
  const page = read("../app/(app)/dashboard/progress-billing/[jobId]/page.tsx");
  assert.match(page, /calculateDrawsOutstanding\(drawMoney\)/);
  assert.match(page, /paymentPreTax\(d\.subtotal, d\.total_amount, p\.amount\)/);
  const detail = read("../components/invoices/document-detail.tsx");
  assert.match(detail, /Contract left to bill/);
});

test("allocate-payment goes through allocateAcrossDraws and honours hold_back", () => {
  const route = read("../app/api/jobs/[id]/allocate-payment/route.ts");
  assert.match(route, /allocateAcrossDraws\(/);
  assert.match(route, /body\.hold_back === true/);
  assert.match(route, /retainage_rate/);
});

test("the draw's PDF progress summary and the other 'contract left' surfaces use the new wording", () => {
  const pdf = read("./invoice-pdf.ts");
  assert.match(pdf, /\["Contract left to bill", formatCurrency\(remainingBalance\)\]/);
  assert.doesNotMatch(pdf, /Remaining Balance/);
  const detail = read("../components/invoices/document-detail.tsx");
  assert.match(detail, /<span>Contract left to bill<\/span>/);
  // No user-visible "Remaining Balance" is left on a progress-billing screen, PDF or help text.
  for (const file of [
    "../components/jobs/progress-billing-list.tsx",
    "./how-to-content.ts",
    "./invoice-pdf.ts",
    "../components/invoices/document-detail.tsx",
  ]) {
    assert.doesNotMatch(read(file), /Remaining Balance/, file);
  }
});
