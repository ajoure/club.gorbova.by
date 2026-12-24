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
 await one.unsafe(`ALTER TABLE payments_v2 ADD COLUMN error_message text,ADD COLUMN created_at timestamptz DEFAULT now();ALTER TABLE subscriptions_v2 ADD COLUMN charge_attempts int,ADD COLUMN billing_type text;ALTER TABLE provider_subscriptions ADD COLUMN provider text DEFAULT 'bepaid', ADD COLUMN provider_subscription_id text, ADD COLUMN user_id uuid, ADD COLUMN last_error text,ADD COLUMN meta jsonb DEFAULT '{}';`);
 const sub=(await one`INSERT INTO subscriptions_v2(order_id,user_id,product_id,tariff_id,status) VALUES(${ids.order},${ids.user},${ids.product},${ids.tariff},'active') RETURNING id`)[0].id;
 await one`INSERT INTO provider_subscriptions(order_id,subscription_v2_id,user_id,state,provider_subscription_id) VALUES(${ids.order},${sub},${ids.user},'active','synthetic-provider')`;
 await one.unsafe(readFileSync('supabase/migrations/20261224100000_record_bepaid_failed_attempt.sql','utf8'));
 const historical='00000000-0000-4000-8000-000000000088';
 await one`INSERT INTO orders_v2(id,user_id,product_id,tariff_id,currency,status,final_price) VALUES(${historical},${ids.user},${ids.product},${ids.tariff},'BYN','paid',500)`;
 await one`UPDATE provider_subscriptions SET order_id=${historical}`; // historical order reference is not canonical identity
 const failureAt=new Date(Date.now()-3600000).toISOString(),successAt=new Date(Date.now()-1800000).toISOString();
 const call=(db,uid='failed-1',at=failureAt)=>db`SELECT record_bepaid_failed_attempt_v1(${sub},'synthetic-provider',${uid},25000,'BYN',${at},'declined') result`;
 await Promise.all([call(one),call(two)]);
 assert.equal((await one`SELECT count(*)::int n FROM payments_v2 WHERE provider_payment_id='failed-1'`)[0].n,1);
 assert.equal((await one`SELECT status FROM subscriptions_v2 WHERE id=${sub}`)[0].status,'past_due');
 assert.equal((await one`SELECT state FROM provider_subscriptions`)[0].state,'failed_attempt');
 await call(one,'newer-failure',new Date(Date.parse(failureAt)+60000).toISOString());
 assert.equal((await one`UPDATE subscriptions_v2 SET status='active' WHERE id=${sub} AND meta->>'last_failed_transaction_uid'='failed-1' RETURNING id`).length,0);
 assert.equal((await one`SELECT status FROM subscriptions_v2 WHERE id=${sub}`)[0].status,'past_due');
 await one`INSERT INTO payments_v2(order_id,user_id,amount,currency,status,provider,provider_payment_id,paid_at,meta) VALUES(${historical},${ids.user},250,'BYN','succeeded','bepaid','later-success',${successAt},'{"bepaid_subscription_id":"synthetic-provider"}'::jsonb)`;
 await one`UPDATE subscriptions_v2 SET status='active' WHERE id=${sub}`;
 assert.equal((await call(one,'historical-failure'))[0].result.stale,true);assert.equal((await one`SELECT status FROM subscriptions_v2 WHERE id=${sub}`)[0].status,'active');
 assert.equal((await call(one,'failed-1',new Date().toISOString()))[0].result.stale,true);
 await assert.rejects(call(one,'later-success'),/uid_conflict/);
 await one`UPDATE subscriptions_v2 SET meta=meta||'{"installment_count":2}'::jsonb WHERE id=${sub}`;
 const unknown=(await one`SELECT record_bepaid_failed_attempt_v1(${sub},'synthetic-provider','unknown-amount',0,'BYN',${failureAt},'declined',false) result`)[0].result;
 assert.equal(unknown.finite,true);
 assert.equal((await one`SELECT meta->>'attempted_amount_unknown' flag FROM payments_v2 WHERE id=${unknown.payment_id}`)[0].flag,'true');
 for(const role of ['anon','authenticated'])await assert.rejects(one.begin(async db=>{await db.unsafe('SET LOCAL ROLE '+role);await call(db);}),/permission denied/);
 await assert.rejects(call(one,'future',new Date(Date.now()+86400000).toISOString()),/invalid_failure_fact/);
 await one`DELETE FROM payments_v2 WHERE provider_payment_id='later-success'`;await one`UPDATE provider_subscriptions SET state='failed'`;assert.equal((await call(one,'terminal-late'))[0].result.stale,true);
 await one.unsafe(`CREATE TABLE notification_outbox(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,channel text,message_type text,idempotency_key text UNIQUE,source text,status text,meta jsonb,attempt_count int,last_attempt_at timestamptz,blocked_reason text,created_at timestamptz DEFAULT now());`);
 await one.unsafe(readFileSync('supabase/migrations/20260717184213_69e51ee0-d086-436b-87b3-df7f35436c43.sql','utf8'));
 const claim=(db)=>db`SELECT * FROM claim_notification_outbox_slot(${ids.user},'email','subscription_charge_failed',${'subscription_charge_failed:'+sub+':day:today:email'})`;
 const notices=await Promise.all([claim(one),claim(two)]);assert.equal(notices.filter(x=>x[0].claimed).length,1);
 await one`UPDATE notification_outbox SET status='sent'`;assert.equal((await claim(one))[0].claimed,false);
 console.log('PASS native outbox concurrent daily slot and sent replay suppression');
 console.log('PASS concurrent UID dedup, past_due, provider failure, historical stale success guard, settled UID conflict, browser ACL');
}finally{await one?.end();await two?.end();if(started)execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-m','fast','-w','stop']);rmSync(dir,{recursive:true,force:true});}
