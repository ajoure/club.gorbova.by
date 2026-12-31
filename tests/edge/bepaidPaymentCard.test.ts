import {describe,it,expect} from 'vitest';
import {paymentCard} from '../../supabase/functions/_shared/bepaid-payment-card';
import {buildRebillDepsAdapter} from '../../supabase/functions/_shared/rebill/rebill_deps_adapter';
import {readFileSync} from 'node:fs';
describe('display-only bePaid card projection',()=>{
 it.each(['subscription','body','transaction'])('accepts the %s card shape without sensitive fields',source=>{
  const card={last_4:'0042',brand:'Visa',holder:'synthetic',token:'synthetic',number:'synthetic'};
  const event:any=source==='subscription'?{subscription:{card}}:source==='body'?{card}:{transaction:{credit_card:card}};
  expect(paymentCard(event.subscription?.card,event.card,event.transaction?.credit_card)).toEqual({card_last4:'0042',card_brand:'Visa'});
 });
 it('omits absent/invalid fields and a repeated empty event cannot erase stored card',()=>{
  const stored=paymentCard({last_4:'0042',brand:'Visa'});
  expect({...stored,...paymentCard(undefined,{last_4:'',brand:''})}).toEqual(stored);
  expect(paymentCard({last_4:'1234567890123456',brand:'synthetic holder'})).toEqual({});
 });
 it.each([true,false])('writes only optional card fields through the actual rebill adapter (card=%s)',async present=>{
  let row:any;const db:any={from:()=>({insert:(r:any)=>{row=r;return{select:()=>({single:async()=>({data:{id:'synthetic'},error:null})})};}})};
  await buildRebillDepsAdapter(db).insertPaymentRow({rebill_order_id:'synthetic',payment_uid:'synthetic',payment:{amount:1,paid_at:'2026-01-01',...paymentCard(present?{last_4:'0042',brand:'Visa'}:undefined)},subscriptionId:null,userId:null,profileId:null});
  expect(row.amount).toBe(1);expect(row.card_last4).toBe(present?'0042':undefined);expect(row.card_holder).toBeUndefined();
 });
 it('wires both rebill insert implementations and the link receipt to safe card projection',()=>{
  const source=readFileSync('supabase/functions/bepaid-webhook/index.ts','utf8');
  expect(source).toContain('...paymentCard(input.payment)');expect(source).toContain('...paymentCard(subscription?.card, body.card, transaction?.credit_card)');
  expect(source).toContain('delete payload.card_last4; delete payload.card_brand;');
 });
});
import ts from 'typescript';
it('repeated webhook upsert with no card preserves the existing display fields',async()=>{
 const source=readFileSync('supabase/functions/bepaid-webhook/index.ts','utf8');const start=source.indexOf('async function upsertPaymentV2(');const end=source.indexOf('\n}\n',start)+3;
 const js=ts.transpileModule(source.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const stored:any={card_last4:'0042',card_brand:'Visa'};let writes=0;
 const db:any={from:()=>({update:(patch:any)=>{writes++;Object.assign(stored,patch);return{eq:async()=>({error:null})};}})};
 const run=new Function('paymentCard','findPaymentByProviderUid',js+';return upsertPaymentV2;')(paymentCard,async()=>({id:'synthetic'}));
 await run(db,{provider_payment_id:'synthetic',card_last4:'',card_brand:null},'synthetic');
 expect(writes).toBe(1);expect(stored).toEqual({card_last4:'0042',card_brand:'Visa'});
});
