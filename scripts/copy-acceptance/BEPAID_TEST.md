# bePaid: one own-copy test

Decision q0c96ba (Sergey, 2026-12-03) permits the live shop's credentials for
one test payment on `ypwsuumurrtkxatoyqhk`. No shop settings or Source changes.

Official references:
- https://docs.bepaid.by/en/using_api/testing/ — no separate shop needed;
  `test: true` prevents submission to the processing network for settlement.
- https://docs.bepaid.by/en/integration/widget/payment_token/ — checkout request.
- https://docs.bepaid.by/en/integration/widget/query/ — GET the same token and
  verify the returned `test` flag before displaying any payment form.
- https://docs.bepaid.by/en/integration/card_api/testing/ — official test cards.
- https://docs.bepaid.by/en/using_api/webhooks/ — Basic/RSA authentication and
  duplicate delivery handling; test callbacks carry the transaction test flag.

The operator forces `test: true`, one attempt, 100 minor BYN, credit card only,
one reserved `.invalid` address and a unique nonce. It reads credentials only
from the copy's existing connected bePaid integration inside a protected
Keychain-launched process. Credentials and payment tokens remain in memory.
The exact historical `fenced-by-gorbova-copy` marker is not a credential and
is rejected before any provider request. A connected integration status alone
does not prove usable credentials. Provider requests use the established Belarus SOCKS route. Checkout creation
is never blindly repeated after an uncertain result.

The temporary callback requires the exact copy URL, merchant authentication,
strict `test === true`, the fixed amount/currency/type and a registered nonce
with at most a one-hour lifetime. It writes only a private, RLS-protected test
ledger through a service-only RPC. Repeated UID/status is explicitly marked as
a duplicate. Live callbacks, other amounts and unrelated tracking IDs fail.
RSA is mandatory whenever the provider supplies Content-Signature.

Acquire the target mutex before SQL/deployment/runtime. Apply the reviewed
`scripts/copy_bepaid_test.sql` to the copy only, after rollback rehearsal.
Deploy only `copy-bepaid-test-callback` using `deploy_copy_bepaid_test.py` from
the clean merged SHA. No existing function or JWT guard is replaced.
The checkout worker also needs the dedicated mutex. Launch once, use the
local wrapper page, enter only an official test card, then check the same run.
Its provider GET must independently report `test: true` and `successful`.
Record the original authenticated callback before the duplicate probe.

Cleanup: gracefully stop the verified worker (it deletes only its exact nonce
row), independently confirm copied orders/payments/entitlements hashes,
delete the temporary Edge Function, then drop the empty test table and RPC.
Record readback and release only the owned mutex. Do not remove unrelated QA
fixtures, keys, users or workers.

This verifies the provider payment/callback transport and deduplication.
It does not prove the normal application's order/entitlement business flow:
regular payments and notifications remain closed for QA.

When diagnosing a failed checkout, receipts record its HTTP status, current
stage, and presence booleans for a token/redirect, never their values. GET
requests omit an empty JSON Content-Type header. An uncertain checkout must
be reconciled before any further dispatch; a receipt is never reused for POST.
