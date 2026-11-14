import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DRAFT_AFTER_SESSION_MESSAGE,
  DRAFT_WITH_PAYMENTS_MESSAGE,
  draftBlockedMessage,
} from "./stripe-payment-lock.ts";

const none = null;

test("an invoice with ANY payment can't be sent back to draft (400 in the route)", () => {
  for (const status of ["sent", "partial", "paid"]) {
    assert.equal(
      draftBlockedMessage("draft", { status, online_session_opened_at: none, payments: [{ id: "p1" }] }),
      DRAFT_WITH_PAYMENTS_MESSAGE,
      status,
    );
  }
});

test("payments are checked before the online-session rule; the session rule still applies on its own", () => {
  assert.equal(
    draftBlockedMessage("draft", {
      status: "sent",
      online_session_opened_at: "2026-01-01T00:00:00Z",
      payments: [{ id: "p1" }],
    }),
    DRAFT_WITH_PAYMENTS_MESSAGE,
  );
  assert.equal(
    draftBlockedMessage("draft", { status: "sent", online_session_opened_at: "2026-01-01T00:00:00Z", payments: [] }),
    DRAFT_AFTER_SESSION_MESSAGE,
  );
});

test("nothing else is blocked here: other statuses, a no-op draft, and no payments", () => {
  const withPayment = { status: "partial", online_session_opened_at: none, payments: [{ id: "p1" }] };
  assert.equal(draftBlockedMessage("sent", withPayment), null);
  assert.equal(draftBlockedMessage(undefined, withPayment), null);
  assert.equal(draftBlockedMessage("draft", { ...withPayment, status: "draft" }), null, "already a draft: no change");
  assert.equal(draftBlockedMessage("draft", { status: "sent", online_session_opened_at: none, payments: [] }), null);
  assert.equal(draftBlockedMessage("draft", { status: "sent", online_session_opened_at: none }), null);
});

test("the PATCH route hands the loaded payments to the guard, before the lock and the status rules", () => {
  const route = readFileSync(new URL("../app/api/documents/[id]/route.ts", import.meta.url), "utf8");
  assert.match(route, /payments\(id\)/);
  assert.match(route, /draftBlockedMessage\(body\?\.status, existing\)/);
  assert.ok(
    route.indexOf("draftBlockedMessage(body?.status, existing)") < route.indexOf("validateManualStatus(body?.status)"),
  );
});
