# Auth email issuance policy

`auth-actions` reserves quota against normalized input before any account or
legacy-profile lookup, provisioning, or link generation. The actions share the
same account keys with the email hook. Limits use the existing service-only
`rr_public_rate_limit_hit` RPC; no schema migration is required.

| Scope | Short window | Hour window |
| --- | --- | --- |
| Account | 2 requests / 300 seconds | 26 requests / 3600 seconds |
| Client IP (auth-actions only) | 10 requests / 300 seconds | 130 requests / 3600 seconds |

Hourly ceilings include one boundary burst. Short windows are checked first.
Rejected hits do not move the counter's `window_started_at`; the short window
reopens after five minutes. Requests can still compete for the next available
slot. Password sign-in does not use this quota. SMTP failures and repeated hook
deliveries conservatively consume reservations; the SDK retains its original
send idempotency key. Independent window reservations may consume an earlier
slot if a later check fails; they cannot over-admit within either window.

Keys use domain-separated HMACs with the existing server-only service credential;
raw email and IP are not written into the shared counter table. Rotating that
credential resets these namespaces. The IP reader follows the existing inline
OTP proxy-header convention; trusted header replacement at ingress needs a
separate environment check. If no client IP is available, account quotas still
apply. The hook must not rate-limit by the delivery proxy's IP.

Valid `auth-actions` requests always return HTTP 200 and `{"success":true}`:
sent, limited, absent account, already confirmed, privileged account, or delivery
failure. Input/action validation still returns 400. Backend errors fail closed.
This unifies response content/status, not execution timing or guaranteed delivery.

The `super_admin` role cannot receive any of the six hook email types or a
public recovery/signup link from `auth-actions`. Recovery links can establish a
session too, so excluding only magic links would leave an alternate email access
path. Recovery for this role requires the owner's separate administrative
process. Existing password grants and sessions are unchanged.

## Hook assurance boundary

The pinned `@lovable.dev/email-js@0.1.0` verifies signature, version, and run ID
before calling the guarded definition. A nonretryable `EmailAPIError` stops the
send and produces a permanent 400 response. No custom signature verifier is used.
Role checks use the canonical auth user plus the existing `has_role_v2` RPC;
lookup failure or incomplete pagination prevents delivery. For email changes,
the previous mailbox is checked as well.

The repository's function configuration does **not** prove attachment to the
hosted auth service. The SDK's signed Lovable work-request envelope does **not**
prove that GoTrue waits for this function. Hook refusal therefore means delivery
suppression only, conditional on routing through this hook. It does not prove
that token creation rolls back. The direct auth API remains outside
`auth-actions`; full coverage needs a separate platform configuration review.
No runtime auth requests are needed or permitted to claim source-only coverage.

References:

- [Supabase Send Email Hook](https://supabase.com/docs/guides/auth/auth-hooks/send-email-hook)
- [Lovable custom emails](https://docs.lovable.dev/features/custom-emails)
- [Pinned SDK implementation](https://www.npmjs.com/package/@lovable.dev/email-js/v/0.1.0)
- [GoTrue mail implementation](https://github.com/supabase/auth/blob/master/internal/api/mail.go)

## Release requirements

Before a separately authorized release, confirm the existing counter RPC and
role RPC/ACLs in the managed environment, establish the actual hook routing, and
review the limitation above. Deploy `auth-actions` and `auth-email-hook` with their
shared dependencies. The regenerated source digest also requires
`system-health-full-check` for its attestation. Its alert logic is unchanged.
The repository's shared-source digest also changes. Deploy all existing
consumers of that marker: `sales-runtime-worker`, `sales-runtime-control`,
`telegram-webhook`, `telegram-media-worker`, and `instagram-monitor`. Their
business source is unchanged; the deploy keeps their attestation consistent.
No migration is required. The six/eight digit frontend addition now requires Publish and published desktop/mobile verification during a separately authorized release.

A future health notification needs privacy-safe aggregated denial counters,
thresholds, freshness/error handling, and deduplication through the existing
health report/notification path. It is intentionally outside this patch.

## Offline verification

Run handler, limiter, real signed SDK, and existing URL tests with:

```sh
deno test --no-lock --config tests/auth-email/deno.json \
  --allow-env=SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY,YANDEX_SMTP_PASSWORD,NODE_ENV \
  tests/auth-email/actions_test.ts \
  supabase/functions/_shared/auth-email-policy_test.ts \
  supabase/functions/auth-email-hook/issuance-policy_test.ts \
  supabase/functions/auth-email-hook/public-auth-confirmation_test.ts
node tests/auth-email/rate-limit-postgres.mjs
```

The SQL test creates and stops its own socket-only local PostgreSQL cluster.
Use `PG_TEST_BIN` when PostgreSQL binaries are in a different directory.
All identities, credentials, URLs, and signatures in tests are local fixtures.
Branch pushes skip the production webhook runtime workflow; its main,
scheduled, release-workflow, and manual triggers keep their existing behavior.

## Six/eight digit client compatibility

Inline forms accept exactly six or eight ASCII digits and require explicit
confirmation (button/Enter). Typing/pasting six digits never auto-submits an
eight-digit prefix. Seven digits and malformed input are rejected before any
verification call/attempt. The hook and verifier preserve all eight digits.
The questionnaire uses the same hook and accepts both lengths too.

`request-inline-otp` still generates its own six-digit code with
`generateOtpCode`, stores its HMAC in `inline_otp_codes`, and mails via SMTP.
`verify-inline-otp` consumes that custom code, then mints a `token_hash` with
the admin API for a Supabase session exchange. The Supabase Auth email-code
length setting does not change this custom generator. It is intentionally not
changed here; eight-digit acceptance prepares the reader, without inventing
or reconstructing codes absent from storage. Direct Supabase Auth codes are
issued by GoTrue/Lovable instead. Their hosted settings remain unchanged.

This addition changes frontend UI: a future authorized release needs frontend
Publish and published desktop/mobile verification, as well as deployment of
`verify-inline-otp` and the previously listed functions. None is performed as
part of this PR preparation. Hook attachment/token rollback remain unproven.
