#!/usr/bin/env python3
"""Close only the migration project's native Auth and public Storage. No keys changed."""
import argparse,json,os,urllib.request,urllib.parse,urllib.error
from pathlib import Path
from deploy_copy_functions import TARGET
HOOK='pg-functions://postgres/public/copy_preview_access_token_hook'
AUTH_PATCH={'disable_signup':True,'external_email_enabled':False,'hook_custom_access_token_enabled':True,'hook_custom_access_token_uri':HOOK}

def auth_plan(config):
    providers={k:v for k,v in config.items() if k.startswith('external_') and k.endswith('_enabled')}
    if any(v for k,v in providers.items() if k!='external_email_enabled'):raise RuntimeError('unexpected_enabled_provider')
    if config.get('hook_custom_access_token_enabled') or config.get('hook_custom_access_token_uri'):
        raise RuntimeError('existing_auth_hook_requires_review')
    return {k:config.get(k) for k in AUTH_PATCH}

def run(args):
    pat=os.environ.get('SUPABASE_ACCESS_TOKEN')
    if not pat:raise RuntimeError('protected_pat_required')
    base='https://api.supabase.com/v1/projects/'+TARGET
    def api(path,method='GET',data=None):
        req=urllib.request.Request(base+path,method=method,data=None if data is None else json.dumps(data).encode(),headers={'Authorization':'Bearer '+pat,'Content-Type':'application/json'})
        with urllib.request.urlopen(req,timeout=45) as r:return json.loads(r.read() or b'null')
    config=api('/config/auth');before=auth_plan(config)
    realtime=api('/config/realtime')
    realtime_before={k:realtime.get(k) for k in ['suspend','private_only']}
    guard=api('/database/query','POST',{'query':"SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))='f6eb57a1c928ccaffa3e686d8b8ef1a2' AND (SELECT count(*) FROM auth.users)=513 AND (SELECT count(*) FROM storage.objects)=3526 AND NOT EXISTS(SELECT 1 FROM cron.job WHERE active) AND NOT EXISTS(SELECT 1 FROM net.http_request_queue) AS valid_copy, to_regprocedure('public.copy_preview_access_token_hook(jsonb)') IS NOT NULL AS hook_exists;"})
    if not guard or not guard[0]['valid_copy']:raise RuntimeError('target_fence_drift')
    if args.execute and not guard[0]['hook_exists']:raise RuntimeError('reviewed_hook_not_applied')
    keys=api('/api-keys');service=next(x['api_key'] for x in keys if x.get('name')=='service_role')
    def storage(path,method='GET',data=None):
        req=urllib.request.Request('https://'+TARGET+'.supabase.co/storage/v1'+path,method=method,data=None if data is None else json.dumps(data).encode(),headers={'Authorization':'Bearer '+service,'apikey':service,'Content-Type':'application/json'})
        with urllib.request.urlopen(req,timeout=45) as r:return json.loads(r.read() or b'null')
    buckets=storage('/bucket')
    public=[{'id':b['id'],'public':True,'file_size_limit':b.get('file_size_limit'),'allowed_mime_types':b.get('allowed_mime_types')} for b in buckets if b.get('public')]
    result={'target_ref':TARGET,'auth_before':before,'auth_patch':AUTH_PATCH,'public_bucket_count':len(public),'bucket_count':len(buckets),'execute':args.execute,'keys_changed':False,'realtime_before':realtime_before,'realtime_patch':{'suspend':True}}
    if not args.execute:print(json.dumps(result));return
    if len(buckets)!=18 or len(public)!=6:raise RuntimeError('bucket_baseline_drift')
    result.update(state='dispatching',bucket_baseline=public,completed_buckets=[])
    with args.receipt.open('x') as f:json.dump(result,f,indent=2)
    os.chmod(args.receipt,0o600)
    def save():args.receipt.write_text(json.dumps(result,indent=2)+'\n')
    try:
        api('/config/auth','PATCH',AUTH_PATCH)
        checked=api('/config/auth')
        if any(checked.get(k)!=v for k,v in AUTH_PATCH.items()):raise RuntimeError('auth_readback_mismatch')
        result['auth_verified']=True;result['dispatching_component']='realtime';save()
        api('/config/realtime','PATCH',{'suspend':True})
        if api('/config/realtime').get('suspend') is not True:raise RuntimeError('realtime_readback_mismatch')
        result['realtime_suspended_verified']=True;result.pop('dispatching_component');save()
        for bucket in public:
            result['dispatching_bucket']=bucket['id'];save()
            storage('/bucket/'+urllib.parse.quote(bucket['id'],safe=''),'PUT',{'name':bucket['id'],'public':False,'file_size_limit':bucket['file_size_limit'],'allowed_mime_types':bucket['allowed_mime_types']})
            readback=storage('/bucket/'+urllib.parse.quote(bucket['id'],safe=''))
            if readback.get('public') is not False or readback.get('file_size_limit')!=bucket['file_size_limit'] or readback.get('allowed_mime_types')!=bucket['allowed_mime_types']:raise RuntimeError('storage_readback_mismatch')
            result['completed_buckets'].append(bucket['id']);result.pop('dispatching_bucket');save()
        after_keys=api('/api-keys')
        if sorted((x.get('name'),x.get('api_key')) for x in keys)!=sorted((x.get('name'),x.get('api_key')) for x in after_keys):raise RuntimeError('existing_key_drift')
        result['keys_unchanged_verified']=True
        result.update(state='verified',public_buckets_after=sum(bool(x.get('public')) for x in storage('/bucket')))
        if result['public_buckets_after']!=0:raise RuntimeError('remaining_public_buckets')
        save();print(json.dumps({'state':result['state'],'auth_verified':True,'realtime_suspended_verified':True,'closed_buckets':len(public),'public_buckets_after':0,'keys_changed':False}))
    except Exception:
        result['state']='uncertain_requires_readback';save();raise RuntimeError('operation_requires_readback_no_retry')

def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--project-ref',required=True,choices=[TARGET]);p.add_argument('--execute',action='store_true');p.add_argument('--receipt',type=Path);a=p.parse_args()
    if a.execute and not a.receipt:p.error('receipt_required')
    try:run(a)
    except Exception as e:print(json.dumps({'state':'STOP','reason':str(e) if isinstance(e,RuntimeError) else type(e).__name__}));raise SystemExit(1)
if __name__=='__main__':main()
