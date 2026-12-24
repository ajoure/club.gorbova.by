import {it,expect} from 'vitest';
import {resolveProviderLinkedSubscription} from '../../supabase/functions/grant-access-for-order/provider_linked_subscription_resolver';
function mock(rows: {
  provider_subscriptions?: any[];
  subscriptions_v2?: any[];
}) {
  return {
    from(table: string) {
      const data: any[] = (rows as any)[table] || [];
      const builder: any = {
        _filtered: [...data],
        _maybeSingle: false,
        select() { return this; },
        eq(col: string, val: any) {
          this._filtered = this._filtered.filter((r: any) => {
            if (col.includes('->>')) {
              const [base, key] = col.split('->>');
              return String(((r[base] || {})[key] ?? '')) === String(val);
            }
            return String(r[col] ?? '') === String(val);
          });
          return this;
        },
        neq(col: string, val: any) {
          this._filtered=this._filtered.filter((r:any)=>{const [base,key]=col.split('->>');return String((key?r[base]?.[key]:r[col])??'')!==String(val);});return this;
        },
        in(col: string, vals: any[]) {
          this._filtered = this._filtered.filter((r: any) => vals.includes(r[col]));
          return this;
        },
        like(col: string, pattern: string) {
          const re = new RegExp('^' + pattern.replace(/%/g, '.*') + '$', 'i');
          this._filtered = this._filtered.filter((r: any) => {
            if (col.includes('->>')) {
              const [base, key] = col.split('->>');
              return re.test(String((r[base] || {})[key] ?? ''));
            }
            return re.test(String(r[col] ?? ''));
          });
          return this;
        },
        order() { return this; },
        limit() { return this; },
        async maybeSingle() { return { data: this._filtered[0] ?? null, error: null }; },
        then(onF: any) { return Promise.resolve({ data: this._filtered, error: null }).then(onF); },
      };
      return builder;
    },
  };
}


const ORDER='00000000-0000-4000-8000-000000000001',SUB='00000000-0000-4000-8000-000000000002',OLD='00000000-0000-4000-8000-000000000003';
const root={id:SUB,order_id:ORDER,user_id:'buyer',product_id:'product',tariff_id:'tariff',status:'past_due',access_end_at:'2026-12-24',meta:{last_failed_transaction_uid:'failed-uid'}};
const provider={id:'ps',provider:'bepaid',user_id:'buyer',subscription_v2_id:SUB,provider_subscription_id:'sbs-test',order_id:OLD,state:'failed_attempt',meta:{tracking_id:`subv2:${SUB}:order:${OLD}`}};
const input={orderId:ORDER,userId:'buyer',productId:'product',tariffId:'tariff'};
it.each(['past_due','expired'])('legacy successful renewal recovers same %s chain without SBS on order or rebill materialization',async(status)=>{
 const result=await resolveProviderLinkedSubscription(mock({subscriptions_v2:[{...root,status}],provider_subscriptions:[provider]}),input);
 expect(result).toMatchObject({outcome:'extend',subscription:{id:SUB},reason:'provider_subscription_id_match'});
});
it('missing or ambiguous exact provider never falls through to create a parallel subscription',async()=>{
 for(const providers of [[],[provider,{...provider,id:'ps2',provider_subscription_id:'other'}]]){
 const result=await resolveProviderLinkedSubscription(mock({subscriptions_v2:[root],provider_subscriptions:providers}),input);
 expect(result.outcome).toBe('manual_review_provider_linkage_conflict');}
});
it('foreign provider ownership fails closed',async()=>{const result=await resolveProviderLinkedSubscription(mock({subscriptions_v2:[root],provider_subscriptions:[{...provider,user_id:'foreign'}]}),input);expect(result.outcome).toBe('manual_review_provider_linkage_conflict');});
it('normal linked failed_attempt provider is resolved by existing strict tracking contract',async()=>{const result=await resolveProviderLinkedSubscription(mock({subscriptions_v2:[{...root,meta:{}}],provider_subscriptions:[{...provider,order_id:ORDER,meta:{tracking_id:`subv2:${SUB}:order:${ORDER}`}}]}),input);expect(result).toMatchObject({outcome:'extend',subscription:{id:SUB}});});
