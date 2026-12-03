#!/usr/bin/env python3
"""Verify closed native client surfaces; no real identity, order or provider dispatch."""
import argparse,json,os,re,urllib.request,urllib.parse,urllib.error
from pathlib import Path
from copy_api_keys import select_copy_api_keys
from deploy_copy_functions import TARGET

def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--project-ref',required=True,choices=[TARGET]);p.add_argument('--edge-proof',type=Path,required=True);p.add_argument('--receipt',type=Path,required=True);a=p.parse_args()
 proof=json.loads(a.edge_proof.read_text())
 if proof.get('target_ref')!=TARGET or not all(proof.get('guards',{}).get(n) for n in ['public-product','bepaid-create-token','send-invoice']):raise RuntimeError('deployed_guard_proof_required')
 pat=os.environ['SUPABASE_ACCESS_TOKEN'];api='https://api.supabase.com/v1/projects/'+TARGET;origin='https://'+TARGET+'.supabase.co'
 def request(url,headers={},data=None,method='GET'):
  req=urllib.request.Request(url,method=method,headers=headers,data=None if data is None else json.dumps(data).encode())
  try:
   with urllib.request.urlopen(req,timeout=30) as r:return r.status,r.read()
  except urllib.error.HTTPError as e:return e.code,e.read()
 def mgmt(path,data=None):
  status,raw=request(api+path,{'Authorization':'Bearer '+pat,'Content-Type':'application/json'},data,'GET' if data is None else 'POST')
  if status not in (200,201):raise RuntimeError('management_read_failed')
  return json.loads(raw)
 keys=mgmt('/api-keys?reveal=true');anon,service=select_copy_api_keys(keys)
 headers={'apikey':anon,**({'Authorization':'Bearer '+anon} if not anon.startswith('sb_') else {}),'Content-Type':'application/json'}
 status,raw=request(origin+'/auth/v1/settings',headers);settings=json.loads(raw)
 if status!=200 or settings.get('disable_signup') is not True or settings.get('external',{}).get('email') is not False:raise RuntimeError('native_auth_not_confirmed_closed_no_signup_probe')
 result={'target_ref':TARGET,'auth_settings_closed':True,'state':'probing','keys_changed':False,'results':{}}
 with a.receipt.open('x') as f:json.dump(result,f,indent=2)
 def record(name,status,passed,extra=None):
  result['results'][name]={'http':status,'pass':passed,**(extra or {})};a.receipt.write_text(json.dumps(result,indent=2)+'\n')
 for name,path in [('password','/auth/v1/token?grant_type=password'),('signup','/auth/v1/signup')]:
  status,raw=request(origin+path,headers,{'email':'copy-closed-probe@example.invalid','password':os.urandom(24).hex()},'POST')
  body=json.loads(raw);code=body.get('error_code','')
  record('auth_'+name,status,status in [400,403,422] and code in ['email_provider_disabled','signup_disabled'],{'error_code':code if re.fullmatch('[a-z_]{1,64}',code) else 'unexpected'})
 status,raw=request(origin+'/rest/v1/profiles?select=id&limit=0',headers)
 record('data_api',status,status==403 and b'copy_preview_closed' in raw)
 for name in ['public-product','bepaid-create-token']:
  status,_=request(origin+'/functions/v1/'+name,headers,{},'POST');record('edge_'+name,status,status==403)
 status,raw=request(origin+'/functions/v1/send-invoice',{'apikey':service,**({'Authorization':'Bearer '+service} if not service.startswith('sb_') else {}),'Content-Type':'application/json'},{},'POST')
 record('service_invoice_config',status,status==503 and b'provider_not_configured' in raw)
 # No join/broadcast is sent. A disabled native service rejects the handshake.
 status,_=request(origin+'/realtime/v1/websocket?apikey='+urllib.parse.quote(anon)+'&vsn=1.0.0',{'Connection':'Upgrade','Upgrade':'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':'c3ludGhldGljLWNvcHktMQ=='})
 record('realtime',status,status==403)
 rows=mgmt('/database/query',{'query':"SELECT avatar_url url FROM public.profiles WHERE avatar_url LIKE 'https://"+TARGET+".supabase.co/storage/v1/object/public/%' LIMIT 1"})
 if not rows:raise RuntimeError('public_storage_sample_missing')
 url=rows[0]['url'];parsed=urllib.parse.urlsplit(url)
 if parsed.hostname!=TARGET+'.supabase.co' or parsed.query:raise RuntimeError('storage_sample_scope')
 status,_=request(url,method='HEAD');record('old_public_storage_url',status,status in [400,401,403,404])
 baseline=mgmt('/database/query',{'query':"SELECT (SELECT count(*) FROM auth.users) users,(SELECT count(*) FROM auth.users WHERE email='copy-closed-probe@example.invalid') probe_users,(SELECT count(*) FROM storage.objects) objects,(SELECT count(*) FROM cron.job WHERE active) cron,(SELECT count(*) FROM net.http_request_queue) http;"})[0]
 result.update(state='verified' if all(x['pass'] for x in result['results'].values()) and baseline=={'users':513,'probe_users':0,'objects':3526,'cron':0,'http':0} else 'failed_requires_review',readback=baseline)
 a.receipt.write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result))
if __name__=='__main__':
 try:main()
 except Exception as e:print(json.dumps({'state':'STOP','error_type':type(e).__name__,'reason':str(e) if isinstance(e,RuntimeError) else 'details_suppressed'}));raise SystemExit(1)
