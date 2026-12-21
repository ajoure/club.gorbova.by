import { assertRejects } from "jsr:@std/assert@1";
import { loadGrantReplayState } from "./replay_guard.ts";

// Diagnostic reproduction of PR832's intentional ambiguity guard. Synthetic
// one-time checkout: two active rows from the same order, no provider mandate.
Deno.test("existing one-time duplicate subscriptions reject replay before any writer", async () => {
  const order = { id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", user_id: "synthetic-user", product_id: "synthetic-product", tariff_id: "synthetic-tariff" };
  const rows: Record<string, unknown[]> = {
    entitlements: [{ id: "ent", order_id: order.id, product_id: order.product_id, status: "active", expires_at: "2027-01-21T12:15:00Z" }],
    subscriptions_v2: ["sub-a", "sub-b"].map(id => ({ id, order_id: order.id, product_id: order.product_id, tariff_id: order.tariff_id, status: "active", access_end_at: "2027-01-21T12:15:00Z" })),
    provider_subscriptions: [],
  };
  const db = { from(table: string) {
    const result = { data: rows[table] ?? [], error: null };
    const q: any = { select: () => q, or: () => q, eq: () => q, maybeSingle: () => Promise.resolve({ data: result.data[0] ?? null, error: null }), then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject) };
    return q;
  } };
  await assertRejects(() => loadGrantReplayState(db, order), Error, "access_replay_subscription_ambiguous");
});
