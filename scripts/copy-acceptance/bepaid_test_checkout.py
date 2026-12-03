#!/usr/bin/env python3
"""One forced-test checkout; merchant credentials and payment token stay in memory."""
import argparse,base64,datetime,hashlib,html,json,os,signal,subprocess,sys,time,urllib.request,urllib.error,urllib.parse,uuid
from pathlib import Path
from http.server import HTTPServer,BaseHTTPRequestHandler
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from deploy_copy_functions import TARGET as T
A='https://api.supabase.com/v1/projects/'+T;B='https://'+T+'.supabase.co';PORT=8874
PROVIDER='https://checkout.bepaid.by/ctp/api/checkouts';CALLBACK=B+'/functions/v1/copy-bepaid-test-callback'
def lit(x):return "'"+str(x).replace("'","''")+"'"
def payment_request(run):
 nonce=uuid.UUID(run).hex
 return {'checkout':{'test':True,'transaction_type':'payment','attempts':1,'iframe':True,'order':{'amount':100,'currency':'BYN','description':'Synthetic copy QA - TEST ONLY','tracking_id':'copy-bepaid-qa-'+nonce},'customer':{'email':'copy-bepaid-qa-'+nonce+'@example.invalid'},'settings':{'notification_url':CALLBACK,'return_url':'https://new.gorbova.by/','language':'en','auto_return':0,'customer_fields':{'read_only':['email']},'save_card_toggle':{'display':False},'another_card_toggle':{'display':False}},'payment_method':{'types':['credit_card']}}}
def require_test_config(c):
 if not isinstance(c,dict) or not (c.get('test_mode') is True or c.get('test_mode')=='true') or not str(c.get('shop_id','')).isdigit() or not isinstance(c.get('secret_key'),str) or len(c['secret_key'])<20:raise RuntimeError('copy_test_credentials_required')
 if c['secret_key']=='fenced-by-gorbova-copy':raise RuntimeError('actual_bepaid_credentials_required_copy_mask_present')
 return c

def provider_headers(headers,has_body):
 return {k:v for k,v in headers.items() if has_body or k.lower()!='content-type'}

def main(a):
 if a.project_ref!=T:raise RuntimeError('target_guard')
 lock=Path('/Users/fs/CodexWorkspace/Coordination/locks/supabase-'+T+'.lock')
 if 'task=GORBOVA-COPY-BEPAID-TEST' not in lock.read_text():raise RuntimeError('owned_target_mutex_required')
 if a.launch:
  if a.receipt.exists():raise RuntimeError('same_receipt_requires_reconciliation')
  with os.fdopen(os.open(a.receipt.with_suffix('.worker.log'),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w') as stream:
   p=subprocess.Popen([sys.executable,__file__,'--project-ref',T,'--receipt',str(a.receipt)],stdout=stream,stderr=stream,env=os.environ.copy(),start_new_session=True)
  print(json.dumps({'worker_pid':p.pid,'receipt':str(a.receipt),'provider_dispatch':'worker validates preflight first','secrets_exported':False}));return
 pat=os.environ['SUPABASE_ACCESS_TOKEN']
 def req(url,h,data=None,method='GET',provider=False):
  body=None if data is None else json.dumps(data).encode()
  q=urllib.request.Request(url,headers=h,data=body,method=method)
  # BY provider requests use the established SOCKS egress via curl; no key in argv.
  if provider:
   if urllib.parse.urlsplit(url).hostname not in ('checkout.bepaid.by','gateway.bepaid.by'):raise RuntimeError('provider_host_guard')
   h=provider_headers(h,body is not None)
   config='url = '+json.dumps(url)+'\nrequest = '+json.dumps(method)+'\n'
   for k,v in h.items():config+='header = '+json.dumps(k+': '+v)+'\n'
   if body is not None:config+='data-binary = '+json.dumps(body.decode())+'\n'
   p=subprocess.run(['curl','--config','-','--silent','--show-error','--max-time','35','--socks5-hostname','127.0.0.1:17778','--write-out','\n%{http_code}'],input=config.encode(),capture_output=True)
   if p.returncode:raise RuntimeError('provider_transport_uncertain')
   raw,code=p.stdout.rsplit(b'\n',1);return int(code),json.loads(raw)
  try:
   with urllib.request.urlopen(q,timeout=25) as x:return x.status,json.loads(x.read() or b'null')
  except urllib.error.HTTPError as e:
   try:d=json.loads(e.read())
   except Exception:d={}
   return e.code,d
 def mgmt(path,data=None):
  st,d=req(A+path,{'Authorization':'Bearer '+pat,'Content-Type':'application/json'},data,'POST' if data is not None else 'GET')
  if st not in (200,201):raise RuntimeError('management_request_failed')
  return d
 def sql(q):return mgmt('/database/query',{'query':q})
 def finance():return sql("SELECT (SELECT count(*) FROM public.orders_v2) orders,(SELECT count(*) FROM public.payments_v2) payments,(SELECT count(*) FROM public.entitlements) entitlements,(SELECT md5(string_agg(to_jsonb(t)::text,'' ORDER BY id)) FROM public.orders_v2 t) orders_hash,(SELECT md5(string_agg(to_jsonb(t)::text,'' ORDER BY id)) FROM public.payments_v2 t) payments_hash,(SELECT md5(string_agg(to_jsonb(t)::text,'' ORDER BY id)) FROM public.entitlements t) entitlements_hash,(SELECT count(*) FROM cron.job WHERE active) cron,(SELECT count(*) FROM net.http_request_queue) http")[0]
 def creds():
  rows=sql("SELECT id,config FROM public.integration_instances WHERE provider='bepaid' AND status IN ('active','connected')")
  if len(rows)!=1:raise RuntimeError('one_bepaid_instance_required')
  c=rows[0]['config']
  return require_test_config(c)
 if a.check:
  d=json.loads(a.receipt.read_text());assert d['target_ref']==T and d['state'] in ('ready','callback_verified')
  run=d['run_id'];rows=sql('SELECT transaction_uid,status,callback_count,auth_method FROM copy_preview.bepaid_test_runs WHERE run_id='+lit(run)+'::uuid');assert len(rows)==1 and rows[0]['status']=='successful'
  c=creds();h={'Authorization':'Basic '+base64.b64encode((str(c['shop_id'])+':'+c['secret_key']).encode()).decode(),'Content-Type':'application/json','Accept':'application/json','X-API-Version':'2'}
  st,tx=req('https://gateway.bepaid.by/transactions/'+urllib.parse.quote(rows[0]['transaction_uid'],safe=''),h,provider=True);tx=tx.get('transaction',{})
  assert st==200 and tx.get('test') is True and tx.get('status')=='successful' and tx.get('amount')==100 and tx.get('currency')=='BYN' and tx.get('tracking_id')==d['tracking_id']
  body={'transaction':{k:tx[k] for k in ('uid','test','status','amount','currency','type','tracking_id')}}
  if not d.get('duplicate_probe_complete'):
   st,replay=req(CALLBACK,h,body,'POST');assert st==200 and replay.get('duplicate') is True
   bad={'transaction':{**body['transaction'],'test':False}};st,denied=req(CALLBACK,h,bad,'POST');assert st==422
   unauth={k:v for k,v in h.items() if k!='Authorization'};st,denied=req(CALLBACK,unauth,body,'POST');assert st==401
   d['duplicate_probe_complete']=True
  assert finance()==d['baseline_finance']
  d.update(state='callback_verified',provider_readback={'http':200,'test':True,'status':'successful','amount':100,'currency':'BYN','tracking_matches':True},callback_readback=rows[0],real_finance_unchanged=True)
  a.receipt.write_text(json.dumps(d,indent=2)+'\n');print(json.dumps({'state':d['state'],'provider':d['provider_readback'],'callback':rows[0],'duplicate_probe_complete':True,'real_finance_unchanged':True}));return
 if a.receipt.exists():raise RuntimeError('same_receipt_requires_reconciliation')
 c=creds();run=str(uuid.uuid4());nonce=uuid.UUID(run).hex;tracking='copy-bepaid-qa-'+nonce
 baseline=finance();assert baseline['cron']==0 and baseline['http']==0
 assert sql("SELECT count(*) n FROM pg_proc WHERE oid=to_regprocedure('public.copy_bepaid_test_accept(uuid,text,text,text,integer,text,boolean,text,text)')")[0]['n']==1
 st,_=req(CALLBACK,{'Content-Type':'application/json'},{'transaction':{}},'POST');assert st==401
 state={'target_ref':T,'run_id':run,'tracking_id':tracking,'pid':os.getpid(),'state':'preflight','created_at':time.time(),'test':True,'amount':100,'currency':'BYN','baseline_finance':baseline,'credentials_source':'copy.integration_instances; values not exported','key_changes':0}
 def save():a.receipt.write_text(json.dumps(state,indent=2)+'\n');os.chmod(a.receipt,0o600)
 flags={'stop':False};signal.signal(signal.SIGTERM,lambda *_:flags.update(stop=True));signal.signal(signal.SIGINT,lambda *_:flags.update(stop=True))
 checkout_url=''
 class Handler(BaseHTTPRequestHandler):
  def log_message(self,*_):pass
  def do_GET(self):
   if self.headers.get('Host')!='127.0.0.1:'+str(PORT) or self.path!='/checkout' or not checkout_url:self.send_error(404);return
   page=('<!doctype html><meta charset="utf-8"><title>Copy bePaid TEST ONLY</title><style>body{margin:0;font:16px system-ui}header{padding:10px;background:#dcecff}iframe{border:0;width:100%;height:calc(100vh - 45px)}</style><header>bePaid · TEST ONLY · 1 BYN nominal · no real charge</header><iframe referrerpolicy="no-referrer" src="'+html.escape(checkout_url,quote=True)+'"></iframe>').encode()
   self.send_response(200);self.send_header('Content-Type','text/html; charset=utf-8');self.send_header('Cache-Control','no-store');self.send_header('Referrer-Policy','no-referrer');self.send_header('X-Frame-Options','DENY');self.send_header('Content-Length',str(len(page)));self.end_headers();self.wfile.write(page)
 server=HTTPServer(('127.0.0.1',PORT),Handler);server.timeout=1;save()
 try:
  sql('INSERT INTO copy_preview.bepaid_test_runs(run_id,tracking_id,expires_at) VALUES('+lit(run)+'::uuid,'+lit(tracking)+",now()+interval '45 minutes')")
  body=payment_request(run);assert body['checkout']['test'] is True and body['checkout']['settings']['notification_url']==CALLBACK
  state.update(state='checkout_dispatching',last_stage='checkout_dispatching');save()
  auth='Basic '+base64.b64encode((str(c['shop_id'])+':'+c['secret_key']).encode()).decode()
  st,response=req(PROVIDER,{'Authorization':auth,'Content-Type':'application/json','Accept':'application/json','X-API-Version':'2'},body,'POST',True)
  co=response.get('checkout',{});token=co.get('token');url=co.get('redirect_url')
  state.update(last_stage='checkout_response_received',checkout_http=st,checkout_has_token=isinstance(token,str),checkout_has_redirect=isinstance(url,str));save()
  if st not in (200,201) or not isinstance(token,str) or not url:raise RuntimeError('checkout_create_requires_reconciliation')
  query_status,query_body=req(PROVIDER+'/'+urllib.parse.quote(token,safe=''),{'Authorization':auth,'Accept':'application/json','X-API-Version':'2'},provider=True)
  checked=query_body.get('checkout',{})
  state.update(last_stage='checkout_get_response_received',checkout_get_http=query_status,checkout_get_test=checked.get('test') is True);save()
  if query_status!=200 or checked.get('test') is not True or checked.get('order',{}).get('amount')!=100 or checked.get('order',{}).get('currency')!='BYN' or checked.get('order',{}).get('tracking_id')!=tracking or checked.get('settings',{}).get('notification_url')!=CALLBACK:raise RuntimeError('checkout_not_verified_test_requires_reconciliation')
  if urllib.parse.urlsplit(url).scheme!='https' or urllib.parse.urlsplit(url).hostname!='checkout.bepaid.by':raise RuntimeError('checkout_redirect_host_guard')
  checkout_url=url;state.update(state='ready',checkout_http=st,provider_confirmed_test=True,checkout_token_exported=False);save()
  while not flags['stop'] and time.time()-state['created_at']<2700:server.handle_request()
 finally:
  server.server_close();latest=json.loads(a.receipt.read_text());state.update(latest)
  rows=sql('SELECT transaction_uid,status,callback_count,auth_method FROM copy_preview.bepaid_test_runs WHERE run_id='+lit(run)+'::uuid')
  if len(rows)==1 and rows[0]['status']=='successful' and state.get('state')=='callback_verified':
   removed=sql('DELETE FROM copy_preview.bepaid_test_runs WHERE run_id='+lit(run)+'::uuid AND tracking_id='+lit(tracking)+" AND test AND status='successful' RETURNING run_id::text");assert len(removed)==1
   state.update(state='cleaned',cleanup_verified=finance()==baseline,callback_final_readback=rows[0]);save()
  else:state.update(state='requires_reconciliation',failed_stage=state.get('last_stage','preflight'),same_run_not_repeated=True,callback_final_readback=rows);save()
if __name__=='__main__':
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--project-ref',required=True,choices=[T]);p.add_argument('--receipt',required=True,type=Path);p.add_argument('--launch',action='store_true');p.add_argument('--check',action='store_true');a=p.parse_args()
 try:main(a)
 except BaseException as e:print(json.dumps({'state':'STOP','error_type':type(e).__name__,'reason':str(e) if isinstance(e,RuntimeError) and str(e).replace('_','').isascii() and str(e).replace('_','').isalpha() else 'details_suppressed','details':'inspect same receipt; never replay checkout blindly'}));raise SystemExit(1)
