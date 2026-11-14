import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  RANGE_PRESET_LABELS,
  describeRange,
  getPresetRange,
  rangeToday,
  type RangePreset,
} from "./date-range.ts";

// Instants are chosen around Toronto's midnight. Toronto is UTC-5 in winter (EST) and UTC-4 in
// summer (EDT), so 04:30Z on Jan 1 is still 23:30 on Dec 31 in Toronto.
const at = (iso: string) => new Date(iso);

test("'today' is Toronto's calendar date, not the machine's or UTC's", () => {
  // 03:00Z on Jan 1 2026 = 22:00 on Dec 31 2025 in Toronto.
  assert.deepEqual(rangeToday(at("2026-01-01T03:00:00Z")), { year: 2025, month: 11, day: 31 });
  assert.deepEqual(getPresetRange("today", at("2026-01-01T03:00:00Z")), {
    start: "2025-12-31",
    end: "2025-12-31",
  });
  // 05:00Z = 00:00 EST: it flips exactly at Toronto's midnight.
  assert.equal(getPresetRange("today", at("2026-01-01T04:59:59Z")).start, "2025-12-31");
  assert.equal(getPresetRange("today", at("2026-01-01T05:00:00Z")).start, "2026-01-01");
  // Summer: 04:00Z = 00:00 EDT.
  assert.equal(getPresetRange("today", at("2026-07-01T03:59:59Z")).start, "2026-06-30");
  assert.equal(getPresetRange("today", at("2026-07-01T04:00:00Z")).start, "2026-07-01");
});

test("Last Quarter: every quarter, including Q1 which rolls back into the previous year", () => {
  // Q1 -> previous year's Q4 (the January rollover).
  assert.deepEqual(getPresetRange("last-quarter", at("2026-01-01T12:00:00Z")), {
    start: "2025-10-01",
    end: "2025-12-31",
  });
  assert.deepEqual(getPresetRange("last-quarter", at("2026-03-31T12:00:00Z")), {
    start: "2025-10-01",
    end: "2025-12-31",
  });
  // Q2 -> Q1, Q3 -> Q2, Q4 -> Q3.
  assert.deepEqual(getPresetRange("last-quarter", at("2026-04-01T12:00:00Z")), {
    start: "2026-01-01",
    end: "2026-03-31",
  });
  assert.deepEqual(getPresetRange("last-quarter", at("2026-08-15T12:00:00Z")), {
    start: "2026-04-01",
    end: "2026-06-30",
  });
  assert.deepEqual(getPresetRange("last-quarter", at("2026-12-31T12:00:00Z")), {
    start: "2026-07-01",
    end: "2026-09-30",
  });
});

test("Last Quarter flips on Toronto's midnight at a quarter boundary, not UTC's", () => {
  // 03:00Z on Apr 1 is still the evening of Mar 31 in Toronto (EDT, UTC-4): still Q1 -> last = Q4.
  assert.deepEqual(getPresetRange("last-quarter", at("2026-04-01T03:59:59Z")), {
    start: "2025-10-01",
    end: "2025-12-31",
  });
  // 04:00Z = 00:00 EDT on Apr 1: now Q2 -> last = Q1.
  assert.deepEqual(getPresetRange("last-quarter", at("2026-04-01T04:00:00Z")), {
    start: "2026-01-01",
    end: "2026-03-31",
  });
});

test("Last Year: always the previous calendar year, flipping at Toronto's New Year", () => {
  assert.deepEqual(getPresetRange("last-year", at("2026-06-15T12:00:00Z")), {
    start: "2025-01-01",
    end: "2025-12-31",
  });
  // 04:30Z on Jan 1 2026 is still Dec 31 2025 in Toronto, so "last year" is still 2024.
  assert.deepEqual(getPresetRange("last-year", at("2026-01-01T04:30:00Z")), {
    start: "2024-01-01",
    end: "2024-12-31",
  });
  // 05:30Z = 00:30 EST on Jan 1 2026: now it is 2025.
  assert.deepEqual(getPresetRange("last-year", at("2026-01-01T05:30:00Z")), {
    start: "2025-01-01",
    end: "2025-12-31",
  });
  assert.deepEqual(getPresetRange("last-year", at("2026-12-31T23:59:59Z")), {
    start: "2025-01-01",
    end: "2025-12-31",
  });
});

test("the existing presets still behave, including leap-year February and the January rollover", () => {
  assert.deepEqual(getPresetRange("last-month", at("2024-03-10T12:00:00Z")), {
    start: "2024-02-01",
    end: "2024-02-29",
  });
  assert.deepEqual(getPresetRange("last-month", at("2025-03-10T12:00:00Z")), {
    start: "2025-02-01",
    end: "2025-02-28",
  });
  assert.deepEqual(getPresetRange("last-month", at("2026-01-15T12:00:00Z")), {
    start: "2025-12-01",
    end: "2025-12-31",
  });
  assert.deepEqual(getPresetRange("this-quarter", at("2026-11-14T12:00:00Z")), {
    start: "2026-10-01",
    end: "2026-12-31",
  });
  assert.deepEqual(getPresetRange("this-year", at("2026-11-14T12:00:00Z")), {
    start: "2026-01-01",
    end: "2026-12-31",
  });
  // Sunday-start week: Sat Nov 14 2026 -> Sun Nov 8 .. Sat Nov 14.
  assert.deepEqual(getPresetRange("this-week", at("2026-11-14T17:00:00Z")), {
    start: "2026-11-08",
    end: "2026-11-14",
  });
  assert.deepEqual(getPresetRange("all-time", at("2026-11-14T12:00:00Z")), { start: null, end: null });
});

test("a week that straddles New Year is computed on the Toronto date", () => {
  // Thu Jan 1 2026 (Toronto): the Sunday-start week began Sun Dec 28 2025.
  assert.deepEqual(getPresetRange("this-week", at("2026-01-01T15:00:00Z")), {
    start: "2025-12-28",
    end: "2026-01-03",
  });
});

test("labels read back as 'Q4 2025' and '2025' for the new presets", () => {
  const lq = getPresetRange("last-quarter", at("2026-02-10T12:00:00Z"));
  assert.equal(describeRange("last-quarter", lq), "Q4 2025");
  const ly = getPresetRange("last-year", at("2026-02-10T12:00:00Z"));
  assert.equal(describeRange("last-year", ly), "2025");
  assert.equal(RANGE_PRESET_LABELS["last-quarter"], "Last Quarter");
  assert.equal(RANGE_PRESET_LABELS["last-year"], "Last Year");
});

test("every preset has a label, and the dropdown lists the two new ones", () => {
  const presets: RangePreset[] = [
    "today",
    "this-week",
    "this-month",
    "last-month",
    "this-quarter",
    "last-quarter",
    "this-year",
    "last-year",
    "all-time",
    "custom",
  ];
  for (const p of presets) assert.ok(RANGE_PRESET_LABELS[p], p);
  const filter = readFileSync(new URL("../components/dashboard/date-range-filter.tsx", import.meta.url), "utf8");
  assert.match(filter, /"last-quarter",/);
  assert.match(filter, /"last-year",/);
});

test("the result is the same wherever the code runs: it never reads the machine's own clock zone", () => {
  const src = readFileSync(new URL("./date-range.ts", import.meta.url), "utf8");
  // getPresetRange derives everything from rangeToday(now) (a fixed zone), not from now.getFullYear() etc.
  assert.doesNotMatch(src, /now\.getFullYear\(\)|now\.getMonth\(\)|now\.getDate\(\)/);
  assert.match(src, /rangeToday\(now\)/);
});
