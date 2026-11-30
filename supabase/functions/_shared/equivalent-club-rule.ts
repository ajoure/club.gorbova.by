/** Closed, UUID-only families. This is not a new product matrix. Live rules
 * must still match, and a new purchase + current source are required by caller. */
export const CLUB_PRODUCT = '11c9f1b8-0355-4753-bd74-40b42aa53616';
export const IDEOLOGY_PRODUCT = '3ea08f79-afe8-4361-81fe-4c0f318f9a2b';
export const BUSINESS_TARIFF = '7c748940-dcad-4c7c-a92e-76a2344622d3';
export const IDEOLOGY_TARIFF = 'b018e9be-53ce-4840-8034-e09f8e319080';
export const RULE_FAMILIES = [
  ['1b497fba-031a-4318-8d9f-2530f1bac116', 'f59d7b39-7c3b-4c6d-b327-0bc8b8db5e2c', '6edb71b4-cf23-4908-a589-d73829711a1d'],
  ['f02542dc-958e-4677-8089-bb2ae73a949c', '09e55824-d39b-4433-9201-96e34084b500'],
  ['ffe27040-924b-4f38-97d4-a45ea041c65d', '8bac4a16-f6ad-465d-9c5f-f5ea0588e099', '5f965559-5e6d-429d-9ba7-696d37722ca5'],
];
export const FAMILY_TARGETS = [
  ['7101ed3c-7839-4a74-ad95-aa0660369b22', '64d9f812-617c-41a8-b3dc-bb113156d6f3',
    'd7effaf4-9be0-4ce2-971b-e02fe2a85a9a', '9187db54-8f57-42eb-bbcb-d7103d2459a9',
    '99f1f156-f384-417e-bdf8-9203eb3c9d42', '064dd768-de8b-40db-89bc-f8d4a7e442ba',
    'abee24cd-5c8b-4111-a6cb-7dee7acf168c', 'f833c846-a78d-4096-9dac-b8417d588371',
    'ea98d043-e852-443f-8807-6e77de6a5e1f'],
  ['87a8870f-d426-419a-9f15-faa76c3f2be3'], ['4fc18564-774e-43dd-9444-26681c9b40a0'],
];
export const BONUS_ORIGINS = ['upsert_club_bonus_entitlement_source', 'controlled_cb20_bonus_backfill_20260810'];
type Json = Record<string, any>;
export function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export function canonicalRule(rule: Json, family: number): boolean {
  const index = RULE_FAMILIES[family]?.indexOf(rule.id) ?? -1;
  if (index < 0 || !rule.is_active || rule.grant_target_type !== 'product_access' || rule.duration_days !== null) return false;
  if (rule.product_id !== (index === 2 ? IDEOLOGY_PRODUCT : CLUB_PRODUCT)
    || rule.tariff_id !== (index === 0 ? BUSINESS_TARIFF : index === 1 ? IDEOLOGY_TARIFF : null)) return false;
  const c = rule.conditions;
  if (!c || c.condition_type !== 'prior_purchase' || c.match_mode !== 'per_product' || c.rule_purpose !== 'bonus') return false;
  // Unknown conditions cannot silently weaken an equivalence proof.
  if (Object.keys(c).some(k => !['condition_type','match_mode','rule_purpose','target_product_ids','required_product_ids','required_product_id'].includes(k))) return false;
  const targets = FAMILY_TARGETS[family];
  return canonical(c.target_product_ids) === canonical(targets)
    && canonical(c.required_product_ids) === canonical(targets)
    && (!c.required_product_id || (targets.length === 1 && c.required_product_id === targets[0]));
}
export function equivalentRules(previous: Json, next: Json, target: string): boolean {
  const family = RULE_FAMILIES.findIndex(ids => ids.includes(previous.id) && ids.includes(next.id));
  return family >= 0 && previous.id !== next.id && FAMILY_TARGETS[family].includes(target)
    && canonicalRule(previous, family) && canonicalRule(next, family);
}
export function preservedScope(meta: Json, desired: Json): boolean {
  return ['scope_resolution_mode','historical_purchase_type','historical_tariff_id','historical_module_product_ids'].every(key =>
    meta[key] === undefined || meta[key] === null || canonical(meta[key]) === canonical(desired[key]));
}
export function protectedEntitlement(meta: Json, status: string): boolean {
  const marker = `${meta.source_type || ''} ${meta.granted_by || ''}`.toLowerCase();
  return !['active','expired'].includes(status) || /manual|admin/.test(marker)
    || ['manual_override','manual_restriction','access_restricted','access_revoked','do_not_extend','restrictions','access_restrictions','manual_access_override'].some(k => !!meta[k]);
}
export function currentClubSource(source: Json | null, p: {
  userId: string; profileId?: string | null; productId: string; tariffId: string | null;
  sourceId: string; end: string; kind: 'subscription' | 'entitlement_source'; now?: number;
}): boolean {
  if (!source || source.id !== p.sourceId || source.user_id !== p.userId || source.product_id !== p.productId
    || source.tariff_id !== p.tariffId || (p.profileId && source.profile_id && source.profile_id !== p.profileId)) return false;
  const now = p.now ?? Date.now();
  const start = Date.parse(p.kind === 'subscription' ? source.access_start_at : source.starts_at);
  const end = p.kind === 'subscription' ? source.access_end_at : source.expires_at;
  const endMs = Date.parse(end), expectedEndMs = Date.parse(p.end);
  if (!Number.isFinite(start) || start > now || !Number.isFinite(endMs) || endMs !== expectedEndMs || endMs <= now) return false;
  if (p.kind === 'subscription') return ['active','past_due','canceled'].includes(source.status) && source.is_trial === false;
  return source.status === 'active' && source.source_type === 'bonus' && BONUS_ORIGINS.includes(source.meta?.origin);
}
