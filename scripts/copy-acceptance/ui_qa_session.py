#!/usr/bin/env python3
"""Temporary loopback QA handoff. No passwords/tokens in URLs, receipts or logs."""
import argparse,datetime,json,os,signal,socket,subprocess,sys,time,urllib.request,urllib.error,uuid
from pathlib import Path
from http.server import HTTPServer,BaseHTTPRequestHandler
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from copy_api_keys import select_copy_api_keys
from deploy_copy_functions import TARGET
from copy_qa_native import native_magic_link,cleanup_test_consent_sql
from cleanup_qa_referrals import cleanup_sql
ORIGIN='https://new.gorbova.by';PORT=8772

class QaHandoffServer(HTTPServer):
 # Chrome may preconnect without sending headers. The listener timeout alone
 # does not bound BaseHTTPRequestHandler.readline(), delaying graceful cleanup.
 request_timeout=3
 def get_request(self):
  connection,address=super().get_request()
  connection.settimeout(self.request_timeout)
  return connection,address

def lit(x):return "'"+str(x).replace("'","''")+"'"
def main(args):
 if args.project_ref!=TARGET:raise RuntimeError('target_guard')
 if args.launch:
  if args.receipt.exists():raise RuntimeError('prior_run_requires_reconciliation')
  log=args.receipt.with_suffix('.worker.log');fd=os.open(log,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
  with os.fdopen(fd,'w') as stream:
   p=subprocess.Popen([sys.executable,__file__,'--project-ref',TARGET,'--receipt',str(args.receipt)],stdout=stream,stderr=stream,env=os.environ.copy(),start_new_session=True)
  print(json.dumps({'worker_pid':p.pid,'receipt':str(args.receipt),'secrets_exported':False}));return
 pat=os.environ['SUPABASE_ACCESS_TOKEN'];api='https://api.supabase.com/v1/projects/'+TARGET;base='https://'+TARGET+'.supabase.co'
 def request(url,headers,data=None,method='GET'):
  req=urllib.request.Request(url,method=method,headers=headers,data=None if data is None else json.dumps(data).encode())
  try:
   with urllib.request.urlopen(req,timeout=20) as r:return r.status,json.loads(r.read() or b'null')
  except urllib.error.HTTPError as e:
   try:body=json.loads(e.read())
   except Exception:body={}
   return e.code,body
 def mgmt(path,data=None):
  st,d=request(api+path,{'Authorization':'Bearer '+pat,'Content-Type':'application/json'},data,'POST' if data is not None else 'GET')
  if st not in (200,201,204):raise RuntimeError('management_request_failed')
  return d
 def sql(q):return mgmt('/database/query',{'query':q})
 keys=mgmt('/api-keys?reveal=true');anon,service=select_copy_api_keys(keys)
 def auth(path,data=None,method='GET',admin=False):
  key=service if admin else anon
  return request(base+'/auth/v1'+path,{'apikey':key,**({'Authorization':'Bearer '+key} if not key.startswith('sb_') else {}),'Content-Type':'application/json'},data,method)
 config=mgmt('/config/auth')
 if config.get('external_email_enabled') is not False or config.get('disable_signup') is not True or config.get('hook_custom_access_token_enabled') is not True or config.get('hook_custom_access_token_uri')!='pg-functions://postgres/public/copy_preview_access_token_hook' or config.get('security_captcha_enabled'):raise RuntimeError('closed_native_auth_required')
 readonly=sql("SELECT to_regprocedure('public.copy_preview_qa_pre_request()') IS NOT NULL AND EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticator' AND rolconfig @> ARRAY['pgrst.db_pre_request=public.copy_preview_qa_pre_request']) ready")[0]
 if readonly.get('ready') is not True:raise RuntimeError('reviewed_qa_readonly_hook_required')
 storage_fences=sql("SELECT count(*) n FROM pg_policy WHERE polname IN ('copy_qa_ro_objects_insert','copy_qa_ro_objects_update','copy_qa_ro_objects_delete','copy_qa_ro_buckets_insert','copy_qa_ro_buckets_update','copy_qa_ro_buckets_delete') AND NOT polpermissive AND polroles @> ARRAY['anon'::regrole::oid,'authenticated'::regrole::oid] AND cardinality(polroles)=2 AND ((polcmd='a' AND polqual IS NULL AND pg_get_expr(polwithcheck,polrelid)='false') OR (polcmd='w' AND pg_get_expr(polqual,polrelid)='false' AND pg_get_expr(polwithcheck,polrelid)='false') OR (polcmd='d' AND pg_get_expr(polqual,polrelid)='false' AND polwithcheck IS NULL))")[0]
 if storage_fences.get('n')!=6:raise RuntimeError('reviewed_native_storage_readonly_fences_required')
 baseline=sql("SELECT (SELECT count(*) FROM auth.users) users,(SELECT count(*) FROM public.profiles) profiles,(SELECT count(*) FROM storage.objects) objects,(SELECT count(*) FROM copy_preview.qa_users) qa,(SELECT count(*) FROM cron.job WHERE active) cron,(SELECT count(*) FROM net.http_request_queue) http,md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure)) fence")[0]
 if baseline!={'users':513,'profiles':12099,'objects':3526,'qa':0,'cron':0,'http':0,'fence':'f6eb57a1c928ccaffa3e686d8b8ef1a2'}:raise RuntimeError('baseline_drift')
 state={'state':'provisioning','target_ref':TARGET,'nonce':uuid.uuid4().hex,'pid':os.getpid(),'created_at':time.time(),'users':[],'baseline':baseline,'handoffs':0,'renewals':0,'keys_changed':False,'email_enabled':False}
 def save():
  args.receipt.write_text(json.dumps(state,indent=2)+'\n');os.chmod(args.receipt,0o600)
 if args.receipt.exists():raise RuntimeError('prior_run_requires_reconciliation')
 save();flags={'stop':False,'renew':False}
 signal.signal(signal.SIGTERM,lambda *_:flags.update(stop=True));signal.signal(signal.SIGINT,lambda *_:flags.update(stop=True));signal.signal(signal.SIGHUP,lambda *_:flags.update(renew=True))
 def owned(user,email):return user.get('email')==email and email.endswith('@example.invalid') and user.get('app_metadata',{}).get('copy_qa_run')==state['nonce']
 def renew():
  ids=[str(uuid.UUID(u['id'])) for u in state['users']]
  for u in state['users']:
   rows=sql("SELECT id::text FROM auth.users WHERE id="+lit(u['id'])+"::uuid AND email="+lit(u['email'])+" AND raw_app_meta_data->>'copy_qa_run'="+lit(state['nonce']))
   if len(rows)!=1:raise RuntimeError('renew_fixture_owner_guard')
  q='BEGIN;'
  for uid in ids:q+="DELETE FROM copy_preview.qa_users WHERE user_id="+lit(uid)+"::uuid;INSERT INTO copy_preview.qa_users(user_id,expires_at) VALUES("+lit(uid)+"::uuid,now()+interval '15 minutes');"
  sql(q+'COMMIT;');state['lease_expires_at']=time.time()+900;state['renewals']+=1;save()
 class Handler(BaseHTTPRequestHandler):
  def log_message(self,*_):pass
  def do_GET(self):
   if self.headers.get('Host')!='127.0.0.1:'+str(PORT) or self.path not in ['/student','/admin']:
    self.send_error(404);return
   kind=self.path[1:];u=next((x for x in state['users'] if x['kind']==kind),None)
   if not u or state['handoffs']>=8 or time.time()>=state.get('lease_expires_at',0):self.send_error(403);return
   try:
    st,found=auth('/admin/users/'+u['id'],admin=True)
    if st!=200 or not owned(found,u['email']):raise RuntimeError('handoff_owner_guard')
    st,link=auth('/admin/generate_link',{'type':'magiclink','email':u['email']},'POST',True)
    if st!=200:raise RuntimeError('link_generation_failed')
    linked_user,hashed=native_magic_link(link)
    if not owned(linked_user,u['email']) or linked_user.get('id')!=u['id']:raise RuntimeError('link_owner_guard')
    # Browser verifies this one-time hash through the existing guarded auth
    # facade. This server neither issues nor transfers an access/refresh session.
    transfer={'type':'gorbova-copy-qa-verify','verification':{'token_hash':hashed,'user_id':u['id']}}
    # The opaque one-time hash stays in response/script memory, never URL/DOM.
    csp_nonce=os.urandom(16).hex()
    html=('<!doctype html><meta charset="utf-8"><title>QA-вход</title><p>Передаём QA-сеанс в копию…</p><script nonce="'+csp_nonce+'">if(window.opener){window.opener.postMessage('+json.dumps(transfer)+','+json.dumps(ORIGIN)+');setTimeout(()=>window.close(),300);}else{document.querySelector("p").textContent="Откройте QA-вход со страницы копии."}</script>').encode()
    self.send_response(200);self.send_header('Content-Type','text/html; charset=utf-8');self.send_header('Cache-Control','no-store');self.send_header('X-Frame-Options','DENY');self.send_header('Referrer-Policy','no-referrer');self.send_header('Content-Security-Policy',"default-src 'none'; script-src 'nonce-"+csp_nonce+"'; frame-ancestors 'none'");self.send_header('Content-Length',str(len(html)));self.end_headers();self.wfile.write(html)
    state['handoffs']+=1;save()
   except Exception:
    state['handoff_error']='native_handoff_failed_details_suppressed';save();self.send_error(503)
 server=QaHandoffServer(('127.0.0.1',PORT),Handler);server.timeout=1
 try:
  for number,kind in enumerate(['student','admin'],1):
   email='copy-http-qa-'+state['nonce']+'-'+str(number)+'@example.invalid';u={'kind':kind,'email':email,'create_dispatching':True};state['users'].append(u);save()
   st,d=auth('/admin/users',{'email':email,'password':os.urandom(24).hex()+'Aa1!','email_confirm':True,'app_metadata':{'copy_qa_run':state['nonce']},'user_metadata':{'full_name':'Synthetic Copy QA '+kind}},'POST',True)
   if st not in (200,201) or not owned(d,email):raise RuntimeError('native_create_requires_reconciliation')
   u['id']=str(uuid.UUID(d['id']));u.pop('create_dispatching');save()
   if kind=='admin':
    # A new disposable copy-only admin; native PostgREST QA requests are read-only.
    rows=sql("INSERT INTO public.user_roles_v2(user_id,role_id) SELECT "+lit(u['id'])+"::uuid,id FROM public.roles WHERE code='admin' RETURNING user_id::text")
    if len(rows)!=1:raise RuntimeError('fixture_role_assignment_failed')
    u['admin_role_assigned']=True;save()
  renew()
  ready=sql("SELECT (SELECT count(*) FROM auth.users) users,(SELECT count(*) FROM public.profiles) profiles,(SELECT count(*) FROM storage.objects) objects,(SELECT count(*) FROM copy_preview.qa_users) qa,(SELECT count(*) FROM cron.job WHERE active) cron,(SELECT count(*) FROM net.http_request_queue) http")[0]
  if ready!={'users':515,'profiles':12101,'objects':3526,'qa':2,'cron':0,'http':0}:raise RuntimeError('fixture_ready_baseline_drift')
  state['ready_readback']=ready;state['state']='ready';save()
  while not flags['stop'] and time.time()-state['created_at']<7200:
   if flags['renew']:flags['renew']=False;renew()
   server.handle_request()
 finally:
  state['state']='cleanup';save();server.server_close()
  for u in state['users']:
   found=sql("SELECT id::text,email,raw_app_meta_data app_metadata FROM auth.users WHERE email="+lit(u['email'])+" AND raw_app_meta_data->>'copy_qa_run'="+lit(state['nonce']))
   for user in found:
    if not owned(user,u['email']):raise RuntimeError('cleanup_owner_guard')
    uid=str(uuid.UUID(user['id']));u['id']=uid;save();sql("DELETE FROM copy_preview.qa_users WHERE user_id="+lit(uid)+"::uuid")
    if u.get('admin_role_assigned'):sql("DELETE FROM public.user_roles_v2 WHERE user_id="+lit(uid)+"::uuid AND role_id IN (SELECT id FROM public.roles WHERE code='admin')")
    u['test_consent_rows_removed']=len(sql(cleanup_test_consent_sql(uid,u['email'],state['nonce'])));save()
    profiles=sql("SELECT id::text FROM public.profiles WHERE user_id="+lit(uid)+"::uuid AND email="+lit(u['email']))
    if len(profiles)!=1:raise RuntimeError('cleanup_profile_owner_guard')
    u['profile_ids']=[str(uuid.UUID(x['id'])) for x in profiles];save()
    sql(cleanup_sql(uid,u['email'],state['nonce'],state['created_at']))
    st,_=auth('/admin/users/'+uid,{'should_soft_delete':False},'DELETE',True)
    if st not in (200,204):raise RuntimeError('native_delete_requires_readback')
    for profile_id in u['profile_ids']:
     sql("DELETE FROM public.profiles WHERE id="+lit(profile_id)+"::uuid AND email="+lit(u['email'])+" AND user_id IS NULL AND NOT EXISTS(SELECT 1 FROM auth.users WHERE id="+lit(uid)+"::uuid)")
    u['delete_verified']=True;u.pop('create_dispatching',None);save()
  after=sql("SELECT (SELECT count(*) FROM auth.users) users,(SELECT count(*) FROM public.profiles) profiles,(SELECT count(*) FROM storage.objects) objects,(SELECT count(*) FROM copy_preview.qa_users) qa,(SELECT count(*) FROM cron.job WHERE active) cron,(SELECT count(*) FROM net.http_request_queue) http,md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure)) fence")[0]
  afterkeys=mgmt('/api-keys?reveal=true');state['keys_unchanged_verified']=sorted((x.get('name'),x.get('api_key')) for x in keys)==sorted((x.get('name'),x.get('api_key')) for x in afterkeys);state['cleanup_readback']=after;state['cleanup_verified']=after==baseline and state['keys_unchanged_verified'] and not any(u.get('create_dispatching') for u in state['users']);state['state']='cleaned' if state['cleanup_verified'] else 'requires_review';save()
if __name__=='__main__':
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--project-ref',required=True,choices=[TARGET]);p.add_argument('--receipt',type=Path,required=True);p.add_argument('--launch',action='store_true');args=p.parse_args()
 try:main(args)
 except BaseException as e:print(json.dumps({'state':'STOP','error_type':type(e).__name__,'details':'suppressed'}));raise SystemExit(1)
