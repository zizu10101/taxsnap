import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("the Powered by EDGE credit links to edgedbs.com and opens safely", () => {
  const src = read("../components/landing/footer-powered-by.tsx");
  assert.match(src, /EDGE_URL = "https:\/\/edgedbs\.com"/);
  assert.match(src, /href=\{EDGE_URL\}/);
  assert.match(src, /rel="noopener noreferrer"/);
  assert.match(src, /Powered by/);
});

test("every public marketing footer shows the credit through FooterLegalLinks", () => {
  assert.match(read("../components/landing/footer-legal-links.tsx"), /<FooterPoweredBy \/>/);
  for (const page of [
    "../app/page.tsx",
    "../app/features/page.tsx",
    "../app/how-to/page.tsx",
    "../app/how-to/[slug]/page.tsx",
    "../app/salons/page.tsx",
    "../components/landing/feature-detail.tsx",
  ]) {
    assert.match(read(page), /<FooterLegalLinks \/>/, `${page} lost its footer links`);
  }
});
