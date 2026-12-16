# CRM pipeline worker authentication: release handoff

This PR is preparation only. It does not change a cron command, read Vault,
invoke the worker, merge, deploy or publish anything.

## Confirmed mismatch

The existing minutely `crm-pipeline-automation-tick` job507 targets
`crm-pipeline-automation-worker` and constructs a Bearer header using the
existing `email_queue_service_role_key` reference. Only the cron command's
structure was inspected; Vault contents were not accessed.

The current config enables gateway JWT verification, while the handler only
accepts `x-worker-secret`. Thus a non-JWT managed service key cannot pass the
JWT gate, and merely changing the gate would still leave the handler rejecting
the existing cron caller. The previous config comment incorrectly described
an exact service-key check that the handler did not actually perform.

This patch uses the existing `requestHasServiceRoleKey` implementation, accepting
only an exact server-side service key in `Authorization: Bearer` or `apikey`,
or the existing independent dedicated worker secret. It never trusts decoded
JWT claims, a public API key or a nonempty header alone. Unauthorized requests
retain HTTP403 and return before client creation, scheduling or claiming.

The exact cause of the currently missing header is not proven by reading its
cron expression: its referenced Vault value might be absent or stale. This PR
cannot create that value. Do not treat the code patch as proof that the current
stored credential exists, is a modern API key, or matches the environment.

## Before any separately approved release

1. Recheck exact PR/head/CI, main and Lovable ownership. Obtain the project-required
   plan-only review before deploy. No automatic release is authorized by this PR.
2. Read job507 metadata without returning its command or headers. Preserve its
   existing minutely cadence, active flag, URL and credential reference.
3. Have the authorized owner confirm the existing cron credential is available
   and is the same exact service key as the function environment, through a
   supported secure human workflow. Agent Vault access is forbidden: do not
   read it through another channel, copy it into a command or rotate it here.
   If missing/stale, STOP and obtain a separate supported credential repair.
4. Inspect existing job/rule backlog and channels before enabling execution:
   normal cron ticks may resume existing task/email/Telegram actions. Do not
   call a valid-credential worker as a smoke test or replay unknown work.

## Release after approval

- Merge only the checked exact head; deploy only
  `crm-pipeline-automation-worker` with its checked-in `verify_jwt=false`.
  Internal exact-key checks must remain enabled.
- No schema migration, cron alteration, Vault write, secret rotation or Publish
  is required by this code change. The health preflight manifest does not change.
- OPTIONS200 confirms reachability only. Missing/wrong custom headers and
  unauthenticated/user/public/forged-service credentials must return403 before
  any queue access. Prefer isolated handler tests for adversarial cases.
- Observe 5–10 natural minute ticks in endpoint logs, associating the path with
  status and time; distinguish deliberately rejected auth probes. Cron SQL
  success and aggregate `net._http_response` counts alone do not prove this
  endpoint succeeded. Verify no header/secret values are recorded.
- If natural calls return403, investigate the existing credential with the
  authorized owner; do not weaken the checker. If401 remains, verify deployed
  gateway config and request attribution. Preserve unknown outcomes; no retries
  of real messages are part of this release.
