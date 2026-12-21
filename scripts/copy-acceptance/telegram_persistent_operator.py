#!/usr/bin/env python3
"""q382fae: persistent own-copy receipt, one owner-only test send, never auto-restore."""
import argparse,datetime,hashlib,json,os,subprocess,sys,tempfile,time,urllib.error,urllib.parse,urllib.request,uuid
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from deploy_copy_functions import TARGET
ROOT=Path(__file__).resolve().parents[2];NAME='copy-telegram-ingress';BOT=5460222138
URL='https://'+TARGET+'.supabase.co/functions/v1/'+NAME
PROFILE_STATE=Path('/Users/fs/CodexWorkspace/Projects/gorbova.by/Knowledge/agents/migration/STATE.md')
TASK='GORBOVA-COPY-TELEGRAM-PERSISTENT';SID='01a22bdc-telegram-persistent-20261207';LOCKCTL='/Users/fs/CodexWorkspace/Coordination/tools/lockctl.sh'
SECRET='COPY_TELEGRAM_INGRESS_WEBHOOK_SECRET';NONCE='COPY_TELEGRAM_INGRESS_TEST_NONCE';MODE='COPY_TELEGRAM_INGRESS_MODE';NAMES={SECRET,NONCE,MODE}
# Complete Update field inventory, official Bot API10.5,07Dec2026.
UPDATES='message edited_message channel_post edited_channel_post business_connection business_message edited_business_message deleted_business_messages guest_message message_reaction message_reaction_count inline_query chosen_inline_result callback_query widget_query shared_widget_query shipping_query pre_checkout_query purchased_paid_media poll poll_answer my_chat_member chat_member chat_join_request chat_boost removed_chat_boost managed_bot subscription stopped_message_generation'.split()
def save(path,data,exclusive=False):
 fd=os.open(path,os.O_WRONLY|os.O_CREAT|(os.O_EXCL if exclusive else os.O_TRUNC),0o600)
 with os.fdopen(fd,'w') as f:json.dump(data,f,ensure_ascii=False,indent=2);f.write('\n');f.flush();os.fsync(f.fileno())
 os.chmod(path,0o600)
def intent(run,name,data):
 p=run/(name+'.json');save(p,dict(data,state='dispatching'),True);return p
def http(url,method='GET',data=None,headers=None):
 req=urllib.request.Request(url,method=method,headers=headers or {},data=None if data is None else json.dumps(data).encode())
 try:
  with urllib.request.urlopen(req,timeout=15) as r:return r.status,json.loads(r.read() or 'null')
 except urllib.error.HTTPError as e:return e.code,{}
def mgmt(path,method='GET',data=None):
 st,d=http('https://api.supabase.com/v1/projects/'+TARGET+path,method,data,{'Authorization':'Bearer '+os.environ['SUPABASE_ACCESS_TOKEN'],'Content-Type':'application/json'})
 if st not in (200,201,204):raise RuntimeError('management_http_'+str(st))
 return d
def sql(q):return mgmt('/database/query','POST',{'query':q})
def tg(method,data=None):
 st,d=http('https://api.telegram.org/bot'+os.environ['TG_TEST_BOT_TOKEN']+'/'+method,'POST',data or {},{'Content-Type':'application/json'})
 if st!=200 or not d.get('ok'):raise RuntimeError('telegram_http_'+str(st))
 return d['result']
def secret():return hashlib.sha256(os.environ['TG_TEST_WEBHOOK_SECRET'].encode()).hexdigest()
def metadata():return {x['slug']:x for x in mgmt('/functions')}
def git(*args):return subprocess.check_output(['git',*args],cwd=ROOT,text=True).strip()
def mutex(resource):
 p=Path('/Users/fs/CodexWorkspace/Coordination/locks')/(resource+'.lock');s=p.read_text();assert 'session='+SID+'\n' in s and 'task='+TASK+'\n' in s
 d=dict(x.split('=',1) for x in s.splitlines() if '=' in x);assert datetime.datetime.fromisoformat(d['expires'].replace('Z','+00:00')).timestamp()>time.time()
def locked(resource,action):return subprocess.run([LOCKCTL,action,resource,'q382fae persistent binding / one owner test send',''],capture_output=True,env=dict(os.environ,AGENT_OWNER='codex',AGENT_SESSION=SID,AGENT_TASK=TASK),timeout=10).returncode
def runtime():return (ROOT/'scripts/copy-runtime/copy-telegram-persistent.ts').read_text().replace('__GORBOVA_COPY_API_URL__','https://'+TARGET+'.supabase.co')
def schema_contract(overlay):
 test="""SET LOCAL ROLE service_role;
 DO $test$ DECLARE a jsonb;b jsonb;c jsonb;BEGIN
 a:=public.copy_telegram_ingress_accept(repeat('a',32),5460222138,-20261207,'probe',NULL,repeat('b',64),'{"update_id":-20261207}'::jsonb);
 b:=public.copy_telegram_ingress_accept(repeat('c',32),5460222138,-20261207,'probe',NULL,repeat('b',64),'{"update_id":-20261207}'::jsonb);
 c:=public.copy_telegram_ingress_accept(repeat('a',32),5460222138,-20261207,'probe',NULL,repeat('c',64),'{"update_id":-20261207}'::jsonb);
 IF a<>'{"accepted":true,"duplicate":false}'::jsonb OR b<>'{"accepted":true,"duplicate":true}'::jsonb OR (c->>'accepted')::boolean IS DISTINCT FROM false THEN RAISE EXCEPTION 'native_ingress_contract_failed';END IF;
 IF (SELECT count(*) FROM copy_preview.telegram_ingress_updates)<>1 THEN RAISE EXCEPTION 'one_row_expected';END IF;
 END $test$;
 RESET ROLE;SELECT true AS native_contract_pass;ROLLBACK;
 """
 sql(overlay.removesuffix('COMMIT;\n')+test)
 assert sql("SELECT to_regclass('copy_preview.telegram_ingress_updates') IS NULL AS absent")[0]['absent'] is True

def observe(run):
 m=json.loads((run/'manifest.json').read_text());deadline_wall=time.time()+3600;deadline=time.monotonic()+3600;owner=json.loads((run/'PRIVATE_sergey_chat_confirmation.json').read_text())['chat_id'];assert type(owner) is int and owner>0
 save(run/'observer.json',{'state':'waiting_start','pid':os.getpid(),'deadline_utc':datetime.datetime.fromtimestamp(deadline_wall,datetime.timezone.utc).isoformat()},True)
 subprocess.Popen(['/usr/bin/caffeinate','-i','-w',str(os.getpid())],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 candidate=False;send_state='NOT_SENT';duplicate_state=False
 while time.monotonic()<deadline and time.time()<deadline_wall:
  try:
   rows=sql("SELECT count(*) AS n FROM copy_preview.telegram_ingress_updates WHERE binding_nonce='"+m['nonce']+"' AND kind='private_start' AND chat_id="+str(owner))
   if rows[0]['n']:
    candidate=True
    if time.monotonic()>=deadline or time.time()>=deadline_wall:break
    if locked('telegram-bot-'+str(BOT),'acquire')!=0:send_state='STOP_foreign_bot_lock';break
    try:
     mutex('telegram-bot-'+str(BOT));assert tg('getWebhookInfo')['url']==URL
     # No second outgoing attempt, even if dispatch/response becomes uncertain.
     assert time.monotonic()<deadline and time.time()<deadline_wall,'test deadline passed'
     p=intent(run,'send',{'decision':'q382fae'})
     result=tg('sendMessage',{'chat_id':owner,'text':'Тест копии gorbova.by: Telegram-связь подтверждена. Это единственное тестовое сообщение.','disable_notification':True})
     assert result['chat']['id']==owner;save(run/'PRIVATE_send_result.json',result,True);save(p,{'state':'PASS','outgoing_count':1});send_state='PASS'
    except Exception as e:send_state='UNCERTAIN_no_retry';save(run/'send-observer-error.json',{'state':send_state,'error_type':type(e).__name__})
    finally:locked('telegram-bot-'+str(BOT),'release')
    break
  except Exception as e:save(run/'last-read-error.json',{'error_type':type(e).__name__})
  time.sleep(4)
 # Permanent ingress stays configured irrespective of test result or timeout.
 rows=sql("SELECT update_id,kind,chat_id,payload,payload_sha256,received_at,count(*) OVER() AS export_total FROM copy_preview.telegram_ingress_updates WHERE binding_nonce='"+m['nonce']+"' AND update_id>=0 ORDER BY update_id")
 assert not rows or rows[0]['export_total']==len(rows),'private snapshot truncated'
 save(run/'PRIVATE_updates.json',rows)
 clients=[x for x in rows if x['chat_id']!=owner];save(run/'PRIVATE_client_updates.json',clients)
 # Native same-update replay with its original stored hash, rollback-only.
 if candidate:
  result=sql("BEGIN;SET LOCAL ROLE service_role;SELECT public.copy_telegram_ingress_accept(binding_nonce,bot_id,update_id,kind,chat_id,payload_sha256,payload) AS result FROM copy_preview.telegram_ingress_updates WHERE binding_nonce='"+m['nonce']+"' AND kind='private_start' AND chat_id="+str(owner)+" ORDER BY update_id LIMIT 1;ROLLBACK;")
  duplicate_state=bool(result and result[0].get('result',{}).get('duplicate') is True)
 info=tg('getWebhookInfo');bound=info['url']==URL
 receipt={'state':'PASS' if candidate and send_state=='PASS' and duplicate_state and bound else 'FAIL','decision':'q382fae','permanent_binding':bound,'webhook_host':urllib.parse.urlsplit(info.get('url','')).hostname,'pending':info.get('pending_update_count'),'private_start':candidate,'native_private_start_count':sum(x['kind']=='private_start' and x['chat_id']==owner for x in rows),'send_state':send_state,'test_outgoing_count':1 if send_state=='PASS' else 0,'duplicate_without_new_row':duplicate_state,'other_updates_saved':len(clients),'total_original_updates':len(rows),'private_client_file':str(run/'PRIVATE_client_updates.json'),'auto_restore':False,'auto_replies':False,'source_dns_changes':0,'observed_at':datetime.datetime.now(datetime.timezone.utc).isoformat()}
 save(run.parent/'COPY_TELEGRAM_PERSISTENT_ACCEPTANCE_20261207.json',receipt)
 report='q382fae persistent Telegram: '+receipt['state']+'; private_start='+str(candidate)+'; outgoing='+str(receipt['test_outgoing_count'])+'; duplicate='+str(duplicate_state)+'; other_updates='+str(len(clients))+'; bound='+str(bound)+'; amoCRM not restored. Receipt COPY_TELEGRAM_PERSISTENT_ACCEPTANCE_20261207.json.'
 for p in [run.parent/'CHECKPOINT.md',PROFILE_STATE]:
  with p.open('a') as f:f.write('\n## '+datetime.datetime.now(datetime.timezone.utc).isoformat()+' — permanent Telegram acceptance\n'+report+'\n')
 # One explicitly requested continuation in the existing chat, never a new fork.
 env=os.environ.copy()
 for k in ['SUPABASE_ACCESS_TOKEN','TG_TEST_BOT_TOKEN','TG_TEST_WEBHOOK_SECRET']:env.pop(k,None)
 try:
  req={'thread_id':'01a22bdc-c039-7dd0-ad8f-66896e75ab3a','mode':'continue','cwd':str(ROOT),'timeout_sec':1,'message':'Фоновая приёмка q382fae завершилась. Только readback квитанции COPY_TELEGRAM_PERSISTENT_ACCEPTANCE_20261207.json, WAITING/TASKS и отчёт Claude. Бот остаётся на копии бессрочно, не возвращатьamoCRM, не повторятьsend/setWebhook. '+report}
  result=subprocess.run(['/opt/homebrew/bin/python3','/Users/fs/CodexWorkspace/Projects/Разработки/agent-bridge/bridge.py','codex_ask','-'],input=json.dumps(req),text=True,capture_output=True,env=env,timeout=20);save(run/'continuation-dispatch.json',{'exit_code':result.returncode,'result':result.stdout[:6000]})
 except Exception as e:save(run/'continuation-dispatch.json',{'state':'UNCERTAIN_no_retry','error_type':type(e).__name__})

def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--phase',required=True,choices=['plan','deploy','bind','observe']);p.add_argument('--run-dir',required=True,type=Path);p.add_argument('--sha',required=True);p.add_argument('--project-ref',required=True,choices=[TARGET]);a=p.parse_args();run=a.run_dir
 if a.phase=='observe':
  try:observe(run)
  except Exception as e:
   failure={'state':'FAIL_requires_readback','error_type':type(e).__name__,'auto_restore':False,'decision':'q382fae'};save(run/'observer-failure.json',failure);save(run.parent/'COPY_TELEGRAM_PERSISTENT_ACCEPTANCE_20261207.json',failure)
   env=os.environ.copy()
   for k in ['SUPABASE_ACCESS_TOKEN','TG_TEST_BOT_TOKEN','TG_TEST_WEBHOOK_SECRET']:env.pop(k,None)
   req={'thread_id':'01a22bdc-c039-7dd0-ad8f-66896e75ab3a','mode':'continue','cwd':str(ROOT),'timeout_sec':1,'message':'Фоновая q382fae приёмка требует readback observer-failure.json и send.json. Бот остаётся постоянно на копии. Не повторять send/setWebhook, не возвращатьamoCRM. Отчёт Claude после независимой проверки.'}
   try:
    result=subprocess.run(['/opt/homebrew/bin/python3','/Users/fs/CodexWorkspace/Projects/Разработки/agent-bridge/bridge.py','codex_ask','-'],input=json.dumps(req),text=True,capture_output=True,env=env,timeout=20);save(run/'continuation-dispatch.json',{'exit_code':result.returncode,'result':result.stdout[:6000]})
   except Exception as failure:save(run/'continuation-dispatch.json',{'state':'UNCERTAIN_no_retry','error_type':type(failure).__name__})
  return
 assert git('rev-parse','HEAD')==a.sha and not git('status','--porcelain'),'exact clean SHA required'
 if a.phase=='plan':
  run.mkdir(parents=True,exist_ok=False);os.chmod(run,0o700);n=uuid.uuid4().hex;save(run/'manifest.json',{'sha':a.sha,'nonce':n,'decision':'q382fae','runtime_sha256':hashlib.sha256(runtime().encode()).hexdigest(),'sql_sha256':hashlib.sha256((ROOT/'scripts/copy_telegram_persistent.sql').read_bytes()).hexdigest(),'start_link':'https://t.me/ajoureDOC_bot?start=copyqa_'+n},True);print(json.dumps({'state':'PLANNED'}));return
 m=json.loads((run/'manifest.json').read_text());assert m['sha']==a.sha and m['runtime_sha256']==hashlib.sha256(runtime().encode()).hexdigest();mutex('supabase-'+TARGET)
 if a.phase=='deploy':
  before=metadata();assert NAME not in before;save(run/'PRIVATE_functions_before.json',before,True)
  overlay=(ROOT/'scripts/copy_telegram_persistent.sql').read_text();assert hashlib.sha256(overlay.encode()).hexdigest()==m['sql_sha256'];schema_contract(overlay)
  q=intent(run,'schema',{'sha':a.sha});sql(overlay);save(q,{'state':'PASS','native_rollback_contract':True})
  q=intent(run,'deploy',{'sha':a.sha})
  with tempfile.TemporaryDirectory(prefix='copy-persistent-tg-') as scratch:
   dest=Path(scratch)/'supabase/functions'/NAME;dest.mkdir(parents=True);(dest/'index.ts').write_text(runtime());(Path(scratch)/'supabase/config.toml').write_text('[functions.'+NAME+']\nverify_jwt=false\n');p=subprocess.run(['supabase','functions','deploy',NAME,'--project-ref',TARGET,'--no-verify-jwt','--use-api','--workdir',scratch],capture_output=True,timeout=180);assert p.returncode==0
  after=metadata();assert set(after)==set(before)|{NAME} and all(after[k]==v for k,v in before.items()) and after[NAME]['verify_jwt'] is False
  save(q,{'state':'PASS','original_functions_unchanged':True,'functions':len(after),'version':after[NAME]['version'],'runtime_sha256':m['runtime_sha256']});print(json.dumps({'state':'DEPLOYED_UNCONFIGURED'}));return
 if a.phase=='bind':
  mutex('telegram-bot-'+str(BOT));assert json.loads((run/'deploy.json').read_text())['state']=='PASS';assert not (run/'bind.json').exists(),'existing intent must be reconciled'
  me=tg('getMe');assert me['id']==BOT and me['username']=='ajoureDOC_bot'
  info=tg('getWebhookInfo');assert urllib.parse.urlsplit(info['url']).hostname=='prx.amocrm.com' and not info.get('has_custom_certificate')
  save(run/'PRIVATE_previous_amoCRM_webhook.json',{k:info[k] for k in ['url','allowed_updates','max_connections']},True)
  assert not NAMES.intersection(x['name'] for x in mgmt('/secrets'))
  q=intent(run,'secrets',{});mgmt('/secrets','POST',[{'name':SECRET,'value':secret()},{'name':NONCE,'value':m['nonce']},{'name':MODE,'value':'persistent_q382fae'}]);save(q,{'state':'PASS','installed_names':sorted(NAMES)})
  probe=-int(m['nonce'][:7],16)-1;results=[]
  for label,h,expected in [('wrong','wrong-secret',401),('correct',secret(),200),('duplicate',secret(),200)]:
   st,d=http(URL,'POST',{'update_id':probe,'copy_qa_probe':True},{'Content-Type':'application/json','x-telegram-bot-api-secret-token':h});assert st==expected
   if label!='wrong':assert d.get('accepted') is True and d.get('duplicate') is (label=='duplicate')
   results.append({'label':label,'http':st,'duplicate':d.get('duplicate')})
  save(run/'probe.json',{'state':'PASS','results':results},True)
  # Delete only the one deterministic synthetic probe after exact count readback.
  assert sql('SELECT count(*) AS n FROM copy_preview.telegram_ingress_updates WHERE update_id='+str(probe))[0]['n']==1
  sql('BEGIN;DELETE FROM copy_preview.telegram_ingress_updates WHERE update_id='+str(probe)+" AND kind='probe' AND binding_nonce='"+m['nonce']+"';COMMIT;")
  assert sql('SELECT count(*) AS n FROM copy_preview.telegram_ingress_updates WHERE update_id='+str(probe))[0]['n']==0
  assert tg('getWebhookInfo')['url']==info['url'],'provider changed since backup'
  q=intent(run,'bind',{'decision':'q382fae','auto_restore':False});tg('setWebhook',{'url':URL,'secret_token':secret(),'allowed_updates':UPDATES,'max_connections':1,'drop_pending_updates':False})
  info=tg('getWebhookInfo');assert info['url']==URL and set(info['allowed_updates'])==set(UPDATES)
  save(q,{'state':'BOUND','host':urllib.parse.urlsplit(URL).hostname,'pending':info['pending_update_count'],'auto_restore':False,'allowed_update_types':len(UPDATES),'bound_at':datetime.datetime.now(datetime.timezone.utc).isoformat()})
  # Start one bounded observer, no timer and no restore/disable path.
  child=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),'--phase','observe','--project-ref',TARGET,'--sha',a.sha,'--run-dir',str(run)],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True,close_fds=True)
  save(run/'observer-launch.json',{'state':'RUNNING','pid':child.pid},True);print(json.dumps({'state':'BOUND','start_link':m['start_link'],'observer_pid':child.pid,'auto_restore':False}))
if __name__=='__main__':
 try:main()
 except Exception as e:print(json.dumps({'state':'STOP_requires_reconciliation','error_type':type(e).__name__}));sys.exit(1)
