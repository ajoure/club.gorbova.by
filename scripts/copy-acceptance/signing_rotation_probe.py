#!/usr/bin/env python3
"""Hold one disposable QA JWT in memory for q887c2a old-token rejection proof.
SIGUSR1 probes old access/API credentials and a fresh native sign-in; SIGTERM cleans.
No signing changes, legal fixtures, messages or payment/provider requests.
"""
import argparse,base64,json,os,re,signal,subprocess,sys,time,urllib.request,urllib.error,uuid
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from deploy_copy_functions import TARGET
from copy_api_keys import select_copy_api_keys
from copy_qa_native import native_magic_link
from cleanup_qa_referrals import cleanup_sql

def rotation_proof_passes(proof,expected_kid,fresh_identity_matches):
 denial=proof['old_auth_http']==401 or (proof['old_auth_http']==403 and proof.get('old_auth_error_code')=='bad_jwt')
 return (denial and proof['old_token_not_expired']
   and proof['old_legacy_api_http']==401 and proof['fresh_auth_http']==200
   and fresh_identity_matches and proof['fresh_kid']==expected_kid
   and proof['fresh_profile_http']==200 and proof['fresh_profile_rows']==1)

def complete_rotation_proof_passes(proof,expected_kid,fresh_identity_matches):
 return (rotation_proof_passes(proof,expected_kid,fresh_identity_matches) and proof['old_hs_native_http']==401
   and proof.get('signing_metadata_revoked') is True and proof.get('legacy_api_disabled') is True)

def main(a):
 if a.project_ref!=TARGET:raise RuntimeError('copy_target_required')
 if a.receipt.exists():raise RuntimeError('prior_run_requires_reconciliation')
 lock=Path('/Users/fs/CodexWorkspace/Coordination/locks/supabase-'+TARGET+'.lock').read_text()
 if 'owner=codex\n' not in lock or 'task=GORBOVA-COPY-QA-APPLICATION\n' not in lock:raise RuntimeError('copy_mutex_required')
 if a.launch:
  fd=os.open(a.receipt.with_suffix('.worker.log'),os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
  with os.fdopen(fd,'w') as stream:
   proc=subprocess.Popen([sys.executable,__file__,'--project-ref',TARGET,'--expected-new-kid',a.expected_new_kid,'--receipt',str(a.receipt)],stdout=stream,stderr=stream,env=os.environ.copy(),start_new_session=True)
  print(json.dumps({'pid':proc.pid,'receipt':str(a.receipt),'secrets_exported':False}));return
 api='https://api.supabase.com/v1/projects/'+TARGET;base='https://'+TARGET+'.supabase.co';pat=os.environ['SUPABASE_ACCESS_TOKEN']
 def request(url,headers,data=None,method='GET'):
  req=urllib.request.Request(url,headers=headers,data=None if data is None else json.dumps(data).encode(),method=method)
  try:
   with urllib.request.urlopen(req,timeout=12) as r:return r.status,json.loads(r.read() or b'null')
  except urllib.error.HTTPError as e:
   try:error=json.loads(e.read());code=error.get('error_code',error.get('code'))
   except Exception:code=None
   return e.code,{'error_code':code if isinstance(code,str) and re.fullmatch('[a-z0-9_]{1,64}',code) else None}
 def mgmt(path,data=None):
  st,d=request(api+path,{'Authorization':'Bearer '+pat,'Content-Type':'application/json'},data,'POST' if data is not None else 'GET')
  if st not in (200,201,204):raise RuntimeError('management_request_failed')
  return d
 def sql(q):return mgmt('/database/query',{'query':q})
 keys=mgmt('/api-keys?reveal=true');pub,secret=select_copy_api_keys(keys,require_new=True)
 legacy=next(x['api_key'] for x in keys if x.get('name')=='service_role')
 def native(path,data=None,method='GET',token=None,admin=False):
  headers={'apikey':secret if admin else pub,'Content-Type':'application/json'}
  if token:headers['Authorization']='Bearer '+token
  return request(base+path,headers,data,method)
 config=mgmt('/config/auth')
 if config.get('disable_signup') is not True or config.get('external_email_enabled') is not False or config.get('hook_custom_access_token_enabled') is not True or config.get('hook_custom_access_token_uri')!='pg-functions://postgres/public/copy_preview_access_token_hook':raise RuntimeError('native_closed_auth_required')
 guards=sql("SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticator' AND rolconfig @> ARRAY['pgrst.db_pre_request=public.copy_preview_qa_pre_request']) readonly,(SELECT count(*) FROM pg_policy WHERE polname IN ('copy_qa_ro_objects_insert','copy_qa_ro_objects_update','copy_qa_ro_objects_delete','copy_qa_ro_buckets_insert','copy_qa_ro_buckets_update','copy_qa_ro_buckets_delete') AND NOT polpermissive AND polroles @> ARRAY['anon'::regrole::oid,'authenticated'::regrole::oid] AND cardinality(polroles)=2 AND ((polcmd='a' AND polqual IS NULL AND pg_get_expr(polwithcheck,polrelid)='false') OR (polcmd='w' AND pg_get_expr(polqual,polrelid)='false' AND pg_get_expr(polwithcheck,polrelid)='false') OR (polcmd='d' AND pg_get_expr(polqual,polrelid)='false' AND polwithcheck IS NULL))) storage_fences,(SELECT count(*) FROM storage.buckets WHERE public) public_buckets,md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure)) scheduler_fence")[0]
 if guards!={'readonly':True,'storage_fences':6,'public_buckets':0,'scheduler_fence':'f6eb57a1c928ccaffa3e686d8b8ef1a2'}:raise RuntimeError('reviewed_copy_fences_required')
 signing=mgmt('/config/auth/signing-keys')
 hs_keys=[x for x in signing.get('keys',[]) if x.get('algorithm')=='HS256']
 if len(hs_keys)!=1:raise RuntimeError('one_legacy_hs_signing_key_required')
 hs_id=hs_keys[0]['id']
 if not any(x.get('id')==a.expected_new_kid and x.get('algorithm')=='ES256' and x.get('status')=='standby' for x in signing.get('keys',[])):raise RuntimeError('expected_new_key_must_still_be_standby')
 baseline=sql("SELECT (SELECT count(*) FROM auth.users) users,(SELECT count(*) FROM public.profiles) profiles,(SELECT count(*) FROM storage.objects) objects,(SELECT count(*) FROM copy_preview.qa_users) qa,(SELECT count(*) FROM cron.job WHERE active) cron,(SELECT count(*) FROM net.http_request_queue) http")[0]
 if baseline!={'users':513,'profiles':12099,'objects':3526,'qa':0,'cron':0,'http':0}:raise RuntimeError('baseline_drift')
 nonce=uuid.uuid4().hex;email='copy-http-qa-'+nonce+'-1@example.invalid';uid=None
 state={'target_ref':TARGET,'authorization':'q887c2a','pid':os.getpid(),'nonce':nonce,'email':email,'created_at':time.time(),'state':'create_dispatching','baseline':baseline,'probes':[],'signing_changes_by_worker':0}
 def save():a.receipt.write_text(json.dumps(state,indent=2)+'\n');os.chmod(a.receipt,0o600)
 flags={'stop':False,'probe':False};signal.signal(signal.SIGTERM,lambda *_:flags.update(stop=True));signal.signal(signal.SIGINT,lambda *_:flags.update(stop=True));signal.signal(signal.SIGUSR1,lambda *_:flags.update(probe=True))
 def own():
  rows=sql("SELECT id::text FROM auth.users WHERE email='"+email+"' AND raw_app_meta_data->>'copy_qa_run'='"+nonce+"'")
  if len(rows)!=1:raise RuntimeError('fixture_owner_guard')
  return str(uuid.UUID(rows[0]['id']))
 def renew():
  if own()!=uid:raise RuntimeError('lease_owner_guard')
  sql("BEGIN; DELETE FROM copy_preview.qa_users WHERE user_id='"+uid+"';INSERT INTO copy_preview.qa_users(user_id,expires_at) VALUES('"+uid+"',now()+interval '15 minutes');COMMIT;")
 def signin():
  st,d=native('/auth/v1/admin/generate_link',{'type':'magiclink','email':email},'POST',admin=True)
  if st!=200:raise RuntimeError('native_link_failed')
  user,hashed=native_magic_link(d)
  if user.get('id')!=uid or user.get('email')!=email or user.get('app_metadata',{}).get('copy_qa_run')!=nonce:raise RuntimeError('native_link_owner_guard')
  st,d=native('/auth/v1/verify',{'type':'magiclink','token_hash':hashed},'POST')
  if st!=200 or not isinstance(d.get('access_token'),str):raise RuntimeError('native_signin_failed')
  return d['access_token']
 def claims(token,index):return json.loads(base64.urlsafe_b64decode(token.split('.')[index]+'==='))
 save()
 try:
  st,d=native('/auth/v1/admin/users',{'email':email,'password':os.urandom(24).hex()+'Aa1!','email_confirm':True,'app_metadata':{'copy_qa_run':nonce},'user_metadata':{'full_name':'Synthetic signing QA'}},'POST',admin=True)
  if st not in (200,201):raise RuntimeError('create_requires_reconciliation')
  uid=own();state['user_id']=uid;save();renew()
  automatic=sql("SELECT id::text FROM public.consent_logs WHERE user_id='"+uid+"' AND email='"+email+"' AND source='registration_new' AND consent_type='marketing' AND granted IS TRUE")
  if len(automatic)!=1:raise RuntimeError('automatic_fixture_count_guard')
  state['automatic_consent_ids']=[str(uuid.UUID(x['id'])) for x in automatic]
  old=signin();old_kid=claims(old,0).get('kid');old_exp=claims(old,1).get('exp')
  st,d=native('/auth/v1/user',token=old)
  current=[x for x in signing['keys'] if x.get('status')=='in_use' and x.get('algorithm')=='ES256']
  if st!=200 or d.get('id')!=uid or len(current)!=1 or old_kid!=current[0]['id'] or old_kid==a.expected_new_kid or claims(old,0).get('alg')!='ES256':raise RuntimeError('old_native_token_required')
  st,_=request(base+'/rest/v1/profiles?select=id&limit=0',{'apikey':legacy,'Authorization':'Bearer '+legacy},method='HEAD')
  if st not in (200,204):raise RuntimeError('old_api_credential_not_valid_before')
  hs_st,_=native('/rest/v1/profiles?select=id&limit=0',token=legacy,method='HEAD')
  if hs_st not in (200,204):raise RuntimeError('old_hs_signature_not_valid_before')
  state.update(state='ready_old_token_held_in_memory',old_kid=old_kid,old_token_expires_at=old_exp,old_native_verified=True,old_legacy_api_verified=True,old_hs_native_verified=True);save();renewed=time.time()
  while not flags['stop'] and time.time()-state['created_at']<3600:
   if time.time()-renewed>300:renew();renewed=time.time()
   if flags['probe']:
    flags['probe']=False
    st,old_error=native('/auth/v1/user',token=old)
    legacy_st,_=request(base+'/rest/v1/profiles?select=id&limit=0',{'apikey':legacy,'Authorization':'Bearer '+legacy},method='HEAD')
    hs_st,_=native('/rest/v1/profiles?select=id&limit=0',token=legacy,method='HEAD')
    fresh=signin();new_kid=claims(fresh,0).get('kid');fresh_st,fresh_user=native('/auth/v1/user',token=fresh)
    rest_st,rows=native('/rest/v1/profiles?select=id&user_id=eq.'+uid,token=fresh)
    remote=mgmt('/config/auth/signing-keys');remote_states={x['id']:x['status'] for x in remote['keys']}
    legacy_enabled=mgmt('/api-keys/legacy').get('enabled')
    revoked=remote_states=={a.expected_new_kid:'in_use',old_kid:'revoked',hs_id:'revoked'}
    proof={'checked_at':time.time(),'old_auth_http':st,'old_auth_error_code':old_error.get('error_code') if isinstance(old_error,dict) else None,'signing_metadata_revoked':revoked,'legacy_api_disabled':legacy_enabled is False,'old_token_not_expired':isinstance(old_exp,(int,float)) and time.time()<old_exp,'old_legacy_api_http':legacy_st,'old_hs_native_http':hs_st,'fresh_auth_http':fresh_st,'fresh_kid':new_kid,'fresh_profile_http':rest_st,'fresh_profile_rows':len(rows) if isinstance(rows,list) else None}
    identity=isinstance(fresh_user,dict) and fresh_user.get('id')==uid
    proof['old_access_and_api_pass']=rotation_proof_passes(proof,a.expected_new_kid,identity)
    proof['pass']=complete_rotation_proof_passes(proof,a.expected_new_kid,identity)
    state['probes'].append(proof);state['state']='rotation_native_acceptance_pass' if proof['pass'] else 'rotation_native_acceptance_pending';save()
   time.sleep(1)
 finally:
  state['state_before_cleanup']=state['state'];state['state']='cleanup';save()
  found=sql("SELECT id::text FROM auth.users WHERE email='"+email+"' AND raw_app_meta_data->>'copy_qa_run'='"+nonce+"'")
  for row in found:
   uid=str(uuid.UUID(row['id']));state['user_id']=uid;save()
   sql("DELETE FROM copy_preview.qa_users WHERE user_id='"+uid+"'")
   profiles=sql("SELECT id::text FROM public.profiles WHERE user_id='"+uid+"' AND email='"+email+"'")
   sql(cleanup_sql(uid,email,nonce,state['created_at']))
   ids=state.get('automatic_consent_ids',[])
   if ids:
    if len(ids)!=1:raise RuntimeError('cleanup_auto_id_count')
    removed=sql("DELETE FROM public.consent_logs WHERE id='"+str(uuid.UUID(ids[0]))+"' AND user_id='"+uid+"' AND email='"+email+"' AND source='registration_new' AND consent_type='marketing' AND granted IS TRUE RETURNING id")
    if len(removed)!=1:raise RuntimeError('cleanup_auto_row_guard')
   st,_=native('/auth/v1/admin/users/'+uid,{'should_soft_delete':False},'DELETE',admin=True)
   if st not in (200,204):raise RuntimeError('delete_requires_reconciliation')
   for profile in profiles:
    pid=str(uuid.UUID(profile['id']));sql("DELETE FROM public.profiles WHERE id='"+pid+"' AND email='"+email+"' AND user_id IS NULL AND NOT EXISTS(SELECT 1 FROM auth.users WHERE id='"+uid+"')")
  after=sql("SELECT (SELECT count(*) FROM auth.users) users,(SELECT count(*) FROM public.profiles) profiles,(SELECT count(*) FROM storage.objects) objects,(SELECT count(*) FROM copy_preview.qa_users) qa,(SELECT count(*) FROM cron.job WHERE active) cron,(SELECT count(*) FROM net.http_request_queue) http")[0]
  left=sql("SELECT count(*) n FROM public.consent_logs WHERE email='"+email+"'")[0]['n'];state['cleanup_readback']=after;state['owned_consents_remaining']=left;state['cleanup_verified']=after==baseline and left==0;state['state']='cleaned' if state['cleanup_verified'] else 'requires_review';save()
if __name__=='__main__':
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--project-ref',required=True,choices=[TARGET]);p.add_argument('--expected-new-kid',required=True,type=lambda x:str(uuid.UUID(x)));p.add_argument('--receipt',type=Path,required=True);p.add_argument('--launch',action='store_true')
 try:main(p.parse_args())
 except BaseException as e:print(json.dumps({'state':'STOP','error_type':type(e).__name__,'details':'suppressed'}));raise SystemExit(1)
