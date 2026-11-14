"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/ui/number-input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BankAccountSelect } from "@/components/invoices/bank-account-select";
import { NO_NUDGE_CLASS, blockArrowStep, blockWheelStep } from "@/lib/payment-form";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(amount);
}

interface Allocation {
  drawId: string;
  documentNumber: number;
  drawNumber: number | null;
  amountApplied: number;
  newStatus: string;
}

// Records one payment against the CONTRACT as a whole rather than a
// specific draw - the server fans it out oldest-unpaid-draw-first (see
// POST /api/jobs/[id]/allocate-payment), so this is for the common case
// of a client paying down several draws at once without opening each draw
// individually.
//
// With a retainage rate it offers two ways to pay (both TAX-INCLUSIVE, per draw):
//  - "Hold back X%" (default): every draw is paid only to its own net amount, i.e. its total
//    minus X% of that total, minus what it already received. `netAmount` is the sum of that.
//  - "Pay in full": every draw is paid to its full total. `fullAmount` is the sum of what is
//    still owed. "Bill Retainage" (see progress-billing-summary.tsx) opens this in release mode:
//    `presetAmount` set, no toggle, always the full amount - no separate payment logic exists.
// The caller keys this component by its mode AND these amounts so a fresh opening always starts
// from current figures (the useState initializers below only run once per mount).
export function RecordContractPaymentDialog({
  open,
  onOpenChange,
  jobId,
  onSaved,
  title = "Record Payment",
  description = "Applied across outstanding draws oldest-first, until fully allocated or draws run out - no need to open each one individually.",
  presetAmount,
  retainageRate = null,
  fullAmount = 0,
  netAmount = 0,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  jobId: string;
  onSaved: () => void;
  title?: string;
  description?: string;
  /** Release mode: start with this amount and never offer the holdback choice. */
  presetAmount?: number;
  retainageRate?: number | null;
  /** Sum still owed across the draws, tax-inclusive. */
  fullAmount?: number;
  /** Sum payable now across the draws after each one's holdback, tax-inclusive. */
  netAmount?: number;
}) {
  const releaseMode = presetAmount !== undefined;
  const offerHoldback = !releaseMode && !!retainageRate && retainageRate > 0;
  const [holdBack, setHoldBack] = useState(offerHoldback);
  const [amount, setAmount] = useState(
    releaseMode ? presetAmount : offerHoldback ? netAmount : 0,
  );
  const [paidDate, setPaidDate] = useState(() => toIsoDate(new Date()));
  const [method, setMethod] = useState("");
  const [note, setNote] = useState("");
  const [bankAccountId, setBankAccountId] = useState("");
  const [saving, setSaving] = useState(false);

  function reset() {
    setHoldBack(offerHoldback);
    setAmount(releaseMode ? presetAmount : offerHoldback ? netAmount : 0);
    setPaidDate(toIsoDate(new Date()));
    setMethod("");
    setNote("");
    setBankAccountId("");
  }

  function chooseHoldBack(next: boolean) {
    setHoldBack(next);
    setAmount(next ? netAmount : fullAmount);
  }

  async function handleSave() {
    if (!amount || amount <= 0) {
      toast.error("Enter a payment amount greater than $0.");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(`/api/jobs/${jobId}/allocate-payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount,
          paid_date: paidDate,
          method,
          note,
          bank_account_id: bankAccountId,
          hold_back: offerHoldback && holdBack,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to record payment");

      const allocations = data.allocations as Allocation[];
      const summary = allocations
        .map(
          (a) =>
            `${formatCurrency(a.amountApplied)} to Draw #${a.drawNumber ?? "?"}`,
        )
        .join(", ");
      toast.success(
        allocations.length > 0
          ? `Payment applied: ${summary}`
          : "Payment recorded",
      );
      reset();
      onOpenChange(false);
      onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setSaving(false);
    }
  }

  const holdbackNow = Math.max(Math.round((fullAmount - netAmount + Number.EPSILON) * 100) / 100, 0);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          {offerHoldback && (
            <div className="space-y-1.5 rounded-lg border p-2.5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">Retainage {retainageRate}%</span>
                <Tabs value={holdBack ? "hold" : "full"} onValueChange={(v) => v && chooseHoldBack(v === "hold")}>
                  <TabsList className="h-7 p-[2px]">
                    <TabsTrigger value="hold" className="h-6 px-2 text-xs">
                      Hold back {retainageRate}%
                    </TabsTrigger>
                    <TabsTrigger value="full" className="h-6 px-2 text-xs">
                      Pay in full
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <p className="text-xs text-muted-foreground tabular-nums">
                {holdBack
                  ? `Holding back ${formatCurrency(holdbackNow)} across the draws (${retainageRate}% of each draw, incl. HST). Each draw is paid to its own net amount; payable now: ${formatCurrency(netAmount)}.`
                  : `No holdback: every draw is paid to its full total, ${formatCurrency(fullAmount)} still owed.`}
              </p>
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="contract-payment-amount">Amount ($)</Label>
            <NumberInput
              id="contract-payment-amount"
              step="any"
              className={NO_NUDGE_CLASS}
              onWheel={blockWheelStep}
              onKeyDown={blockArrowStep}
              value={amount}
              onValueChange={setAmount}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="contract-payment-date">Date</Label>
            <Input
              id="contract-payment-date"
              type="date"
              value={paidDate}
              onChange={(e) => setPaidDate(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="contract-payment-method">Method (optional)</Label>
            <Input
              id="contract-payment-method"
              placeholder="e.g. E-transfer"
              value={method}
              onChange={(e) => setMethod(e.target.value)}
            />
          </div>
          <BankAccountSelect
            id="contract-payment-bank-account"
            value={bankAccountId}
            onChange={setBankAccountId}
          />
          <div className="space-y-2">
            <Label htmlFor="contract-payment-note">Note (optional)</Label>
            <Input
              id="contract-payment-note"
              placeholder="e.g. Held-back balance on draws 1-2"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {title}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
