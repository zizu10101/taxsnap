import { NextResponse } from "next/server";
import { validateManualStatus } from "@/lib/document-status";
import { isProUser, PRO_REQUIRED_CODE, PRO_REQUIRED_MESSAGE, requireUser } from "@/lib/require-pro";
import { newJobCapMessage } from "@/lib/job-cap";
import { sampleBlockMessage } from "@/lib/sample-data";
import { ONTARIO_HST_RATE } from "@/lib/hst";
import {
  findClientByName,
  findJobByName,
  duplicateClientMessage,
} from "@/lib/find-by-name";
import {
  wouldExceedMonthlyLimit,
  wouldExceedTotalLimit,
  limitReachedMessage,
} from "@/lib/plan-limits";
import { getNextDocumentNumber, getNextDrawNumber } from "@/lib/document-number";
import { parsePlaceText, placeOfWorkForNew } from "@/lib/job-fields";
import { parseNote } from "@/lib/document-notes";
import type { DocumentType } from "@/lib/database.types";
import { parseLineInputs } from "@/lib/line-format";
import { selectAll } from "@/lib/select-all";
import { drawOverbillingMessage } from "@/lib/draw-overbilling";


const DOCUMENT_TYPES: DocumentType[] = ["invoice", "estimate"];

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export async function GET(request: Request) {
  const result = await requireUser();
  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  const { searchParams } = new URL(request.url);
  const type = searchParams.get("type");

  // Every document, all pages (the HST helper's Line 101/103 and the dashboard's export are built from this
  // list; the API's own 1000-row page would silently leave invoices out). `truncated` only past 20,000.
  try {
    const { rows, truncated } = await selectAll(() => {
      let query = result.supabase
        .from("documents")
        .select("*, client:clients(*), job:jobs(*), payments(*)");
      if (type && DOCUMENT_TYPES.includes(type as DocumentType)) {
        query = query.eq("type", type as DocumentType);
      }
      return query.order("issue_date", { ascending: false }).order("id", { ascending: true });
    });
    return NextResponse.json({ documents: rows, truncated });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load documents." }, { status: 500 });
  }
}


export async function POST(request: Request) {
  const result = await requireUser();
  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  const { supabase, user } = result;

  const body = await request.json();
  const {
    type,
    status,
    issue_date,
    due_date,
    client_id: clientIdInput,
    new_client,
    job_id: jobIdInput,
    job_name,
    items,
    is_progress_draw,
    draw_description,
    draw_percent_complete,
    place_of_work: placeInput,
    notes: notesInput,
    internal_notes: internalNotesInput,
  } = body ?? {};

  const place = parsePlaceText(placeInput, "Place of work");
  if (!place.ok) return NextResponse.json({ error: place.error }, { status: 400 });
  // Blank is stored as null. `notes` is shown to the client; `internal_notes` is owner-only.
  const notes = parseNote(notesInput, "Notes to client");
  if (!notes.ok) return NextResponse.json({ error: notes.error }, { status: 400 });
  const internalNotes = parseNote(internalNotesInput, "Internal notes");
  if (!internalNotes.ok) return NextResponse.json({ error: internalNotes.error }, { status: 400 });

  // 'partial' / 'paid' follow the recorded payments; they can't be created by hand.
  const statusError = validateManualStatus(status);
  if (statusError) {
    return NextResponse.json({ error: statusError }, { status: 400 });
  }

  if (!DOCUMENT_TYPES.includes(type)) {
    return NextResponse.json(
      { error: "type must be 'invoice' or 'estimate'." },
      { status: 400 },
    );
  }
  if (!issue_date) {
    return NextResponse.json({ error: "issue_date is required." }, { status: 400 });
  }
  // A progress draw is always an invoice tied to a specific job - it
  // makes no sense as an estimate, and its draw_number (job-scoped, see
  // lib/document-number.ts) has nothing to count against without one.
  if (is_progress_draw && type !== "invoice") {
    return NextResponse.json(
      { error: "A progress draw must be an invoice." },
      { status: 400 },
    );
  }
  // Progress billing is a Pro feature (its page and nav are Pro-only), so a
  // progress draw is refused for a Free account here, not just hidden.
  if (is_progress_draw && !(await isProUser(supabase, user.id))) {
    return NextResponse.json(
      { error: PRO_REQUIRED_MESSAGE, code: PRO_REQUIRED_CODE },
      { status: 403 },
    );
  }
  if (is_progress_draw && !jobIdInput && !job_name?.trim()) {
    return NextResponse.json(
      { error: "A progress draw requires a job." },
      { status: 400 },
    );
  }

  // Estimates are unlimited/free at every tier - only invoices are capped
  // (see src/lib/plan-limits.ts). Checked before any client/job
  // find-or-create side effects run, same "fail fast before side effects"
  // shape as the scan cap in api/parse-receipt.
  if (type === "invoice") {
    const monthlyCheck = await wouldExceedMonthlyLimit(supabase, user.id, "invoices");
    if (monthlyCheck.exceeded) {
      return NextResponse.json(
        {
          error: limitReachedMessage(monthlyCheck, "invoice", "this month"),
          code: "FREE_LIMIT_REACHED",
        },
        { status: 403 },
      );
    }
  }
  const sampleMessage = await sampleBlockMessage(supabase, user.id, { clientId: clientIdInput, jobId: jobIdInput, jobName: job_name });
  if (sampleMessage) return NextResponse.json({ error: sampleMessage }, { status: 400 });
  const parsedLines = parseLineInputs(items);
  if ("error" in parsedLines) {
    return NextResponse.json({ error: parsedLines.error }, { status: 400 });
  }
  const cleanItems = parsedLines.lines;
  if (cleanItems.length === 0) {
    return NextResponse.json(
      { error: "At least one line item is required." },
      { status: 400 },
    );
  }

  let clientId: string | null = clientIdInput ?? null;
  // A FK alone proves the client exists, not that it is this owner's.
  if (clientIdInput) {
    const { data: ownClient } =
      typeof clientIdInput === "string"
        ? await supabase
            .from("clients")
            .select("id")
            .eq("id", clientIdInput)
            .eq("user_id", user.id)
            .maybeSingle()
        : { data: null };
    if (!ownClient) {
      return NextResponse.json({ error: "Client not found." }, { status: 404 });
    }
  }
  if (!clientId && new_client?.name?.trim()) {
    // The client cap applies here too, not just POST /api/clients - this
    // is the "+ Add new client" inline-create path off the invoice/
    // estimate builder, a second real way to create a client row.
    if (await findClientByName(supabase, user.id, new_client.name.trim())) {
      return NextResponse.json(
        { error: duplicateClientMessage(new_client.name) },
        { status: 409 },
      );
    }

    const clientTotalCheck = await wouldExceedTotalLimit(supabase, user.id, "clients");
    if (clientTotalCheck.exceeded) {
      return NextResponse.json(
        {
          error: limitReachedMessage(clientTotalCheck, "client"),
          code: "FREE_LIMIT_REACHED",
        },
        { status: 403 },
      );
    }

    const { data: client, error: clientError } = await supabase
      .from("clients")
      .insert({
        user_id: user.id,
        name: new_client.name.trim(),
        email: new_client.email?.trim() || null,
        address: new_client.address?.trim() || null,
      })
      .select()
      .single();

    if (clientError) {
      return NextResponse.json({ error: clientError.message }, { status: 500 });
    }
    clientId = client.id;
  }

  // Job link is entirely optional (unlike client) - find-or-create by
  // name, same pattern as POST /api/hours, since a job is just a name with
  // no other fields worth a "new_job" object shape the way new_client has.
  let jobId: string | null = jobIdInput ?? null;
  if (!jobId && job_name?.trim()) {
    const name = job_name.trim();
    const existingJob = await findJobByName(supabase, user.id, name);

    if (existingJob) {
      jobId = existingJob.id;
    } else {
      const jobCapMessage = await newJobCapMessage(supabase, user.id, name);
      if (jobCapMessage) {
        return NextResponse.json(
          { error: jobCapMessage, code: "FREE_LIMIT_REACHED" },
          { status: 403 },
        );
      }
      const { data: newJob, error: newJobError } = await supabase
        .from("jobs")
        .insert({ user_id: user.id, name })
        .select("id")
        .single();
      if (newJobError) {
        return NextResponse.json({ error: newJobError.message }, { status: 500 });
      }
      jobId = newJob.id;
    }
  }

  // A FK constraint alone only checks that the row exists, not that it
  // belongs to this user (same reasoning as POST /api/hours) - re-verify
  // explicitly whenever an id came straight from the request rather than
  // the find-or-create above (which is already scoped to user_id).
  if (jobIdInput) {
    const { data: job, error: jobError } = await supabase
      .from("jobs")
      .select("id")
      .eq("id", jobIdInput)
      .eq("user_id", user.id)
      .maybeSingle();
    if (jobError || !job) {
      return NextResponse.json({ error: "Job not found." }, { status: 404 });
    }
  }

  // Defaults to the linked job's location when none was typed (a snapshot, see 0060).
  let jobLocation: string | null = null;
  if (jobId && !place.value) {
    const { data: jobRow } = await supabase
      .from("jobs")
      .select("location")
      .eq("id", jobId)
      .eq("user_id", user.id)
      .maybeSingle();
    jobLocation = jobRow?.location ?? null;
  }

  const subtotal = round2(
    cleanItems.reduce(
      (sum, i) => sum + (Number(i.quantity) || 0) * (Number(i.unit_price) || 0),
      0,
    ),
  );
  const hstAmount = round2(subtotal * ONTARIO_HST_RATE);
  const totalAmount = round2(subtotal + hstAmount);

  // A progress draw can't take the total billed past the contract value (change orders are
  // already inside it). The UI hides "Create Draw" at 100%, but the API is the boundary.
  if (is_progress_draw && jobId) {
    const overbilled = await drawOverbillingMessage(supabase, {
      userId: user.id,
      jobId,
      thisSubtotal: subtotal,
    });
    if (overbilled) return NextResponse.json({ error: overbilled }, { status: 400 });
  }

  const documentNumber = await getNextDocumentNumber(supabase, user.id, type);
  const drawNumber = is_progress_draw && jobId ? await getNextDrawNumber(supabase, jobId) : null;

  const { data: document, error: documentError } = await supabase
    .from("documents")
    .insert({
      user_id: user.id,
      client_id: clientId,
      job_id: jobId,
      place_of_work: placeOfWorkForNew(place.value, jobLocation),
      notes: notes.value ?? null,
      internal_notes: internalNotes.value ?? null,
      type,
      status: status === "sent" ? "sent" : "draft",
      issue_date,
      due_date: due_date || null,
      subtotal,
      hst_amount: hstAmount,
      total_amount: totalAmount,
      document_number: documentNumber,
      is_progress_draw: !!is_progress_draw,
      draw_number: drawNumber,
      draw_description: is_progress_draw ? draw_description?.trim() || null : null,
      draw_percent_complete:
        is_progress_draw && draw_percent_complete !== undefined && draw_percent_complete !== null
          ? Number(draw_percent_complete)
          : null,
    })
    .select("*, client:clients(*), job:jobs(*), payments(*)")
    .single();

  if (documentError) {
    return NextResponse.json({ error: documentError.message }, { status: 500 });
  }

  const { data: insertedItems, error: itemsError } = await supabase
    .from("document_items")
    .insert(
      cleanItems.map((item, index) => ({
        document_id: document.id,
        name: item.name,
        description: item.description,
        unit: item.unit,
        quantity: item.quantity,
        unit_price: item.unit_price,
        sort_order: index,
      })),
    )
    .select();

  if (itemsError) {
    // Roll back the document so we don't leave an item-less orphan behind.
    await supabase.from("documents").delete().eq("id", document.id);
    return NextResponse.json({ error: itemsError.message }, { status: 500 });
  }

  return NextResponse.json(
    { document: { ...document, items: insertedItems } },
    { status: 201 },
  );
}
