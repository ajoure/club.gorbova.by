-- READ ONLY. Exact command equality is checked inside the database; no secret
-- or command text is exposed. Verify job20/job29 only; schedules stay minutely.
WITH targets(job_id,job_name,function_name,vault_name,body_arguments) AS (VALUES
  (20::bigint,'telegram-media-worker-cron','telegram-media-worker-cron','telegram_media_worker_cron_secret','''limit'', 10'),
  (29::bigint,'system-health-full-check-daily','system-health-full-check','system_health_full_check_cron_secret','''source'', ''cron''')
), expected AS (
  SELECT t.*,format($runtime$DO $cron_auth$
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
END $cron_auth$;$runtime$,vault_name,
    'https://hdjgkjceownmmnrqqtuz.supabase.co/functions/v1/'||function_name,body_arguments) AS expected_command
  FROM targets t
)
SELECT job_id,function_name,j.jobname=job_name AS identity_ok,
  j.schedule='* * * * *' AS cadence_ok,j.active IS TRUE AS active_ok,
  j.command=expected_command AS exact_command_ok,
  (SELECT count(*) FROM vault.secrets WHERE name=vault_name)=1 AS one_named_vault_row,
  (SELECT coalesce(bool_and(nullif(btrim(decrypted_secret),'') IS NOT NULL),false)
    FROM vault.decrypted_secrets WHERE name=vault_name) AS vault_nonempty
FROM expected e LEFT JOIN cron.job j ON j.jobid=e.job_id ORDER BY job_id;
