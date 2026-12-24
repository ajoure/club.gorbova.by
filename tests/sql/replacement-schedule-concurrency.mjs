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
 await one.unsafe(`CREATE TABLE installment_payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),order_id uuid,user_id uuid,currency text,amount numeric,payment_number int,status text,error_message text,updated_at timestamptz DEFAULT now());CREATE TABLE zg27_charge_claims(order_id uuid,state text);ALTER TABLE subscriptions_v2 ADD COLUMN next_charge_at timestamptz;`);
 await one.unsafe("UPDATE orders_v2 SET final_price=890,paid_amount=296.67,meta='{}';UPDATE payments_v2 SET amount=296.67;");
 const sub=(await one`INSERT INTO subscriptions_v2(order_id,user_id,product_id,tariff_id,status) VALUES(${ids.order},${ids.user},${ids.product},${ids.tariff},'active') RETURNING *`)[0];
 await one`INSERT INTO installment_payments(order_id,user_id,currency,amount,payment_number,status) VALUES(${ids.order},${ids.user},'BYN',296.67,2,'pending'),(${ids.order},${ids.user},'BYN',296.66,3,'pending');`;
 await one.unsafe(readFileSync('supabase/migrations/20261224090000_replace_unfulfilled_installment_schedule.sql','utf8'));
 const order=(await one`SELECT updated_at FROM orders_v2 WHERE id=${ids.order}`)[0];const payments=await one`SELECT id,updated_at FROM payments_v2`;
 const graph=await one`SELECT * FROM installment_payments`;
 const quote={expected_schedule:[...graph],replacement_v1:true,contract_version:1,agreement_model:'schedule_backed_installment_v1',original_order_id:ids.order,subscription_v2_id:sub.id,paid_minor:29667,remaining_minor:59333,schedule_minor:[59333],payment_type:'one_time',fingerprint:'synthetic',preserves_purchase:true,changes_access:false};
 const call=(db,req=ids.request,q=quote)=>db`SELECT create_existing_installment_payment_link_v1(${ids.actor},${ids.order},${sub.id},${order.updated_at},${sub.updated_at},${db.json([...payments])}::jsonb,'[]'::jsonb,${db.json(q)}::jsonb,${'a'.repeat(48)},${req},'synthetic confirmation',true) result`;
 await one`INSERT INTO zg27_charge_claims VALUES(${ids.order},'unknown')`;
 await assert.rejects(call(one),/repayment_uncertain_charge_hold/);assert.equal((await one`SELECT count(*)::int n FROM payment_links`)[0].n,0);
 await one`TRUNCATE zg27_charge_claims`;
 await assert.rejects(call(one,ids.request,{...quote,payment_type:'subscription',schedule_minor:[29667,29666]}),/equal_payments/);
 const results=await Promise.all([call(one),call(two)]);assert.equal(results[0][0].result.payment_link_id,results[1][0].result.payment_link_id);
 assert.equal((await one`SELECT count(*)::int n FROM installment_payments WHERE status='cancelled'`)[0].n,2);
 const link=results[0][0].result.payment_link_id;
 const receipt=(db)=>db`SELECT record_installment_replacement_receipt_v1(${link},'synthetic-receipt',59333,'BYN',now(),NULL) result`;
 const settled=await Promise.all([receipt(one),receipt(two)]);assert.equal(settled[0][0].result.payment_id,settled[1][0].result.payment_id);
 assert.equal(Number((await one`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),890);
 assert.equal((await one`SELECT count(*)::int n FROM orders_v2`)[0].n,1);
 console.log('PASS atomic cancel+link, unknown claim hold, unequal cents rejection, concurrent create/receipt idempotency, same original order paid');
}finally{await one?.end();await two?.end();if(started)execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-m','fast','-w','stop']);rmSync(dir,{recursive:true,force:true});}
