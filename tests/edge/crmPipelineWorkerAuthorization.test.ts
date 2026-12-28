import { withFixtureAdminMfaGate } from './admin-mfa-fixture';
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { requestHasServiceRoleKey } from "../../supabase/functions/_shared/service-request-auth";

const service = "sb_secret_synthetic_crm_test_only";
const worker = "synthetic-dedicated-worker-only";
const env: Record<string, string | undefined> = {
  SUPABASE_URL: "https://synthetic.invalid",
  SUPABASE_SERVICE_ROLE_KEY: service,
  CRM_AUTOMATION_WORKER_SECRET: worker,
};

// Execute the actual entrypoint and shared exact-key checker, with no jobs,
// network, production credentials or business side effects.
function fixture(values = env) {
  let serve!: (req: Request) => Promise<Response>;
  const rpc = vi.fn(async (_name: string, _args?: unknown) => ({ data: [], error: null }));
  const from = vi.fn(() => { throw Error("unexpected table access"); });
  const invoke = vi.fn(() => { throw Error("unexpected function invocation"); });
  const createClient = vi.fn(() => ({ rpc, from, functions: { invoke } }));
  const fetcher = vi.fn(() => { throw Error("unexpected network"); });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  const javascript = ts.transpileModule(readFileSync(
    "supabase/functions/crm-pipeline-automation-worker/index.ts", "utf8",
  ), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  runInNewContext(javascript, {
    exports: {}, Response, Request, Headers, URL, Date, TextEncoder,
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    console: logger, fetch: fetcher,
    Deno: { env: { get: (name: string) => values[name] }, serve: (fn: typeof serve) => { serve = fn; } },
    require(path: string) {
 if(path.endsWith('/admin-mfa-gate.ts')) return { withAdminMfaGate: withFixtureAdminMfaGate };

      if (path.includes("@supabase/supabase-js")) return { createClient };
      if (path.endsWith("/cors.ts")) return { corsHeaders: {}, handleCorsPreflightRequest: () => new Response(null) };
      if (path.endsWith("/document-render.ts")) return { resolveCanonicalPayload: vi.fn(() => { throw Error("unexpected render"); }) };
      if (path.endsWith("/service-request-auth.ts")) return { requestHasServiceRoleKey };
      throw Error(`unexpected import ${path}`);
    },
  });
  const call = (headers: Record<string, string> = {}, method = "POST") => serve(new Request(
    "https://synthetic.invalid", { method, headers, ...(method === "POST" ? { body: "{}" } : {}) },
  ));
  return { call, rpc, from, invoke, createClient, fetcher, logger };
}

function noWork(h: ReturnType<typeof fixture>) {
  expect(h.createClient).not.toHaveBeenCalled();
  expect(h.rpc).not.toHaveBeenCalled();
  expect(h.from).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.fetcher).not.toHaveBeenCalled();
}

describe("CRM pipeline worker authenticates API-key cron before any work", () => {
  it("disables only the worker JWT gate while retaining in-handler authentication", () => {
    const config = readFileSync("supabase/config.toml", "utf8");
    expect(config.match(/\[functions\.crm-pipeline-automation-worker\]\s*verify_jwt\s*=\s*false/g)).toHaveLength(1);
  });
  it.each([
    {}, { Authorization: "Bearer " }, { Authorization: "Bearer incorrect" },
    { Authorization: `Bearer ${service}suffix` }, { apikey: service.slice(0, -1) },
    { apikey: "incorrect" }, { "x-worker-secret": "incorrect" },
    { apikey: "sb_publishable_synthetic", Authorization: "Bearer synthetic-user-jwt" },
    { Authorization: 'Bearer eyJhbGciOiJub25lIn0.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.' },
  ])("rejects absent, wrong, user or forged service credentials before RPC", async headers => {
    const h = fixture();
    expect((await h.call(headers)).status).toBe(403);
    noWork(h);
  });
  it.each([
    { Authorization: `Bearer ${service}` }, // unchanged job507 request shape
    { apikey: service },
    { "x-worker-secret": worker }, // existing dedicated caller remains valid
    { "x-worker-secret": "wrong", apikey: service },
    { "x-worker-secret": worker, Authorization: "Bearer wrong" },
  ])("accepts only an exact configured service or worker key", async headers => {
    const h = fixture();
    const response = await h.call(headers);
    expect(response.status).toBe(200);
    expect((await response.json()).claimed).toBe(0);
    expect(h.createClient).toHaveBeenCalledTimes(1);
    expect(h.rpc.mock.calls.map(call => call[0])).toEqual([
      "crm_pipeline_automation_enqueue_due_schedules_v10",
      "crm_pipeline_automation_enqueue_due_weekdays_v12",
      "crm_pipeline_automation_enqueue_due_month_days_v13",
      "crm_pipeline_automation_claim_jobs",
    ]);
    expect(h.from).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.fetcher).not.toHaveBeenCalled();
    const logs = JSON.stringify(h.logger.info.mock.calls);
    expect(logs).not.toContain(service); expect(logs).not.toContain(worker);
  });
  it("fails closed with both configured keys missing, even for matching-looking supplied keys", async () => {
    for (const missing of [undefined, ""]) {
      const h = fixture({ ...env, SUPABASE_SERVICE_ROLE_KEY: missing, CRM_AUTOMATION_WORKER_SECRET: missing });
      expect((await h.call({ Authorization: `Bearer ${service}`, apikey: service, "x-worker-secret": worker })).status).toBe(403);
      noWork(h);
    }
  });
  it("allows the service cron with no dedicated secret, and the dedicated caller with a mismatching service key", async () => {
    const h = fixture({ ...env, CRM_AUTOMATION_WORKER_SECRET: undefined });
    expect((await h.call({ Authorization: `Bearer ${service}` })).status).toBe(200);
    const dedicated = fixture({ ...env, SUPABASE_SERVICE_ROLE_KEY: "different-synthetic-service" });
    expect((await dedicated.call({ "x-worker-secret": worker })).status).toBe(200);
  });
  it("OPTIONS returns without authentication, client creation or queue access", async () => {
    const h = fixture({});
    expect((await h.call({}, "OPTIONS")).status).toBe(200);
    noWork(h);
  });
});
