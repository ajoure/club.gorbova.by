import { checkPriorPurchase } from '../_shared/check-prior-purchase.ts';
import { syncConfiguredClubBonusCascade } from '../_shared/club-bonus-entitlement-source.ts';
import { resolveProductAccessRules, syncSecondaryProductAccessForUser } from '../_shared/product-access-grants.ts';
import type { ProjectionHandlers, ProjectionOutcome, ProjectionStage } from './paid_projection.ts';
export type ProjectionRuntime = { url: string; serviceKey: string; fetch: typeof fetch };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validProjectionPayload(p: Record<string, unknown>, stage: ProjectionStage): boolean {
  const forbidden = ['url','endpoint','role','actor','authorization','service_key','admin_force','force_resend'];
  if (forbidden.some(key => Object.hasOwn(p, key))) return false;
  return p.source === 'paid_primary_commit' && p.kind === stage &&
    typeof p.receipt_id === 'string' && uuid.test(p.receipt_id) &&
    typeof p.user_id === 'string' && uuid.test(p.user_id) &&
    typeof p.payment_start_at === 'string' && Number.isFinite(Date.parse(p.payment_start_at)) &&
    typeof p.order_id === 'string' && uuid.test(p.order_id) &&
    typeof p.product_id === 'string' && uuid.test(p.product_id) &&
    typeof p.access_start_at === 'string' && Number.isFinite(Date.parse(p.access_start_at)) &&
    typeof p.access_end_at === 'string' && Number.isFinite(Date.parse(p.access_end_at)) &&
    Date.parse(p.access_end_at) >= Date.parse(p.access_start_at) &&
    (p.subscription_id === null || typeof p.subscription_id === 'string' && uuid.test(p.subscription_id));
}
function hasFailure(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasFailure);
  const row = value as Record<string, unknown>;
  if (row.error || row.success === false || row.ok === false || ['failed','error','partial_failure'].includes(String(row.status))) return true;
  return Object.values(row).some(hasFailure);
}
/** No host, function name, credential or role may be selected by durable JSON. */
export function createPaidProjectionHandlers(db: any, runtime: ProjectionRuntime): ProjectionHandlers {
  const post = async (name: string, body: Record<string, unknown>): Promise<ProjectionOutcome> => {
    const response = await runtime.fetch(`${runtime.url}/functions/v1/${name}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runtime.serviceKey}` }, body: JSON.stringify(body) });
    if (!response.ok) return 'unknown';
    const result = await response.json();
    if (!result || typeof result !== 'object' || Array.isArray(result) || !Object.keys(result).length) return 'unknown';
    if (name === 'getcourse-grant-access') {
      // The handler owns offer-over-tariff mapping resolution and idempotency.
      // Its no-mapping response intentionally includes an explanatory error.
      if (result.ok === true && result.status === 'skipped' &&
          result.skipped_reason === 'no_gc_offer' && result.error_type === 'no_gc_offer') return 'completed';
      return result.ok === true && result.status === 'success' && !hasFailure(result) ? 'completed' : 'unknown';
    }
    // HTTP 200 can prove that no delivery was attempted, rather than completion.
    // An order may also return to partial between our read and the handler.
    if (name === 'notify-order-purchased' && result?.skipped === 'not_paid') return 'rejected';
    if (name === 'canonical-document-payment-hook' && result?.status === 'skipped' &&
        (String(result.reason).startsWith('order_status_') ||
         ['no_order_id', 'order_not_found', 'no_profile', 'template_missing', 'template_version_missing'].includes(result.reason)))
      return 'rejected';
    return hasFailure(result) ? 'unknown' : 'completed';
  };
  const bind = (stage: ProjectionStage, fn: (p: any, o: any, product: any) => Promise<ProjectionOutcome>) =>
    async (p: Record<string, unknown>, intentId: string): Promise<ProjectionOutcome> => {
      if (!validProjectionPayload(p, stage)) return 'rejected';
      const eligibility = await db.rpc('paid_fulfillment_intent_is_eligible', { p_intent_id: intentId });
      if (eligibility.error) throw new Error('projection_eligibility_uncertain');
      if (eligibility.data !== true) return 'rejected';
      const { data: o, error } = await db.from('orders_v2').select('*').eq('id', p.order_id).maybeSingle();
      if (error) throw new Error('projection_order_read_failed');
      if (!o || !['paid', 'partial'].includes(o.status) || o.product_id !== p.product_id || o.user_id !== p.user_id || (o.profile_id || null) !== p.profile_id || (o.tariff_id || null) !== p.tariff_id || (o.offer_id || null) !== p.offer_id || !uuid.test(o.user_id)) return 'rejected';
      if (['documents', 'notification'].includes(stage) && o.status !== 'paid') return 'rejected';
      const { data: product, error: pe } = await db.from('products_v2').select('id,code,name').eq('id', p.product_id).maybeSingle();
      if (pe || !product) throw new Error('projection_product_read_failed');
      return await fn(p, { id: p.order_id, user_id: p.user_id, profile_id: p.profile_id, tariff_id: p.tariff_id, offer_id: p.offer_id }, { ...product, code: p.product_code });
    };
  return {
    telegram: bind('telegram', async (p, o, product) => {
      const rules: any[] = [];
      if (o.tariff_id) {
        const r = await db.from('access_rules').select('id,target_ref,conditions,duration_days').eq('tariff_id', o.tariff_id).eq('grant_target_type', 'club').eq('is_active', true).order('priority', { ascending: false });
        if (r.error) throw new Error('projection_rules_read_failed');
        rules.push(...(r.data || []));
      }
      const r = await db.from('access_rules').select('id,target_ref,conditions,duration_days').eq('product_id', p.product_id).is('tariff_id', null).eq('grant_target_type', 'club').eq('is_active', true).order('priority', { ascending: false });
      if (r.error) throw new Error('projection_rules_read_failed');
      rules.push(...(r.data || []));
      for (const rule of rules) {
        const c = rule.conditions;
        if (c?.condition_type && c.condition_type !== 'prior_purchase') continue;
        if (c?.condition_type === 'prior_purchase' && (!c.required_product_id || !(await checkPriorPurchase(db, o.user_id, c.required_product_id, o.id, c.required_tariff_id || undefined, o.profile_id || null, { throwOnReadError: true })).found)) continue;
        if (!rule.target_ref) continue;
        const days = rule.duration_days === null ? (Date.parse(p.access_end_at) - Date.parse(p.access_start_at)) / 86400000 : Number(rule.duration_days);
        if (!(days > 0) || rule.duration_days !== null && !Number.isInteger(days)) return 'rejected';
        let tariffName: string | null = null;
        if (o.tariff_id) {
          const tariff = await db.from('tariffs').select('name').eq('id', o.tariff_id).maybeSingle();
          if (tariff.error) throw new Error('projection_tariff_read_failed');
          tariffName = tariff.data?.name || null;
        }
        const end = rule.duration_days === null ? p.access_end_at : new Date(Date.parse(p.payment_start_at) + days * 86400000).toISOString();
        return await post('telegram-grant-access', { user_id: o.user_id, club_id: rule.target_ref, source_id: o.id,
          source: 'grant-access-for-order', valid_until: end, duration_days: days, access_rule_id: rule.id,
          product_name: product.name, tariff_name: tariffName, parent_event_key: `gafo:webhook:${o.id}`,
          parent_execution_key: null, _from_primary_path: false, notify_customer: p.notify_customer === true });
      }
      return 'completed';
    }),
    getcourse: bind('getcourse', async (_p, o) => await post('getcourse-grant-access', { order_id: o.id, dry_run: false })),
    secondary: bind('secondary', async (p, o, product) => {
      const bonus = await syncConfiguredClubBonusCascade(db, { orderId: o.id, userId: o.user_id, profileId: o.profile_id || null, productId: p.product_id, tariffId: o.tariff_id || null, throwOnReadError: true, sourceEventKeyPrefix: `gafo:club_bonus_product_access:${o.id}` });
      const rules = await resolveProductAccessRules(db, p.product_id, o.tariff_id || null, { throwOnReadError: true });
      const actions = await syncSecondaryProductAccessForUser(db, { userId: o.user_id, profileId: o.profile_id || null,
        sourceProductId: p.product_id, sourceTariffId: o.tariff_id || null,
        sourceSubscription: p.subscription_id ? { id: p.subscription_id, access_end_at: p.access_end_at } : null,
        rules, excludeOrderId: o.id, ctx: { sourceEventType: 'webhook', sourceSubjectType: 'order', sourceEventKeyPrefix: `gafo:product_access:${o.id}`, orderId: o.id, allowReduceAccess: false } });
      if ([...bonus.product_access, ...actions].some(a => a.outcome === 'failed')) return 'unknown';
      const prereg = await db.from('course_preregistrations').update({ status: 'converted', updated_at: new Date().toISOString() }).eq('user_id', o.user_id).eq('product_code', product.code || o.purchase_snapshot?.product_code || 'general').in('status', ['new', 'contacted']);
      if (prereg.error) return 'unknown';
      const preorder = await db.rpc('convert_preorder_on_pay_atomic', { p_paid_order_id: o.id });
      return preorder.error || hasFailure(preorder.data) ? 'unknown' : 'completed';
    }),
    documents: bind('documents', async (_p, o) => await post('canonical-document-payment-hook', { order_id: o.id })),
    notification: bind('notification', async (_p, o) => await post('notify-order-purchased', { order_id: o.id })),
  };
}
