#!/usr/bin/env python3
"""Temporary native Auth/RLS QA on the closed copy. Secrets stay in process memory."""
import argparse,json,os,time,uuid,signal,urllib.request,urllib.error
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from copy_api_keys import select_copy_api_keys
from deploy_copy_functions import TARGET
sys.path.insert(0,str(Path(__file__).resolve().parent))
from cleanup_qa_referrals import cleanup_sql
from storage_owner_acceptance import check_owner_storage,cleanup_storage
HOOK='pg-functions://postgres/public/copy_preview_access_token_hook'
def literal(value):return "'"+str(value).replace("'","''")+"'"
def owned(user,nonce,email):
 return isinstance(user,dict) and user.get('email')==email and email.endswith('@example.invalid') and user.get('app_metadata',{}).get('copy_qa_run')==nonce

def unresolved(users):return any(x.get('create_dispatching') or x.get('delete_dispatching') for x in users)
def failure_summary(error,stage):
 return {'test_error':'native_qa_or_rls_failed_details_suppressed','test_error_type':type(error).__name__,'test_error_stage':stage}

def run(a):
 pat=os.environ['SUPABASE_ACCESS_TOKEN'];base='https://api.supabase.com/v1/projects/'+TARGET;origin='https://'+TARGET+'.supabase.co'
 def request(url,headers,data=None,method='GET'):
  req=urllib.request.Request(url,headers=headers,data=None if data is None else json.dumps(data).encode(),method=method)
  try:
   with urllib.request.urlopen(req,timeout=15) as r:return r.status,json.loads(r.read() or b'null')
  except urllib.error.HTTPError as e:
   try:body=json.loads(e.read())
   except Exception:body={}
   return e.code,body
 def mgmt(path,data=None,method=None):
  status,body=request(base+path,{'Authorization':'Bearer '+pat,'Content-Type':'application/json'},data,method or ('GET' if data is None else 'POST'))
  if status not in (200,201,204):raise RuntimeError('management_request_failed')
  return body
 def sql(query):return mgmt('/database/query',{'query':query})
 keys=mgmt('/api-keys?reveal=true');anon,service=select_copy_api_keys(keys)
 def auth(path,data=None,method='GET',token=None,admin=False):
  key=service if admin else anon;bearer=service if admin else token or anon
  return request(origin+'/auth/v1'+path,{'apikey':key,**({'Authorization':'Bearer '+bearer} if not bearer.startswith('sb_') else {}),'Content-Type':'application/json'},data,method)
 def rest(table,query='',token=None,data=None,method='GET'):
  return request(origin+'/rest/v1/'+table+query,{'apikey':anon,'Authorization':'Bearer '+token,'Content-Type':'application/json','Prefer':'return=representation'},data,method)
 def save():
  a.receipt.write_text(json.dumps(result,indent=2)+'\n');os.chmod(a.receipt,0o600)
 if a.cleanup_only:
  result=json.loads(a.receipt.read_text())
  if result.get('pid') and result['pid']!=os.getpid():
   try:os.kill(result['pid'],0)
   except ProcessLookupError:pass
   else:raise RuntimeError('original_qa_process_live_do_not_duplicate')
  if result.get('target_ref')!=TARGET:raise RuntimeError('receipt_target_mismatch')
 else:
  proof=json.loads(a.closed_proof.read_text())
  if proof.get('target_ref')!=TARGET or proof.get('state')!='verified':raise RuntimeError('verified_closed_copy_required')
  if a.receipt.exists():raise RuntimeError('previous_qa_requires_reconciliation')
  config=mgmt('/config/auth')
  if config.get('security_captcha_enabled'):raise RuntimeError('captcha_requires_supported_qa_flow_no_bypass')
  if config.get('disable_signup') is not True or config.get('external_email_enabled') is not False or config.get('hook_custom_access_token_enabled') is not True or config.get('hook_custom_access_token_uri')!=HOOK:raise RuntimeError('closed_config_required')
  before=sql("SELECT (SELECT count(*) FROM auth.users) users,(SELECT count(*) FROM public.profiles) profiles,(SELECT count(*) FROM storage.objects) objects,(SELECT count(*) FROM copy_preview.qa_users) qa_registry,(SELECT count(*) FROM net.http_request_queue) http,(SELECT count(*) FROM cron.job WHERE active) cron;")[0]
  if before['users']!=513 or before['objects']!=3526 or before['qa_registry'] or before['http'] or before['cron']:raise RuntimeError('baseline_drift')
  result={'target_ref':TARGET,'nonce':uuid.uuid4().hex,'state':'started','pid':os.getpid(),'users':[],'checks':{},'baseline':before,'keys_changed':False,'created_at':time.time(),'auth_flow':a.auth_flow,'storage_owner':a.storage_owner};save()
 def cleanup():
  result['state']='cleanup';save()
  # Close the email entry point first, even if an interrupted run lost its passwords.
  mgmt('/config/auth',{'external_email_enabled':False},'PATCH')
  emails=[x['email'] for x in result['users']]
  for item in result['users']:
   if item.get('id'):sql("DELETE FROM copy_preview.qa_users WHERE user_id="+literal(str(uuid.UUID(item['id'])))+"::uuid")
  cleanup_storage(origin,service,sql,result,save)
  for item in result['users']:
   rows=sql("SELECT id::text,raw_app_meta_data app_metadata,email FROM auth.users WHERE email="+literal(item['email'])+" AND raw_app_meta_data->>'copy_qa_run'="+literal(result['nonce']))
   for user in rows:
    if not owned(user,result['nonce'],item['email']):raise RuntimeError('cleanup_owner_guard')
    uid=str(uuid.UUID(user['id']));item['id']=uid;item.pop('create_dispatching',None);save()
    sql("DELETE FROM copy_preview.qa_users WHERE user_id="+literal(uid)+"::uuid")
    status,found=auth('/admin/users/'+uid,admin=True)
    if status==200:
     if not owned(found,result['nonce'],item['email']):raise RuntimeError('native_cleanup_owner_guard')
     sql(cleanup_sql(uid,item['email'],result['nonce'],result['created_at']))
     item['delete_dispatching']=True;save()
     status,_=auth('/admin/users/'+uid,{'should_soft_delete':False},'DELETE',admin=True)
     if status not in (200,204):raise RuntimeError('native_delete_requires_readback')
     item['delete_verified']=True;item.pop('delete_dispatching',None);save()
    elif status!=404:raise RuntimeError('native_cleanup_read_failed')
   # Only this run's unambiguously marked synthetic profile can be removed.
   sql("DELETE FROM public.profiles WHERE email="+literal(item['email'])+" AND (user_id IS NULL OR user_id IN (SELECT id FROM auth.users WHERE raw_app_meta_data->>'copy_qa_run'="+literal(result['nonce'])+"))")
  final=sql("SELECT (SELECT count(*) FROM auth.users) users,(SELECT count(*) FROM public.profiles) profiles,(SELECT count(*) FROM storage.objects) objects,(SELECT count(*) FROM copy_preview.qa_users) qa_registry,(SELECT count(*) FROM net.http_request_queue) http,(SELECT count(*) FROM cron.job WHERE active) cron;")[0]
  after=mgmt('/config/auth');after_keys=mgmt('/api-keys?reveal=true')
  result['cleanup_readback']=final;result['email_closed_verified']=after.get('external_email_enabled') is False
  result['keys_unchanged_verified']=sorted((x.get('name'),x.get('api_key')) for x in keys)==sorted((x.get('name'),x.get('api_key')) for x in after_keys)
  if result.get('cleanup_error'):
   result.setdefault('cleanup_history',[]).append(result.pop('cleanup_error'))
  result['cleanup_verified']=final==result['baseline'] and result['email_closed_verified'] and result['keys_unchanged_verified'] and not unresolved(result['users']);save()
 try:
  if not a.cleanup_only:
   passwords={};tokens={};refreshes={}
   for n in (1,2):
    email='copy-http-qa-'+result['nonce']+'-'+str(n)+'@example.invalid';password=os.urandom(24).hex()+'Aa1!';passwords[email]=password
    if sql("SELECT count(*) n FROM public.profiles WHERE lower(trim(email))="+literal(email))[0]['n']:raise RuntimeError('synthetic_email_collision')
    item={'email':email,'create_dispatching':True};result['users'].append(item);save()
    status,user=auth('/admin/users',{'email':email,'password':password,'email_confirm':True,'app_metadata':{'copy_qa_run':result['nonce']},'user_metadata':{'full_name':'Synthetic Copy QA '+str(n)}},'POST',admin=True)
    if 400<=status<500:item.pop('create_dispatching');item['create_rejected']=status;save()
    if status not in (200,201) or not owned(user,result['nonce'],email):raise RuntimeError('native_create_requires_readback')
    uid=str(uuid.UUID(user['id']));item['id']=uid;item.pop('create_dispatching');save()
    sql("INSERT INTO copy_preview.qa_users(user_id,expires_at) VALUES ("+literal(uid)+"::uuid,now()+interval '10 minutes')")
   if a.auth_flow=='password':
    mgmt('/config/auth',{'external_email_enabled':True},'PATCH')
    for _ in range(30):
     status,settings=auth('/settings')
     if status==200 and settings.get('external',{}).get('email') is True:break
     time.sleep(.5)
    else:raise RuntimeError('native_provider_reload_wait')
   for item in result['users']:
    if a.auth_flow=='password':
     status,session=auth('/token?grant_type=password',{'email':item['email'],'password':passwords[item['email']]},'POST')
    else:
     status,link=auth('/admin/generate_link',{'type':'magiclink','email':item['email']},'POST',admin=True)
     user=link.get('user',link)
     if status!=200 or user.get('id')!=item['id'] or not owned(user,result['nonce'],item['email']):raise RuntimeError('native_owned_link_generation_failed')
     hashed=link.get('hashed_token') or link.get('properties',{}).get('hashed_token')
     if not hashed:raise RuntimeError('native_link_missing_hash')
     status,session=auth('/verify',{'type':'magiclink','token_hash':hashed},'POST');link=None;hashed=None
    if status!=200 or session.get('user',{}).get('id')!=item['id'] or not session.get('access_token'):raise RuntimeError('native_qa_login_failed')
    tokens[item['id']]=session['access_token'];refreshes[item['id']]=session.get('refresh_token');result['checks']['login_'+str(len(tokens))]=True;save()
   first,second=result['users'];token=tokens[first['id']]
   status,body=auth('/user',token=token);result['checks']['native_get_user']=status==200 and body.get('id')==first['id']
   status,body=rest('profiles','?select=user_id&user_id=eq.'+first['id'],token);result['checks']['own_profile']=status==200 and len(body)==1 and body[0]['user_id']==first['id']
   status,body=rest('profiles','?select=user_id&user_id=eq.'+second['id'],token);result['checks']['foreign_profile_hidden']=status==200 and body==[]
   status,body=rest('profiles','?user_id=eq.'+first['id']+'&select=user_id',token,{'full_name':'Synthetic QA Self Update'},'PATCH');result['checks']['self_update']=status==200 and len(body)==1
   status,body=rest('profiles','?user_id=eq.'+second['id']+'&select=user_id',token,{'full_name':'Must Never Change'},'PATCH');result['checks']['foreign_update_zero']=status==200 and body==[]
   status,body=rest('profiles','?select=full_name&user_id=eq.'+second['id'],tokens[second['id']]);result['checks']['other_profile_unchanged']=status==200 and len(body)==1 and body[0]['full_name']=='Synthetic Copy QA 2'
   status,_=rest('user_roles','',token,{'user_id':first['id'],'role':'admin'},'POST');result['checks']['self_admin_denied']=status==403
   save()
   if not all(result['checks'].values()):raise RuntimeError('http_rls_assertion_failed')
   if a.storage_owner:check_owner_storage(origin,anon,result['users'],tokens,rest,sql,result,save)
   sql("DELETE FROM copy_preview.qa_users WHERE user_id="+literal(first['id'])+"::uuid")
   status,_=rest('profiles','?select=id&limit=0',token);result['checks']['removed_qa_immediately_denied']=status==403
   status,refresh=auth('/token?grant_type=refresh_token',{'refresh_token':refreshes[first['id']]},'POST')
   result['checks']['removed_qa_refresh_denied']=status==403 and not refresh.get('access_token');save()
 except Exception as error:
  result.update(failure_summary(error,result.get('current_stage','native_auth_rls')));save()
 finally:
  try:cleanup()
  except Exception:result['cleanup_error']='requires_same_run_reconciliation_no_new_users';save()
 result['state']='verified' if result.get('cleanup_verified') and not result.get('test_error') and not result.get('cleanup_error') and (a.cleanup_only or all(result['checks'].values())) else 'requires_review';save()
 print(json.dumps({'target_ref':TARGET,'state':result['state'],'checks':result.get('checks'),'cleanup_readback':result.get('cleanup_readback'),'cleanup_verified':result.get('cleanup_verified'),'test_error':result.get('test_error'),'test_error_type':result.get('test_error_type'),'test_error_stage':result.get('test_error_stage'),'cleanup_error':result.get('cleanup_error'),'passwords_or_tokens_exposed':False,'keys_changed':False}))
 if result['state']!='verified':raise SystemExit(1)

def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--project-ref',required=True,choices=[TARGET]);p.add_argument('--receipt',type=Path,required=True);p.add_argument('--closed-proof',type=Path);p.add_argument('--cleanup-only',action='store_true');p.add_argument('--auth-flow',choices=['password','admin_link'],default='password');p.add_argument('--storage-owner',action='store_true');a=p.parse_args()
 if not a.cleanup_only and not a.closed_proof:p.error('closed_proof_required')
 if a.storage_owner and a.auth_flow!='admin_link':p.error('storage_qa_requires_closed_email_provider_admin_link_flow')
 run(a)
if __name__=='__main__':
 def terminate(signum,frame):raise SystemExit(124)
 signal.signal(signal.SIGTERM,terminate)
 signal.signal(signal.SIGINT,terminate)
 try:main()
 except Exception as e:print(json.dumps({'state':'STOP','error_type':type(e).__name__,'reason':str(e) if isinstance(e,RuntimeError) else 'details_suppressed'}));raise SystemExit(1)
