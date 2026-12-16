import { it,expect } from 'vitest';
import { planPaidPrimaryRecords,type PaidPrimaryRecordContext } from '../../supabase/functions/grant-access-for-order/paid_primary_records';
import type {PaidPrimaryExpected} from '../../supabase/functions/grant-access-for-order/paid_primary_plan';
const ctx:PaidPrimaryRecordContext={orderId:'order',productCode:'course',tariffId:'tariff',now:new Date('2026-12-01Z'),
  accessStart:new Date('2026-12-01Z'),accessEnd:new Date('2027-01-01Z'),durationDays:31,zg27End:null,
  windowRule:'tariff_duration',orderBasedOnly:true,exactExisting:false,staff:false,paymentMethodId:null,shouldAutoRenew:false,
  recurringSnapshot:null,recurringAmount:100,currency:'BYN',newSubscriptionStatus:'active',
  newSubscriptionEnd:new Date('2027-01-01Z'),newSubscriptionNextCharge:null,extensionNextCharge:'2027-01-01T00:00:00.000Z'};
const expected:PaidPrimaryExpected={order:{},receipt:{},entitlement:null,subscription:null,cleanup_subscriptions:[]};
it('plans order-only primary entitlement without a subscription or cleanup',()=>{
  const p=planPaidPrimaryRecords({...expected,cleanup_subscriptions:[{id:'old'}]},ctx);
  expect(p.subscription).toEqual({mode:'none',record:{}});expect(p.disable_auto_renew_ids).toEqual([]);
});
it('never decreases existing entitlement end when replaying a shorter window',()=>{
  const p=planPaidPrimaryRecords({...expected,entitlement:{id:'ent',product_id:'product',expires_at:'2027-02-01Z',meta:{preserve:true}}},ctx);
  expect(Date.parse(String(p.entitlement.record.expires_at))).toBe(Date.parse('2027-02-01Z'));
  expect(p.entitlement.record.meta).toMatchObject({preserve:true});
  expect(p.entitlement.record.product_code).toBe('course');
});
it('preserves exact existing billing settings and excludes cleanup',()=>{
  const p=planPaidPrimaryRecords({...expected,subscription:{id:'sub',tariff_id:'tariff',payment_method_id:'card',
    meta:{recurring_amount:99,recurring_currency:'USD',extended_by_orders:['order','order']}},cleanup_subscriptions:[{id:'old'}]},
    {...ctx,orderBasedOnly:false,exactExisting:true});
  expect(p.subscription.record.tariff_id).toBe('tariff');
  expect(p.subscription.record).not.toHaveProperty('auto_renew');expect(p.disable_auto_renew_ids).toEqual([]);
  expect(p.subscription.record.meta).toMatchObject({recurring_amount:99,recurring_currency:'USD',extended_by_orders:['order']});
});
it('does not silently create a replacement for a missing exact paid repair target',()=>{
  expect(()=>planPaidPrimaryRecords(expected,{...ctx,orderBasedOnly:false,exactExisting:true})).toThrow('paid_primary_exact_target_missing');
});

it('moves existing order-only installment fallback into the atomic plan without acquiring auto renewal',()=>{
 const financial={...expected,order:{id:'order',tariff_id:'tariff',meta:{installment_count:3,installment_per_payment_amount_byn:100,installment:{interval_days:30,first_payment_delay_days:0}}}};
 const first=planPaidPrimaryRecords(financial,ctx);
 expect(first.subscription).toMatchObject({mode:'insert',record:{status:'active',billing_type:'mit',auto_renew:false,access_start_at:ctx.accessStart.toISOString(),access_end_at:ctx.accessEnd.toISOString(),meta:{model:'internal_installment',installment_count:3}}});
 expect(first.disable_auto_renew_ids).toEqual([]);
 const replay=planPaidPrimaryRecords({...financial,subscription:{id:'canonical-financial',order_id:'order',meta:{model:'internal_installment'}}},ctx);
 expect(replay.subscription).toEqual({mode:'none',record:{}});
});
it('does not silently finance an invalid persisted installment contract',()=>{
 expect(()=>planPaidPrimaryRecords({...expected,order:{meta:{installment_count:3,installment_per_payment_amount_byn:0}}},ctx)).toThrow('paid_primary_installment_contract_invalid');
});
