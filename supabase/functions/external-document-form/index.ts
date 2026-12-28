import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
// Generic public package form.  The browser sees only a short-lived opaque
// link token; all access, storage and generation operations are re-checked on
// the server.  This function deliberately creates ordinary package sessions
// and delegates rendering to ai-generate-document-package.
// deno-lint-ignore-file no-explicit-any
import { createClient } from "npm:@supabase/supabase-js@2";
import { getCallerUserId } from "../_shared/caller-user.ts";
import { isSubmissionRequestId, legacySubmissionRequestId, submissionFingerprint, submissionReplay } from "../_shared/document-submission-request.ts";
import { recordExternalGeneration } from "../_shared/document-generation-outcome.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, "Content-Type": "application/json" },
});

type Field = {
  id: string; public_id: string; label: string; description: string | null;
  data_type: string; required: boolean; options: Record<string, unknown> | null;
};
type FormField = {
  id: string; field_catalog_id: string; repeat_group_key: string | null;
  sort_order: number; required_override: boolean | null; input_rules: Record<string, unknown> | null;
};
type RepeatGroupSettings = Record<string, {
  label?: string;
  description?: string;
  mns_unp_lookup?: {
    unp_field_id?: string;
    company_name_field_id?: string;
    company_address_field_id?: string;
  };
}>;

function scalar(v: unknown): string {
  return typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
}
function isBlank(v: unknown): boolean {
  return v == null || v === "" || (Array.isArray(v) && v.length === 0);
}
function dateOnly(v: string): string | null {
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}
function todayMinsk(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Minsk", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function normalizeUnp(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  return digits.length === 9 ? digits : null;
}

function safeGroupSettings(raw: unknown): RepeatGroupSettings {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as RepeatGroupSettings
    : {};
}

type OwnerDelivery = { email?: boolean; telegram?: boolean; to_email?: string };
function safeOwnerDelivery(raw: unknown): OwnerDelivery {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const email = typeof value.email === "boolean" ? value.email : undefined;
  const telegram = typeof value.telegram === "boolean" ? value.telegram : undefined;
  const to_email = scalar(value.to_email).toLowerCase();
  return {
    ...(email === undefined ? {} : { email }),
    ...(telegram === undefined ? {} : { telegram }),
    ...(to_email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to_email) ? { to_email: to_email.slice(0, 320) } : {}),
  };
}

/**
 * External links store the legacy legal-details ID because the document token
 * resolver uses that canonical compatibility relation. The cabinet, however,
 * now owns requisites in legal_entities_requisites. Resolve a v2 record here
 * and create a single linked compatibility row only when it has no legacy
 * counterpart yet. This keeps the owner-facing selection on the editable v2
 * record while preserving existing document placeholders.
 */
async function resolveOwnerLegalEntity(
  admin: any,
  profileId: string,
  rawId: string,
  source: string,
): Promise<string | null> {
  const { data: legacy } = await admin.from("client_legal_details")
    .select("id").eq("id", rawId).eq("profile_id", profileId).maybeSingle();
  if (legacy?.id) return legacy.id;
  if (source !== "requisites_v2") return null;

  const { data: v2 } = await admin.from("legal_entities_requisites")
    .select("id, owner_profile_id, scope, subject_type, data, source_legacy_id, is_default")
    .eq("id", rawId).eq("owner_profile_id", profileId).eq("scope", "user_requisites")
    .maybeSingle();
  if (!v2 || !["legal_entity", "entrepreneur"].includes(v2.subject_type)) return null;

  if (v2.source_legacy_id) {
    const { data: linked } = await admin.from("client_legal_details")
      .select("id").eq("id", v2.source_legacy_id).eq("profile_id", profileId).maybeSingle();
    if (linked?.id) return linked.id;
  }

  const data = v2.data && typeof v2.data === "object" && !Array.isArray(v2.data)
    ? v2.data as Record<string, unknown>
    : {};
  const isLegal = v2.subject_type === "legal_entity";
  const { data: created, error } = await admin.from("client_legal_details").insert({
    profile_id: profileId,
    client_type: v2.subject_type,
    purpose: "document",
    status: "active",
    is_default: Boolean(v2.is_default),
    ...(isLegal ? {
      leg_org_form: scalar(data.org_form),
      leg_name: scalar(data.name),
      grp_short_name: scalar(data.short_name) || scalar(data.grp_short_name),
      leg_unp: scalar(data.unp),
      leg_address: scalar(data.address),
      leg_address_structured: data.address_structured ?? null,
      leg_director_position: scalar(data.director_position),
      leg_director_name: scalar(data.director_full_name),
      leg_acts_on_basis: scalar(data.acts_on_basis),
    } : {
      ent_name: scalar(data.name),
      ent_unp: scalar(data.unp),
      ent_address: scalar(data.address),
      ent_address_structured: data.address_structured ?? null,
      ent_acts_on_basis: scalar(data.acts_on_basis),
    }),
    bank_account: scalar(data.bank_account),
    bank_name: scalar(data.bank_name),
    bank_code: scalar(data.bank_code),
    phone: scalar(data.phone),
    email: scalar(data.email),
  }).select("id").single();
  if (error || !created?.id) throw error || new Error("legacy_legal_entity_create_failed");

  // The only existing relation was checked above. If it was stale, repair it
  // so the next link reuses this compatibility record rather than creating
  // another duplicate row.
  await admin.from("legal_entities_requisites")
    .update({ source_legacy_id: created.id })
    .eq("id", v2.id).eq("owner_profile_id", profileId);
  return created.id;
}

function isVisible(binding: FormField, values: Record<string, unknown>): boolean {
  const raw = binding.input_rules?.visible_when;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return true;
  const rule = raw as { field_id?: unknown; equals?: unknown };
  const fieldId = scalar(rule.field_id);
  if (!fieldId || rule.equals == null) return true;
  const allowed = (Array.isArray(rule.equals) ? rule.equals : [rule.equals]).map(scalar);
  return allowed.includes(scalar(values[fieldId]));
}

async function lookupMnsByUnp(url: string, service: string, unp: string) {
  const response = await fetch(`${url}/functions/v1/grp-lookup`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: service,
      Authorization: `Bearer ${service}`,
      "x-internal-call": "external-document-form",
    },
    body: JSON.stringify({ unp }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    return { error: result?.error || "mns_lookup_unavailable", status: response.status };
  }
  return result;
}
function valueColumns(field: Field, raw: unknown): Record<string, unknown> {
  const base = { value_text: null, value_number: null, value_date: null, value_datetime: null, value_time: null, value_boolean: null, value_json: null };
  if (isBlank(raw)) return base;
  switch (field.data_type) {
    case "number": case "year": {
      const n = Number(raw); if (!Number.isFinite(n)) throw new Error(`invalid_number:${field.public_id}`); return { ...base, value_number: n };
    }
    case "date": {
      const d = dateOnly(scalar(raw)); if (!d) throw new Error(`invalid_date:${field.public_id}`); return { ...base, value_date: d };
    }
    case "datetime": return { ...base, value_datetime: scalar(raw) };
    case "time": return { ...base, value_time: scalar(raw) };
    case "checkbox": return { ...base, value_boolean: raw === true || raw === "true" };
    case "multiselect": return { ...base, value_json: Array.isArray(raw) ? raw.map(String) : [] };
    default: return { ...base, value_text: scalar(raw) };
  }
}

async function loadLink(admin: any, token: string) {
  const { data: link } = await admin.from("document_package_external_links")
    .select("id, public_token, external_form_id, owner_profile_id, selected_legal_entity_id, is_active, revoked_at, metadata")
    .eq("public_token", token).maybeSingle();
  if (!link || !link.is_active || link.revoked_at) return { error: "link_not_found" };
  const { data: form } = await admin.from("document_package_external_forms")
    .select("id, package_template_item_id, title, description, is_active, allow_attachments, delivery, repeat_group_settings")
    .eq("id", link.external_form_id).maybeSingle();
  if (!form?.is_active) return { error: "form_not_active" };
  const { data: item } = await admin.from("document_package_template_items")
    .select("id, package_template_id, template_id").eq("id", form.package_template_item_id).maybeSingle();
  if (!item) return { error: "template_item_not_found" };
  const { data: allowed } = await admin.rpc("profile_can_use_document_package", {
    p_profile_id: link.owner_profile_id, p_package_template_id: item.package_template_id,
  });
  if (allowed !== true) return { error: "owner_access_expired" };
  return { link, form, item };
}

async function loadFormFields(admin: any, formId: string): Promise<Array<FormField & { field: Field }>> {
  const { data: bindings, error } = await admin.from("document_package_external_form_fields")
    .select("id, field_catalog_id, repeat_group_key, sort_order, required_override, input_rules")
    .eq("external_form_id", formId).order("sort_order");
  if (error) throw error;
  const ids = (bindings ?? []).map((x: any) => x.field_catalog_id);
  if (ids.length === 0) return [];
  const { data: fields, error: fErr } = await admin.from("document_package_field_catalog")
    .select("id, public_id, label, description, data_type, required, options")
    .in("id", ids).eq("is_active", true);
  if (fErr) throw fErr;
  const byId = new Map((fields ?? []).map((f: any) => [f.id, f]));
  return (bindings ?? []).map((b: any) => ({ ...b, field: byId.get(b.field_catalog_id) })).filter((x: any) => !!x.field);
}

Deno.serve(async (req) => {
if (req.method === "OPTIONS") return new Response(null, { headers: cors });
return withAdminMfaGate(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const admin = createClient(url, service, { auth: { persistSession: false } });
  let claimedSubmissionId: string | null = null;
  let generationStarted = false;
  const failPreparation = async (errorCode: string) => {
    const { data, error } = await admin.from('document_package_external_submissions')
      .update({ status: 'failed', error_code: errorCode,
        metadata: { stage: 'preparation', safe_to_retry: true } })
      .eq('id', claimedSubmissionId).select('id').single();
    return json({ error: error || !data ? 'submission_save_failed' : errorCode,
      submission_id: claimedSubmissionId }, 503);
  };
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "read");

    if (action === "owner_forms" || action === "owner_history") {
      const userId = await getCallerUserId(req, "external-document-form");
      if (!userId) return json({ error: "unauthorized" }, 401);
      const packageTemplateId = scalar(body.package_template_id);
      if (!packageTemplateId) return json({ error: "package_template_required" }, 400);
      const { data: profile } = await admin.from("profiles").select("id").eq("user_id", userId).maybeSingle();
      if (!profile) return json({ error: "profile_not_found" }, 404);
      const { data: allowed } = await admin.rpc("profile_can_use_document_package", {
        p_profile_id: profile.id,
        p_package_template_id: packageTemplateId,
      });
      if (allowed !== true) return json({ error: "forbidden" }, 403);

      const { data: items, error: itemsError } = await admin.from("document_package_template_items")
        .select("id").eq("package_template_id", packageTemplateId);
      if (itemsError) throw itemsError;
      const itemIds = (items ?? []).map((item: any) => item.id);
      if (action === "owner_forms") {
        if (!itemIds.length) return json({ forms: [] });
        const { data: forms, error: formsError } = await admin.from("document_package_external_forms")
          .select("id, title, description, delivery")
          .in("package_template_item_id", itemIds)
          .eq("is_active", true)
          .order("created_at");
        if (formsError) throw formsError;
        return json({ forms: forms ?? [] });
      }

      if (!itemIds.length) return json({ submissions: [] });
      const { data: packageForms, error: packageFormsError } = await admin.from("document_package_external_forms")
        .select("id")
        .in("package_template_item_id", itemIds);
      if (packageFormsError) throw packageFormsError;
      const formIds = (packageForms ?? []).map((form: any) => form.id);
      if (!formIds.length) return json({ submissions: [] });
      const { data: submissions, error: submissionsError } = await admin.from("document_package_external_submissions")
        .select("id, status, submitted_at, generated_at, generated_document_ids, error_code")
        .eq("owner_profile_id", profile.id)
        .in("external_form_id", formIds)
        .order("submitted_at", { ascending: false })
        .limit(50);
      if (submissionsError) throw submissionsError;
      const documentIds = [...new Set((submissions ?? []).flatMap((submission: any) => Array.isArray(submission.generated_document_ids) ? submission.generated_document_ids : []))];
      const documentsById = new Map<string, any>();
      if (documentIds.length) {
        const { data: documents, error: documentsError } = await admin.from("ai_generated_documents")
          .select("id, title, file_name, storage_bucket, file_path")
          .eq("profile_id", profile.id)
          .in("id", documentIds);
        if (documentsError) throw documentsError;
        for (const document of documents ?? []) {
          let signedUrl: string | null = null;
          if (document.file_path) {
            const { data: signed } = await admin.storage
              .from(document.storage_bucket || "documents")
              .createSignedUrl(document.file_path, 3600);
            signedUrl = signed?.signedUrl ?? null;
          }
          documentsById.set(document.id, { id: document.id, title: document.title, file_name: document.file_name, url: signedUrl });
        }
      }
      return json({ submissions: (submissions ?? []).map((submission: any) => ({
        ...submission,
        documents: (submission.generated_document_ids ?? []).map((id: string) => documentsById.get(id)).filter(Boolean),
      })) });
    }

    if (action === "create_link") {
      const userId = await getCallerUserId(req, "external-document-form");
      if (!userId) return json({ error: "unauthorized" }, 401);
      const formId = scalar(body.form_id); const legalEntityId = scalar(body.legal_entity_id);
      if (!formId || !legalEntityId) return json({ error: "form_and_legal_entity_required" }, 400);
      const { data: profile } = await admin.from("profiles").select("id").eq("user_id", userId).maybeSingle();
      const { data: form } = await admin.from("document_package_external_forms").select("id, package_template_item_id, is_active").eq("id", formId).maybeSingle();
      if (!profile || !form?.is_active) return json({ error: "form_not_found" }, 404);
      const { data: item } = await admin.from("document_package_template_items").select("package_template_id").eq("id", form.package_template_item_id).maybeSingle();
      const resolvedLegalId = await resolveOwnerLegalEntity(
        admin,
        profile.id,
        legalEntityId,
        scalar(body.legal_entity_source),
      );
      const { data: allowed } = await admin.rpc("profile_can_use_document_package", { p_profile_id: profile.id, p_package_template_id: item?.package_template_id });
      if (!item || !resolvedLegalId || allowed !== true) return json({ error: "forbidden" }, 403);
      const delivery = safeOwnerDelivery(body.delivery);
      const { data: link, error } = await admin.from("document_package_external_links").insert({
        external_form_id: formId, owner_profile_id: profile.id, selected_legal_entity_id: resolvedLegalId,
        metadata: Object.keys(delivery).length ? { delivery } : {},
      }).select("public_token").single();
      if (error) throw error;
      return json({ token: link.public_token });
    }

    const token = scalar(body?.token);
    if (!token) return json({ error: "token_required" }, 400);
    const ctx: any = await loadLink(admin, token);
    if (ctx.error) return json({ error: ctx.error }, ctx.error === "owner_access_expired" ? 403 : 404);
    const readAttempt = async (requestId: string) => {
      const { data, error } = await admin.from("document_package_external_submissions")
        .select("id, status, error_code, generated_document_ids, metadata, request_fingerprint")
        .eq("external_link_id", ctx.link.id).eq("request_id", requestId).maybeSingle();
      if (error) throw new Error("submission_status_unavailable");
      return data;
    };
    if (action === "submission_status") {
      if (!isSubmissionRequestId(body.request_id)) return json({ error: "submission_request_id_required" }, 400);
      const existing = await readAttempt(body.request_id);
      if (!existing) return json({ found: false });
      const replay = submissionReplay(existing);
      return json(replay.body, replay.status);
    }
    const fields = await loadFormFields(admin, ctx.form.id);

    const groupSettings = safeGroupSettings(ctx.form.repeat_group_settings);

    if (action === "lookup_unp") {
      const unp = normalizeUnp(scalar(body?.unp));
      if (!unp) return json({ error: "invalid_unp" }, 400);
      const result = await lookupMnsByUnp(url, service, unp);
      if (result?.error) return json(result, Number(result.status) || 502);
      return json(result);
    }

    if (action === "read") {
      const groups: Record<string, { label: string; description: string | null; mns_unp_lookup: RepeatGroupSettings[string]["mns_unp_lookup"] | null; fields: unknown[] }> = {};
      const regular: unknown[] = [];
      for (const binding of fields) {
        const out = {
          id: binding.field.id, public_id: binding.field.public_id, label: binding.field.label,
          description: binding.field.description, data_type: binding.field.data_type, options: binding.field.options ?? {},
          required: binding.required_override ?? binding.field.required, input_rules: binding.input_rules ?? {},
        };
        if (binding.repeat_group_key) {
          const key = binding.repeat_group_key;
          const settings = groupSettings[key] ?? {};
          (groups[key] ??= {
            label: scalar(settings.label) || "Повторяемые строки",
            description: scalar(settings.description) || null,
            mns_unp_lookup: settings.mns_unp_lookup ?? null,
            fields: [],
          }).fields.push(out);
        } else regular.push(out);
      }
      return json({ title: ctx.form.title, description: ctx.form.description, allow_attachments: ctx.form.allow_attachments,
        regular_fields: regular, repeat_groups: groups, today: todayMinsk() });
    }

    if (action === "issue_upload") {
      if (!ctx.form.allow_attachments) return json({ error: "attachments_disabled" }, 400);
      const fileName = scalar(body.file_name).slice(0, 180);
      const mime = scalar(body.mime_type);
      const size = Number(body.byte_size);
      const allowedMimes = new Set(["application/pdf", "image/jpeg", "image/png", "image/heic", "image/webp"]);
      if (!fileName || !allowedMimes.has(mime) || !Number.isFinite(size) || size <= 0 || size > 20 * 1024 * 1024) return json({ error: "invalid_attachment" }, 400);
      // Storage object keys remain ASCII-only.  The original file name is stored
      // as metadata with the submission, so Cyrillic and other user-visible
      // names never become a fragile storage path.
      const extensionByMime: Record<string, string> = {
        "application/pdf": ".pdf", "image/jpeg": ".jpg", "image/png": ".png",
        "image/heic": ".heic", "image/webp": ".webp",
      };
      const path = `links/${ctx.link.id}/${crypto.randomUUID()}${extensionByMime[mime]}`;
      const { data, error } = await admin.storage.from("document-external-attachments").createSignedUploadUrl(path);
      if (error) throw error;
      return json({ path, token: data.token, signed_url: data.signedUrl });
    }

    if (action !== "submit") return json({ error: "unknown_action" }, 400);
    if (body.request_id != null && !isSubmissionRequestId(body.request_id)) return json({ error: "submission_request_id_required" }, 400);
    const scalarValues = body.fields && typeof body.fields === "object" ? body.fields as Record<string, unknown> : {};
    const rowValues = body.repeat_groups && typeof body.repeat_groups === "object" ? body.repeat_groups as Record<string, unknown> : {};
    const attachments = Array.isArray(body.attachments) ? body.attachments : [];
    const ordinary = fields.filter((f) => !f.repeat_group_key);
    const groups = new Map<string, typeof fields>();
    for (const f of fields.filter((x) => x.repeat_group_key)) {
      const k = f.repeat_group_key!; groups.set(k, [...(groups.get(k) ?? []), f]);
    }
    for (const binding of ordinary) {
      const value = scalarValues[binding.field.id];
      if (!isVisible(binding, scalarValues)) continue;
      const required = binding.required_override ?? binding.field.required;
      if (required && isBlank(value)) return json({ error: "required_field_missing", field_id: binding.field.id }, 400);
      if (binding.field.data_type === "date" && binding.input_rules?.no_future && scalar(value) > todayMinsk()) return json({ error: "future_date", field_id: binding.field.id }, 400);
      valueColumns(binding.field, value);
    }
    for (const [group, bindings] of groups) {
      const rows = Array.isArray(rowValues[group]) ? rowValues[group] : [];
      if (rows.length === 0) return json({ error: "repeat_group_empty", repeat_group_key: group }, 400);
      for (const row of rows) {
        const obj = row && typeof row === "object" ? row as Record<string, unknown> : {};
        for (const binding of bindings) {
          const value = obj[binding.field.id]; const required = binding.required_override ?? binding.field.required;
          if (!isVisible(binding, obj)) continue;
          if (required && isBlank(value)) return json({ error: "required_field_missing", field_id: binding.field.id, repeat_group_key: group }, 400);
          if (binding.field.data_type === "date" && binding.input_rules?.no_future && scalar(value) > todayMinsk()) return json({ error: "future_date", field_id: binding.field.id }, 400);
          valueColumns(binding.field, value);
        }
      }
    }
    if (attachments.length > 20) return json({ error: "too_many_attachments" }, 400);

    // Validate attachment ownership before claiming an attempt or writing any rows.
    if (attachments.some((a: any) => !scalar(a.path).startsWith(`links/${ctx.link.id}/`))) {
      return json({ error: "attachment_path_forbidden" }, 400);
    }
    const fingerprint = await submissionFingerprint({ fields: scalarValues, repeat_groups: rowValues, attachments });
    const requestId = body.request_id ?? await legacySubmissionRequestId(scalarValues, rowValues, attachments);
    const { data: submission, error: subErr } = await admin.from("document_package_external_submissions").insert({
      external_link_id: ctx.link.id, external_form_id: ctx.form.id, owner_profile_id: ctx.link.owner_profile_id, status: "generating",
      request_id: requestId, request_fingerprint: fingerprint,
    }).select("id").single();
    if (subErr?.code === '23505') {
      const existing = await readAttempt(requestId);
      if (!existing) return json({ error: "submission_status_unavailable" }, 503);
      if (existing.request_fingerprint !== fingerprint) return json({ error: "submission_request_conflict" }, 409);
      const replay = submissionReplay(existing);
      return json(replay.body, replay.status);
    }
    if (subErr || !submission) return json({ error: "submission_save_failed" }, 503);
    claimedSubmissionId = submission.id;
    const { data: owner } = await admin.from("profiles").select("user_id").eq("id", ctx.link.owner_profile_id).single();
    if (!owner?.user_id) return await failPreparation("profile_not_found");
    const { data: session, error: sessionErr } = await admin.from("document_package_sessions").insert({
      profile_id: ctx.link.owner_profile_id, user_id: owner?.user_id ?? null, package_template_id: ctx.item.package_template_id,
      selected_legal_entity_id: ctx.link.selected_legal_entity_id, external_submission_id: submission.id, status: "ready",
      metadata: { external_submission_id: submission.id, external_form_id: ctx.form.id, external_link_id: ctx.link.id },
    }).select("id").single();
    if (sessionErr || !session?.id) return await failPreparation("submission_preparation_failed");
    const { data: linkedSubmission, error: linkError } = await admin.from("document_package_external_submissions")
      .update({ package_session_id: session.id }).eq("id", submission.id).select('id').single();
    if (linkError || !linkedSubmission) return await failPreparation("submission_preparation_failed");
    const values = ordinary.map((binding) => ({ session_id: session.id, package_template_item_id: ctx.item.id, field_catalog_id: binding.field.id, ...valueColumns(binding.field, scalarValues[binding.field.id]) }));
    if (values.length) { const { error } = await admin.from("document_package_session_field_values").insert(values); if (error) throw error; }
    const rowsToInsert: any[] = [];
    for (const [group, bindings] of groups) {
      const rows = rowValues[group] as Record<string, unknown>[];
      rows.forEach((row, row_index) => rowsToInsert.push({ submission_id: submission.id, repeat_group_key: group, row_index,
        values: Object.fromEntries(bindings.map((b) => [b.field.public_id, row[b.field.id] ?? null])) }));
    }
    if (rowsToInsert.length) { const { error } = await admin.from("document_package_external_submission_rows").insert(rowsToInsert); if (error) throw error; }

    // --- Session-scoped person/role auto-binding for external forms. --------
    // Package roles opt in by writing
    //   role.metadata.external_form_person_binding = {
    //     full_name_public_id, position_public_id?, department_custom_key?
    //   }
    // to their document_package_role_catalog row. No hardcoded UUIDs / package
    // IDs / field IDs live in this function. Idempotent per session: fresh
    // sessions get one active assignment; existing admin-assigned rows for the
    // same (session,item,role) are left untouched.
    try {
      const { data: pkgRoles, error: rolesError } = await admin.from("document_package_role_catalog")
        .select("id, role_key, metadata")
        .eq("package_template_id", ctx.item.package_template_id)
        .eq("is_active", true);
      if (rolesError || !pkgRoles) throw new Error("role_binding_failed");
      const bindingByPublicId = new Map<string, typeof ordinary[number]>();
      for (const b of ordinary) bindingByPublicId.set(b.field.public_id, b);
      for (const role of pkgRoles ?? []) {
        const meta = role.metadata && typeof role.metadata === "object" && !Array.isArray(role.metadata)
          ? role.metadata as Record<string, any> : {};
        const bind = meta.external_form_person_binding;
        if (!bind || typeof bind !== "object") continue;
        const fullNameBinding = bindingByPublicId.get(scalar(bind.full_name_public_id));
        if (!fullNameBinding) continue;
        const fullName = scalar(scalarValues[fullNameBinding.field.id]);
        if (!fullName) continue;
        const positionBinding = bind.position_public_id
          ? bindingByPublicId.get(scalar(bind.position_public_id)) : null;
        const position = positionBinding ? scalar(scalarValues[positionBinding.field.id]) : "";
        const departmentKey = scalar(bind.department_custom_key);
        const departmentBinding = bind.department_public_id
          ? bindingByPublicId.get(scalar(bind.department_public_id)) : null;
        const department = departmentBinding ? scalar(scalarValues[departmentBinding.field.id]) : "";
        // Idempotency: skip if this session/item/role already has an active row.
        const { data: existing, error: existingError } = await admin
          .from("document_package_item_role_assignments")
          .select("id")
          .eq("package_session_id", session.id)
          .eq("package_template_item_id", ctx.item.id)
          .eq("role_catalog_id", role.id)
          .eq("is_active", true)
          .maybeSingle();
        if (existingError) throw new Error("role_binding_failed");
        if (existing?.id) continue;
        const { data: person, error: pErr } = await admin.from("legal_details_persons").insert({
          profile_id: ctx.link.owner_profile_id,
          full_name: fullName,
          is_active: false,
          notes: `external_submission:${submission.id}`,
        }).select("id").single();
        if (pErr || !person?.id) throw new Error("role_binding_failed");
        const assignmentMeta: Record<string, unknown> = {};
        if (position) assignmentMeta.position = position;
        if (department && departmentKey) assignmentMeta.custom = { [departmentKey]: department };
        const { data: savedAssignment, error: assignmentError } = await admin.from("document_package_item_role_assignments").insert({
          package_session_id: session.id,
          package_template_item_id: ctx.item.id,
          role_catalog_id: role.id,
          person_id: person.id,
          metadata: assignmentMeta,
          sort_order: 10,
          is_active: true,
        }).select("id").single();
        if (assignmentError || !savedAssignment) throw new Error("role_binding_failed");
      }
    } catch (bindErr) {
      console.error("[external-document-form] role auto-bind failed");
      return await failPreparation("role_binding_failed");
    }
    // -----------------------------------------------------------------------
    if (attachments.length) {
      const paths = attachments.map((a: any) => scalar(a.path)).filter((p: string) => p.startsWith(`links/${ctx.link.id}/`));
      if (paths.length !== attachments.length) return json({ error: "attachment_path_forbidden" }, 400);
      const meta = attachments.map((a: any) => ({ submission_id: submission.id, storage_path: scalar(a.path), file_name: scalar(a.file_name).slice(0, 180), mime_type: scalar(a.mime_type) || null, byte_size: Number(a.byte_size) || null }));
      const { error } = await admin.from("document_package_external_submission_attachments").insert(meta); if (error) throw error;
    }
    generationStarted = true;
    const outcome = await recordExternalGeneration(() => fetch(`${url}/functions/v1/ai-generate-document-package`, {
      method: "POST", headers: { "Content-Type": "application/json", apikey: service, Authorization: `Bearer ${service}`, "x-internal-call": "external-document-form" },
      body: JSON.stringify({ package_session_id: session.id, package_template_item_id: ctx.item.id, run_mode: "external_submit" }),
    }), async (patch) => {
      const { data: saved, error: saveError } = await admin.from("document_package_external_submissions")
        .update(patch).eq("id", submission.id).select("id").single();
      return !saveError && saved?.id === submission.id;
    });
    const docs = outcome.documentIds;
    if (!outcome.canDeliver) return json({
      error: "generation_failed", error_code: outcome.errorCode, stage: "generation",
      generation_status: outcome.generationStatus, submission_id: submission.id,
    }, outcome.httpStatus === 503 ? 503 : 502);

    // Генерация закончена — доставку делает существующий канонический sender.
    // В него передаётся только ID созданного документа, а не storage-пути.
    const delivery = (ctx.form.delivery ?? {}) as Record<string, boolean>;
    const ownerDelivery = safeOwnerDelivery((ctx.link.metadata as Record<string, unknown> | null)?.delivery);
    const wantsEmail = ownerDelivery.email ?? (delivery.email !== false);
    const wantsTelegram = ownerDelivery.telegram ?? (delivery.telegram !== false);
    if (delivery.pdf === false && delivery.docx === false) {
      await admin.from("document_package_external_submissions").update({
        status: "failed", error_code: "delivery_format_not_selected",
      }).eq("id", submission.id);
      return json({ error: "delivery_format_not_selected", submission_id: submission.id }, 422);
    }
    const deliverySkipped = !wantsEmail && !wantsTelegram;
    const sendResults: unknown[] = [];
    for (const documentId of deliverySkipped ? [] : docs) {
      const sent = await fetch(`${url}/functions/v1/canonical-document-send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: service,
          Authorization: `Bearer ${service}`,
          "x-internal-call": "external-document-form",
        },
        body: JSON.stringify({
          document_id: documentId,
          send_email: wantsEmail,
          send_telegram: wantsTelegram,
          send_pdf: delivery.pdf !== false,
          send_docx: delivery.docx !== false,
          to_email: ownerDelivery.to_email,
          external_submission_id: submission.id,
        }),
      });
      sendResults.push(await sent.json().catch(() => ({ error: `delivery_http_${sent.status}` })));
    }
    const deliveryComplete = !deliverySkipped && sendResults.every((result: any) => result?.success === true);
    const { data: deliveryCheckpoint, error: deliverySaveError } = await admin.from("document_package_external_submissions")
      .update({
        ...(!deliveryComplete && !deliverySkipped ? { status: "delivery_partial", error_code: "one_or_more_delivery_channels_failed" } : {}),
        metadata: { generation_status: outcome.generationStatus, generation_error_code: outcome.errorCode,
          stage: "delivery", delivery_complete: deliveryComplete, delivery_skipped: deliverySkipped },
      }).eq("id", submission.id).select('id').single();
    if (deliverySaveError || !deliveryCheckpoint) return json({ error: "submission_save_failed", submission_id: submission.id }, 503);
    return json({ success: true, submission_id: submission.id, document_ids: docs, delivery: sendResults,
      generation_status: outcome.generationStatus, error_code: outcome.errorCode,
      delivery_complete: deliveryComplete, delivery_skipped: deliverySkipped });
  } catch (e) {
    console.error("[external-document-form]", e);
    if (claimedSubmissionId && !generationStarted) {
      try { return await failPreparation('submission_preparation_failed'); }
      catch { return json({ error: 'submission_save_failed', submission_id: claimedSubmissionId }, 503); }
    }
    return json({ error: "internal_error" }, 500);
  }
})(req);
});
