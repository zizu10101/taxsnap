"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRightLeft,
  CheckCircle2,
  DollarSign,
  Loader2,
  Pencil,
  Printer,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { PAYMENT_DISPUTED_LABEL, paymentKindLabel } from "@/lib/payment-kind";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PageHeader } from "@/components/dashboard/page-header";
import { DocumentBuilder } from "@/components/invoices/document-builder";
import { LogoImage } from "@/components/invoices/business-logo";
import { PaidStamp } from "@/components/invoices/paid-stamp";
import { useBankAccounts } from "@/components/owner-lists-provider";
import { SendDocumentMenu } from "@/components/invoices/send-document-menu";
import { formatDocumentNumber } from "@/lib/document-number";
import { calculateRemainingBalance } from "@/lib/progress-billing";
import { documentLabel } from "@/lib/document-label";
import type { PriorDraw } from "@/lib/invoice-pdf";
import { useSyncedState } from "@/lib/use-synced-state";
import { useOnlinePaymentWatch } from "@/lib/use-online-payment-watch";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { dueDateLabel } from "@/lib/document-labels";
import { PaymentForm } from "@/components/invoices/payment-form";
import { mergeUpdatedDocument, retainageRateFor } from "@/lib/payment-form";
import type {
  Client,
  DocumentStatus,
  DocumentWithRelations,
  LineItem,
  Payment,
} from "@/lib/database.types";
import { LineLabel } from "@/components/invoices/line-label";
import { formatQuantity, lineDescription, lineName } from "@/lib/line-format";
import { ClientNotes } from "@/components/invoices/client-notes";
import { InternalNotesPanel } from "@/components/invoices/internal-notes-panel";
import { DocumentDetailsPanel } from "@/components/invoices/document-details-panel";

// Pill colors for the status Select trigger next to the title - same
// four statuses DocumentList's STATUS_VARIANT badges use, just mapped to
// solid pill backgrounds instead of badge outlines (see the mockup's
// title-adjacent status pill).
const MANUAL_STATUS_ITEMS = { draft: "Draft", sent: "Sent" };

const STATUS_PILL_CLASS: Record<DocumentStatus, string> = {
  draft: "border-transparent bg-primary text-primary-foreground",
  sent: "border-transparent bg-secondary text-secondary-foreground",
  partial: "border-transparent bg-secondary text-secondary-foreground",
  paid: "border-transparent bg-success text-success-foreground",
};

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(amount);
}

function formatDate(dateStr: string) {
  return new Date(`${dateStr}T00:00:00`).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

export interface BusinessInfo {
  name: string | null;
  email: string;
  phone: string | null;
  address: string | null;
  /** The business's HST/BN number (profiles.business_number); printed on invoices when set. */
  hstNumber?: string | null;
}

export function DocumentDetail({
  document,
  clients,
  jobs = [],
  lineItems = [],
  priorDraws = [],
  business,
  logoPath,
  basePath,
  backLink,
  convertedToInvoiceId = null,
  onlinePaymentsActive = false,
}: {
  document: DocumentWithRelations;
  clients: Client[];
  jobs?: { id: string; name: string }[];
  lineItems?: LineItem[];
  // Other draws on the same job - for the "Previous Billed" figure in
  // both the on-screen and PDF progress-billing summary. Only meaningful
  // when document.is_progress_draw.
  priorDraws?: PriorDraw[];
  business: BusinessInfo;
  logoPath: string | null;
  basePath: string;
  /** Where Back goes when the page knows where the user came from (invoices: ?from=). */
  backLink?: { href: string; label: string };
  convertedToInvoiceId?: string | null;
  /** Online payments is switched on for this owner (drives the Send menu's link wording). */
  onlinePaymentsActive?: boolean;
}) {
  const router = useRouter();
  const [doc, setDoc] = useSyncedState(document);
  // After a client pays online the webhook records it on the server: re-read this page while that's expected.
  const watched = useMemo(() => [doc], [doc]);
  useOnlinePaymentWatch(watched);
  const [allClients, setAllClients] = useSyncedState(clients);
  const [editorOpen, setEditorOpen] = useState(false);
  const [statusSaving, setStatusSaving] = useState(false);
  const [converting, setConverting] = useState(false);
  const [confirmDeleteDocOpen, setConfirmDeleteDocOpen] = useState(false);
  const [paymentToDelete, setPaymentToDelete] = useState<Payment | null>(null);
  const [deleting, setDeleting] = useState(false);

  const bankAccounts = useBankAccounts();
  const [deletingPaymentId, setDeletingPaymentId] = useState<string | null>(
    null,
  );
  // The payment being edited (the PaymentForm follows it); null = adding a new one.
  const [editingPayment, setEditingPayment] = useState<Payment | null>(null);

  const label = doc.is_progress_draw
    ? "Progress Invoice"
    : doc.type === "invoice"
      ? "Invoice"
      : "Estimate";
  // Back (and the post-delete redirect) go where the user came from: the
  // invoice page resolves ?from= (lib/invoice-back.ts) into backLink, and
  // defaults to the Invoices list.
  const backHref = backLink?.href ?? basePath;
  const backLabel = backLink?.label ?? `${label.toLowerCase()}s`;
  const shortId = doc.is_progress_draw
    ? `${formatDocumentNumber(doc.type, doc.document_number)} — Draw #${doc.draw_number}`
    : formatDocumentNumber(doc.type, doc.document_number);
  const paidToDate = doc.payments.reduce((sum, p) => sum + p.amount, 0);
  const balanceDue = doc.total_amount - paidToDate;
  // Same lock as PATCH/DELETE /api/documents/[id] - once sent or paid at
  // all, the document's content is a real financial record and stays
  // permanent. Status changes and payments still go through their own
  // dedicated routes/controls, unaffected by this.
  const isLocked = doc.status !== "draft" || doc.payments.length > 0;
  // Partial / Paid are derived from payments; only Draft / Sent are hand-set.
  const statusIsPaymentDriven =
    doc.payments.length > 0 || doc.status === "partial" || doc.status === "paid";

  // Same pre-tax (subtotal) math as generateDocumentPdf's Progress
  // Billing Summary, kept in sync by hand since one is jsPDF drawing
  // calls and the other JSX - not worth a shared renderer for five rows.
  const contractValue = doc.job?.contract_value ?? 0;
  const previousBilled = priorDraws
    .filter((d) => (d.draw_number ?? 0) < (doc.draw_number ?? 0))
    .reduce((sum, d) => sum + d.subtotal, 0);
  const totalBilledToDate = previousBilled + doc.subtotal;
  const remainingBalance = calculateRemainingBalance(contractValue, totalBilledToDate);

  async function handleStatusChange(status: DocumentStatus) {
    setStatusSaving(true);
    try {
      const res = await fetch(`/api/documents/${doc.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update status");
      setDoc((prev) => ({ ...prev, status: data.document.status }));
      router.refresh();
      toast.success(`Marked as ${status}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setStatusSaving(false);
    }
  }

  async function handleConvert() {
    setConverting(true);
    try {
      const res = await fetch(`/api/documents/${doc.id}/convert`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to convert");
      toast.success("Converted to a draft invoice");
      router.refresh();
      router.push(`/dashboard/invoices/${data.document.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setConverting(false);
    }
  }

  function startEditPayment(payment: Payment) {
    setEditingPayment(payment);
    window.document.getElementById("payment-amount")?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  async function handleDeletePayment(paymentId: string) {
    setDeletingPaymentId(paymentId);
    try {
      const res = await fetch(
        `/api/documents/${doc.id}/payments/${paymentId}`,
        { method: "DELETE" },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to delete payment");
      setDoc((prev) => ({ ...prev, ...data.document, items: prev.items }));
      if (editingPayment?.id === paymentId) setEditingPayment(null);
      toast.success("Payment removed");
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setDeletingPaymentId(null);
      setPaymentToDelete(null);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      const res = await fetch(`/api/documents/${doc.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to delete");
      }
      toast.success(`${label} deleted`);
      router.push(backHref);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
      setDeleting(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-4 lg:max-w-none">
      {/* Breadcrumb row - back-link left, job-link right, matching the
          mockup's "BACK TO X / JOB · Y" strip. Kept separate from
          PageHeader itself since neither is a page-level action, just
          navigation context. */}
      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <Link
          href={backHref}
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to {backLabel}
        </Link>
        {doc.job && (
          <Link
            href={`/dashboard/jobs/${doc.job.id}`}
            className="text-sm text-muted-foreground hover:text-foreground"
          >
            Job: <span className="font-medium underline underline-offset-2">{doc.job.name}</span>
          </Link>
        )}
      </div>

      <PageHeader
        eyebrow={label}
        title={documentLabel(doc.client?.name, doc.job?.name)}
        // Status is real, editable data (manual override, still recomputed
        // by the payments API - see hst-summary-card.tsx's own CLAUDE.md
        // note on this), not a static pill like the mockup shows - kept as
        // the same Select as before, just restyled to sit inline with the
        // title as a colored pill trigger instead of a plain dropdown in
        // the toolbar.
        titleBadge={
          statusIsPaymentDriven ? (
            // Partial / Paid follow the recorded payments (and can't be set by
            // hand - the API refuses them), so once an invoice has payments
            // the status is shown, not offered as a choice.
            <span
              className={`inline-flex h-7 items-center rounded-full border px-3 text-xs font-semibold capitalize ${STATUS_PILL_CLASS[doc.status]}`}
              title="Set automatically from the payments recorded below"
            >
              {doc.status}
            </span>
          ) : (
            <Select
              value={doc.status}
              items={MANUAL_STATUS_ITEMS}
              onValueChange={(v) => v && handleStatusChange(v as DocumentStatus)}
            >
              <SelectTrigger
                className={`h-7 rounded-full border px-3 text-xs font-semibold capitalize ${STATUS_PILL_CLASS[doc.status]}`}
                disabled={statusSaving}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="draft">Draft</SelectItem>
                <SelectItem value="sent">Sent</SelectItem>
              </SelectContent>
            </Select>
          )
        }
        subtitle={`${shortId} · ${formatDate(doc.issue_date)}`}
        actions={
          <div className="flex flex-wrap items-center gap-2 print:hidden">
            {/* A progress draw has no full-page editor (see
                document-editor.tsx) - it keeps opening the original
                DocumentBuilder dialog below. A plain invoice/estimate
                navigates to the new page instead. */}
            {doc.is_progress_draw ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setEditorOpen(true)}
                disabled={isLocked}
                title={
                  isLocked
                    ? "Sent or has payments recorded - content can no longer be edited"
                    : undefined
                }
              >
                <Pencil className="h-4 w-4" />
                Edit
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={isLocked}
                title={
                  isLocked
                    ? "Sent or has payments recorded - content can no longer be edited"
                    : undefined
                }
                nativeButton={!isLocked ? false : undefined}
                render={!isLocked ? <Link href={`${basePath}/${doc.id}/edit`} /> : undefined}
              >
                <Pencil className="h-4 w-4" />
                Edit
              </Button>
            )}
            {doc.type === "estimate" &&
              (convertedToInvoiceId ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-success hover:text-success"
                  nativeButton={false}
                  render={<Link href={`/dashboard/invoices/${convertedToInvoiceId}`} />}
                >
                  <CheckCircle2 className="h-4 w-4" />
                  View Invoice
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleConvert}
                  disabled={converting}
                >
                  {converting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowRightLeft className="h-4 w-4" />
                  )}
                  Convert to Invoice
                </Button>
              ))}
            <Button variant="outline" size="sm" onClick={() => window.print()}>
              <Printer className="h-4 w-4" />
              Print
            </Button>
            <SendDocumentMenu
              document={doc}
              business={business}
              logoPath={logoPath}
              priorDraws={priorDraws}
              onlinePaymentsActive={onlinePaymentsActive}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmDeleteDocOpen(true)}
              disabled={deleting || isLocked}
              title={
                isLocked
                  ? "Sent or has payments recorded - can no longer be deleted"
                  : undefined
              }
              className="text-destructive hover:text-destructive"
            >
              {deleting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="h-4 w-4" />
              )}
              Delete
            </Button>
          </div>
        }
      />

      {doc.type === "estimate" && doc.signed_at && (
        <div className="flex items-center gap-2 rounded-lg bg-success/10 p-3 text-sm text-success print:hidden">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          Signed by {doc.signer_name} on {formatDate(doc.signed_at.slice(0, 10))}.
        </div>
      )}

      {doc.type === "invoice" && doc.created_past_plan_limit && (
        <div className="flex items-center gap-2 rounded-lg bg-primary/10 p-3 text-sm text-primary print:hidden">
          A client signed and converted this past your plan&apos;s monthly invoice
          limit - it was still created, but{" "}
          <Link href="/billing" className="font-medium underline underline-offset-2">
            upgrading
          </Link>{" "}
          raises that cap going forward.
        </div>
      )}

      {convertedToInvoiceId && (
        <div className="flex items-center gap-2 rounded-lg bg-success/10 p-3 text-sm text-success print:hidden">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          This estimate was converted to{" "}
          <Link
            href={`/dashboard/invoices/${convertedToInvoiceId}`}
            className="font-medium underline underline-offset-2"
          >
            an invoice
          </Link>
          .
        </div>
      )}

      {doc.payment_disputed && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive print:hidden"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            <span className="font-medium">{PAYMENT_DISPUTED_LABEL}.</span> The client&apos;s bank has disputed a card
            payment on this invoice. Nothing has changed in your books yet; if you lose the dispute the payment is
            reversed here. Respond to it in your Stripe Dashboard.
          </p>
        </div>
      )}

      {/* Two-column layout matching the mockup - paper on the left, a
          sticky rail (progress-billing summary + payment history) on the
          right at lg+; both just stack in source order below that. */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] lg:items-start">
      <Card className="print:border-none print:shadow-none">
        <CardContent className="relative space-y-6 p-6 print:p-0">
          {/* Same stamp graphic as the downloaded PDF (see PaidStamp's own
              comment) - always shown for a paid document, on screen or
              printed, matching the PDF either way. */}
          {doc.status === "paid" && (
            <PaidStamp className="pointer-events-none absolute top-2 right-2 h-20 w-20 sm:h-28 sm:w-28" />
          )}

          {logoPath && (
            <LogoImage
              key={logoPath}
              path={logoPath}
              className="h-20 max-w-[260px] object-contain object-left"
            />
          )}

          {/* No status badge here anymore - the title-area pill above
              (PageHeader's titleBadge) is the one place status shows and
              is edited now, instead of duplicating it a second time on the
              paper itself. PaidStamp above still covers the "paid" case
              for anyone printing this page. */}
          <div>
            <p className="text-2xl font-bold uppercase tracking-tight">{label}</p>
            <p className="font-mono text-sm text-primary">{shortId}</p>
          </div>

          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-xs text-muted-foreground uppercase">From</p>
              <p className="font-medium">{business.name ?? business.email}</p>
              {business.name && <p>{business.email}</p>}
              {business.phone && <p>{business.phone}</p>}
              {business.address && <p>{business.address}</p>}
            </div>
            <div>
              <p className="text-xs text-muted-foreground uppercase">Bill To</p>
              <p className="font-medium">{doc.client?.name ?? "—"}</p>
              {doc.client?.email && <p>{doc.client.email}</p>}
              {doc.client?.address && <p>{doc.client.address}</p>}
            </div>
          </div>

          {doc.place_of_work && (
            <div className="text-sm">
              <p className="text-xs text-muted-foreground uppercase">Place of work</p>
              <p>{doc.place_of_work}</p>
            </div>
          )}

          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-xs text-muted-foreground uppercase">
                Issue date
              </p>
              <p>{formatDate(doc.issue_date)}</p>
            </div>
            {doc.due_date && (
              <div>
                <p className="text-xs text-muted-foreground uppercase">
                  {dueDateLabel(doc.type)}
                </p>
                <p>{formatDate(doc.due_date)}</p>
              </div>
            )}
          </div>

          <Separator />

          {/* Unit Price drops below sm and moves under the description as a
              small mono line instead - 4 columns at once was overlapping
              at phone width (QTY/UNIT PRICE headers wider than their
              column). Matches the mockup's own mobile note for this exact
              table. */}
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground uppercase">
                <th className="pb-2">Item</th>
                <th className="pb-2 text-right">Qty</th>
                <th className="hidden pb-2 text-right sm:table-cell">Unit Price</th>
                <th className="pb-2 text-right">Amount</th>
              </tr>
            </thead>
            <tbody>
              {doc.items.map((item) => (
                <tr key={item.id} className="border-t align-top">
                  <td className="py-2">
                    <LineLabel name={lineName(item)} description={lineDescription(item)} />
                    <span className="block font-mono text-[10px] text-muted-foreground sm:hidden">
                      {formatCurrency(item.unit_price)}/{item.unit?.trim() || "unit"}
                    </span>
                  </td>
                  <td className="py-2 text-right tabular-nums">
                    {formatQuantity(item.quantity, item.unit)}
                  </td>
                  <td className="hidden py-2 text-right tabular-nums sm:table-cell">
                    {formatCurrency(item.unit_price)}
                  </td>
                  <td className="py-2 text-right tabular-nums">
                    {formatCurrency(item.quantity * item.unit_price)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <Separator />

          <div className="ml-auto max-w-xs space-y-1 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Subtotal</span>
              <span className="tabular-nums">{formatCurrency(doc.subtotal)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">HST (13%)</span>
              <span className="tabular-nums">
                {formatCurrency(doc.hst_amount)}
              </span>
            </div>
            <div className="flex items-center justify-between border-t pt-1 text-base font-bold">
              <span>Total</span>
              <span className="font-mono tabular-nums text-primary">
                {formatCurrency(doc.total_amount)}
              </span>
            </div>
            {doc.type === "invoice" && paidToDate > 0 && (
              <>
                <div className="flex items-center justify-between text-success">
                  <span>Paid to date</span>
                  <span className="tabular-nums">
                    {formatCurrency(paidToDate)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-base font-semibold">
                  <span>Balance due</span>
                  <span className="tabular-nums">
                    {formatCurrency(Math.max(balanceDue, 0))}
                  </span>
                </div>
              </>
            )}
          </div>

          <ClientNotes notes={doc.notes} />
        </CardContent>
      </Card>

      <div className="space-y-4 lg:sticky lg:top-4">
        {/* Owner-only panel (never printed): internal notes, editable in place, then the details. On
            phones this column simply stacks below the document. Payment History follows it below. */}
        <InternalNotesPanel
          documentId={doc.id}
          initial={doc.internal_notes}
          onSaved={(internal_notes) => setDoc((prev) => ({ ...prev, internal_notes }))}
        />
        <DocumentDetailsPanel doc={doc} />

        {/* Dark rail panel, restyled out of the paper card it used to live
            inside - same figures (contractValue/previousBilled/
            totalBilledToDate/remainingBalance computed above), still
            included in the printed page (no print:hidden) since this is
            the only on-screen place these numbers show; the standalone PDF
            download has its own separate progress-billing section (see
            generateDocumentPdf) that isn't affected either way. */}
        {doc.is_progress_draw && (
          <Card className="gap-0 overflow-hidden border-sidebar-border bg-sidebar py-0 text-sidebar-foreground">
            <CardHeader className="gap-0 border-b border-sidebar-border bg-sidebar-accent/40 py-3">
              <CardTitle className="font-mono text-xs font-semibold tracking-[0.12em] text-sidebar-foreground uppercase">
                Progress Billing Summary
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 py-4 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-sidebar-foreground/60">Original contract value</span>
                <span className="font-mono tabular-nums">{formatCurrency(contractValue)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sidebar-foreground/60">Previously billed</span>
                <span className="font-mono tabular-nums">{formatCurrency(previousBilled)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sidebar-foreground/60">This invoice</span>
                <span className="font-mono tabular-nums">{formatCurrency(doc.subtotal)}</span>
              </div>
              <Separator className="bg-sidebar-border" />
              <div className="flex items-center justify-between font-semibold">
                <span>Total billed to date</span>
                <span className="font-mono tabular-nums">{formatCurrency(totalBilledToDate)}</span>
              </div>
              <div className="flex items-center justify-between font-semibold text-sidebar-primary">
                <span>Contract left to bill</span>
                <span className="font-mono tabular-nums">{formatCurrency(remainingBalance)}</span>
              </div>
              {doc.draw_percent_complete !== null && (
                <div className="space-y-1 pt-2">
                  <div className="flex items-center justify-between font-mono text-xs">
                    <span className="text-sidebar-foreground/60">Progress</span>
                    <span className="text-sidebar-primary">
                      {doc.draw_percent_complete}% complete
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-sidebar-border">
                    <div
                      className="h-full rounded-full bg-sidebar-primary"
                      style={{ width: `${Math.min(doc.draw_percent_complete, 100)}%` }}
                    />
                  </div>
                </div>
              )}
              {doc.draw_description && (
                <p className="pt-1 text-xs text-sidebar-foreground/60">
                  Work completed for this draw: {doc.draw_description}
                </p>
              )}
            </CardContent>
          </Card>
        )}

        {doc.type === "invoice" && (
        <Card className="print:hidden">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <DollarSign className="h-4 w-4 text-success" />
              Payment History
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {doc.payments.length > 0 && (
              <div className="space-y-2">
                {[...doc.payments]
                  .sort((a, b) => (a.paid_date < b.paid_date ? 1 : -1))
                  .map((payment: Payment) => (
                    <div
                      key={payment.id}
                      className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 text-sm ${
                        editingPayment?.id === payment.id ? "border-primary bg-primary/5" : ""
                      }`}
                    >
                      <div className="min-w-0">
                        <p
                          className={`font-medium tabular-nums ${payment.amount < 0 ? "text-destructive" : ""}`}
                        >
                          {paymentKindLabel(payment) && `${paymentKindLabel(payment)} `}
                          {formatCurrency(payment.amount)}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {formatDate(payment.paid_date)}
                          {payment.method && ` · ${payment.method}`}
                          {payment.bank_account_id &&
                            ` · Deposited to ${
                              bankAccounts.find((a) => a.id === payment.bank_account_id)?.name ??
                              "a removed account"
                            }`}
                          {payment.note && ` · ${payment.note}`}
                        </p>
                        {payment.source === "stripe_dispute" && payment.stripe_fee !== null && (
                          <p className="text-xs text-muted-foreground">
                            Stripe dispute fee {formatCurrency(payment.stripe_fee)} (not part of your HST totals)
                          </p>
                        )}
                        {payment.source === "stripe" && payment.stripe_fee !== null && (
                          <p className="text-xs text-muted-foreground">
                            Stripe fee {formatCurrency(payment.stripe_fee)}
                            {payment.stripe_net !== null && ` · you receive ${formatCurrency(payment.stripe_net)}`}
                            {" "}(not part of your HST totals)
                          </p>
                        )}
                      </div>
                      {payment.source === "manual" ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          onClick={() => startEditPayment(payment)}
                          disabled={deletingPaymentId === payment.id}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-destructive hover:text-destructive"
                          onClick={() => setPaymentToDelete(payment)}
                          disabled={deletingPaymentId === payment.id}
                        >
                          {deletingPaymentId === payment.id ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Trash2 className="h-4 w-4" />
                          )}
                        </Button>
                      </div>
                      ) : (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {payment.source === "stripe" ? "Paid online" : "From Stripe"}
                        </span>
                      )}
                    </div>
                  ))}
              </div>
            )}

            <Separator />

            <PaymentForm
              document={doc}
              retainageRate={retainageRateFor(doc)}
              editingPayment={editingPayment}
              onCancelEdit={() => setEditingPayment(null)}
              onSaved={(updated) => {
                setDoc((prev) => mergeUpdatedDocument(prev, updated));
                setEditingPayment(null);
              }}
            />
          </CardContent>
        </Card>
        )}
      </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteDocOpen}
        onOpenChange={setConfirmDeleteDocOpen}
        title={`Delete this ${label.toLowerCase()}?`}
        description={`${shortId} will be permanently deleted. This can't be undone.`}
        confirmLabel={`Delete ${label.toLowerCase()}`}
        loading={deleting}
        onConfirm={handleDelete}
      />
      <ConfirmDialog
        open={paymentToDelete !== null}
        onOpenChange={(next) => !next && setPaymentToDelete(null)}
        title="Remove this payment?"
        description={
          paymentToDelete
            ? `The ${formatCurrency(paymentToDelete.amount)} payment dated ${formatDate(paymentToDelete.paid_date)} will be removed, and the invoice balance and status will be recalculated.`
            : ""
        }
        confirmLabel="Remove payment"
        loading={deletingPaymentId !== null}
        onConfirm={() => paymentToDelete && handleDeletePayment(paymentToDelete.id)}
      />

      <DocumentBuilder
        open={editorOpen}
        onOpenChange={setEditorOpen}
        defaultType={doc.type}
        document={doc}
        clients={allClients}
        jobs={jobs}
        savedLineItems={lineItems}
        onSaved={(updated) => {
          setDoc(updated);
          router.refresh();
        }}
        onClientCreated={(client) => setAllClients((prev) => [...prev, client])}
      />
    </div>
  );
}
