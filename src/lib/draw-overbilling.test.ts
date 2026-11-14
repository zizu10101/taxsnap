import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { overbillingMessageFor } from "./draw-overbilling.ts";

// Contract $100,000 pre-tax; draws are compared on their PRE-TAX subtotals.

test("a draw exactly at the contract is allowed", () => {
  assert.equal(
    overbillingMessageFor({ contractValue: 100000, otherDrawsSubtotal: 90000, thisSubtotal: 10000 }),
    null,
  );
  assert.equal(
    overbillingMessageFor({ contractValue: 100000, otherDrawsSubtotal: 0, thisSubtotal: 100000 }),
    null,
  );
});

test("one cent over the contract is refused, with the amounts in the message", () => {
  const msg = overbillingMessageFor({ contractValue: 100000, otherDrawsSubtotal: 90000, thisSubtotal: 10000.01 });
  assert.ok(msg);
  assert.match(msg!, /\$100,000\.01/);
  assert.match(msg!, /\$0\.01 over/);
  assert.match(msg!, /change order/);
});

test("the test job's 4 draws (30k/30k/30k/10k) fit; a fifth of any size does not", () => {
  assert.equal(
    overbillingMessageFor({ contractValue: 100000, otherDrawsSubtotal: 90000, thisSubtotal: 10000 }),
    null,
  );
  assert.ok(overbillingMessageFor({ contractValue: 100000, otherDrawsSubtotal: 100000, thisSubtotal: 0.01 }));
});

test("change orders raise the contract, so the same draw then fits", () => {
  // Draw 4 of 12,000 with 90,000 already billed: over a 100,000 contract...
  assert.ok(overbillingMessageFor({ contractValue: 100000, otherDrawsSubtotal: 90000, thisSubtotal: 12000 }));
  // ...fine once a +3,000 change order has lifted contract_value to 103,000.
  assert.equal(
    overbillingMessageFor({ contractValue: 103000, otherDrawsSubtotal: 90000, thisSubtotal: 12000 }),
    null,
  );
  // A negative change order (a credit) lowers it: a draw that fit now doesn't.
  assert.ok(overbillingMessageFor({ contractValue: 97000, otherDrawsSubtotal: 90000, thisSubtotal: 8000 }));
});

test("a job with no contract value is not progress-billed: nothing to exceed", () => {
  assert.equal(overbillingMessageFor({ contractValue: null, otherDrawsSubtotal: 1e9, thisSubtotal: 1e9 }), null);
});

test("float noise never trips the rule (0.1 + 0.2 style sums)", () => {
  assert.equal(
    overbillingMessageFor({ contractValue: 0.3, otherDrawsSubtotal: 0.1, thisSubtotal: 0.2 }),
    null,
  );
  assert.equal(
    overbillingMessageFor({ contractValue: 1000.1, otherDrawsSubtotal: 333.33, thisSubtotal: 666.77 }),
    null,
  );
});

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("both document routes enforce it, and the edit excludes the draw's own old subtotal", () => {
  const post = read("../app/api/documents/route.ts");
  assert.match(post, /drawOverbillingMessage\(supabase, \{/);
  assert.match(post, /is_progress_draw && jobId/);
  const patch = read("../app/api/documents/[id]/route.ts");
  assert.match(patch, /existing\.is_progress_draw && \(cleanItems \|\| jobId !== undefined\)/);
  assert.match(patch, /excludeDocumentId: id/);
  const lib = read("./draw-overbilling.ts");
  assert.match(lib, /neq\("id", input\.excludeDocumentId\)/);
  assert.match(lib, /eq\("is_progress_draw", true\)/);
});
