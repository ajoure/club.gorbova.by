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
 sql((ROOT/'supabase/migrations/20261223120000_zg27_charge_guard.sql').read_text())
 assert 'gate_closed' in sql(claim()).stdout
 assert sql('SELECT count(*) FROM zg27_charge_claims;').stdout.strip()=='0'
 for role in ['anon','authenticated']:
  assert sql(f'SET ROLE {role};UPDATE zg27_charge_release SET enabled=true;',False).returncode
  assert sql(f"SET ROLE {role};SELECT claim_zg27_charge_v1('{i}','{runid}','cron',false);",False).returncode
 sql(f"INSERT INTO zg27_charge_release(id,enabled,expires_at,allowed_ids,max_run_count,max_run_minor,max_day_count,max_day_minor) VALUES(true,true,now()+interval '1 hour',ARRAY['{i}'::uuid,'{j}'::uuid],1,29667,1,29667);")
 before=sql('SELECT row_to_json(i) FROM installment_payments i ORDER BY id;').stdout
 assert '"allowed": true' in sql(claim(dry='true')).stdout
 assert before==sql('SELECT row_to_json(i) FROM installment_payments i ORDER BY id;').stdout
 assert 'older_or_processing' in sql(claim(row=j)).stdout
 with concurrent.futures.ThreadPoolExecutor(2) as pool:rs=list(pool.map(lambda s:sql(claim(s)),['cron','manual']))
 assert sum('"allowed": true' in x.stdout for x in rs)==1
 assert sql('SELECT count(*) FROM zg27_charge_claims;').stdout.strip()=='1'
 assert sql(f"INSERT INTO payment_links VALUES('active',NULL,'{{\"debt_transfer\":{{\"source_order_id\":\"{o}\"}}}}');",False).returncode

 sql("UPDATE installment_payments SET status='pending';UPDATE zg27_charge_claims SET state='unknown';")
 assert 'order_hold' in sql(claim(run=ids[5])).stdout
 sql("UPDATE zg27_charge_claims SET state='failed';UPDATE installment_payments SET status='succeeded' WHERE payment_number=2;")
 assert 'day_limit' in sql(claim(row=j,run=ids[5])).stdout
 sql('UPDATE zg27_charge_release SET max_day_count=5,max_day_minor=29667;')
 assert 'day_limit' in sql(claim(row=j,run=ids[5])).stdout
 print('PASS closed default, ACL, dry-run no writes, oldest debt, concurrent manual/cron, unknown hold, failed reserve, daily count/amount')
finally:
 run([BIN/'pg_ctl','-D',W/'db','-m','fast','-w','stop']);shutil.rmtree(W)
