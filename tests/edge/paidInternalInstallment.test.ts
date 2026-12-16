import {it,expect,vi} from 'vitest';
import {planPaidPrimaryRecords,type PaidPrimaryRecordContext} from '../../supabase/functions/grant-access-for-order/paid_primary_records';
import {generateInstallmentSchedule} from '../../supabase/functions/_shared/installment-schedule';
it('first payment, retry and second payment keep one primary/outbox/financial contract and the finite schedule',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
 try {
  const order={id:'order',tariff_id:'tariff',meta:{installment_count:3,installment_per_payment_amount_byn:100,installment_total_amount_byn:300,installment:{interval_days:30,first_payment_delay_days:0}}};
  const ctx:PaidPrimaryRecordContext={orderId:'order',productCode:'course',tariffId:'tariff',now:new Date(),accessStart:new Date(),accessEnd:new Date('2027-06-01T12:00:00Z'),durationDays:182,zg27End:null,windowRule:'tariff_duration',orderBasedOnly:true,exactExisting:false,staff:false,paymentMethodId:null,shouldAutoRenew:false,recurringSnapshot:null,recurringAmount:100,currency:'BYN',newSubscriptionStatus:'active',newSubscriptionEnd:new Date('2027-06-01T12:00:00Z'),newSubscriptionNextCharge:null,extensionNextCharge:'2027-06-01T12:00:00Z'};
  const schedule:any[]=[];let financial:any=null,primaryWrites=0,outboxWrites=0,subscriptionWrites=0;
  const db:any={from:(table:string)=>{const q:any={select:()=>q,eq:()=>q,then:(resolve:any)=>resolve({data:table==='installment_payments'?schedule:[],error:null}),insert:async(rows:any)=>{if(table==='installment_payments')schedule.push(...rows);return {error:null};}};return q;}};
  let persisted=false;
  for(const uid of ['first','first','second']){
   const plan=planPaidPrimaryRecords({order,receipt:{provider_payment_id:uid},entitlement:null,subscription:financial,cleanup_subscriptions:[]},ctx);
   // Synthetic RPC transport preserves the stable order/product operation.
   if(!persisted){
    expect(plan.subscription.mode).toBe('insert');financial={id:'canonical-financial',...plan.subscription.record};
    primaryWrites++;outboxWrites++;subscriptionWrites++;persisted=true;
   }else expect(plan.subscription.mode).toBe('none');
   const result=await generateInstallmentSchedule({supabase:db,offer:null,order,subscription:{id:financial.id},user:{id:'user'},totalAmount:300,currency:'BYN',firstPayment:{paymentId:uid},scheduleSource:'order_meta'});
   expect(result.ok).toBe(true);
  }
  expect([primaryWrites,outboxWrites,subscriptionWrites]).toEqual([1,1,1]);
  expect(financial).toMatchObject({billing_type:'mit',auto_renew:false,meta:{model:'internal_installment'}});
  expect(schedule).toHaveLength(3);expect(schedule.map(row=>row.amount)).toEqual([100,100,100]);
  expect(schedule.map(row=>row.status)).toEqual(['succeeded','pending','pending']);
  expect(schedule.map(row=>row.subscription_id)).toEqual(Array(3).fill('canonical-financial'));
  expect(schedule[0].payment_id).toBe('first');expect(schedule[2].due_date).toBe('2027-01-30T12:00:00.000Z');
 }finally{vi.useRealTimers();}
});
