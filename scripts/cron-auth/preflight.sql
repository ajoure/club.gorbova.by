-- READ ONLY. No raw cron command, credential, HTTP response or Vault value is
-- returned. All matching/equality is evaluated inside PostgreSQL.
WITH targets(job_id,job_name,function_name,vault_name,body_pattern) AS (VALUES
  (20::bigint,'telegram-media-worker-cron','telegram-media-worker-cron','telegram_media_worker_cron_secret','''limit''\s*,\s*10'),
  (29::bigint,'system-health-full-check-daily','system-health-full-check','system_health_full_check_cron_secret','''source''\s*,\s*''cron''')
), classified AS (
  SELECT t.*,j.jobname,j.schedule,j.active,j.command,
    regexp_match(j.command,
      '^\s*SELECT\s+net\.http_post\s*\(\s*url\s*:=\s*''https://hdjgkjceownmmnrqqtuz\.supabase\.co/functions/v1/'
      ||t.function_name||'''\s*,\s*headers\s*:=\s*jsonb_build_object\s*\(\s*''Content-Type''\s*,\s*''application/json''\s*,\s*''x-cron-secret''\s*,\s*''([^'']+)''\s*\)\s*,\s*body\s*:=\s*jsonb_build_object\s*\(\s*'
      ||t.body_pattern||'\s*\)\s*\)\s*;\s*$') AS literal_match
  FROM targets t LEFT JOIN cron.job j ON j.jobid=t.job_id
)
SELECT job_id,function_name,jobname=job_name AS identity_ok,
  schedule='* * * * *' AS cadence_ok,active IS TRUE AS active_ok,
  CASE WHEN literal_match IS NOT NULL THEN 'legacy_exact'
    WHEN command LIKE 'DO $cron_auth$%' AND position(vault_name IN command)>0 THEN 'managed_candidate'
    ELSE 'unexpected' END AS command_shape,
  (SELECT count(*) FROM vault.secrets WHERE name=vault_name) AS named_vault_rows,
  (SELECT coalesce(bool_and(nullif(btrim(decrypted_secret),'') IS NOT NULL),false)
    FROM vault.decrypted_secrets WHERE name=vault_name) AS existing_vault_nonempty,
  CASE WHEN literal_match IS NOT NULL THEN
    (SELECT coalesce(bool_and(decrypted_secret=literal_match[1]),true)
      FROM vault.decrypted_secrets WHERE name=vault_name)
    ELSE NULL END AS existing_vault_matches_legacy,
  current_setting('standard_conforming_strings')='on' AS string_mode_ok
FROM classified ORDER BY job_id;
