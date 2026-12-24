// PATCH H3.x-a — tests for classifySameProductState (B-2 root-fix helper).
//
// Verifies decision contract:
//   extend_same_tariff  — same user+product+tariff active+provider-managed sub;
//   replace_other_tariff — same product, другой tariff_id (или null);
//   no_existing         — нет provider-managed sub (zombie без provider linkage игнорируется);
//   error               — fail-closed на ошибке запроса.
//
// Anti-regression (требование #9 утверждённого плана):
//   active subscription same user/product/tariff/provider →
//     decision='extend_same_tariff' → writer вернёт already_has_active_subscription
//     → НЕ создаст новой subscriptions_v2 и НЕ дёрнет bePaid /subscriptions.

import { assertEquals } from "https://deno.land/std@0.224.0/testing/asserts.ts";
import { checkSubscriptionConflict, classifySameProductState } from "../../supabase/functions/_shared/subscription-conflict.ts";

const USER = "00000000-0000-0000-0000-00000000a001";
const PRODUCT = "00000000-0000-0000-0000-0000000000b1";
const TARIFF_A = "00000000-0000-0000-0000-0000000000c1";
const TARIFF_B = "00000000-0000-0000-0000-0000000000c2";

interface Row {
  id: string;
  status: string;
  tariff_id: string | null;
  access_end_at?: string | null;
  next_charge_at?: string | null;
  created_at?: string;
  canceled_at?: string | null;
  auto_renew?: boolean;
}

function makeMock(opts: {
  subs?: Row[];
  providerSubByV2: Record<string, { provider_subscription_id: string; state: string } | null>;
  subsError?: boolean;
  providerError?: boolean;
}) {
  return {
    from(table: string) {
      if (table === "subscriptions_v2") {
        return {
          select(_cols: string) {
            const filters: { col: string; val: any; op: string }[] = [];
            const chain: any = {
              eq(col: string, val: any) { filters.push({ col, val, op: "eq" }); return chain; },
              in(col: string, vals: any[]) { filters.push({ col, val: vals, op: "in" }); return chain; },
              order(_c: string, _o: any) { return chain; },
              then(resolve: any) {
                if (opts.subsError) return resolve({ data: null, error: { message: "boom" } });
                const all = (opts.subs ?? []).map((r) => ({ ...r, user_id: USER, product_id: PRODUCT }));
                const filtered = all.filter((r) =>
                  filters.every((f) => {
                    if (f.op === "in") return (f.val as any[]).includes((r as any)[f.col]);
                    return (r as any)[f.col] === f.val;
                  })
                );
                return resolve({ data: filtered, error: null });
              },
            };
            return chain;
          },
        };
      }
      if (table === "provider_subscriptions") {
        return {
          select(_cols: string) {
            let subId: string | null = null;
            let allowedStates: string[] | null = null;
            let allowedProviders: string[] | null = null;
            const chain: any = {
              eq(col: string, val: any) { if (col === "subscription_v2_id") subId = val; return chain; },
              in(col: string, vals: any[]) {
                if (col === "state") allowedStates = vals;
                if (col === "provider") allowedProviders = vals;
                return chain;
              },
              limit(_n: number) { return chain; },
              async maybeSingle() {
                if (opts.providerError) return { data: null, error: { message: "boom" } };
                const v = subId ? opts.providerSubByV2[subId] ?? null : null;
                const provider = "bepaid";
                const matches = v
                  && (!allowedStates || allowedStates.includes(v.state))
                  && (!allowedProviders || allowedProviders.includes(provider));
                return { data: matches ? { ...v, provider } : null, error: null };
              },
            };
            return chain;
          },
        };
      }
      throw new Error("unexpected table: " + table);
    },
  } as any;
}

// q5a6335: ordinary checkout after explicit self-cancellation; no replacement id.
for (const state of ['canceled', 'terminated']) {
  Deno.test(`ordinary same-tariff checkout after confirmed self-cancel (${state})`, async () => {
    const db = makeMock({
      subs: [{ id: 'old', status: 'past_due', tariff_id: TARIFF_A,
        canceled_at: '2026-12-24T10:00:00Z', auto_renew: false }],
      providerSubByV2: { old: { provider_subscription_id: 'sbs_old', state } },
    });
    assertEquals(await classifySameProductState(db, { user_id: USER, product_id: PRODUCT, tariff_id: TARIFF_A }),
      { status: 'ok', decision: 'no_existing', existing: null });
    assertEquals(await checkSubscriptionConflict(db, { user_id: USER, product_id: PRODUCT }),
      { status: 'no_conflict' });
  });
}
for (const state of ['active', 'failed_attempt', 'pending', 'processing']) {
  Deno.test(`local cancellation flags cannot bypass live SBS (${state})`, async () => {
    const db = makeMock({
      subs: [{ id: 'old', status: 'past_due', tariff_id: TARIFF_A,
        canceled_at: '2026-12-24T10:00:00Z', auto_renew: false }],
      providerSubByV2: { old: { provider_subscription_id: 'sbs_old', state } },
    });
    const classified = await classifySameProductState(db, { user_id: USER, product_id: PRODUCT, tariff_id: TARIFF_A });
    assertEquals(classified.status === 'ok' && classified.decision, 'extend_same_tariff');
    assertEquals((await checkSubscriptionConflict(db, { user_id: USER, product_id: PRODUCT })).status, 'conflict');
  });
}
Deno.test('self-canceled old purchase cannot hide a different live subscription', async () => {
  const db = makeMock({
    subs: [
      { id: 'old', status: 'past_due', tariff_id: TARIFF_A, canceled_at: '2026-12-24T10:00:00Z', auto_renew: false },
      { id: 'newer', status: 'active', tariff_id: TARIFF_A },
    ],
    providerSubByV2: {
      old: { provider_subscription_id: 'sbs_old', state: 'canceled' },
      newer: { provider_subscription_id: 'sbs_newer', state: 'active' },
    },
  });
  const result = await classifySameProductState(db, { user_id: USER, product_id: PRODUCT, tariff_id: TARIFF_A });
  assertEquals(result.status === 'ok' && result.existing?.subscription_v2_id, 'newer');
  assertEquals((await checkSubscriptionConflict(db, { user_id: USER, product_id: PRODUCT })).status, 'conflict');
});
Deno.test('self-cancel flags do not authorize checkout on a provider read error', async () => {
  const db = makeMock({
    subs: [{ id: 'old', status: 'past_due', tariff_id: TARIFF_A, canceled_at: '2026-12-24T10:00:00Z', auto_renew: false }],
    providerSubByV2: {}, providerError: true,
  });
  assertEquals((await classifySameProductState(db, { user_id: USER, product_id: PRODUCT, tariff_id: TARIFF_A })).status, 'error');
  assertEquals((await checkSubscriptionConflict(db, { user_id: USER, product_id: PRODUCT })).status, 'error');
});
