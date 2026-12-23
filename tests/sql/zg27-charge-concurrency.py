"""Synthetic local PostgreSQL only. No production connection or provider calls."""
from pathlib import Path
import concurrent.futures, subprocess, tempfile, shutil, socket, os
ROOT=Path(__file__).resolve().parents[2]; BIN=Path(os.environ.get('PG_BIN','/opt/homebrew/opt/postgresql@17/bin')); W=Path(tempfile.mkdtemp(prefix='zg27-pg-'))
sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
def run(a,**kw):return subprocess.run([str(x) for x in a],text=True,capture_output=True,**kw)
def sql(s,ok=True):
 r=run([BIN/'psql','-h',W,'-p',port,'-d','postgres','-At','-v','ON_ERROR_STOP=1'],input=s)
 if ok and r.returncode:raise AssertionError(r.stderr)
 return r
ids=[f'00000000-0000-4000-8000-{i:012d}' for i in range(1,10)]
o,u,i,j,runid=ids[:5]
def claim(source='cron',row=i,run=runid,dry='false'):
 return f"SET request.jwt.claim.role='service_role';SET ROLE service_role;SELECT claim_zg27_charge_v1('{row}','{run}','{source}',{dry});"
try:
 assert run([BIN/'initdb','-D',W/'db','-A','trust','--no-locale']).returncode==0
 assert run([BIN/'pg_ctl','-D',W/'db','-l',W/'log','-o',f"-k {W} -p {port} -c listen_addresses=''",'-w','start']).returncode==0
 sql(f"""CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
 CREATE SCHEMA auth;CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$SELECT current_setting('request.jwt.claim.role',true)$$;
 CREATE TABLE orders_v2(id uuid PRIMARY KEY,user_id uuid,meta jsonb,is_deleted boolean,status text);
 CREATE TABLE installment_payments(id uuid PRIMARY KEY,order_id uuid,user_id uuid,amount numeric,currency text,status text,due_date timestamptz,payment_number int,charge_attempts int,last_attempt_at timestamptz);
 CREATE TABLE payments_v2(order_id uuid,is_deleted boolean,status text,refunded_amount numeric);
 CREATE TABLE payment_links(status text,expires_at timestamptz,meta jsonb);
 CREATE TABLE audit_logs(actor_type text,action text,meta jsonb);
 INSERT INTO orders_v2 VALUES('{o}','{u}','{{"zg27_installment":{{}}}}',false,'partial');
 INSERT INTO installment_payments VALUES('{i}','{o}','{u}',296.67,'BYN','pending',now()-interval '2 days',2,0,NULL),('{j}','{o}','{u}',296.66,'BYN','pending',now()-interval '1 day',3,0,NULL);
 """)
 sql("ALTER TABLE orders_v2 ADD COLUMN final_price numeric DEFAULT 890;ALTER TABLE orders_v2 ADD COLUMN product_id uuid DEFAULT 'e71c0dbb-baf2-4b6c-a950-bf0f728708af';")
 sql('ALTER TABLE installment_payments ADD COLUMN payment_id uuid;ALTER TABLE payments_v2 ADD COLUMN id uuid,ADD COLUMN user_id uuid,ADD COLUMN currency text,ADD COLUMN amount numeric;')
 sql((ROOT/'supabase/migrations/20261223120000_zg27_charge_guard.sql').read_text())
 assert 'gate_closed' in sql(claim()).stdout
 assert sql('SELECT count(*) FROM zg27_charge_claims;').stdout.strip()=='0'
 for role in ['anon','authenticated']:
  assert sql(f'SET ROLE {role};UPDATE zg27_charge_release SET enabled=true;',False).returncode
  assert sql(f"SET ROLE {role};SELECT claim_zg27_charge_v1('{i}','{runid}','cron',false);",False).returncode
 sql(f"INSERT INTO zg27_charge_release(id,enabled,expires_at,allowed_ids,max_run_count,max_run_minor,max_day_count,max_day_minor) VALUES(true,true,now()+interval '1 hour',ARRAY['{i}'::uuid,'{j}'::uuid],1,29667,1,29667);")
 sql("UPDATE zg27_charge_release SET expires_at=now()-interval '1 second';")
 assert 'gate_closed' in sql(claim()).stdout
 sql("UPDATE zg27_charge_release SET expires_at=now()+interval '1 hour',allowed_ids='{}';")
 assert 'not_allowlisted' in sql(claim()).stdout
 sql(f"UPDATE zg27_charge_release SET allowed_ids=ARRAY['{i}'::uuid,'{j}'::uuid];")
 before=sql('SELECT row_to_json(i) FROM installment_payments i ORDER BY id;').stdout
 assert '"allowed": true' in sql(claim(dry='true')).stdout
 assert before==sql('SELECT row_to_json(i) FROM installment_payments i ORDER BY id;').stdout
 assert 'older_or_processing' in sql(claim(row=j)).stdout
 with concurrent.futures.ThreadPoolExecutor(2) as pool:rs=list(pool.map(lambda s:sql(claim(s)),['cron','manual']))
 assert sum('"allowed": true' in x.stdout for x in rs)==1
 assert sql('SELECT count(*) FROM zg27_charge_claims;').stdout.strip()=='1'
 assert sql(f"INSERT INTO payment_links VALUES('active',NULL,'{{\"debt_transfer\":{{\"source_order_id\":\"{o}\"}}}}');",False).returncode

 sql(f"INSERT INTO payments_v2(id,order_id,user_id,currency,amount,status,is_deleted,refunded_amount) VALUES('{ids[8]}','{o}','{u}','BYN',296.67,'processing',false,0);UPDATE installment_payments SET payment_id='{ids[8]}' WHERE id='{i}';")
 claim_id=sql("SELECT id FROM zg27_charge_claims LIMIT 1;").stdout.strip()
 auth=f"SET request.jwt.claim.role='service_role';SET ROLE service_role;SELECT authorize_zg27_dispatch_v1('{claim_id}','{ids[8]}');"
 result=sql(auth).stdout
 assert result.strip().endswith('t'),result+sql('SELECT row_to_json(i) FROM installment_payments i;SELECT row_to_json(p) FROM payments_v2 p;SELECT row_to_json(c) FROM zg27_charge_claims c;').stdout
 assert sql(auth).stdout.strip().endswith('f')
 sql(f"UPDATE payments_v2 SET status='succeeded';UPDATE installment_payments SET status='succeeded' WHERE id='{i}';")
 assert sql('SELECT state FROM zg27_charge_claims;').stdout.strip()=='settled'
 sql("TRUNCATE payments_v2;UPDATE installment_payments SET status='pending';UPDATE zg27_charge_claims SET state='unknown';")
 assert 'order_hold' in sql(claim(run=ids[5])).stdout
 sql("UPDATE zg27_charge_claims SET state='failed';UPDATE installment_payments SET status='succeeded' WHERE payment_number=2;")
 assert 'day_limit' in sql(claim(row=j,run=ids[5])).stdout
 sql('UPDATE zg27_charge_release SET max_day_count=5,max_day_minor=29667;')
 assert 'day_limit' in sql(claim(row=j,run=ids[5])).stdout
 sql(f"INSERT INTO orders_v2(id,user_id,meta,is_deleted,status) SELECT '{ids[7]}'::uuid,user_id,meta,is_deleted,status FROM orders_v2 WHERE id='{o}';UPDATE installment_payments SET order_id='{ids[7]}' WHERE id='{j}';")
 sql('UPDATE zg27_charge_release SET max_day_minor=1000000,max_day_count=50;')
 result=sql(claim(source=sql('SELECT source FROM zg27_charge_runs LIMIT 1;').stdout.strip(),row=j)).stdout
 assert 'run_limit' in result,result
 sql('UPDATE zg27_charge_release SET max_run_count=5;')
 result=sql(claim(source=sql('SELECT source FROM zg27_charge_runs LIMIT 1;').stdout.strip(),row=j)).stdout
 assert 'run_limit' in result,result
 sql(f"INSERT INTO payment_links VALUES('active',NULL,'{{\"debt_transfer\":{{\"source_order_id\":\"{o}\"}}}}');")
 sql(f"UPDATE payment_links SET meta=jsonb_build_object('debt_transfer',jsonb_build_object('source_order_id','{ids[7]}'));")
 assert 'active_repayment_link' in sql(claim(row=j,run=ids[6])).stdout
 print('PASS closed default, ACL, dry-run no writes, oldest debt, concurrent manual/cron, unknown hold, failed reserve, daily count/amount')
finally:
 run([BIN/'pg_ctl','-D',W/'db','-m','fast','-w','stop']);shutil.rmtree(W)
