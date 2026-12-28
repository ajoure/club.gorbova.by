import { withFixtureAdminMfaGate } from './admin-mfa-fixture';
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { authorizeSystemHealth } from "../../supabase/functions/system-health-full-check/authorization";

const env = { SUPABASE_URL: "https://synthetic.invalid", SUPABASE_SERVICE_ROLE_KEY: "synthetic-service",
  CRON_SECRET: "synthetic-cron", TELEGRAM_MEDIA_WORKER_TOKEN: "synthetic-worker" };
function handler(name: string, values: Record<string, string | undefined> = env) {
  let serve!: (req: Request) => Promise<Response>;
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"ok":true,"processed":0}'));
  const rpc = vi.fn(async (_name: string, _args?: unknown) => ({ data: [], error: null }));
  const from = vi.fn(() => { throw new Error("unexpected table access"); });
  const javascript = ts.transpileModule(readFileSync(`supabase/functions/${name}/index.ts`, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  runInNewContext(javascript, { exports: {}, Response, Request, Headers, URL, Date, AbortController, setTimeout, clearTimeout,
    console: { log() {}, error() {}, warn() {} }, fetch: fetcher,
    Deno: { env: { get: (key: string) => values[key] }, serve: (fn: typeof serve) => { serve = fn; } },
    require(path: string) {
 if(path.endsWith('/admin-mfa-gate.ts')) return { withAdminMfaGate: withFixtureAdminMfaGate };

      if (path.includes("@supabase/functions-js")) return {};
      if (path.includes("@supabase/supabase-js")) return { createClient: () => ({ rpc, from }) };
      if (path.endsWith("cb21-release.ts")) return { CB21_RELEASE_DIGEST: "synthetic-release" };
      throw new Error(`unexpected import ${path}`);
    },
  });
  const call = (headers: Record<string, string> = {}, method = "POST") => serve(new Request("https://synthetic.invalid/", {
    method, headers, ...(method === "POST" ? { body: "{}" } : {}),
  }));
  return { call, fetcher, rpc, from };
}

describe("JWT gateway exception retains independent fail-closed authentication", () => {
  it.each(["telegram-media-worker-cron", "telegram-media-worker", "system-health-full-check"])("configures only the authenticated handler %s", name => {
    const config = readFileSync("supabase/config.toml", "utf8");
    expect(config.match(new RegExp(`\\[functions\\.${name}\\]\\s*verify_jwt\\s*=\\s*false`, "g"))).toHaveLength(1);
  });
  it.each([undefined, "", "incorrect"])("cron wrapper rejects absent/wrong credential (%s) before dispatch", async value => {
    const h = handler("telegram-media-worker-cron");
    expect((await h.call(value === undefined ? {} : { "x-cron-secret": value })).status).toBe(401);
    expect(h.fetcher).not.toHaveBeenCalled(); expect(h.rpc).not.toHaveBeenCalled();
  });
  it("cron wrapper fails closed when CRON_SECRET is unconfigured, even with a supplied value", async () => {
    const h = handler("telegram-media-worker-cron", { ...env, CRON_SECRET: undefined });
    expect((await h.call({ "x-cron-secret": env.CRON_SECRET })).status).toBe(500);
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([{ "x-cron-secret": env.CRON_SECRET }, { Authorization: `Bearer ${env.CRON_SECRET}` }])("valid cron credential dispatches only to independently protected worker", async headers => {
    const h = handler("telegram-media-worker-cron");
    expect((await h.call(headers)).status).toBe(200);
    expect(h.fetcher).toHaveBeenCalledTimes(1);
    expect(h.fetcher.mock.calls[0][0]).toBe(`${env.SUPABASE_URL}/functions/v1/telegram-media-worker`);
    expect(h.fetcher.mock.calls[0][1].headers).toEqual({ "Content-Type": "application/json", "x-worker-token": env.TELEGRAM_MEDIA_WORKER_TOKEN });
  });
  it.each([undefined, "", "incorrect", env.CRON_SECRET])("worker rejects absent/wrong token (%s) before claiming jobs", async value => {
    const h = handler("telegram-media-worker");
    expect((await h.call(value === undefined ? {} : { "x-worker-token": value })).status).toBe(401);
    expect(h.rpc).not.toHaveBeenCalled(); expect(h.from).not.toHaveBeenCalled(); expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("worker rejects missing server token and accepts exact configured token", async () => {
    const missing = handler("telegram-media-worker", { ...env, TELEGRAM_MEDIA_WORKER_TOKEN: undefined });
    expect((await missing.call({ "x-worker-token": env.TELEGRAM_MEDIA_WORKER_TOKEN })).status).toBe(401);
    expect(missing.rpc).not.toHaveBeenCalled();
    const valid = handler("telegram-media-worker");
    expect((await valid.call({ "x-worker-token": env.TELEGRAM_MEDIA_WORKER_TOKEN })).status).toBe(200);
    expect(valid.rpc.mock.calls.map(call => call[0])).toEqual(["unlock_stuck_media_jobs", "claim_media_jobs"]);
    expect(valid.fetcher).not.toHaveBeenCalled();
  });
  it("health CRON_SECRET check fails closed without invoking staff verification for anonymous requests", async () => {
    const staff = vi.fn(async () => false);
    const request = (headers = {}) => new Request("https://synthetic.invalid", { headers });
    for (const expected of [undefined, "", env.CRON_SECRET]) for (const provided of [undefined, "", "incorrect"]) {
      expect(await authorizeSystemHealth(request(provided === undefined ? {} : { "x-cron-secret": provided }), "", expected, staff)).toBe(false);
    }
    expect(staff).not.toHaveBeenCalled();
    expect(await authorizeSystemHealth(request({ "x-cron-secret": env.CRON_SECRET }), "", env.CRON_SECRET, staff)).toBe(true);
    expect(staff).not.toHaveBeenCalled();
  });
  it("health retains exact service authentication and verifies staff role rather than JWT claims", async () => {
    const staff = vi.fn(async () => false);
    const req = (headers: Record<string, string>) => new Request("https://synthetic.invalid", { headers });
    expect(await authorizeSystemHealth(req({ apikey: env.SUPABASE_SERVICE_ROLE_KEY }), env.SUPABASE_SERVICE_ROLE_KEY, undefined, staff)).toBe(true);
    expect(staff).not.toHaveBeenCalled();
    expect(await authorizeSystemHealth(req({ Authorization: "Bearer forged-service-role" }), env.SUPABASE_SERVICE_ROLE_KEY, undefined, staff)).toBe(false);
    expect(staff).toHaveBeenCalledTimes(1);
    staff.mockResolvedValue(true);
    expect(await authorizeSystemHealth(req({ Authorization: "Bearer verified-staff" }), env.SUPABASE_SERVICE_ROLE_KEY, undefined, staff)).toBe(true);
  });
});
