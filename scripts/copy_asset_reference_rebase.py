#!/usr/bin/env python3
"""Generate reviewed copy-only asset URL SQL. Plan is read-only by default."""
import argparse
import json
import base64
import hashlib
import os
import re
import urllib.request
import urllib.error
from pathlib import Path
from deploy_copy_functions import TARGET,SOURCE

FIELDS=[('profiles','avatar_url','text',155),('site_pages','blocks','jsonb',2),
        ('telegram_messages','meta','jsonb',1),('training_lessons','thumbnail_url','text',98),
        ('training_modules','cover_image','text',3)]
BASE_SOURCE=f'https://{SOURCE}.supabase.co'
BASE_TARGET=f'https://{TARGET}.supabase.co'
FENCE_MD5='f6eb57a1c928ccaffa3e686d8b8ef1a2'


def plan_sql():
    return ' UNION ALL '.join(
        f"SELECT '{t}.{c}' AS field,count(*) FILTER(WHERE {c}::text LIKE '%{BASE_SOURCE}%')::int AS source_rows,"
        f"count(*) FILTER(WHERE {c}::text LIKE '%{BASE_TARGET}%')::int AS copy_rows,"
        f"count(*) FILTER(WHERE {c}::text LIKE '%{SOURCE}%' AND {c}::text ~* '(/sign/|[?&](token|access_token|signature|sig|authorization|key)=)' )::int AS signed_rows "
        f'FROM public.{t}' for t,c,_,_ in FIELDS)


def mutation_sql(commit=False, anon_key=None):
    binding=anon_key or "__COPY_ANON_BINDING_REQUIRED__"
    if anon_key:
        validate_anon(anon_key)
    pre=f"""BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $copy_guard$ BEGIN
 IF (SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure)))<>'{FENCE_MD5}'
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM storage.objects)<>3526
 THEN RAISE EXCEPTION 'copy_asset_target_or_baseline_drift'; END IF;
END $copy_guard$;
DO $copy_binding$ DECLARE token text; p jsonb; n integer:=0; BEGIN
 IF '{binding}'='__COPY_ANON_BINDING_REQUIRED__' THEN RAISE EXCEPTION 'copy_asset_anon_binding_required'; END IF;
 FOR token IN SELECT m[1] FROM public.site_pages CROSS JOIN LATERAL regexp_matches(blocks::text,'(eyJ[A-Za-z0-9_-]+[.]eyJ[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+)','g') m WHERE blocks::text LIKE '%{BASE_SOURCE}%' LOOP
  p:=convert_from(decode(translate(split_part(token,'.',2),'-_','+/')||repeat('=',(4-length(split_part(token,'.',2))%4)%4),'base64'),'UTF8')::jsonb;
  IF p->>'role' IS DISTINCT FROM 'anon' OR p->>'ref' IS DISTINCT FROM '{SOURCE}' THEN RAISE EXCEPTION 'copy_asset_nonanon_binding_rejected'; END IF;
  n:=n+1;
 END LOOP;
 IF n<>2 THEN RAISE EXCEPTION 'copy_asset_anon_count_drift'; END IF;
END $copy_binding$;
SET LOCAL session_replication_role='replica';
"""
    chunks=[]
    for t,c,kind,expected in FIELDS:
        expression=f"replace(t.{c}::text,'{BASE_SOURCE}','{BASE_TARGET}')"
        if t=='site_pages':
            expression=f"regexp_replace({expression},'(eyJ[A-Za-z0-9_-]+[.]eyJ[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+)','{binding}','g')"
        chunks.append(f"""DO $copy_asset$ DECLARE n integer; total integer:=0; BEGIN
 IF (SELECT count(*) FROM public.{t} WHERE {c}::text LIKE '%{BASE_SOURCE}%')<>{expected}
 OR EXISTS(SELECT 1 FROM public.{t} WHERE {c}::text LIKE '%{BASE_TARGET}%')
 OR EXISTS(SELECT 1 FROM public.{t} WHERE {c}::text LIKE '%{SOURCE}%' AND {c}::text ~* '(/sign/|[?&](token|access_token|signature|sig|authorization|key)=)' )
 THEN RAISE EXCEPTION 'copy_asset_{t}_{c}_baseline_drift'; END IF;
 LOOP
  WITH batch AS (SELECT id FROM public.{t} WHERE {c}::text LIKE '%{BASE_SOURCE}%' ORDER BY id LIMIT 100 FOR UPDATE)
  UPDATE public.{t} t SET {c}={expression}::{kind}
  FROM batch b WHERE t.id=b.id AND t.{c}::text LIKE '%{BASE_SOURCE}%';
  GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
  IF n=0 THEN EXIT; END IF;
  IF total>{expected} THEN RAISE EXCEPTION 'copy_asset_rowcount_drift'; END IF;
 END LOOP;
 IF total<>{expected} OR EXISTS(SELECT 1 FROM public.{t} WHERE {c}::text LIKE '%{BASE_SOURCE}%')
 OR (SELECT count(*) FROM public.{t} WHERE {c}::text LIKE '%{BASE_TARGET}%')<>{expected}
 THEN RAISE EXCEPTION 'copy_asset_{t}_{c}_postcondition'; END IF;
END $copy_asset$;
""")
    post=f"""DO $copy_binding$ DECLARE token text; p jsonb; n integer:=0; BEGIN
 FOR token IN SELECT m[1] FROM public.site_pages CROSS JOIN LATERAL regexp_matches(blocks::text,'(eyJ[A-Za-z0-9_-]+[.]eyJ[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+)','g') m WHERE blocks::text LIKE '%{BASE_TARGET}%' LOOP
  p:=convert_from(decode(translate(split_part(token,'.',2),'-_','+/')||repeat('=',(4-length(split_part(token,'.',2))%4)%4),'base64'),'UTF8')::jsonb;
  IF p->>'role' IS DISTINCT FROM 'anon' OR p->>'ref' IS DISTINCT FROM '{TARGET}' OR token IS DISTINCT FROM '{binding}'
  THEN RAISE EXCEPTION 'copy_asset_anon_postcondition'; END IF;
  n:=n+1;
 END LOOP;
 IF n<>2 THEN RAISE EXCEPTION 'copy_asset_anon_count_postcondition'; END IF;
END $copy_binding$;
SET LOCAL session_replication_role='origin';
DO $copy_guard$ BEGIN
 IF (SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure)))<>'{FENCE_MD5}'
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM storage.objects)<>3526
 THEN RAISE EXCEPTION 'copy_asset_postcondition_drift'; END IF;
END $copy_guard$;
"""
    return pre+''.join(chunks)+post+('COMMIT;\n' if commit else 'ROLLBACK;\n')


def validate_anon(key):
    if not re.fullmatch(r'[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+',key):
        raise RuntimeError('target_anon_format_rejected')
    part=key.split('.')[1]
    payload=json.loads(base64.urlsafe_b64decode(part+'='*((4-len(part)%4)%4)))
    if payload.get('role')!='anon' or payload.get('ref')!=TARGET:
        raise RuntimeError('target_anon_scope_rejected')


def run_protected(mode, receipt):
    pat=os.environ.get('SUPABASE_ACCESS_TOKEN')
    if not pat:raise RuntimeError('protected_pat_required')
    base=f'https://api.supabase.com/v1/projects/{TARGET}'
    req=urllib.request.Request(base+'/api-keys',headers={'Authorization':'Bearer '+pat})
    with urllib.request.urlopen(req,timeout=30) as response:keys=json.load(response)
    anon=next(x['api_key'] for x in keys if x.get('name')=='anon')
    validate_anon(anon)
    sql=mutation_sql(mode=='commit',anon)
    entry={'project_ref':TARGET,'mode':mode,'state':'dispatching','sql_sha256':hashlib.sha256(sql.encode()).hexdigest(),'expected_rows':259}
    if receipt.exists():
        old=json.loads(receipt.read_text())
        if old.get('state') in ('dispatching','uncertain','api_accepted'):
            raise RuntimeError('previous_dispatch_requires_readback')
    def save():
        fd=os.open(receipt,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
        with os.fdopen(fd,'w') as f:f.write(json.dumps(entry,indent=2)+'\n')
    save()
    request=urllib.request.Request(base+'/database/query',data=json.dumps({'query':sql}).encode(),method='POST',headers={'Authorization':'Bearer '+pat,'Content-Type':'application/json'})
    try:
        with urllib.request.urlopen(request,timeout=60) as response:response.read()
        entry['state']='api_accepted'
    except urllib.error.HTTPError as error:
        text=error.read(65536).decode('utf-8','replace')
        entry.update(state='failed_response',http=error.code,guards=sorted(set(re.findall(r'copy_asset_[a-z_]+',text))))
    except Exception:
        entry['state']='uncertain'
    save()
    print(json.dumps(entry))
    if entry['state']!='api_accepted':raise SystemExit(1)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-ref',required=True,choices=[TARGET])
    parser.add_argument('--mode',choices=['plan','rollback','commit'],default='plan')
    parser.add_argument('--execute',action='store_true')
    parser.add_argument('--receipt',type=Path)
    args=parser.parse_args()
    if args.execute:
        if args.mode=='plan' or not args.receipt:parser.error('protected execution requires rollback/commit and receipt')
        run_protected(args.mode,args.receipt)
        return
    print(json.dumps({'project_ref':TARGET,'mode':args.mode,'expected_rows':sum(f[3] for f in FIELDS),
                      'sql':plan_sql() if args.mode=='plan' else mutation_sql(args.mode=='commit')}))

if __name__=='__main__':
    try:main()
    except RuntimeError as error:
        print(json.dumps({'state':'STOP','guard':str(error)}));raise SystemExit(1)
