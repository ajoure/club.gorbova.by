# QA application, own copy only

Sergey30Nov authorized full application publication on new.gorbova.by for synthetic allowlisted QA identities; customers/signup/payments/broadcasts remain blocked. Source code/data/keys are outside execute scope. Base application remains frozen8f3388b63, not future main schema assumptions. Copy-only scripts export the reviewed gate into a scratch build; Source App/main remain unchanged.

## Admission and fences

- Frontend loads App lazily only after native getUser, reserved.invalid/app_metadata identity checks and current private QA lease RPC. Public data/API requests remain protected server-side; frontend is not the security boundary. Existing account credentials cannot enter because email/password Auth stays off, signup stays off and the token hook admits only operator-managed QA UUIDs.
- Existing native service JWT verification is retained. The Edge wrapper receives the exact function slug and defaults to deny, including service requests. QA read allowlist: public-product and public-product-by-slug (foreign user_id denied), ai-access-status (native current user only), generate-affirmation. Newly reviewed public-product-by-slug/ai-access-status and MCP service discovery are GET only; write methods fail before handlers. Status projections never call the AI-generation helper. Pending invoice/image/audio paths return explicit503 without invoking their handlers. Payments, Telegram/email/SMS/broadcast/workers do not reach handlers.
- Separate copy_preview_qa_pre_request calls the unchanged closure verifier, denies client DML methods/non-RPC POST and sets the QA transaction read-only for read RPCs. Existing Auth/Storage verifiers, 37verify_jwt flags and project keys are not weakened. Native Storage RLS stays in force; a QA-only SELECT policy restores reads of the six formerly public media buckets while every bucket remains private. The frontend resolves public image references through authenticated downloads and local blob URLs, without exposing signed URLs. upload acceptance is a separate earlier proof, not an instruction to use real files in UI QA.
- Browser payment routes and external navigation are disabled; submission/sending controls are blocked in capture phase. Push permission/subscription creation is suppressed. These are UX fences in addition to server controls.
- Full dist excludes old spreadsheets/export/test datasets. Source refs/private credentials are scanned; version metadata contains exact application/tool/gate hashes, no local paths. A complete staged artifact is published only after CI and independent server closure proof.

## Native session handoff

ui_qa_session.py creates2reserved users through native Admin, marks ownership with app_metadata.copy_qa_run, gives only the disposable admin a copy-local role, and inserts private<=15min leases. It refuses to run without the reviewed read-only hook. No customer record/role is changed. Role cleanup is exact-user scoped; trigger-created referral fixtures use the existing audited cleanup helper.

The temporary task worker binds only127.0.0.1:8772. A user click opens /student or /admin in a popup. Native generate_link/verify produces a fresh session without email. The response sends tokens only to window.opener at https://new.gorbova.by; frontend checks both the exact loopback origin and the exact popup window. Tokens/passwords never enter URL, visible DOM, receipts, logs, Git or model. No browser cookies are edited or verifier bypassed. Loopback Host validation, CSP nonce, frame denial, no CORS and no-store prevent remote reading/rebinding/caching. This task worker is not a permanent daemon/watcher; it expires and cleans fixtures, and must be stopped gracefully after QA.

Operator-only SIGHUP renews the same owned identities' private15min leases after rechecking ownership; each renewal is recorded. The browser cannot renew its own lease. SIGTERM requests graceful cleanup after the current request; never SIGKILL or restart an uncertain worker. Receipt/PID must match the original process before any signal. After cleanup:513users/12099profiles/3526objects/QA0/cron0/http0, keys unchanged. Cleanup failure is a hold for same-object reconciliation, not permission to create another pair.

## Evidence required before reporting completion

1. PR/fullCI; nativeDDL rollback rehearsal and permanent managed apply/readback; all377functions bound/wrapped/deployed with37JWT flags preserved.
2. Anonymous and non-QA rejected at native/API/Edge; fresh QA native user+lease accepted; expiry/removal denied. Payments/broadcast methods and POST MCP cannot invoke handlers. Auth mail remains off and config paths503.
3. Native QA read RPC succeeds; own/foreign DML and mutating RPC cannot persist changes. No real business rows changed by UI exploration; baseline and exact fixture cleanup verified.
4. Exact published Pages SHA/version; student and read-only admin primary route matrix with desktop/mobile screenshots. Capture no customer, payment or secret data; use synthetic filters before screenshots of lists.
5. Instructions for test providers and RUNBOOK_CUTOVER in canonical Artifacts. Full restore/reverse replay and production switch still unproven/unauthorized by this QA release.

## Read projection audit
Frozen8f handlers/dependencies for by-slug and AI status match the reviewed tree. The catalog handler/dependency chain uses SELECT; status uses SELECT plus STABLE user_has_access_to_rule (Target definition hash9909a153d6b8ce3d1f537732c16a059a). Only these two handlers receive the additive guard export in a selective deployment; all other377-name/JWT37 configuration and existing stricter wrappers are preserved. Record the per-handler tool SHA override instead of claiming a homogeneous full redeploy. Native QA positive/expired/GET-only probes and fixture cleanup are required before acceptance.
