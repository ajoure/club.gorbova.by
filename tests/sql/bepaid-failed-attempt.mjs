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
 await one.unsafe(`ALTER TABLE payments_v2 ADD COLUMN error_message text,ADD COLUMN created_at timestamptz DEFAULT now();ALTER TABLE subscriptions_v2 ADD COLUMN charge_attempts int;ALTER TABLE provider_subscriptions ADD COLUMN provider text DEFAULT 'bepaid', ADD COLUMN provider_subscription_id text, ADD COLUMN user_id uuid, ADD COLUMN last_error text,ADD COLUMN meta jsonb DEFAULT '{}';`);
 const sub=(await one`INSERT INTO subscriptions_v2(order_id,user_id,product_id,tariff_id,status) VALUES(${ids.order},${ids.user},${ids.product},${ids.tariff},'active') RETURNING id`)[0].id;
 await one`INSERT INTO provider_subscriptions(order_id,subscription_v2_id,user_id,state,provider_subscription_id) VALUES(${ids.order},${sub},${ids.user},'active','synthetic-provider')`;
 await one.unsafe(readFileSync('supabase/migrations/20261224100000_record_bepaid_failed_attempt.sql','utf8'));
 const failureAt=new Date(Date.now()-3600000).toISOString(),successAt=new Date(Date.now()-1800000).toISOString();
 const call=(db,uid='failed-1',at=failureAt)=>db`SELECT record_bepaid_failed_attempt_v1(${sub},'synthetic-provider',${uid},25000,'BYN',${at},'declined') result`;
 await Promise.all([call(one),call(two)]);
 assert.equal((await one`SELECT count(*)::int n FROM payments_v2 WHERE provider_payment_id='failed-1'`)[0].n,1);
 assert.equal((await one`SELECT status FROM subscriptions_v2 WHERE id=${sub}`)[0].status,'past_due');
 assert.equal((await one`SELECT state FROM provider_subscriptions`)[0].state,'failed_attempt');
 await one`INSERT INTO payments_v2(order_id,user_id,amount,currency,status,provider,provider_payment_id,paid_at) VALUES(${ids.order},${ids.user},250,'BYN','succeeded','bepaid','later-success',${successAt})`;
 await one`UPDATE subscriptions_v2 SET status='active' WHERE id=${sub}`;
 assert.equal((await call(one,'historical-failure'))[0].result.stale,true);assert.equal((await one`SELECT status FROM subscriptions_v2 WHERE id=${sub}`)[0].status,'active');
 await assert.rejects(call(one,'later-success'),/uid_conflict/);
 for(const role of ['anon','authenticated'])await assert.rejects(one.begin(async db=>{await db.unsafe('SET LOCAL ROLE '+role);await call(db);}),/permission denied/);
 await assert.rejects(call(one,'future',new Date(Date.now()+86400000).toISOString()),/invalid_failure_fact/);
 await one`DELETE FROM payments_v2 WHERE provider_payment_id='later-success'`;await one`UPDATE provider_subscriptions SET state='failed'`;assert.equal((await call(one,'terminal-late'))[0].result.stale,true);
 console.log('PASS concurrent UID dedup, past_due, provider failure, historical stale success guard, settled UID conflict, browser ACL');
}finally{await one?.end();await two?.end();if(started)execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-m','fast','-w','stop']);rmSync(dir,{recursive:true,force:true});}
