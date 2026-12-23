"""Compare the actual enriched-view plan on an isolated PostgreSQL server."""
from pathlib import Path
import json, os, shutil, socket, subprocess, tempfile
ROOT=Path(__file__).resolve().parents[2]
SERVICE=os.environ.get('INDEX_TEST_PG_SERVICE')=='1'
if SERVICE and (os.environ.get('PGHOST')!='127.0.0.1' or os.environ.get('PGDATABASE')!='payment_links_index_test'):raise RuntimeError('Service fixture requires isolated loopback test database')
BIN=None
if not SERVICE:
 candidates=[Path(os.environ['PG_BIN'])] if os.environ.get('PG_BIN') else [Path('/opt/homebrew/opt/postgresql@17/bin'),*sorted(Path('/usr/lib/postgresql').glob('*/bin'),reverse=True)]
 if not os.environ.get('PG_BIN') and shutil.which('pg_config'):candidates.append(Path(subprocess.check_output(['pg_config','--bindir'],text=True).strip()))
 BIN=next((p for p in candidates if (p/'postgres').exists()),None)
 if BIN is None:raise RuntimeError('PG_BIN must point to PostgreSQL server tools')
WORK=Path(tempfile.mkdtemp(prefix='payment-links-index-pg-'))
sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
def run(args,**kw):return subprocess.run([str(x) for x in args],capture_output=True,text=True,**kw)
def sql(s):
 args=[shutil.which('psql'),'-X','-qAt','-v','ON_ERROR_STOP=1'] if SERVICE else [BIN/'psql','-X','-qAt','-h',WORK,'-p',port,'-d','postgres','-v','ON_ERROR_STOP=1']
 r=run(args,input=s)
 if r.returncode:raise AssertionError(r.stderr)
 return r.stdout.strip()
def nodes(p):
 yield p
 for c in p.get('Plans',[]):yield from nodes(c)
def explain(q):return json.loads(sql('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+q))[0]
def summary(p):return {'ms':p['Execution Time'],'orders_scans':[{k:n.get(k) for k in ['Node Type','Index Name','Actual Loops','Actual Rows','Shared Hit Blocks']} for n in nodes(p['Plan']) if n.get('Relation Name')=='orders_v2'],'shared_hits':p['Plan'].get('Shared Hit Blocks'),'used_indexes':sorted({n['Index Name'] for n in nodes(p['Plan']) if n.get('Index Name')})}
try:
 if not SERVICE:
  r=run([BIN/'initdb','-D',WORK/'db','-A','trust','--no-locale']);assert r.returncode==0,r.stderr
  r=run([BIN/'pg_ctl','-D',WORK/'db','-l',WORK/'server.log','-o',f"-k {WORK} -p {port} -c listen_addresses=''",'-w','start']);assert r.returncode==0,r.stderr
 sql("""
 CREATE TYPE order_status AS ENUM ('paid','pending','partial');
 CREATE TABLE orders_v2(id uuid PRIMARY KEY,status order_status,created_at timestamptz,meta jsonb);
 CREATE TABLE payment_links(id uuid PRIMARY KEY,url_token text,product_id uuid,tariff_id uuid,offer_id uuid,amount bigint,currency text,payment_type text,description text,user_id uuid,status text,max_uses int,current_uses int,expires_at timestamptz,created_by uuid,created_at timestamptz,updated_at timestamptz,public_url text,provider text,provider_mode text,account_code text,profile_code text,business_stream text,responsible_user_id uuid);
 CREATE TABLE products_v2(id uuid PRIMARY KEY,name text); CREATE TABLE tariffs(id uuid PRIMARY KEY,name text);
 CREATE TABLE tariff_offers(id uuid PRIMARY KEY,button_label text); CREATE TABLE profiles(user_id uuid PRIMARY KEY,full_name text,email text);
 INSERT INTO payment_links(id,created_at) SELECT md5(i::text)::uuid,'2026-01-01'::timestamptz+i*interval '1 second' FROM generate_series(1,344)i;
 INSERT INTO orders_v2 SELECT md5(('order'||i)::text)::uuid,CASE WHEN i%2=0 THEN 'paid' ELSE 'pending' END::order_status,'2026-01-01'::timestamptz+i*interval '1 second',
   (CASE WHEN i%3=0 THEN jsonb_build_object('payment_link_id',md5(((i%344)+1)::text)::uuid::text) ELSE '{}'::jsonb END)||jsonb_build_object('synthetic_padding',repeat(md5(i::text),30)) FROM generate_series(1,6270)i;
 INSERT INTO orders_v2 VALUES(md5('null')::uuid,'pending',now(),'{"payment_link_id":null}'),(md5('number')::uuid,'pending',now(),'{"payment_link_id":42}');
 """)
 view=(ROOT/'supabase/migrations/20260830085855_sales_manager_creation_and_ui.sql').read_text()
 view=view[view.index('CREATE OR REPLACE VIEW'):view.index(') ord ON true;')+len(') ord ON true;')]
 sql(view)
 sql((ROOT/'supabase/migrations/20260418154326_ef9e7725-ddd2-4d25-8220-eb46e8b9ae30.sql').read_text())
 sql('ANALYZE orders_v2; ANALYZE payment_links;')
 q='SELECT * FROM payment_links_enriched_v ORDER BY created_at DESC LIMIT 1000'
 checksum=lambda:sql('SELECT md5(jsonb_agg(to_jsonb(v) ORDER BY id)::text) FROM payment_links_enriched_v v;')
 old=checksum(); before=explain(q)
 assert sql('SELECT sum(related_orders_count) FROM payment_links_enriched_v')=='2090'
 assert any(n.get('Relation Name')=='orders_v2' and n['Node Type']=='Seq Scan' for n in nodes(before['Plan']))
 explicit=explain("SELECT count(*) FROM orders_v2 WHERE meta ? 'payment_link_id' AND meta->>'payment_link_id'=md5('1')::uuid::text")
 assert any(n.get('Index Name')=='idx_orders_v2_payment_link_id' for n in nodes(explicit['Plan']))
 sql('BEGIN;\n'+(ROOT/'supabase/migrations/20261223113000_payment_links_order_lookup_index.sql').read_text()+'\nCOMMIT;')
 after=explain(q)
 assert any(n.get('Index Name')=='idx_orders_v2_payment_link_id_lookup' for n in nodes(after['Plan']))
 assert not any(n.get('Relation Name')=='orders_v2' and n['Node Type']=='Seq Scan' for n in nodes(after['Plan']))
 assert checksum()==old,'result changed'
 print(json.dumps({'postgres':sql('SHOW server_version'),'before_partial_only':summary(before),'after_full_index':summary(after),'partial_with_explicit_predicate':summary(explicit),'same_results':True},indent=2))
finally:
 if not SERVICE:run([BIN/'pg_ctl','-D',WORK/'db','-m','fast','-w','stop'])
 shutil.rmtree(WORK)
