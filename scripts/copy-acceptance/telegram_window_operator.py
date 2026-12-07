#!/usr/bin/env python3
"""q3a8557 preparation/15-minute window. Never starts a window during deploy.
Secrets only via keychain-vault env. Public receipts contain no payload/URLs/tokens.
"""
import argparse, datetime, hashlib, json, os, re, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request, uuid
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from deploy_copy_functions import TARGET
BOT=5460222138; NAME='copy-telegram-test-webhook'
URL=f'https://{TARGET}.supabase.co/functions/v1/{NAME}'
ROOT=Path(__file__).resolve().parents[2]
SECRET='COPY_TELEGRAM_TEST_WEBHOOK_SECRET'; NONCE='COPY_TELEGRAM_TEST_START_NONCE'
START='COPY_TELEGRAM_TEST_WINDOW_START'; END='COPY_TELEGRAM_TEST_WINDOW_END'
NAMES={SECRET,NONCE,START,END}
LOCK=Path('/Users/fs/CodexWorkspace/Coordination/locks/supabase-'+TARGET+'.lock')
TASK='GORBOVA-COPY-TELEGRAM-WINDOW'

def save(path,data,exclusive=False):
 path=Path(path);flags=os.O_WRONLY|os.O_CREAT|(os.O_EXCL if exclusive else os.O_TRUNC)
 fd=os.open(path,flags,0o600)
 with os.fdopen(fd,'w') as f:json.dump(data,f,ensure_ascii=False,indent=2);f.write('\n');f.flush();os.fsync(f.fileno())
 os.chmod(path,0o600)

def http(url,method='GET',data=None,headers=None):
 req=urllib.request.Request(url,method=method,headers=headers or {},data=None if data is None else json.dumps(data).encode())
 try:
  with urllib.request.urlopen(req,timeout=12) as r:return r.status,json.loads(r.read() or 'null')
 except urllib.error.HTTPError as e:
  # Never propagate provider errors containing URLs, payloads or credentials.
  return e.code,{}

def mgmt(path,method='GET',data=None):
 st,d=http('https://api.supabase.com/v1/projects/'+TARGET+path,method,data,{'Authorization':'Bearer '+os.environ['SUPABASE_ACCESS_TOKEN'],'Content-Type':'application/json'})
 if st not in (200,201,204):raise RuntimeError('management_http_'+str(st))
 return d

def sql(query):return mgmt('/database/query','POST',{'query':query})
def tg(method,data=None):
 st,d=http('https://api.telegram.org/bot'+os.environ['TG_TEST_BOT_TOKEN']+'/'+method,'POST',data or {},{'Content-Type':'application/json'})
 if st!=200 or not d.get('ok'):raise RuntimeError('telegram_http_'+str(st))
 return d['result']
def secret():return hashlib.sha256(os.environ['TG_TEST_WEBHOOK_SECRET'].encode()).hexdigest()
def mutex():
 s=LOCK.read_text();assert 'task='+TASK+'\n' in s and 'session='+os.environ['AGENT_SESSION']+'\n' in s,'own target mutex required'
 expiry=dict(x.split('=',1) for x in s.splitlines() if '=' in x).get('expires')
 assert expiry and datetime.datetime.fromisoformat(expiry.replace('Z','+00:00')).timestamp()>time.time(),'mutex expired'

def metadata():return {x['slug']:x for x in mgmt('/functions')}
def git(*args):return subprocess.check_output(['git',*args],cwd=ROOT,text=True).strip()
def bound_runtime():return (ROOT/'scripts/copy-runtime/copy-telegram-test-webhook.ts').read_text().replace('__GORBOVA_COPY_API_URL__','https://'+TARGET+'.supabase.co')
def intent(run,name,data):
 p=run/(name+'.json');save(p,dict(data,state='dispatching'),exclusive=True);return p

def restore(run):
 """Independent child: provider readback before/after, single restore dispatch.
 A failed/uncertain POST is reconciled with GET, never retried blindly.
 """
 m=json.loads((run/'window.json').read_text());deadline=m['deadline'];state=run/'timer.json'
 save(state,{'state':'armed','pid':os.getpid(),'deadline':deadline},exclusive=True)
 remaining=max(0,min(900,deadline-45-time.time()));wake=time.monotonic()+remaining
 while time.monotonic()<wake:time.sleep(min(1,wake-time.monotonic()))
 # Begin provider restoration early enough for bounded network requests.
 # The copy itself rejects real updates at the absolute deadline even on failure.
 backup=json.loads((run/'PRIVATE_previous_webhook.json').read_text())
 try:
  info=tg('getWebhookInfo')
  if info.get('url')==backup['url']:
   same=info.get('max_connections')==backup['max_connections'] and set(info.get('allowed_updates',[]))==set(backup['allowed_updates'])
   save(state,{'state':'PASS_already_restored' if same else 'STOP_settings_changed','deadline':deadline,'checked_at':time.time()})
  elif info.get('url')!=URL:
   save(state,{'state':'STOP_foreign_webhook','deadline':deadline,'host':urllib.parse.urlsplit(info.get('url','')).hostname,'pending':info.get('pending_update_count')})
  else:
   p=intent(run,'restore-intent',{'deadline':deadline})
   try:tg('setWebhook',dict(backup,drop_pending_updates=False))
   except Exception:pass  # SAME-object GET, never a second POST.
   info=tg('getWebhookInfo')
   ok=info.get('url')==backup['url'] and info.get('max_connections')==backup['max_connections'] and set(info.get('allowed_updates',[]))==set(backup['allowed_updates'])
   save(p,{'state':'PASS' if ok else 'UNCERTAIN','checked_at':time.time()})
   save(state,{'state':'PASS' if ok else 'UNCERTAIN','deadline':deadline,'checked_at':time.time(),'host':urllib.parse.urlsplit(info.get('url','')).hostname,'pending':info.get('pending_update_count')})
 except Exception as e:
  save(state,{'state':'UNCERTAIN','deadline':deadline,'error_type':type(e).__name__})
 # Close ingress before exporting; the absolute SQL deadline also prevents
 # a stale isolate from accepting new writes after the temporary window.
 try:
  mgmt('/functions/'+NAME,'PATCH',{'verify_jwt':True})
  mgmt('/secrets','DELETE',sorted(NAMES))
  save(run/'closure.json',{'state':'PASS' if metadata()[NAME]['verify_jwt'] is True and not NAMES.intersection(x['name'] for x in mgmt('/secrets')) else 'FAIL'})
 except Exception:save(run/'closure.json',{'state':'UNCERTAIN_requires_readback'})
 # Drain bounded in-flight callbacks before the full private export. This also
 # excludes a partial export caused by Management response truncation.
 wake=time.monotonic()+max(0,min(70,deadline+10-time.time()))
 while time.monotonic()<wake:time.sleep(min(1,wake-time.monotonic()))
 try:
  where=" WHERE window_id='"+m['nonce']+"'"
  rows=sql("SELECT update_id,kind,chat_id,received_at,payload FROM copy_preview.telegram_window_updates"+where+" ORDER BY update_id")
  counts=sql("SELECT count(*) AS n FROM copy_preview.telegram_window_updates"+where)
  assert counts[0]['n']==len(rows),'private export incomplete; reconcile database'
  save(run/'PRIVATE_updates.json',rows)
  save(run/'export.json',{'state':'PASS','count':len(rows),'file':'PRIVATE_updates.json','mode':'0600','count_readback':True})
 except Exception:save(run/'export.json',{'state':'FAIL_requires_readback'})

def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--phase',required=True,choices=['prepare','deploy','arm','send','status','restore-worker']);p.add_argument('--run-dir',required=True,type=Path);p.add_argument('--sha',required=True);p.add_argument('--project-ref',required=True,choices=[TARGET]);p.add_argument('--confirmed-sergey-chat-file',type=Path);p.add_argument('--launch-command-received',action='store_true');a=p.parse_args();run=a.run_dir
 if a.phase=='restore-worker':
  try:restore(run)
  except Exception as e:save(run/'timer-failure.json',{'state':'UNCERTAIN','error_type':type(e).__name__})
  return
 assert git('rev-parse','HEAD')==a.sha and not git('status','--porcelain'),'clean exact reviewed SHA required'
 if a.phase=='prepare':
  run.mkdir(parents=True,exist_ok=False);os.chmod(run,0o700)
  n=uuid.uuid4().hex;save(run/'manifest.json',{'sha':a.sha,'nonce':n,'target_ref':TARGET,'bot_id':BOT,'runtime_sha256':hashlib.sha256(bound_runtime().encode()).hexdigest(),'sql_sha256':hashlib.sha256((ROOT/'scripts/copy_telegram_window.sql').read_bytes()).hexdigest(),'start_link':'https://t.me/ajoureDOC_bot?start=copyqa_'+n},True)
  print(json.dumps({'state':'PREPARED_NOT_ARMED','run_dir':str(run)}));return
 m=json.loads((run/'manifest.json').read_text());assert m['sha']==a.sha and m['runtime_sha256']==hashlib.sha256(bound_runtime().encode()).hexdigest()
 if a.phase=='status':
  for name in ['deploy','window','timer','restore-intent','export','closure','send']:
   f=run/(name+'.json')
   if f.exists():
    d=json.loads(f.read_text());print(json.dumps({'phase':name,**{k:v for k,v in d.items() if k in ['state','count','deadline','pid','checked_at']}}))
  return
 mutex()
 if a.phase=='deploy':
  before=metadata();assert NAME in before and before[NAME]['verify_jwt'] is True,'contained ingress required'
  save(run/'PRIVATE_functions_before.json',before,True)
  overlay=(ROOT/'scripts/copy_telegram_window.sql').read_text();assert hashlib.sha256(overlay.encode()).hexdigest()==m['sql_sha256']
  sql(overlay.removesuffix('COMMIT;\n')+'ROLLBACK;\n')
  assert sql("SELECT to_regclass('copy_preview.telegram_window_updates') IS NULL AS absent")[0]['absent'] is True
  r=intent(run,'schema',{'sha':a.sha});sql(overlay)
  rb=sql("SELECT c.relrowsecurity AS rls,has_table_privilege('anon',c.oid,'SELECT') AS anon_read,has_table_privilege('authenticated',c.oid,'SELECT') AS auth_read FROM pg_class c WHERE c.oid='copy_preview.telegram_window_updates'::regclass")
  assert rb==[{'rls':True,'anon_read':False,'auth_read':False}];save(r,{'state':'PASS','rollback_dryrun':True,'readback':rb})
  r=intent(run,'deploy',{'sha':a.sha})
  with tempfile.TemporaryDirectory(prefix='copy-telegram-window-') as scratch:
   dest=Path(scratch)/'supabase/functions'/NAME;dest.mkdir(parents=True);(dest/'index.ts').write_text(bound_runtime());(Path(scratch)/'supabase/config.toml').write_text('[functions.'+NAME+']\nverify_jwt=true\n')
   result=subprocess.run(['supabase','functions','deploy',NAME,'--project-ref',TARGET,'--use-api','--workdir',scratch],capture_output=True,timeout=180)
   assert result.returncode==0,'deploy requires same operation readback'
  after=metadata();assert set(after)==set(before) and all(after[k]==v for k,v in before.items() if k!=NAME) and after[NAME]['verify_jwt'] is True
  save(r,{'state':'PASS','sha':a.sha,'other_functions_unchanged':True,'function_version':after[NAME].get('version'),'verify_jwt':True,'runtime_sha256':m['runtime_sha256'],'functions':len(after)})
  print(json.dumps({'state':'DEPLOYED_CLOSED','sha':a.sha}));return
 if a.phase=='arm':
  assert a.launch_command_received,'separate coordinator launch command required'
  assert json.loads((run/'deploy.json').read_text())['state']=='PASS'
  assert not (run/'window.json').exists(),'previous window must be reconciled, never replayed'
  me=tg('getMe');assert me['id']==BOT and me['username']=='ajoureDOC_bot'
  info=tg('getWebhookInfo');assert urllib.parse.urlsplit(info['url']).hostname=='prx.amocrm.com' and not info.get('has_custom_certificate'),'expected known amoCRM webhook without certificate'
  backup={k:info[k] for k in ['url','allowed_updates','max_connections']};save(run/'PRIVATE_previous_webhook.json',backup,True)
  # No original secret is returned by Telegram. Restoring without one is only
  # allowed for the known amoCRM setup previously restored/accepted without it.
  assert not NAMES.intersection(x['name'] for x in mgmt('/secrets')),'existing configuration requires reconciliation'
  start=int(time.time());deadline=start+900
  save(run/'window.json',{'state':'arming','start':start,'deadline':deadline,'nonce':m['nonce'],'sha':a.sha},True)
  # Arm independent timer BEFORE any secret installation or provider mutation.
  child=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),'--phase','restore-worker','--run-dir',str(run),'--sha',a.sha,'--project-ref',TARGET],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True,close_fds=True)
  for _ in range(40):
   if (run/'timer.json').exists():break
   assert child.poll() is None,'timer exited before armed';time.sleep(.1)
  assert json.loads((run/'timer.json').read_text())['state']=='armed' and child.poll() is None
  mgmt('/secrets','POST',[{'name':k,'value':v} for k,v in {SECRET:secret(),NONCE:m['nonce'],START:str(start),END:str(deadline)}.items()])
  mgmt('/functions/'+NAME,'PATCH',{'verify_jwt':False})
  # Verify authentication, acceptance and duplicate behavior, only negative ID.
  probe=-int(m['nonce'][:7],16)-1;results=[]
  for label,h,expected in [('wrong','wrong-secret',401),('correct',secret(),200),('duplicate',secret(),200)]:
   st,d=http(URL,'POST',{'update_id':probe,'copy_qa_probe':True},{'Content-Type':'application/json','x-telegram-bot-api-secret-token':h});assert st==expected
   if label!='wrong':assert d.get('accepted') is True and d.get('duplicate') is (label=='duplicate')
   results.append({'label':label,'http':st,'duplicate':d.get('duplicate')})
  save(run/'probe.json',{'state':'PASS','results':results},True)
  assert child.poll() is None and time.time()<deadline-60,'timer alive and launch margin required'
  assert tg('getWebhookInfo')['url']==backup['url'],'webhook changed since backup'
  r=intent(run,'bind',{'deadline':deadline});tg('setWebhook',{'url':URL,'secret_token':secret(),'allowed_updates':backup['allowed_updates'],'max_connections':1,'drop_pending_updates':False})
  info=tg('getWebhookInfo');assert info['url']==URL and info['max_connections']==1
  save(r,{'state':'PASS','deadline':deadline,'pending':info.get('pending_update_count')});save(run/'window.json',{'state':'WINDOW_ACTIVE','start':start,'deadline':deadline,'nonce':m['nonce'],'sha':a.sha});print(json.dumps({'state':'WINDOW_ACTIVE','deadline':deadline}));return
 if a.phase=='send':
  assert a.confirmed_sergey_chat_file and a.confirmed_sergey_chat_file.stat().st_mode&0o777==0o600,'protected independent Sergey confirmation required'
  confirmation=json.loads(a.confirmed_sergey_chat_file.read_text());chat_id=confirmation['chat_id']
  assert type(chat_id) is int and chat_id>0 and confirmation.get('source') and confirmation.get('confirmed_by')=='Sergey','independent Sergey chat confirmation required'
  w=json.loads((run/'window.json').read_text());assert time.time()<w['deadline']-30
  rows=sql("SELECT chat_id,count(*) AS n FROM copy_preview.telegram_window_updates WHERE window_id='"+m['nonce']+"' AND kind='private_start' GROUP BY chat_id")
  assert len(rows)==1 and rows[0]['chat_id']==chat_id and rows[0]['n']==1,'one authentic confirmed private start required'
  info=tg('getWebhookInfo');assert info['url']==URL
  r=intent(run,'send',{'state':'dispatching'})
  result=tg('sendMessage',{'chat_id':chat_id,'text':'Тест копии gorbova.by: Telegram-связь подтверждена. Это единственное тестовое сообщение.','disable_notification':True})
  assert result['chat']['id']==chat_id
  # Retain exact response privately for SAME-message reconciliation, no retry.
  save(run/'PRIVATE_send_result.json',result,True);save(r,{'state':'PASS','outgoing_count':1});print(json.dumps({'state':'PASS','outgoing_count':1}))

if __name__=='__main__':
 try:main()
 except Exception as e:
  # Do not expose exception values (urllib may contain bot URL/token).
  print(json.dumps({'state':'STOP_requires_reconciliation','error_type':type(e).__name__}));sys.exit(1)
