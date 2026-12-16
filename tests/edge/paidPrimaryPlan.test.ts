import { describe, it, expect } from 'vitest';
import { buildPaidPrimaryPlan, classifyPaidPrimaryReplay, type PaidPrimaryPlan }
  from '../../supabase/functions/grant-access-for-order/paid_primary_plan';
const plan = (): PaidPrimaryPlan => ({
  window: {start:'2026-12-01T00:00:00Z',end:'2027-01-01T00:00:00Z',rule:'duration'},
  entitlement:{mode:'insert',record:{status:'active',expires_at:'2027-01-01T00:00:00Z',meta:{}}},
  subscription:{mode:'none',record:{}}, disable_auto_renew_ids:[],effects:[],
});
describe('paid primary planning boundary', () => {
  it('refuses caller-supplied identity or unrestricted mutation fields', () => {
    for (const key of ['user_id','product_id','order_id','profile_id','arbitrary_sql']) {
      const input=plan();input.entitlement.record[key]='untrusted';
      expect(()=>buildPaidPrimaryPlan(input)).toThrow('paid_primary_plan_field_invalid');
      const sub=plan();sub.subscription={mode:'insert',record:{[key]:'untrusted'}};
      expect(()=>buildPaidPrimaryPlan(sub)).toThrow('paid_primary_plan_field_invalid');
    }
  });
  it('rejects invalid windows and contradictory subscription none payload', () => {
    const invalid=plan();invalid.window.end='not-a-date';
    expect(()=>buildPaidPrimaryPlan(invalid)).toThrow('paid_primary_plan_window_invalid');
    const contradictory=plan();contradictory.subscription.record={auto_renew:true};
    expect(()=>buildPaidPrimaryPlan(contradictory)).toThrow('paid_primary_plan_none_payload');
  });
  it('freezes values independently of subsequent planner mutations', () => {
    const input=plan();const built=buildPaidPrimaryPlan(input);
    input.entitlement.record.status='revoked';input.effects.push({kind:'unexpected'});
    expect(built.entitlement.record.status).toBe('active');expect(built.effects).toEqual([]);
  });
  it('order-only replay works without subscription but retains inactive/stale repair', () => {
    const input={orderBasedOnly:true,entitlementMatches:true,entitlementActive:true,
      entitlementWindowReached:true,subscriptionMatches:false,subscriptionWindowReached:false};
    expect(classifyPaidPrimaryReplay(input)).toBe('fulfilled');
    expect(classifyPaidPrimaryReplay({...input,entitlementActive:false})).toBe('stale');
    expect(classifyPaidPrimaryReplay({...input,entitlementWindowReached:false})).toBe('stale');
    expect(classifyPaidPrimaryReplay({...input,orderBasedOnly:false})).toBe('missing');
  });
});
