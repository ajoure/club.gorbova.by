# Cron authentication: reviewed release procedure

This change is code and a proposed migration. It does not apply itself or
schedule new work. Deployment/database application requires separate release
authorization and the normal exact-SHA Lovable review.

## Why three JWT exceptions

- `telegram-media-worker-cron` authenticates `CRON_SECRET` before dispatch.
- Its downstream `telegram-media-worker` authenticates a distinct
  `TELEGRAM_MEDIA_WORKER_TOKEN` before claiming work. Its request has no user JWT
  either, so fixing only the wrapper would leave a second gateway failure.
- `system-health-full-check` accepts the exact cron/service secret or a verified
  staff role; a caller-controlled role claim is insufficient.

All three guards already fail closed. Their source and business behavior are
unchanged. Only their gateway configuration is added. No other function's JWT
verification is disabled. Authentication tests execute the actual media
handlers with isolated mocks and the real health authorization helper.

## Migration and preflight

`supabase/migrations/20261213104052_cron_auth_vault.sql` changes exactly existing
jobs 20 and 29. It validates their names, active state, minutely cadence and full
legacy request shapes, including URL, headers and body. Each secret is extracted
inside PostgreSQL and passed directly to `vault.create_secret`. Values never
appear in this file, returned result sets or newly written cron commands.
Existing matching named secrets are reused; mismatches abort without rotation.
The managed `postgres` role has no direct UPDATE privilege on `cron.job`, so
the migration does not use `SELECT FOR UPDATE` or change table privileges.
A transaction advisory lock serializes cooperating executions; job changes
still use the authorized `cron.alter_job` API. The project Lovable mutex must
exclude other cron configuration writers during preflight/application.
The two requests, bodies (`limit:10` / `source:cron`), default HTTP timeout and
cadences are preserved. No request is enqueued during application.

The replacement cron commands read these separate named secrets at invocation:

- `telegram_media_worker_cron_secret`
- `system_health_full_check_cron_secret`

A missing or empty Vault value raises before `net.http_post`, so it never
creates an unauthenticated request. Exact replay performs no writes; drift,
provider errors or failed readback roll back the entire migration. Provider
errors are replaced with fixed error codes without original DETAIL/HINT.

Run `scripts/cron-auth/preflight.sql` through the official Lovable plugin. Require
both identities/cadences/active flags and string mode to be true, either audited
`legacy_exact` commands or a separately verified exact prior application. Named
Vault rows must be absent or a single nonempty matching value; no generic command
or credential may be returned in a diagnostic query. A `managed_candidate` flag
is only a classification: use the exact readback query before treating it as an
already applied operation.

## Sequence after authorization

1. Record approved merged SHA, migration file SHA-256, current project and pending
   Lovable operation state. Review the exact release with Lovable in plan-only.
2. Deploy `telegram-media-worker-cron`, `telegram-media-worker` and
   `system-health-full-check` from that SHA, with the three checked-in
   `verify_jwt=false` entries. Preserve existing environment secrets. Never test
   with a valid production credential merely to prove authentication: doing so
   could process media or send health notifications. Missing/wrong-header checks
   must fail before work; exact guards are proven in isolated runtime tests.
3. Re-run preflight. If state is unchanged, apply the exact migration once through
   the official Lovable route, including required managed bookkeeping and review
   of its resulting diff/new SHA. On uncertain result, inspect that same request
   and objects; do not retry an application blindly.
4. Run `scripts/cron-auth/readback.sql`. Both rows require every boolean true.
   Verify unrelated jobs unchanged and inspect only redacted metadata for the
   next normal scheduled requests. SQL cron success alone means the HTTP request
   was enqueued, not that the Edge Function succeeded. Do not start a second
   manual worker/scan as a smoke test.
5. Check managed commit CI and review any platform-generated files. No frontend
   files change: Publish and desktop/mobile UI screenshots are not applicable.

Job 29 intentionally remains minutely: `cron-tick.ts` gates one logical daily
scan after 05:00 UTC and resumes bounded continuation work on minute ticks. The
existing scheduler migration and runtime tests establish this; changing it to
once daily would prevent normal continuation.

## Evidence boundaries and follow-ups

An absent config entry establishes a deployment-configuration defect; it does
not alone identify which endpoint generated a particular historical 401 or prove
what gateway configuration is currently deployed. The two cron wrappers and the
downstream worker are addressed together, with live attribution reported
separately. Existing Vault ACLs and provider logging must be checked at release.

This removes literals from current `cron.job.command` only. Old run histories,
backups and transient `net.http_request_queue` headers may still contain previous
or currently dispatched credentials. This change does not erase history, rotate
secrets or grant Vault access. Such operations need a separate approved scope.

The native PostgreSQL test uses synthetic Vault/cron API fixtures to validate SQL,
atomicity, replay, drift and runtime no-enqueue behavior. It does not validate
Vault encryption or production deployment. Existing jobs 44, 1154, 1156 and other
cron jobs are not changed.
