#!/usr/bin/env python3
"""Exact-SHA own-copy operator. Secrets remain in process/request memory."""
import argparse,datetime,hashlib,json,os,re,subprocess,sys,tempfile,urllib.request,urllib.error,uuid
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from deploy_copy_functions import TARGET
ROOT=Path(__file__).resolve().parents[2];NAME='copy-telegram-test-webhook';URL='https://'+TARGET+'.supabase.co/functions/v1/'+NAME
BOT_ID=5460222138;BOT_NAME='ajoureDOC_bot'
SECRET_NAME='COPY_TELEGRAM_TEST_WEBHOOK_SECRET';NONCE_NAME='COPY_TELEGRAM_TEST_START_NONCE'

def request(url,headers=None,data=None):
 req=urllib.request.Request(url,headers=headers or {},data=None if data is None else json.dumps(data).encode())
 try:
  with urllib.request.urlopen(req,timeout=25) as r:return r.status,json.loads(r.read() or b'null')
 except urllib.error.HTTPError as e:
  try:body=json.loads(e.read())
  except Exception:body={}
  return e.code,body

def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--project-ref',required=True,choices=[TARGET]);p.add_argument('--sha',required=True);p.add_argument('--run-dir',required=True,type=Path);p.add_argument('--phase',required=True,choices=['plan','secrets','deploy','probe','webhook']);p.add_argument('--previous-webhook-backup',type=Path);a=p.parse_args()
 if a.phase=='webhook':raise SystemExit('Historical unbounded webhook phase disabled; use telegram_window_operator.py under q3a8557 plus separate launch command')
 git=lambda *x:subprocess.check_output(['git',*x],cwd=ROOT,text=True).strip()
 assert git('rev-parse','HEAD')==a.sha and not git('status','--porcelain'),'clean reviewed exact SHA required'
 a.run_dir.mkdir(parents=True,exist_ok=True);manifest=a.run_dir/'manifest.json'
 runtime=(ROOT/'scripts/copy-runtime/copy-telegram-test-webhook.ts').read_text();assert runtime.count('__GORBOVA_COPY_API_URL__')==1
 runtime=runtime.replace('__GORBOVA_COPY_API_URL__','https://'+TARGET+'.supabase.co')
 sql=(ROOT/'scripts/copy_telegram_test.sql').read_text();assert sql.count('__GORBOVA_COPY_PROJECT_REF__')==2;sql=sql.replace('__GORBOVA_COPY_PROJECT_REF__',TARGET)
 if a.phase=='plan':
  assert not manifest.exists(),'existing plan must be reconciled'
  d={'target_ref':TARGET,'sha':a.sha,'function':NAME,'runtime_sha256':hashlib.sha256(runtime.encode()).hexdigest(),'sql_sha256':hashlib.sha256(sql.encode()).hexdigest(),'start_nonce':uuid.uuid4().hex,'probe_id':-int(uuid.uuid4().hex[:7],16)-1}
  (a.run_dir/'bound_schema.sql').write_text(sql);manifest.write_text(json.dumps(d,indent=2)+'\n');print(json.dumps({'phase':'plan','state':'PASS','sha':a.sha,'function':NAME}));return
 m=json.loads(manifest.read_text());assert m['sha']==a.sha and m['runtime_sha256']==hashlib.sha256(runtime.encode()).hexdigest()
 lock=Path('/Users/fs/CodexWorkspace/Coordination/locks/supabase-'+TARGET+'.lock');assert 'task=GORBOVA-COPY-TELEGRAM-TEST' in lock.read_text(),'own B target mutex required'
 receipt=a.run_dir/(a.phase+'.json');assert not receipt.exists(),'prior phase intent requires readback; never blind replay'
 state={'phase':a.phase,'sha':a.sha,'started_at':datetime.datetime.now(datetime.timezone.utc).isoformat(),'state':'preparing'}
 def save():receipt.write_text(json.dumps(state,indent=2)+'\n')
 def mgmt(path,data=None):
  st,d=request('https://api.supabase.com/v1/projects/'+TARGET+path,{'Authorization':'Bearer '+os.environ['SUPABASE_ACCESS_TOKEN'],'Content-Type':'application/json'},data);assert st in (200,201,204),'management_status';return d
 def derived():
  value=os.environ['TG_TEST_WEBHOOK_SECRET'];assert value.strip(),'nonempty vault secret required';return hashlib.sha256(value.encode()).hexdigest()
 try:
  if a.phase=='secrets':
   before=mgmt('/secrets');names={x['name'] for x in before};assert not ({SECRET_NAME,NONCE_NAME}&names),'existing secret names require reconciliation'
   state['state']='dispatching';save();mgmt('/secrets',[{'name':SECRET_NAME,'value':derived()},{'name':NONCE_NAME,'value':m['start_nonce']}]);after={x['name'] for x in mgmt('/secrets')};assert after==names|{SECRET_NAME,NONCE_NAME};state['added_names']=[SECRET_NAME,NONCE_NAME]
  elif a.phase=='deploy':
   before=mgmt('/functions');assert len(before)==377 and not any(x.get('slug',x.get('name'))==NAME for x in before),'existing callback requires reconciliation';(a.run_dir/'functions_before.json').write_text(json.dumps(before,indent=2)+'\n')
   state['state']='dispatching';save()
   with tempfile.TemporaryDirectory(prefix='copy-telegram-test-') as scratch:
    dest=Path(scratch)/'supabase/functions'/NAME;dest.mkdir(parents=True);(dest/'index.ts').write_text(runtime);(Path(scratch)/'supabase/config.toml').write_text('[functions.'+NAME+']\nverify_jwt=false\n')
    result=subprocess.run(['supabase','functions','deploy',NAME,'--project-ref',TARGET,'--no-verify-jwt','--use-api','--workdir',scratch],capture_output=True,timeout=180);state['cli_exit_code']=result.returncode;save();assert result.returncode==0,'deployment needs readback'
   after=mgmt('/functions');old={x.get('slug',x.get('name')):x for x in before};new={x.get('slug',x.get('name')):x for x in after};assert set(new)==set(old)|{NAME} and all(new[k]==v for k,v in old.items()) and new[NAME]['status']=='ACTIVE' and new[NAME]['verify_jwt'] is False
   state.update(original377_metadata_unchanged=True,functions=378,jwt_true=sum(x['verify_jwt'] is True for x in after))
  elif a.phase=='probe':
   secret=derived();body={'update_id':m['probe_id'],'copy_qa_probe':True};results=[]
   for label,key,expected in [('wrong','wrong-secret',401),('correct',secret,200),('duplicate',secret,200)]:
    state.update(state='dispatching',current_request=label,results=results);save();st,d=request(URL,{'Content-Type':'application/json','x-telegram-bot-api-secret-token':key},body);assert st==expected
    if label!='wrong':assert d.get('accepted') is True and d.get('duplicate') is (label=='duplicate')
    results.append({'label':label,'http':st,'duplicate':d.get('duplicate')});state['results']=results;save()
  elif a.phase=='webhook':
   assert json.loads((a.run_dir/'probe.json').read_text())['state']=='PASS';assert a.previous_webhook_backup and a.previous_webhook_backup.stat().st_mode&0o777==0o600
   previous=json.loads(a.previous_webhook_backup.read_text());assert previous['bot_id']==BOT_ID and previous['bot_username']==BOT_NAME
   base='https://api.telegram.org/bot'+os.environ['TG_TEST_BOT_TOKEN']+'/'
   def tg(method,data=None):
    st,d=request(base+method,{'Content-Type':'application/json'},data);assert st==200 and d.get('ok') is True,'Telegram status';return d['result']
   me=tg('getMe');assert me['id']==BOT_ID and me['username']==BOT_NAME
   info=tg('getWebhookInfo');assert info.get('url')==previous['previous_webhook_url'],'provider changed since protected backup; stop'
   state.update(state='dispatching',destination_host=TARGET+'.supabase.co');save();assert tg('setWebhook',{'url':URL,'secret_token':derived(),'allowed_updates':['message'],'max_connections':1,'drop_pending_updates':False}) is True
   state['state']='provider_accepted_readback_required';save();info=tg('getWebhookInfo');assert info.get('url')==URL and info.get('max_connections')==1 and info.get('allowed_updates')==['message']
   state.update(webhook_host=TARGET+'.supabase.co',pending_update_count=info.get('pending_update_count'),outgoing_messages=0)
  state['state']='PASS';state['finished_at']=datetime.datetime.now(datetime.timezone.utc).isoformat();save();print(json.dumps(state))
 except Exception as e:
  state.update(state='STOP_requires_reconciliation',error_type=type(e).__name__);save();print(json.dumps({'phase':a.phase,'state':state['state'],'error_type':type(e).__name__}));raise SystemExit(1)
if __name__=='__main__':main()
