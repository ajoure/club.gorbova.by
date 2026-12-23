"""Run the actual additive RPC on isolated PostgreSQL with concurrent connections."""
from pathlib import Path
import concurrent.futures, json, os, shutil, socket, subprocess, tempfile
ROOT=Path(__file__).resolve().parents[2]
candidates=[Path(os.environ['PG_BIN'])] if os.environ.get('PG_BIN') else [Path(subprocess.check_output(['pg_config','--bindir'],text=True).strip()),Path('/opt/homebrew/opt/postgresql@17/bin'),*sorted(Path('/usr/lib/postgresql').glob('*/bin'),reverse=True)]
BIN=next((p for p in candidates if (p/'postgres').exists() and (p/'initdb').exists()),None)
if BIN is None: raise RuntimeError('Set PG_BIN to an installed PostgreSQL server bin directory')
WORK=Path(tempfile.mkdtemp(prefix='debt-transfer-pg-'))
sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
def run(args,**kw):return subprocess.run([str(x) for x in args],capture_output=True,text=True,**kw)
def sql(s,ok=True):
 r=run([BIN/'psql','-h',WORK,'-p',port,'-d','postgres','-v','ON_ERROR_STOP=1','-At'],input=s)
 if ok and r.returncode:raise AssertionError(r.stderr)
 return r
actor='00000000-0000-4000-8000-000000000001';user='00000000-0000-4000-8000-000000000002';order='00000000-0000-4000-8000-000000000003'
def call(req='00000000-0000-4000-8000-000000000010',total=59334,who=user):
 return f"SET request.jwt.claim.role='service_role'; SET ROLE service_role; SELECT public.create_installment_debt_transfer_link_v1('{actor}','{order}','{who}',{total},2,'{req}','{'a'*48}','synthetic test',true);"
def reset():sql('TRUNCATE payment_links,audit_logs;')
try:
 r=run([BIN/'initdb','-D',WORK/'db','-A','trust','--no-locale']);assert r.returncode==0,r.stderr
 r=run([BIN/'pg_ctl','-D',WORK/'db','-l',WORK/'server.log','-o',f"-k {WORK} -p {port} -c listen_addresses=''",'-w','start']);assert r.returncode==0,r.stderr
 sql(f"""
 CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
 CREATE SCHEMA auth; CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT current_setting('request.jwt.claim.role',true) $$;
 CREATE FUNCTION public.has_admin_section_access(uuid,text,text) RETURNS boolean LANGUAGE sql AS $$SELECT $1='{actor}'::uuid$$;
 CREATE TABLE orders_v2(id uuid PRIMARY KEY,user_id uuid,status text,currency text,is_deleted boolean default false,product_id uuid,tariff_id uuid,meta jsonb default '{{}}',paid_amount numeric,final_price numeric,updated_at timestamptz default now(),responsible_user_id uuid);
 CREATE TABLE payments_v2(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),order_id uuid,user_id uuid,currency text,status text,is_deleted boolean default false,refunded_amount numeric default 0,amount numeric,provider text,provider_payment_id text);
 CREATE TABLE installment_payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),order_id uuid,user_id uuid,currency text,status text);
 CREATE TABLE payment_links(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,product_id uuid,tariff_id uuid,amount bigint,currency text,payment_type text,provider text,provider_mode text,status text,url_token text,public_url text,max_uses int,expires_at timestamptz,created_by uuid,responsible_user_id uuid,description text,meta jsonb,created_at timestamptz DEFAULT now());
 CREATE TABLE audit_logs(actor_type text,actor_user_id uuid,action text,target_user_id uuid,meta jsonb);
 INSERT INTO orders_v2(id,user_id,status,currency,product_id,tariff_id,paid_amount,final_price) VALUES('{order}','{user}','partial','BYN',gen_random_uuid(),gen_random_uuid(),296.67,890);
 INSERT INTO payments_v2(order_id,user_id,currency,status,amount,provider,provider_payment_id) VALUES('{order}','{user}','BYN','succeeded',296.67,'bepaid','synthetic-receipt');
 INSERT INTO installment_payments(order_id,user_id,currency,status) VALUES('{order}','{user}','BYN','pending');
 """)
 sql((ROOT/'supabase/migrations/20261223103000_installment_debt_transfer_link.sql').read_text())
 before=sql("SELECT md5(row_to_json(o)::text) FROM orders_v2 o;").stdout
 with concurrent.futures.ThreadPoolExecutor(2) as pool:r=list(pool.map(lambda _:sql(call()),range(2)))
 assert sql('SELECT count(*) FROM payment_links;').stdout.strip()=='1'
 assert sql('SELECT count(*) FROM audit_logs;').stdout.strip()=='1'
 assert sql("SELECT meta#>>'{debt_transfer,rounding_minor}' FROM payment_links;").stdout.strip()=='1'
 assert before==sql("SELECT md5(row_to_json(o)::text) FROM orders_v2 o;").stdout
 reset()
 requests=['00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000012']
 with concurrent.futures.ThreadPoolExecutor(2) as pool:r=list(pool.map(lambda req:sql(call(req),False),requests))
 assert sorted(x.returncode==0 for x in r)==[False,True]
 assert sql('SELECT count(*) FROM payment_links;').stdout.strip()=='1'
 reset()
 for statement in [call(total=59333),call(total=59336),call(who=actor),call().replace('true);','false);')]:assert sql(statement,False).returncode!=0
 assert sql('SELECT count(*) FROM payment_links;').stdout.strip()=='0'
 assert sql("SET ROLE anon; SELECT public.create_installment_debt_transfer_link_v1(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);",False).returncode!=0
 sql("UPDATE installment_payments SET status='processing';")
 assert sql(call(),False).returncode!=0
 print('PASS: real PostgreSQL parallel same request, competing requests, original unchanged, exact cents, ownership, rounding bounds, acknowledgment, processing hold, ACL')
finally:
 run([BIN/'pg_ctl','-D',WORK/'db','-m','fast','-w','stop'])
 shutil.rmtree(WORK)
