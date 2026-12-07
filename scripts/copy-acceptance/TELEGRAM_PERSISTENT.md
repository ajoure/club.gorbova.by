# Persistent receipt — q382fae, 07 December 2026

Sergey: «Отключи бота от амо и переделай тесты амо больше не нужно».
This supersedes only the ajoureDOC_bot temporary-window restriction. Do not bind
another working bot. The copy-only `copy-telegram-ingress` is separate from the
closed historical window endpoint. No timer, scheduled return, auto-reply or
production handler is installed. No bot token goes into Supabase.

All authenticated supported Telegram Update types are accepted into non-exposed
copy_preview.telegram_ingress_updates with RLS and service-only INVOKER RPC.
Its primary key (bot_id,update_id) deduplicates globally across test nonce changes.
Canonical hashing ignores object field order. Known credential fields/token
patterns are redacted before durable retention; no payload appears in logs or
responses. This is a receipt ledger, without app users/contacts/rights/payments.

The official Update inventory is pinned to Bot API10.5,07Dec2026:
https://core.telegram.org/bots/api#update . Empty allowed_updates excludes some
update types, so the bind operator explicitly subscribes to the full inventory.
No pending updates are dropped. getMe, current amoCRM webhook and exact SHA are
verified before one setWebhook. Original URL/options are retained only in a local
0600 emergency backup; restoring them needs a separate later instruction.

Deployment: fresh copy overlay undergoes native accept/duplicate/hash-conflict
ROLLBACK rehearsal and independent absence readback. Deploy only the new callback,
compare all existing function metadata, install only its three ingress settings,
verify wrong secret401/correct200/duplicate200, clean only the negative probe, bind
once and read back. Acquire copy target and bot mutexes for these mutations.

After BOUND release the deployment leases. A single bounded60-minute observer
waits for the new nonce private Start from Sergey's independently confirmed ID.
Before the sole plain, non-notifying test send it reacquires the bot mutex and
rechecks the destination. Durable dispatch intent prevents another attempt on
uncertainty. It never replies to clients and never changes/restores the webhook.
Export the acceptance snapshot and other updates into0600 files. A timeout ends
only the test observer: permanent ledger reception remains active.

Copy restore/cutover rehearsals must preserve this private live ledger; the copy
now has an explicitly authorized non-application incoming writer. Do not truncate,
roll it back into Source data, or assume zero app QA/cron means zero DB writes.
Source/Lovable, DNS, production, native Auth and other bots remain outside scope.
