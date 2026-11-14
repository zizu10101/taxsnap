"use client";

import { useMemo, useState } from "react";
import { Loader2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/ui/number-input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { Client, Job } from "@/lib/database.types";
import { MAX_PLACE_LENGTH } from "@/lib/job-fields";

const NEW_JOB = "__new_job__";
const NO_CUSTOMER = "__none__";

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(amount);
}

// Jobs that already have a contract_value are already progress-billed -
// offering them here again would let a second contract value silently
// overwrite the first, so they're left out of the picker entirely.
//
// This is the whole "start a job for progress billing" flow: pick or create the job AND give it
// the customer and the job location (a draw bills a specific customer for a specific place of
// work), the contract value, and the retainage % (required, 0 = none, so it can't be skipped by
// accident). An existing job's customer and location are prefilled from the job.
export function StartProgressBillingDialog({
  open,
  onOpenChange,
  eligibleJobs,
  eligibleJobStats,
  clients,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  eligibleJobs: Job[];
  // Existing invoices already tagged to an eligible job, keyed by job id -
  // once contract_value is set, those old invoices start counting toward
  // Received to Date on the Summary page too (calculateJobRevenue sums
  // every invoice on a job, draw or not), so this is surfaced as a warning
  // before the user commits rather than letting the number show up
  // unexplained later.
  eligibleJobStats: Record<
    string,
    { count: number; invoicedTotal: number; receivedTotal: number }
  >;
  clients: Pick<Client, "id" | "name">[];
  onStarted: (job: Job) => void;
}) {
  const firstJob = eligibleJobs[0];
  const [jobMode, setJobMode] = useState<string>(firstJob?.id ?? NEW_JOB);
  const [newJobName, setNewJobName] = useState("");
  const [clientId, setClientId] = useState<string>(firstJob?.client_id ?? NO_CUSTOMER);
  const [location, setLocation] = useState(firstJob?.location ?? "");
  const [contractValue, setContractValue] = useState(0);
  // Text, not a number: "" (not answered yet) must be told apart from 0 (no retainage), and the
  // field is required.
  const [retainageText, setRetainageText] = useState("");
  const [saving, setSaving] = useState(false);

  const jobSelectItems = useMemo(() => {
    const map: Record<string, string> = { [NEW_JOB]: "+ New job" };
    for (const job of eligibleJobs) map[job.id] = job.name;
    return map;
  }, [eligibleJobs]);

  const clientItems = useMemo(() => {
    const map: Record<string, string> = { [NO_CUSTOMER]: "Select a customer" };
    for (const c of clients) map[c.id] = c.name;
    return map;
  }, [clients]);

  const selectedJobStats = jobMode !== NEW_JOB ? eligibleJobStats[jobMode] : undefined;

  // Picking a job prefills its own customer and location (a new job starts blank).
  function chooseJob(next: string) {
    setJobMode(next);
    const job = eligibleJobs.find((j) => j.id === next);
    setClientId(job?.client_id ?? NO_CUSTOMER);
    setLocation(job?.location ?? "");
  }

  function reset() {
    setJobMode(firstJob?.id ?? NEW_JOB);
    setNewJobName("");
    setClientId(firstJob?.client_id ?? NO_CUSTOMER);
    setLocation(firstJob?.location ?? "");
    setContractValue(0);
    setRetainageText("");
  }

  async function handleStart() {
    if ((jobMode === NEW_JOB || eligibleJobs.length === 0) && !newJobName.trim()) {
      toast.error("Enter a job name.");
      return;
    }
    if (clientId === NO_CUSTOMER) {
      toast.error("Choose the customer for this job.");
      return;
    }
    if (!location.trim()) {
      toast.error("Enter the job location.");
      return;
    }
    if (!contractValue || contractValue <= 0) {
      toast.error("Enter a contract value.");
      return;
    }
    if (retainageText.trim() === "") {
      toast.error("Enter a retainage % (0 if the client holds nothing back).");
      return;
    }
    const retainageRate = Number(retainageText);
    if (!Number.isFinite(retainageRate) || retainageRate < 0 || retainageRate >= 100) {
      toast.error("Retainage must be 0 or more, and less than 100%.");
      return;
    }

    setSaving(true);
    try {
      let jobId = jobMode;
      if (jobMode === NEW_JOB || eligibleJobs.length === 0) {
        const res = await fetch("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: newJobName.trim(),
            location: location.trim(),
            client_id: clientId,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          if (data.code === "FREE_LIMIT_REACHED") {
            toast.error(data.error);
            return;
          }
          throw new Error(data.error || "Failed to create job");
        }
        jobId = data.job.id;
      }

      const res = await fetch(`/api/jobs/${jobId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contract_value: contractValue,
          retainage_rate: retainageRate > 0 ? retainageRate : null,
          client_id: clientId,
          location: location.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to set contract value");

      onStarted(data.job as Job);
      toast.success("Progress billing started");
      reset();
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Start Progress Billing</DialogTitle>
          <DialogDescription>
            Pick or create the job, say who it&apos;s for and where, and enter the total contract
            value you agreed to with the client.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          <div className="space-y-2">
            <Label htmlFor="progress-job">Job</Label>
            {eligibleJobs.length > 0 ? (
              <Select items={jobSelectItems} value={jobMode} onValueChange={(v) => v && chooseJob(v)}>
                <SelectTrigger id="progress-job" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {eligibleJobs.map((job) => (
                    <SelectItem key={job.id} value={job.id}>
                      {job.name}
                    </SelectItem>
                  ))}
                  <SelectItem value={NEW_JOB}>+ New job</SelectItem>
                </SelectContent>
              </Select>
            ) : (
              <p className="text-xs text-muted-foreground">
                No existing jobs without progress billing yet - enter a name below.
              </p>
            )}
            {(jobMode === NEW_JOB || eligibleJobs.length === 0) && (
              <Input
                placeholder="e.g. 123 Main St - Full Renovation"
                value={newJobName}
                onChange={(e) => setNewJobName(e.target.value)}
              />
            )}
            {selectedJobStats && selectedJobStats.count > 0 && (
              <p className="flex items-start gap-1.5 text-xs text-destructive">
                <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" />
                This job already has {selectedJobStats.count} invoice
                {selectedJobStats.count === 1 ? "" : "s"} totaling{" "}
                {formatCurrency(selectedJobStats.invoicedTotal)}
                {selectedJobStats.receivedTotal > 0 &&
                  ` (${formatCurrency(selectedJobStats.receivedTotal)} received)`}
                . Once progress billing starts, that will count toward this
                contract&apos;s Received to Date.
              </p>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="progress-customer">Customer</Label>
            {clients.length > 0 ? (
              <Select
                items={clientItems}
                value={clientId}
                onValueChange={(v) => v && setClientId(v)}
              >
                <SelectTrigger id="progress-customer" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_CUSTOMER}>Select a customer</SelectItem>
                  {clients.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <p className="text-xs text-destructive">
                Add a customer on the Clients page first - every progress-billed job needs one.
              </p>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="progress-location">Job location</Label>
            <Input
              id="progress-location"
              placeholder="e.g. 123 Main St, Toronto"
              maxLength={MAX_PLACE_LENGTH}
              value={location}
              onChange={(e) => setLocation(e.target.value)}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="progress-contract-value">Contract value ($)</Label>
            <NumberInput
              id="progress-contract-value"
              value={contractValue}
              onValueChange={setContractValue}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="progress-retainage-rate">Retainage % (required, 0 if none)</Label>
            <Input
              id="progress-retainage-rate"
              inputMode="decimal"
              placeholder="e.g. 10, or 0"
              value={retainageText}
              onChange={(e) => setRetainageText(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              If the client holds back a percentage until the end (common on
              larger contracts), enter it here - each draw will show what
              portion is expected up front vs. held back. It can&apos;t be changed once the first
              draw exists.
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleStart} disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            Start
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
