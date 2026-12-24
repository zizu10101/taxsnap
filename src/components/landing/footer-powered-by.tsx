// The "Powered by EDGE" credit in the public marketing footers. TaxSnap is a division of Edge Digital
// Business Solutions, so this points at the parent site. Rendered by FooterLegalLinks, which every
// marketing footer already includes, so the credit stays identical on all of them.
export const EDGE_URL = "https://edgedbs.com";

export function FooterPoweredBy() {
  return (
    <p>
      Powered by{" "}
      <a
        href={EDGE_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-foreground underline hover:text-primary"
      >
        EDGE
      </a>
    </p>
  );
}
