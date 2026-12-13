# Bounded working-bot test preparation — q3a8557, 07 December 2026

This supersedes old unbounded binding commands only for the one approved window.
`ajoureDOC_bot` is a working amoCRM customer bot. **Preparation never binds it.**
The coordinator must separately choose the start time and give the launch command.
No other working bot is authorized. Source, DNS, production data and native Auth
are outside scope. Do not use the historical `telegram_test_operator.py webhook`
phase: it lacks the deadline/return worker.

The new copy-only ingress accepts `/start copyqa_<nonce>` and a bot-qualified
command, with whitespace normalization. A private positive chat ID must equal the
sender ID; bot senders cannot become candidates. This is a candidate, not proof
of Sergey's identity: the operator needs independently confirmed Sergey's chat ID
before the one send. A name/username alone is insufficient. No app users, contacts,
consents, rights or payments are created. The handler itself never sends anything.

Authenticated updates, including other clients' messages/attachment metadata, are
kept in an unexposed RLS table with service-only access, never in logs/responses.
The original forensic ledger remains intact. All updates from this nonce window
are exported locally to `PRIVATE_updates.json`, mode0600, directory0700, for manual
handoff to amoCRM. Downloading attachment bytes or sending them onward is separate.
Data/API anonymous/authenticated roles have no ledger or RPC access.

`prepare` creates a manifest/deep link locally; `deploy` applies a rollback-tested
copy overlay and deploys **only** the exact reviewed callback with JWT enabled.
No webhook secret/nonce is installed during these phases. They leave it closed401.
`arm` requires the subsequent launch command, exact clean SHA, target mutex and
protected env through Keychain Vault. It verifies the bot and current amoCRM URL,
saves URL/allowed_updates/max_connections in a private0600 file, and rejects custom
certificates. The previously accepted amoCRM setup uses no secret_token; Telegram
cannot read back an old token. If amoCRM config changes, stop and re-review rather
than inventing a missing secret or overwriting another integration.

**Before any provider mutation** the operator starts an independent detached return
worker and verifies its armed receipt/liveness. Deadline = start+900s; restoration
starts45s early to reserve time for bounded provider requests. It preserves current
allowed_updates and max_connections, never drops pending updates, and reads back
amoCRM after one restore POST. If a POST is uncertain it performs GET on the same
bot, never retries the POST. If another actor changed the destination, it records
the host/pending count without overwriting that actor. The worker exports updates,
re-enables JWT, and removes only four temporary copy secrets. An expired window is
also blocked by both ingress and SQL independently. No bot token goes into Supabase.

The detached worker survives exit/crash of the primary operator; it does not survive
a powered-off Mac or loss of provider/network access. Do not schedule maintenance,
volume changes or sleep during the window. An infrastructure failure remains
UNCERTAIN and needs provider readback, not a second launch. The worker is an explicitly
requested one-shot timer, not a permanent watcher/automation. Keep the target lock
through the entire bounded window and cleanup; do not run during restore rehearsal.

`send` is one-shot: it requires the independently confirmed chat ID, exactly one
native private_start candidate, active copy webhook and >30s remaining. Persisted
intent prevents repetition even on timeout. One non-notifying plain test message,
no business content. Read the same response/message if uncertain; never send again.

Offline tests cover authentication, body bounds, start normalization, expired
window, payload retention/deduplication, uncertain restore POST, already restored
and foreign webhook cases. A live provider test is **not** claimed until the
coordinator starts the one bounded window and Sergey presses its new Start link.
