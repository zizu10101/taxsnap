import { NextResponse } from "next/server";
import { requireUser } from "@/lib/require-pro";
import { validateManualStatus } from "@/lib/document-status";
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
import { parsePlaceText } from "@/lib/job-fields";
import { parseNote } from "@/lib/document-notes";
import { sampleBlockMessage } from "@/lib/sample-data";
import { newJobCapMessage } from "@/lib/job-cap";
import { recordActivation } from "@/lib/activation";
import { draftBlockedMessage } from "@/lib/stripe-payment-lock";
import { drawOverbillingMessage } from "@/lib/draw-overbilling";
import { parseLineInputs, type ParsedLine } from "@/lib/line-format";

import type { DocumentStatus, DocumentType, DocumentUpdate } from "@/lib/database.types";

const DOCUMENT_TYPES: DocumentType[] = ["invoice", "estimate"];

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const result = await requireUser();
  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  const { id } = await params;

  const { data: document, error } = await result.supabase
    .from("documents")
    .select("*, client:clients(*), job:jobs(*), payments(*), items:document_items(*)")
    .eq("id", id)
    .eq("user_id", result.user.id)
    .single();

  if (error || !document) {
    return NextResponse.json({ error: "Document not found." }, { status: 404 });
  }

  return NextResponse.json({ document });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const result = await requireUser();
  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  const { supabase, user } = result;
  const { id } = await params;

  const { data: existing } = await supabase
    .from("documents")
    .select("id, type, is_progress_draw, status, subtotal, job_id, online_session_opened_at, payments(id)")
    .eq("id", id)
    .eq("user_id", user.id)
    .single();

  if (!existing) {
    return NextResponse.json({ error: "Document not found." }, { status: 404 });
  }

  const body = await request.json();

  const draftBlocked = draftBlockedMessage(body?.status, existing);
  if (draftBlocked) return NextResponse.json({ error: draftBlocked }, { status: 400 });

  // 'partial' / 'paid' follow the recorded payments; they can't be set by hand.
  // Checked before the lock below so the answer is the clear 400, not a 403.
  const statusError = validateManualStatus(body?.status);
  if (statusError) {
    return NextResponse.json({ error: statusError }, { status: 400 });
  }

  // Once a document has been sent (status past draft) or has any payment
  // recorded, its actual content (amounts, line items, client, job,
  // dates) is locked - same "permanent once real money/commitment is
  // involved" principle as payouts/commission entries and the progress-
  // billing change-order log. Status transitions (draft -> sent -> paid),
  // the HST-exclusion toggle, and a progress draw's own work-completed
  // notes are lifecycle/descriptive metadata, not content, so they stay
  // editable regardless.
  const isLocked = existing.status !== "draft" || existing.payments.length > 0;
  // Client-facing `notes` locks with the rest of the content; the owner-only note never does.
  const CONTENT_KEYS = [
    "type",
    "issue_date",
    "due_date",
    "client_id",
    "new_client",
    "job_id",
    "job_name",
    "place_of_work",
    "notes",
    "items",
  ];
  if (isLocked && CONTENT_KEYS.some((key) => key in body)) {
    return NextResponse.json(
      {
        error:
          "This document has been sent or has payments recorded, so its content can no longer be edited.",
      },
      { status: 403 },
    );
  }
  const updates: DocumentUpdate = {
    updated_at: new Date().toISOString(),
  };

  // An estimate can be re-typed to "invoice" from this same PATCH (the
  // builder's Estimate/Invoice tabs stay editable while editing an
  // existing document) - that's a second way to turn a document into an
  // invoice besides POST /api/documents and the /convert route, so it
  // needs the same monthly cap check, but only when the type is actually
  // changing into invoice (re-saving an already-invoice document's other
  // fields shouldn't recount against the cap every time).
  if (body.type === "invoice" && existing.type !== "invoice") {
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

  if (body.type && DOCUMENT_TYPES.includes(body.type)) updates.type = body.type;
  if (body.status) {
    updates.status = body.status as DocumentStatus;
  }
  if (body.issue_date) updates.issue_date = body.issue_date;
  if (body.due_date !== undefined) updates.due_date = body.due_date || null;
  // Place of work: undefined = leave as is, blank clears it (it is a per-document override of the
  // job's location, not a live link to it).
  const place = parsePlaceText(body.place_of_work, "Place of work");
  if (!place.ok) return NextResponse.json({ error: place.error }, { status: 400 });
  if (place.value !== undefined) updates.place_of_work = place.value;
  // Notes: undefined = leave as is, blank clears to null. internal_notes stays editable on a locked
  // document - it is the owner's private scratchpad and appears on nothing the client sees.
  const notes = parseNote(body.notes, "Notes to client");
  if (!notes.ok) return NextResponse.json({ error: notes.error }, { status: 400 });
  if (notes.value !== undefined) updates.notes = notes.value;
  const internalNotes = parseNote(body.internal_notes, "Internal notes");
  if (!internalNotes.ok) return NextResponse.json({ error: internalNotes.error }, { status: 400 });
  if (internalNotes.value !== undefined) updates.internal_notes = internalNotes.value;
  if (typeof body.excluded_from_hst === "boolean") {
    updates.excluded_from_hst = body.excluded_from_hst;
  }
  // is_progress_draw/draw_number are deliberately not editable here -
  // flipping whether a document counts as a draw after creation would
  // desync the job-scoped draw_number sequence (see lib/document-
  // number.ts). Only the free-text work-completed fields can change.
  if (existing.is_progress_draw) {
    if (body.draw_description !== undefined) {
      updates.draw_description = body.draw_description?.trim() || null;
    }
    if (body.draw_percent_complete !== undefined) {
      updates.draw_percent_complete =
        body.draw_percent_complete === null ? null : Number(body.draw_percent_complete);
    }
  }

  const sampleMessage = await sampleBlockMessage(supabase, user.id, { clientId: body.client_id, jobId: body.job_id, jobName: body.job_name });
  if (sampleMessage) return NextResponse.json({ error: sampleMessage }, { status: 400 });
  let clientId: string | undefined = body.client_id ?? undefined;
  // A FK alone proves the client exists, not that it is this owner's.
  if (body.client_id) {
    const { data: ownClient } =
      typeof body.client_id === "string"
        ? await supabase
            .from("clients")
            .select("id")
            .eq("id", body.client_id)
            .eq("user_id", user.id)
            .maybeSingle()
        : { data: null };
    if (!ownClient) {
      return NextResponse.json({ error: "Client not found." }, { status: 404 });
    }
  }
  if (!clientId && body.new_client?.name?.trim()) {
    // Same cap as the inline-create path in POST /api/documents - editing
    // a document is a second real way to create a client row via
    // "+ Add new client".
    if (await findClientByName(supabase, user.id, body.new_client.name.trim())) {
      return NextResponse.json(
        { error: duplicateClientMessage(body.new_client.name) },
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
        name: body.new_client.name.trim(),
        email: body.new_client.email?.trim() || null,
        address: body.new_client.address?.trim() || null,
      })
      .select()
      .single();

    if (clientError) {
      return NextResponse.json({ error: clientError.message }, { status: 500 });
    }
    clientId = client.id;
  }
  if (clientId !== undefined) updates.client_id = clientId;

  // Job link is optional and clearable (unlike client) - an explicit
  // `job_id: null` un-links the document, so this checks for the key's
  // presence rather than truthiness.
  let jobId: string | null | undefined;
  if ("job_id" in body) {
    jobId = body.job_id ?? null;
  } else if (body.job_name?.trim()) {
    const name = body.job_name.trim();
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
  if (jobId) {
    // A FK constraint alone only checks that the row exists, not that it
    // belongs to this user - re-verify explicitly whenever an id came
    // straight from the request rather than the find-or-create above
    // (which is already scoped to user_id).
    if ("job_id" in body) {
      const { data: job, error: jobError } = await supabase
        .from("jobs")
        .select("id")
        .eq("id", jobId)
        .eq("user_id", user.id)
        .maybeSingle();
      if (jobError || !job) {
        return NextResponse.json({ error: "Job not found." }, { status: 404 });
      }
    }
  }
  if (jobId !== undefined) updates.job_id = jobId;

  let cleanItems: ParsedLine[] | null = null;
  if (Array.isArray(body.items)) {
    const parsedLines = parseLineInputs(body.items);
    if ("error" in parsedLines) {
      return NextResponse.json({ error: parsedLines.error }, { status: 400 });
    }
    cleanItems = parsedLines.lines;
  }

  if (cleanItems) {
    if (cleanItems.length === 0) {
      return NextResponse.json(
        { error: "At least one line item is required." },
        { status: 400 },
      );
    }
    const subtotal = round2(
      cleanItems.reduce(
        (sum, i) => sum + (Number(i.quantity) || 0) * (Number(i.unit_price) || 0),
        0,
      ),
    );
    const hstAmount = round2(subtotal * ONTARIO_HST_RATE);
    updates.subtotal = subtotal;
    updates.hst_amount = hstAmount;
    updates.total_amount = round2(subtotal + hstAmount);
  }

  // A draft draw can still be re-priced or moved to another job, so the same over-billing rule as
  // POST applies here: the total billed (this draw's NEW subtotal, the job's other draws) can't
  // pass the contract value, which already includes change orders.
  if (existing.is_progress_draw && (cleanItems || jobId !== undefined)) {
    const targetJobId = jobId !== undefined ? jobId : existing.job_id;
    if (targetJobId) {
      const overbilled = await drawOverbillingMessage(supabase, {
        userId: user.id,
        jobId: targetJobId,
        thisSubtotal: updates.subtotal ?? existing.subtotal,
        excludeDocumentId: id,
      });
      if (overbilled) return NextResponse.json({ error: overbilled }, { status: 400 });
    }
  }

  const { data: document, error: updateError } = await supabase
    .from("documents")
    .update(updates)
    .eq("id", id)
    .eq("user_id", user.id)
    .select("*, client:clients(*), job:jobs(*), payments(*)")
    .single();

  if (updateError) {
    return NextResponse.json({ error: updateError.message }, { status: 500 });
  }

  // Marking an invoice Sent by hand counts as the first invoice sent.
  if (body.status === "sent" && document.type === "invoice") {
    await recordActivation(supabase, user.id, "first_invoice_sent_at");
  }

  let items = null;
  if (cleanItems) {
    await supabase.from("document_items").delete().eq("document_id", id);
    const { data: insertedItems, error: itemsError } = await supabase
      .from("document_items")
      .insert(
        cleanItems.map((item, index) => ({
          document_id: id,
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
      return NextResponse.json({ error: itemsError.message }, { status: 500 });
    }
    items = insertedItems;
  } else {
    const { data: existingItems } = await supabase
      .from("document_items")
      .select("*")
      .eq("document_id", id)
      .order("sort_order", { ascending: true });
    items = existingItems ?? [];
  }

  return NextResponse.json({ document: { ...document, items } });
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const result = await requireUser();
  if ("error" in result) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  const { supabase, user } = result;
  const { id } = await params;

  const { data: existing } = await supabase
    .from("documents")
    .select("id, status, payments(id)")
    .eq("id", id)
    .eq("user_id", user.id)
    .single();

  if (!existing) {
    return NextResponse.json({ error: "Document not found." }, { status: 404 });
  }

  // Same lock as PATCH above - a draft with no payments can still be
  // freely deleted; anything sent or with payments recorded is a real
  // financial record and stays permanent.
  if (existing.status !== "draft" || existing.payments.length > 0) {
    return NextResponse.json(
      {
        error:
          "This document has been sent or has payments recorded, so it can no longer be deleted.",
      },
      { status: 403 },
    );
  }

  const { error } = await supabase.from("documents").delete().eq("id", id).eq("user_id", user.id);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ success: true });
}
