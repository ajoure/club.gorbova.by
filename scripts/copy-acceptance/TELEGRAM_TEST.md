> Historical receipt procedure, superseded 07 December by `TELEGRAM_WINDOW.md`.
> The old unbounded webhook phase is disabled. `ajoureDOC_bot` is a working amoCRM bot;
> only the separately launched q3a8557 window is permitted.

# Own-copy Telegram transport acceptance

Decisions qc66e15/q116851 explicitly designate @ajoureDOC_bot as the test bot
and permit replacing its amoCRM webhook. Save the full previous URL to an
operator-only0600 artifact before the change; receipts expose only its host.
Never change Source/Lovable or any other bot. Acquire the own-copy target mutex
before schema, secrets, deployment or provider binding. A separate QA UI worker
owns that mutex independently; do not interrupt it or remove its lease.

The persistent `copy-telegram-test-webhook` is a copy-only transport endpoint,
not the production Telegram business handler. The original377 functions and
four masked bot records stay unchanged. It uses its own non-exposed RLS tables
and service-only, SECURITY INVOKER RPC. It never writes application profiles,
contacts, consent, messages, payments or rights, and has no outbound capability.
This verifies provider ingress, secret authentication and duplicate handling;
it does not prove application support/funnels or authorize opening them.

Derive the Telegram header secret as SHA256 of the UTF8 Keychain webhook
secret inside the protected operator process. This supports arbitrary vault
characters while Telegram requires1–256 ASCII letters/digits/underscore/hyphen.
Install the resulting64hex value as COPY_TELEGRAM_TEST_WEBHOOK_SECRET and use
the identical value for Telegram secret_token; never print/store it in receipts.
The original Keychain entry is not changed. The bot token stays in Keychain;
the Edge callback does not need it.

Register a random32hex COPY_TELEGRAM_TEST_START_NONCE on the copy. Only a
private `/start copyqa_<nonce>` whose chat.id equals a non-bot sender.id records
a test-dialog candidate. Other genuine updates store only updateID/kind/hash,
not message bodies/attachments/contacts; callbacks send no replies. Confirm
that this candidate is Sergey's intended private test dialog before any future
outgoing test. Until then return the bot deep-link and ask to press Start.
Never infer the identity solely from a name or an arbitrary incoming chat.

Before setWebhook, deploy the exact reviewed endpoint, verify missing/wrong
secret401, one synthetic negative updateID with valid secret200 and retry200
with duplicate:true; SQL must report one row. Negative IDs separate operator
probes from Telegram's real nonnegative updateIDs. Do not retain probe rows
once their acceptance receipt is written. Requests/body bytes are bounded;
authentication precedes all body parsing and DB access.

Provider mutation uses a dispatch ledger before setWebhook and getWebhookInfo
readback of the SAME bot after it. On uncertain outcome, do not repeat or
restore blindly. Keep pending updates (`drop_pending_updates=false`) and bind
only `message` updates, max_connections1, to the exact own-copy URL. Keep the
private previous-URL backup for a separately authorized rollback. A positive
handcrafted header probe is not a verified original Telegram callback; record
that distinction until the private Start delivery is observed.
