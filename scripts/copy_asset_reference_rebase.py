#!/usr/bin/env python3
"""Generate reviewed copy-only asset URL SQL. Plan is read-only by default."""
import argparse
import json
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
        f"count(*) FILTER(WHERE {c}::text LIKE '%{SOURCE}%' AND {c}::text LIKE '%/storage/v1/object/sign/%')::int AS signed_rows "
        f'FROM public.{t}' for t,c,_,_ in FIELDS)


def mutation_sql(commit=False):
    pre=f"""BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $copy_guard$ BEGIN
 IF (SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure)))<>'{FENCE_MD5}'
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM storage.objects)<>3526
 THEN RAISE EXCEPTION 'copy_asset_target_or_baseline_drift'; END IF;
END $copy_guard$;
SET LOCAL session_replication_role='replica';
"""
    chunks=[]
    for t,c,kind,expected in FIELDS:
        chunks.append(f"""DO $copy_asset$ DECLARE n integer; total integer:=0; BEGIN
 IF (SELECT count(*) FROM public.{t} WHERE {c}::text LIKE '%{BASE_SOURCE}%')<>{expected}
 OR EXISTS(SELECT 1 FROM public.{t} WHERE {c}::text LIKE '%{BASE_TARGET}%')
 OR EXISTS(SELECT 1 FROM public.{t} WHERE {c}::text LIKE '%{SOURCE}%' AND {c}::text LIKE '%/storage/v1/object/sign/%')
 THEN RAISE EXCEPTION 'copy_asset_{t}_{c}_baseline_drift'; END IF;
 LOOP
  WITH batch AS (SELECT id FROM public.{t} WHERE {c}::text LIKE '%{BASE_SOURCE}%' ORDER BY id LIMIT 100 FOR UPDATE)
  UPDATE public.{t} t SET {c}=replace(t.{c}::text,'{BASE_SOURCE}','{BASE_TARGET}')::{kind}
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
    post=f"""SET LOCAL session_replication_role='origin';
DO $copy_guard$ BEGIN
 IF (SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure)))<>'{FENCE_MD5}'
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM storage.objects)<>3526
 THEN RAISE EXCEPTION 'copy_asset_postcondition_drift'; END IF;
END $copy_guard$;
"""
    return pre+''.join(chunks)+post+('COMMIT;\n' if commit else 'ROLLBACK;\n')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-ref',required=True,choices=[TARGET])
    parser.add_argument('--mode',choices=['plan','rollback','commit'],default='plan')
    args=parser.parse_args()
    print(json.dumps({'project_ref':TARGET,'mode':args.mode,'expected_rows':sum(f[3] for f in FIELDS),
                      'sql':plan_sql() if args.mode=='plan' else mutation_sql(args.mode=='commit')}))

if __name__=='__main__':main()
