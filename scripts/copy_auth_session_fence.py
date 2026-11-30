#!/usr/bin/env python3
"""Expire inherited copy sessions; never touch users, passwords, roles or keys."""
import argparse,json
from deploy_copy_functions import TARGET

FENCE_MD5='f6eb57a1c928ccaffa3e686d8b8ef1a2'
COPY_CREATED_AT='2026-11-20T19:46:00Z'


def plan_sql():
    return f"""SELECT jsonb_build_object(
 'users',(SELECT count(*) FROM auth.users),
 'sessions',(SELECT count(*) FROM auth.sessions),
 'unexpired_sessions',(SELECT count(*) FROM auth.sessions WHERE not_after IS NULL OR not_after>now()),
 'refresh_tokens',(SELECT count(*) FROM auth.refresh_tokens),
 'unrevoked_refresh_tokens',(SELECT count(*) FROM auth.refresh_tokens WHERE coalesce(revoked,false)=false),
 'new_copy_sessions',(SELECT count(*) FROM auth.sessions WHERE created_at>'{COPY_CREATED_AT}'),
 'new_copy_refresh',(SELECT count(*) FROM auth.refresh_tokens WHERE created_at>'{COPY_CREATED_AT}')
) AS copy_auth_fence_plan;"""


def mutation_sql(commit=False):
    return f"""BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $copy_auth$ DECLARE users_before text; roles_before text; n integer; total integer:=0; active_sessions integer; active_refresh integer; BEGIN
 IF (SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))) IS DISTINCT FROM '{FENCE_MD5}'
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM auth.sessions)<>1524
 OR (SELECT count(*) FROM auth.refresh_tokens)<>29393
 OR EXISTS(SELECT 1 FROM auth.sessions WHERE created_at>'{COPY_CREATED_AT}')
 OR EXISTS(SELECT 1 FROM auth.refresh_tokens WHERE created_at>'{COPY_CREATED_AT}')
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 THEN RAISE EXCEPTION 'copy_auth_target_or_snapshot_drift'; END IF;
 SELECT count(*) INTO active_sessions FROM auth.sessions WHERE not_after IS NULL OR not_after>now();
 SELECT count(*) INTO active_refresh FROM auth.refresh_tokens WHERE coalesce(revoked,false)=false;
 IF active_sessions=0 AND active_refresh=0 THEN RETURN; END IF;
 IF active_sessions<>1524 OR active_refresh<>1521 THEN RAISE EXCEPTION 'copy_auth_active_count_drift'; END IF;
 -- Fingerprints are evaluated only in PostgreSQL; no credential values leave it.
 SELECT md5(coalesce(string_agg(md5(to_jsonb(u)::text),'' ORDER BY u.id),'')) INTO users_before FROM auth.users u;
 SELECT md5(coalesce(string_agg(md5(to_jsonb(r)::text),'' ORDER BY md5(to_jsonb(r)::text)),'')) INTO roles_before FROM public.user_roles r;
 LOOP
  WITH batch AS (SELECT id FROM auth.sessions WHERE created_at<='{COPY_CREATED_AT}' AND (not_after IS NULL OR not_after>now()) ORDER BY id LIMIT 100 FOR UPDATE)
  UPDATE auth.sessions s SET not_after=now()-interval '1 second',updated_at=now() FROM batch b WHERE s.id=b.id AND (s.not_after IS NULL OR s.not_after>now());
  GET DIAGNOSTICS n=ROW_COUNT;total:=total+n;
  IF n=0 THEN EXIT; END IF;
  IF total>1524 THEN RAISE EXCEPTION 'copy_auth_session_rowcount_drift'; END IF;
 END LOOP;
 IF total<>1524 THEN RAISE EXCEPTION 'copy_auth_session_rowcount_drift'; END IF;
 total:=0;
 LOOP
  WITH batch AS (SELECT id FROM auth.refresh_tokens WHERE created_at<='{COPY_CREATED_AT}' AND coalesce(revoked,false)=false ORDER BY id LIMIT 100 FOR UPDATE)
  UPDATE auth.refresh_tokens r SET revoked=true,updated_at=now() FROM batch b WHERE r.id=b.id AND coalesce(r.revoked,false)=false;
  GET DIAGNOSTICS n=ROW_COUNT;total:=total+n;
  IF n=0 THEN EXIT; END IF;
  IF total>1521 THEN RAISE EXCEPTION 'copy_auth_refresh_rowcount_drift'; END IF;
 END LOOP;
 IF total<>1521 OR EXISTS(SELECT 1 FROM auth.sessions WHERE not_after IS NULL OR not_after>now())
 OR EXISTS(SELECT 1 FROM auth.refresh_tokens WHERE coalesce(revoked,false)=false)
 OR users_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg(md5(to_jsonb(u)::text),'' ORDER BY u.id),'')) FROM auth.users u)
 OR roles_before IS DISTINCT FROM (SELECT md5(coalesce(string_agg(md5(to_jsonb(r)::text),'' ORDER BY md5(to_jsonb(r)::text)),'')) FROM public.user_roles r)
 THEN RAISE EXCEPTION 'copy_auth_postcondition_failed'; END IF;
END $copy_auth$;
"""+('COMMIT;\n' if commit else 'ROLLBACK;\n')


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--project-ref',required=True,choices=[TARGET])
    p.add_argument('--mode',choices=['plan','rollback','commit'],default='plan')
    args=p.parse_args()
    print(json.dumps({'project_ref':TARGET,'mode':args.mode,'sessions_to_expire':1524,'refresh_to_revoke':1521,
                      'sql':plan_sql() if args.mode=='plan' else mutation_sql(args.mode=='commit')}))

if __name__=='__main__':main()
