import { readFileSync } from 'node:fs';
const { PGlite } = await import(process.env.PGLITE_MODULE_PATH || '@electric-sql/pglite');
const db = new PGlite();
const sql = readFileSync(new URL('../../supabase/migrations/20261118192000_zg27_eligibility.sql', import.meta.url), 'utf8');
await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
 CREATE TABLE public.profiles(id uuid PRIMARY KEY,user_id uuid);
 CREATE TABLE public.products_v2(id uuid PRIMARY KEY,code text);
 CREATE TABLE public.orders_v2(id uuid PRIMARY KEY,user_id uuid,profile_id uuid,product_id uuid,status text,is_deleted boolean,is_trial boolean,meta jsonb DEFAULT '{}',purchase_snapshot jsonb DEFAULT '{}',final_price numeric,deal_date timestamptz,currency text);
 CREATE TABLE public.payments_v2(id uuid,order_id uuid,status text,is_deleted boolean,refunded_amount numeric,transaction_type text,amount numeric,currency text);
 CREATE TABLE public.entitlements(id uuid,user_id uuid,profile_id uuid,product_id uuid,product_code text,status text,meta jsonb DEFAULT '{}',order_id uuid);
 CREATE TABLE public.subscriptions_v2(id uuid,user_id uuid,profile_id uuid,product_id uuid,order_id uuid,status text,is_trial boolean,access_start_at timestamptz,meta jsonb DEFAULT '{}');`);
await db.exec('GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;');
await db.exec(sql);
await db.exec(sql); // The function migration must be replay-safe.
await db.exec('CREATE SCHEMA private; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY); CREATE ROLE sandbox_exec_hdjgkjceownmmnrqqtuz; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO sandbox_exec_hdjgkjceownmmnrqqtuz;');
await db.exec(`CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT current_setting('role',true) $$; GRANT USAGE ON SCHEMA auth TO service_role,sandbox_exec_hdjgkjceownmmnrqqtuz;`);
await db.exec(readFileSync(new URL('../../supabase/migrations/20261201110000_historical_cb_participation.sql', import.meta.url), 'utf8'));
const user='00000000-0000-4000-8000-000000000001';
const profile='00000000-0000-4000-8000-000000000002';
const other='00000000-0000-4000-8000-000000000003';
const cb='7101ed3c-7839-4a74-ad95-aa0660369b22';
const old='73c29914-63a3-4f4f-ac42-9f5287e58696';
const product='e71c0dbb-baf2-4b6c-a950-bf0f728708af';
const order='00000000-0000-4000-8000-000000000010';
const checks=[];
async function reset(){ await db.exec('TRUNCATE profiles,products_v2,orders_v2,payments_v2,entitlements,subscriptions_v2 CASCADE;'); await db.query('INSERT INTO profiles VALUES($1,$2)',[profile,user]); await db.query('INSERT INTO products_v2 VALUES($1,$2)',[cb,'cb20']); }
async function result(actor=user, prod=product){ await db.exec('SET ROLE service_role'); try { return (await db.query('SELECT zg27_purchase_eligibility_v1($1,$2) result',[actor,prod])).rows[0].result; } finally { await db.exec('RESET ROLE'); } }
async function expectCategory(name,expected,actor=user,prod=product){ const r=await result(actor,prod); if(r.category!==expected || r.eligible!==(expected==='first'||expected==='repeat')) throw Error(name+JSON.stringify(r)); checks.push(name); }
async function enroll(pid=cb,meta={},actor=user,status='expired',oid=null){ await db.query('INSERT INTO entitlements(user_id,product_id,status,meta,order_id) VALUES($1,$2,$3,$4,$5)',[actor,pid,status,meta,oid]); }
async function paid(meta={},actor=user,pid=cb,price=100){ await db.query("INSERT INTO orders_v2(id,user_id,product_id,status,final_price,deal_date,currency,meta) VALUES($1,$2,$3,'paid',$4,'2025-01-01','BYN',$5)",[order,actor,pid,price,meta]); }
await reset(); await expectCategory('outsider','not_eligible'); await expectCategory('anonymous','not_eligible',null);
await enroll(); await expectCategory('expired full-course enrollment counts','first');
await enroll(old); await expectCategory('historic old-ZG enrollment -> repeat','repeat');
await expectCategory('foreign recipient cannot borrow eligibility','not_eligible',other);
await expectCategory('wrong product cannot reuse capability','not_eligible',user,old);
await reset(); await enroll(old); await expectCategory('old-ZG alone lacks CB','not_eligible');
await reset(); await enroll(cb,{historical_purchase_type:'module_only_standalone'}); await expectCategory('standalone module is not full course','not_eligible');
await reset(); await enroll(cb,{granted_by:'rule_engine_product_access'}); await expectCategory('unproved derived access is not enrollment','not_eligible');
await reset(); await enroll(cb,{},user,'revoked'); await expectCategory('revoked enrollment excluded','not_eligible');
await reset(); await paid(); await expectCategory('unverified paid deal lacks receipt','not_eligible');
await db.query("INSERT INTO payments_v2(order_id,status,amount,currency) VALUES($1,'succeeded',100,'BYN')",[order]); await expectCategory('confirmed receipt','first');
await db.query('UPDATE payments_v2 SET refunded_amount=10'); await expectCategory('refunded receipt excluded','not_eligible');
await reset(); await paid({import_source:'patch4',gc_deal_id:'legacy-deal'}); await expectCategory('GetCourse historical import','first');
await db.query('UPDATE orders_v2 SET user_id=NULL,profile_id=$1',[profile]); await expectCategory('profile-only imported order resolves recipient','first');
await reset(); await paid({import_source:'csv_active_import',source_file:'synthetic.csv',source_row_num:5}); await expectCategory('confirmed CSV history','first');
await reset(); await paid({import_source:'revision_7101ed3c'}); await expectCategory('reviewed CB revision import','first');
await reset(); await paid({import_source:'unknown'}); await expectCategory('unknown import is not purchase proof','not_eligible');
await reset(); await enroll(cb,{is_test:true}); await expectCategory('test enrollment excluded','not_eligible');
await reset(); await paid({import_source:'patch4',gc_deal_id:'x',is_trial:true}); await db.query('UPDATE orders_v2 SET is_trial=true'); await expectCategory('trial import excluded','not_eligible');
await reset(); await db.query("INSERT INTO entitlements(user_id,product_code,status) VALUES($1,'cb20','expired')",[user]); await expectCategory('legacy product-code enrollment','first');
await reset(); await db.query("INSERT INTO subscriptions_v2(user_id,product_id,status,is_trial,access_start_at) VALUES($1,$2,'superseded',false,'2025-01-01')",[user,cb]); await expectCategory('superseded enrollment remains history','first');
await db.exec('TRUNCATE subscriptions_v2'); await db.query("INSERT INTO subscriptions_v2(user_id,product_id,status,is_trial,access_start_at) VALUES($1,$2,'expired',true,'2025-01-01')",[user,cb]); await expectCategory('trial subscription excluded','not_eligible');
await reset(); await db.query("INSERT INTO orders_v2(id,user_id,product_id,status,meta) VALUES($1,$2,$3,'pending','{}')",[order,user,cb]); await enroll(cb,{},user,'active',order); await expectCategory('pending payment is not confirmed enrollment','not_eligible');
for(const role of ['anon','authenticated']){
 const r=await db.query("SELECT has_function_privilege($1,'public.zg27_purchase_eligibility_v1(uuid,uuid)','EXECUTE') allowed",[role]); if(r.rows[0].allowed)throw Error('public role capability leak');checks.push(role+' cannot call service proof');
}

// Owner-confirmed history is separate from all purchase, payment and access records.
await reset();
await db.query('INSERT INTO auth.users VALUES($1),($2)',[user,other]);
await paid({historical_purchase_type:'module_only_standalone'});
await expectCategory('module-only order alone remains excluded','not_eligible');
const snapshotSql = `SELECT jsonb_build_array((SELECT jsonb_agg(to_jsonb(t)) FROM orders_v2 t),
 (SELECT jsonb_agg(to_jsonb(t)) FROM payments_v2 t),(SELECT jsonb_agg(to_jsonb(t)) FROM entitlements t),
 (SELECT jsonb_agg(to_jsonb(t)) FROM subscriptions_v2 t)) snapshot`;
const before=JSON.stringify((await db.query(snapshotSql)).rows[0].snapshot);
async function record(key='synthetic-confirm-owner-v1', actor=user, prof=profile, prod=cb, evidence='https://evidence.invalid/message/1') {
 return (await db.query('SELECT private.record_historical_cb_participation_v1($1,$2,$3,$4,$5,$6,$7) result',
 [key,actor,prof,prod,evidence,'synthetic-owner-approval','synthetic-operator'])).rows[0].result;
}
async function denied(name, action) { try { await action(); } catch { checks.push(name); return; } throw Error('accepted invalid action: '+name); }
await denied('foreign profile confirmation refused',()=>record('synthetic-foreign-owner-v1',other));
await denied('non-CB product confirmation refused',()=>record('synthetic-wrong-product-v1',user,profile,old));
await denied('missing evidence refused',()=>record('synthetic-empty-evidence-v1',user,profile,cb,''));
const c=await record(); if(!c.created)throw Error('confirmation not created');
await expectCategory('audited independent participation gives first category','first');
await expectCategory('confirmation cannot be borrowed','not_eligible',other);
await expectCategory('confirmation cannot authorize another target product','not_eligible',user,old);
await expectCategory('confirmation never authorizes anonymous user','not_eligible',null);
if((await record()).created)throw Error('confirmation duplicate');checks.push('same operation replays without another audit');
await denied('changed evidence idempotency conflict',()=>record('synthetic-confirm-owner-v1',user,profile,cb,'https://evidence.invalid/message/2'));
await denied('confirmation cannot be edited',()=>db.query("UPDATE private.historical_cb_participation_confirmations SET evidence_ref='https://changed.invalid' WHERE id=$1",[c.id]));
await denied('confirmation cannot be deleted',()=>db.query('DELETE FROM private.historical_cb_participation_confirmations WHERE id=$1',[c.id]));
await denied('audit cannot be altered',()=>db.exec("UPDATE private.historical_cb_participation_audit SET operator_ref='different'"));
await db.query('UPDATE profiles SET user_id=$1 WHERE id=$2',[other,profile]);await expectCategory('profile reassignment invalidates confirmation','not_eligible');
await db.query('UPDATE profiles SET user_id=$1 WHERE id=$2',[user,profile]);
await db.exec('GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;');
await db.exec('SET ROLE service_role');
await expectCategory('actual service role resolves helper without private schema usage','first');
await db.exec('SET ROLE service_role');
await denied('service cannot read private confirmation table',()=>db.exec('SELECT * FROM private.historical_cb_participation_confirmations'));
await db.exec('RESET ROLE');
await db.exec('SET ROLE sandbox_exec_hdjgkjceownmmnrqqtuz');
if((await db.query('SELECT public.has_confirmed_historical_cb_participation_v1($1) allowed',[user])).rows[0].allowed)throw Error('sandbox confirmation leak');
await db.exec('RESET ROLE');checks.push('production default sandbox EXECUTE cannot reveal confirmation');
if(before!==JSON.stringify((await db.query(snapshotSql)).rows[0].snapshot))throw Error('confirmation mutated business rows');
checks.push('orders payments entitlements subscriptions unchanged');
await enroll(old);await expectCategory('real old-ZG evidence still required for repeat','repeat');
await db.exec('TRUNCATE entitlements');
const revoke=async()=> (await db.query('SELECT private.revoke_historical_cb_participation_v1($1,$2,$3,$4,$5) result',
 [c.id,'synthetic-revoke-owner-v1','https://evidence.invalid/revoke/1','synthetic-owner-revoke','synthetic-operator'])).rows[0].result;
if(!(await revoke()).created||(await revoke()).created)throw Error('revoke idempotency failed');
checks.push('revocation once with idempotent replay');
await expectCategory('revoked confirmation closes eligibility without purchase relabeling','not_eligible');
const audits=(await db.query('SELECT count(*)::int n FROM private.historical_cb_participation_audit')).rows[0].n;
if(audits!==2)throw Error('audit not exactly confirm and revoke');checks.push('exactly one confirm and one revoke audit');
for(const role of ['anon','authenticated','service_role','sandbox_exec_hdjgkjceownmmnrqqtuz']) for(const fn of ['has_confirmed_historical_cb_participation_v1(uuid)',
 'record_historical_cb_participation_v1(text,uuid,uuid,uuid,text,text,text)',
 'revoke_historical_cb_participation_v1(uuid,text,text,text,text)']) {
 if(fn.startsWith('has_') && ['service_role','sandbox_exec_hdjgkjceownmmnrqqtuz'].includes(role))continue;
 if((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') allowed",[role,(fn.startsWith('has_')?'public.':'private.')+fn])).rows[0].allowed)throw Error('confirmation privilege leak');
 checks.push(role+' denied '+fn.split('(')[0]);
}
console.log(JSON.stringify({status:'PASS',tests:checks.length,checks},null,2)); await db.close();
