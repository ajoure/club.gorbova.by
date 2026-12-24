// Isolated PostgreSQL; no production URL or business calls.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import{join}from'node:path';import{createServer}from'node:net';
import assert from'node:assert/strict';import postgres from'postgres';import{bootstrap,ids}from'../edge/historical-manual-fixture.mjs';
const bin=process.env.PG_TEST_BIN||'/opt/homebrew/opt/postgresql@17/bin',dir=mkdtempSync(join(tmpdir(),'replacement-pg-'));
const srv=createServer();await new Promise(r=>srv.listen(0,'127.0.0.1',r));const port=srv.address().port;await new Promise(r=>srv.close(r));let one,two,started=false;
try{
 execFileSync(join(bin,'initdb'),['-D',join(dir,'db'),'-A','trust','--no-locale']);execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-l',join(dir,'log'),'-o',`-h 127.0.0.1 -p ${port} -k ${dir}`,'-w','start']);started=true;
 one=postgres({host:'127.0.0.1',port,database:'postgres',max:1,prepare:false,types:{preciseTime:{to:1184,from:[1184],serialize:x=>x instanceof Date?x.toISOString():x,parse:x=>x}},onnotice:()=>{}});two=postgres({host:'127.0.0.1',port,database:'postgres',max:1,prepare:false,types:{preciseTime:{to:1184,from:[1184],serialize:x=>x instanceof Date?x.toISOString():x,parse:x=>x}},onnotice:()=>{}});
 await one.unsafe(bootstrap);
 await one.unsafe(`CREATE TABLE installment_payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),order_id uuid,user_id uuid,currency text,amount numeric,payment_number int,status text,error_message text,updated_at timestamptz DEFAULT now(),due_date timestamptz DEFAULT now()-interval '2 days',payment_id uuid,charge_attempts int DEFAULT 0,last_attempt_at timestamptz);ALTER TABLE subscriptions_v2 ADD COLUMN next_charge_at timestamptz;ALTER TABLE orders_v2 ADD COLUMN bepaid_subscription_id text;ALTER TABLE provider_subscriptions ADD COLUMN provider text,ADD COLUMN provider_subscription_id text,ADD COLUMN next_charge_at timestamptz;`);
 await one.unsafe("UPDATE orders_v2 SET final_price=890,paid_amount=296.67,meta='{\"zg27_installment\":{}}',product_id='e71c0dbb-baf2-4b6c-a950-bf0f728708af';UPDATE payments_v2 SET amount=296.67;");
 await one.unsafe(readFileSync('supabase/migrations/20261223120000_zg27_charge_guard.sql','utf8'));
 const sub=(await one`INSERT INTO subscriptions_v2(order_id,user_id,product_id,tariff_id,status) VALUES(${ids.order},${ids.user},'e71c0dbb-baf2-4b6c-a950-bf0f728708af',${ids.tariff},'active') RETURNING *`)[0];
 await one`INSERT INTO installment_payments(order_id,user_id,currency,amount,payment_number,status) VALUES(${ids.order},${ids.user},'BYN',296.67,2,'pending'),(${ids.order},${ids.user},'BYN',296.66,3,'pending');`;
 await one.unsafe(readFileSync('supabase/migrations/20261224090000_replace_unfulfilled_installment_schedule.sql','utf8'));
 const order=(await one`SELECT updated_at FROM orders_v2 WHERE id=${ids.order}`)[0];const payments=await one`SELECT id,updated_at FROM payments_v2`;
 const graph=await one`SELECT * FROM installment_payments`;
 const quote={expected_schedule:[...graph],replacement_v1:true,contract_version:1,agreement_model:'schedule_backed_installment_v1',original_order_id:ids.order,subscription_v2_id:sub.id,paid_minor:29667,remaining_minor:59333,schedule_minor:[59333],payment_type:'one_time',fingerprint:'synthetic',preserves_purchase:true,changes_access:false};
 let providers=[];
 const call=(db,req=ids.request,q=quote)=>db`SELECT create_existing_installment_payment_link_v1(${ids.actor},${ids.order},${sub.id},${order.updated_at},${sub.updated_at},${db.json([...payments])}::jsonb,${db.json(providers)}::jsonb,${db.json(q)}::jsonb,${'a'.repeat(48)},${req},'synthetic confirmation',true) result`;
 const first=graph.find(x=>x.payment_number===2).id;
 await one`INSERT INTO zg27_charge_release(id,enabled,expires_at,allowed_ids,max_run_count,max_run_minor,max_day_count,max_day_minor) VALUES(true,true,now()+interval '1 hour',ARRAY[${first}::uuid],10,1000000,10,1000000)`;
 const claimed=(await one`SELECT claim_zg27_charge_v1(${first},gen_random_uuid(),'manual',false) result`)[0].result;assert.equal(claimed.allowed,true);
 await one`UPDATE zg27_charge_claims SET state='unknown'`;
 await one`UPDATE installment_payments SET status='pending'`;
 await assert.rejects(call(one),/repayment_uncertain_charge_hold/);assert.equal((await one`SELECT count(*)::int n FROM payment_links`)[0].n,0);
 await one`TRUNCATE zg27_charge_claims`;
 for(const role of ['anon','authenticated']){
 await assert.rejects(one.begin(async sql=>{await sql.unsafe('SET LOCAL ROLE '+role);await sql`SELECT * FROM installment_replacement_links`;}),/permission denied/);
 await assert.rejects(one.begin(async sql=>{await sql.unsafe('SET LOCAL ROLE '+role);await sql`SELECT record_installment_replacement_receipt_v1(NULL,NULL,0,NULL,NULL,NULL)`;}),/permission denied/);
 }
 await assert.rejects(call(one,ids.request,{...quote,payment_type:'subscription',schedule_minor:[29667,29666]}),/equal_payments/);
 for(const source of ['cron','manual']){
 const race=await Promise.allSettled([call(one),two`SELECT claim_zg27_charge_v1(${first},gen_random_uuid(),${source},false) result`]);
 const created=race[0].status==='fulfilled';const charged=race[1].status==='fulfilled'&&race[1].value[0].result.allowed;
 assert.notEqual(created,charged,JSON.stringify(race));
 await one.unsafe("TRUNCATE installment_replacement_links,payment_links,zg27_charge_claims;UPDATE installment_payments SET status='pending',error_message=NULL;");
 }
 const results=await Promise.all([call(one),call(two)]);assert.equal(results[0][0].result.payment_link_id,results[1][0].result.payment_link_id);
 assert.equal((await one`SELECT count(*)::int n FROM installment_payments WHERE status='cancelled'`)[0].n,2);
 const link=results[0][0].result.payment_link_id;
 const denied=(await two`SELECT claim_zg27_charge_v1(${first},gen_random_uuid(),'cron',false) result`)[0].result;assert.equal(denied.allowed,false);assert.equal(denied.reason,'debt_changed');
 const receipt=(db)=>db`SELECT record_installment_replacement_receipt_v1(${link},'synthetic-receipt',59333,'BYN',now(),NULL) result`;
 const settled=await Promise.all([receipt(one),receipt(two)]);assert.equal(settled[0][0].result.payment_id,settled[1][0].result.payment_id);
 assert.equal(Number((await one`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),890);
 assert.equal((await one`SELECT count(*)::int n FROM orders_v2`)[0].n,1);
 await one.unsafe("TRUNCATE installment_replacement_links,payment_links;DELETE FROM payments_v2 WHERE provider_payment_id='synthetic-receipt';UPDATE orders_v2 SET paid_amount=296.67,status='partial';UPDATE installment_payments SET status='pending',error_message=NULL;");
 await one`INSERT INTO provider_subscriptions(order_id,subscription_v2_id,state) VALUES(${ids.order},${sub.id},'active')`;
 providers=[...(await one`SELECT id,updated_at FROM provider_subscriptions`)];
 await assert.rejects(call(one),/repayment_live_mandate_requires_reconciliation/);
 assert.equal((await one`SELECT count(*)::int n FROM payment_links`)[0].n,0);assert.equal((await one`SELECT count(*)::int n FROM installment_payments WHERE status='pending'`)[0].n,2);
 await one`UPDATE provider_subscriptions SET state='canceled'`;
 await one`UPDATE subscriptions_v2 SET auto_renew=true WHERE id=${sub.id}`;await assert.rejects(call(one),/auto_renew_requires_review/);await one`UPDATE subscriptions_v2 SET auto_renew=false WHERE id=${sub.id}`;
 const staged=(await call(one))[0].result.payment_link_id;
 // Future service-only recovery primitive: not dispatched by a production edge path in this draft.
 await one`UPDATE installment_replacement_links SET state='cancel_pending' WHERE link_id=${staged}`;
 await one`UPDATE payment_links SET meta=jsonb_set(meta,'{repayment,checkout_state}','"cancel_pending"'::jsonb) WHERE id=${staged}`;
 await one`UPDATE provider_subscriptions SET state='active'`;
 assert.equal((await one`SELECT state FROM installment_replacement_links WHERE link_id=${staged}`)[0].state,'cancel_pending');
 assert.equal((await one`SELECT finish_installment_replacement_cancel_v1(${staged}) ok`)[0].ok,false);
 await assert.rejects(one`SELECT record_installment_replacement_receipt_v1(${staged},'early-uid',59333,'BYN',now(),NULL)`,/ownership_unproven/);
 await one`UPDATE provider_subscriptions SET state='canceled'`;
 assert.equal((await one`SELECT finish_installment_replacement_cancel_v1(${staged}) ok`)[0].ok,true);
 assert.equal((await one`SELECT state FROM installment_replacement_links WHERE link_id=${staged}`)[0].state,'ready');
 // Expiration never releases an uncertain ownership hold.
 await one`UPDATE installment_replacement_links SET state='unknown' WHERE link_id=${staged}`;await one`UPDATE payment_links SET expires_at=now()-interval '1 day'`;
 await assert.rejects(call(one,'00000000-0000-4000-8000-000000000099',{...quote,expected_schedule:[...(await one`SELECT * FROM installment_payments`)]}),/repayment_uncertain_replacement_hold/);
 // Two provider-bound cycles settle the original order once; wrong identity and overpayment fail closed.
 await one.unsafe("TRUNCATE installment_replacement_links,payment_links,provider_subscriptions;UPDATE orders_v2 SET final_price=1290,paid_amount=430;UPDATE payments_v2 SET amount=430;UPDATE installment_payments SET amount=430,status='pending',error_message=NULL;");providers=[];
 const q2={...quote,paid_minor:43000,remaining_minor:86000,schedule_minor:[43000,43000],payment_type:'subscription',expected_schedule:[...(await one`SELECT * FROM installment_payments`)]};
 const finite=(await call(one,ids.request,q2))[0].result.payment_link_id;
 await assert.rejects(one`SELECT record_installment_replacement_receipt_v1(${finite},'finite-a',43000,'BYN',now(),'wrong')`,/receipt_amount/);
 await one`UPDATE installment_replacement_links SET provider_subscription_id='synthetic-provider' WHERE link_id=${finite}`;
 await assert.rejects(one`UPDATE installment_replacement_links SET provider_subscription_id='other-provider' WHERE link_id=${finite}`,/binding_immutable/);
 for(const uid of ['finite-a','finite-b'])await one`SELECT record_installment_replacement_receipt_v1(${finite},${uid},43000,'BYN',now(),'synthetic-provider')`;
 assert.equal(Number((await one`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),1290);
 await assert.rejects(one`SELECT record_installment_replacement_receipt_v1(${finite},'finite-c',43000,'BYN',now(),'synthetic-provider')`,/above_remaining/);
 // Family-aware debt counts verified historical child receipts, never another purchase.
 await one.unsafe("TRUNCATE installment_replacement_links,payment_links;DELETE FROM payments_v2 WHERE provider_payment_id IN ('finite-a','finite-b');UPDATE orders_v2 SET final_price=1290,paid_amount=430,bepaid_subscription_id='old-bank';UPDATE installment_payments SET status='pending',amount=215,error_message=NULL;");
 const child='00000000-0000-4000-8000-000000000088';
 await one`INSERT INTO orders_v2(id,user_id,profile_id,product_id,tariff_id,currency,status,final_price,bepaid_subscription_id,meta) SELECT ${child},user_id,profile_id,product_id,tariff_id,currency,'paid',430,bepaid_subscription_id,jsonb_build_object('parent_order_id',id,'source','bepaid_rebill','payment_flow','bepaid_subscription_charge','materialized_from_payment_uid','child-receipt') FROM orders_v2 WHERE id=${ids.order}`;
 await one`INSERT INTO payments_v2(order_id,user_id,amount,currency,status,provider,provider_payment_id) VALUES(${child},${ids.user},430,'BYN','succeeded','bepaid','child-receipt')`;
 payments.splice(0,payments.length,...(await one`SELECT id,updated_at FROM payments_v2`));
 const q3={...quote,paid_minor:86000,remaining_minor:43000,schedule_minor:[43000],expected_schedule:[...(await one`SELECT * FROM installment_payments`)]};
 const familyLink=(await call(one,ids.request,q3))[0].result.payment_link_id;
 await one`SELECT record_installment_replacement_receipt_v1(${familyLink},'family-last',43000,'BYN',now(),NULL)`;
 assert.equal(Number((await one`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),1290);assert.equal((await one`SELECT count(*)::int n FROM orders_v2`)[0].n,2);
 await one`UPDATE orders_v2 SET user_id=${ids.actor} WHERE id=${child}`;await assert.rejects(one`SELECT installment_replacement_family_v1(${ids.order})`,/family_identity_mismatch/);
 console.log('PASS historical child receipts included and child identity tampering rejected');
 console.log('PASS concurrent PR836 manual/cron versus replace, finite cycles provider binding and no overpayment');
 console.log('PASS real PR836 claim blocks replacement; cancelled rows reject cron; browser ACL; expired unknown holds');
 console.log('PASS staged provider activation refuses active mandate and early receipt; terminal provider required');
 console.log('PASS atomic cancel+link, unknown claim hold, unequal cents rejection, concurrent create/receipt idempotency, same original order paid');
}finally{await one?.end();await two?.end();if(started)execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-m','fast','-w','stop']);rmSync(dir,{recursive:true,force:true});}
