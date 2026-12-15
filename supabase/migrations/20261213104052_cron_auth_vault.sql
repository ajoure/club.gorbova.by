-- Apply only after the three independently authenticated handlers have been
-- deployed with verify_jwt=false. No request is enqueued by this migration.
-- Legacy literals are read and transferred to Vault entirely inside PostgreSQL;
-- neither their values nor a secret-bearing command are returned or persisted here.
DO $migration$
DECLARE
  target record;
  existing_job record;
  legacy_match text[];
  secret_value text;
  secret_id uuid;
  expected_command text;
  legacy_pattern text;
  failure_code text;
BEGIN
  -- The managed postgres role can call cron.alter_job but cannot UPDATE
  -- cron.job directly (including SELECT FOR UPDATE). Serialize cooperating
  -- releases without widening that ACL; mutation stays inside pg_cron's API.
  PERFORM pg_advisory_xact_lock(hashtextextended('gorbova:cron-auth-vault:20:29', 0));
  IF current_setting('standard_conforming_strings') <> 'on' THEN
    RAISE EXCEPTION 'cron_auth_vault_string_mode_changed';
  END IF;

  FOR target IN SELECT * FROM (VALUES
    (20::bigint, 'telegram-media-worker-cron', 'telegram-media-worker-cron',
      'telegram_media_worker_cron_secret', '''limit''\s*,\s*10', '''limit'', 10'),
    (29::bigint, 'system-health-full-check-daily', 'system-health-full-check',
      'system_health_full_check_cron_secret', '''source''\s*,\s*''cron''', '''source'', ''cron''')
  ) AS t(job_id,job_name,function_name,vault_name,body_pattern,body_arguments)
  LOOP
    SELECT * INTO STRICT existing_job FROM cron.job WHERE jobid=target.job_id;
    IF existing_job.jobname IS DISTINCT FROM target.job_name
      OR existing_job.active IS DISTINCT FROM true
      OR existing_job.schedule IS DISTINCT FROM '* * * * *'
    THEN RAISE EXCEPTION 'cron_auth_vault_job_baseline_changed'; END IF;

    -- Deliberately strict: only the two audited net.http_post payloads are
    -- accepted. Extra headers, statements, changed bodies/URLs or timeouts stop
    -- the whole transaction; a generic SQL/secret parser is not an approval.
    legacy_pattern := '^\s*SELECT\s+net\.http_post\s*\(\s*url\s*:=\s*''https://hdjgkjceownmmnrqqtuz\.supabase\.co/functions/v1/'
      || target.function_name || '''\s*,\s*headers\s*:=\s*jsonb_build_object\s*\(\s*''Content-Type''\s*,\s*''application/json''\s*,\s*''x-cron-secret''\s*,\s*''([^'']+)''\s*\)\s*,\s*body\s*:=\s*jsonb_build_object\s*\(\s*'
      || target.body_pattern || '\s*\)\s*\)\s*;\s*$';

    expected_command := format($runtime$DO $cron_auth$
DECLARE v_secret text;
BEGIN
  SELECT decrypted_secret INTO STRICT v_secret
  FROM vault.decrypted_secrets WHERE name = %L;
  IF v_secret IS NULL OR btrim(v_secret) = '' THEN
    RAISE EXCEPTION 'cron_auth_vault_secret_missing';
  END IF;
  PERFORM net.http_post(
    url := %L,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret),
    body := jsonb_build_object(%s)
  );
END $cron_auth$;$runtime$, target.vault_name,
      'https://hdjgkjceownmmnrqqtuz.supabase.co/functions/v1/' || target.function_name,
      target.body_arguments);

    SELECT id INTO secret_id FROM vault.secrets WHERE name=target.vault_name;
    IF (SELECT count(*) FROM vault.secrets WHERE name=target.vault_name) > 1 THEN
      RAISE EXCEPTION 'cron_auth_vault_duplicate_secret_name';
    END IF;

    IF existing_job.command = expected_command THEN
      -- Exact idempotent replay only; never silently accept a changed command
      -- or an absent/empty secret and never rotate an existing secret here.
      IF secret_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM vault.decrypted_secrets
        WHERE id=secret_id AND nullif(btrim(decrypted_secret),'') IS NOT NULL
      ) THEN RAISE EXCEPTION 'cron_auth_vault_replay_secret_missing'; END IF;
      CONTINUE;
    END IF;

    legacy_match := regexp_match(existing_job.command, legacy_pattern);
    IF legacy_match IS NULL OR nullif(btrim(legacy_match[1]),'') IS NULL THEN
      RAISE EXCEPTION 'cron_auth_vault_command_baseline_changed';
    END IF;
    secret_value := legacy_match[1];
    IF secret_id IS NULL THEN
      secret_id := vault.create_secret(secret_value, target.vault_name,
        'Existing cron credential; transferred server-side without rotation.');
    ELSIF NOT EXISTS (
      SELECT 1 FROM vault.decrypted_secrets WHERE id=secret_id AND decrypted_secret=secret_value
    ) THEN RAISE EXCEPTION 'cron_auth_vault_existing_secret_mismatch'; END IF;

    PERFORM cron.alter_job(target.job_id, command := expected_command);
    IF NOT EXISTS (
      SELECT 1 FROM cron.job WHERE jobid=target.job_id AND jobname=target.job_name
        AND active AND schedule='* * * * *' AND command=expected_command
    ) OR NOT EXISTS (
      SELECT 1 FROM vault.decrypted_secrets WHERE id=secret_id AND decrypted_secret=secret_value
    ) THEN RAISE EXCEPTION 'cron_auth_vault_readback_failed'; END IF;
    secret_value := NULL;
    legacy_match := NULL;
  END LOOP;
EXCEPTION WHEN OTHERS THEN
  -- Suppress underlying error DETAIL/CONTEXT: a provider failure may otherwise
  -- interpolate vault.create_secret arguments. The transaction still rolls back.
  failure_code := SQLERRM;
  IF failure_code <> ALL (ARRAY[
    'cron_auth_vault_string_mode_changed', 'cron_auth_vault_job_baseline_changed',
    'cron_auth_vault_duplicate_secret_name', 'cron_auth_vault_replay_secret_missing',
    'cron_auth_vault_command_baseline_changed', 'cron_auth_vault_existing_secret_mismatch',
    'cron_auth_vault_readback_failed'
  ]) THEN failure_code := 'cron_auth_vault_migration_rejected'; END IF;
  -- Reconstruct even known errors, discarding arbitrary provider DETAIL/HINT.
  RAISE EXCEPTION USING MESSAGE=failure_code, ERRCODE='P0001', DETAIL='', HINT='';
END $migration$;
