import {it,expect,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {loadText} from './zg27-ingress-harness';
import * as holds from '../../supabase/functions/_shared/paid-fulfillment-hold';
for(const reason of ['legacy_window_unproven','missing_projection','receipt_identity_mismatch'])for(const auditFailure of [false,true])it('confirmed charge with '+reason+' auditFailure='+auditFailure+' stays financial success, not access activation',async()=>{
 const source=readFileSync('supabase/functions/admin-manual-charge/index.ts','utf8');
 const start=source.indexOf('        // Grant access via centralized function');const end=source.indexOf('        // Notify admins about the payment',start);
 expect(start).toBeGreaterThan(0);expect(end).toBeGreaterThan(start);
 const audit=vi.fn(async(...args:any[])=>{if(auditFailure)throw Error('synthetic audit unavailable');return {error:null};}),notify=vi.fn();
 const invoke=vi.fn(async(...args:any[])=>({data:holds.paidFulfillmentHoldAck(reason),error:null}));
 const db={functions:{invoke},from:(table:string)=>{expect(table).toBe('audit_logs');return {insert:audit};}};
 const h=loadText('Deno.serve(async()=>{'+source.slice(start,end)+';notify();return new Response("wrong")})',{},
 {...holds,supabase:db,user:{id:'staff'},user_id:'buyer',payment:{id:'payment'},order:{id:'order'},orderNumber:'TEST',product_id:'product',tariff_id:'tariff',product:{name:'Synthetic'},tariff:{name:'Synthetic'},amount:25000,description:'synthetic',chargeResult:{success:true,uid:'uid'},paymentMethod:{brand:'synthetic',last4:'0000'},corsHeaders:{},notify});
 const response=await h.handler(new Request('https://synthetic.invalid'));expect(response.status).toBe(200);
 const data=await response.json();expect(data).toMatchObject({success:true,payment_status:'succeeded',manual_review:true,reason,access_pending_review:true,access_status:'pending_review',order_number:'TEST',charge_audit_recorded:!auditFailure});
 expect(data).not.toHaveProperty('activated');expect(data).not.toHaveProperty('access_granted',true);
 expect(audit).toHaveBeenCalledOnce();expect(audit.mock.calls[0][0]).toMatchObject({action:'payment.admin_manual_charge',meta:{amount:250,access_status:'pending_review',reason}});
 expect(audit.mock.calls[0][0].meta).not.toHaveProperty('access_end');expect(audit.mock.calls[0][0].meta).not.toHaveProperty('access_start');expect(notify).not.toHaveBeenCalled();
 expect(invoke.mock.calls[0][1].body.paymentId).toBe('payment');
 for(const path of ['src/components/admin/AdminChargeDialog.tsx','src/hooks/useInstallments.tsx']){
  const ui=readFileSync(path,'utf8');expect(ui).toContain('if (!data.success) throw new Error');
  expect(()=>{if(!data.success)throw new Error(data.error||'Ошибка списания');}).not.toThrow();
 }
});
