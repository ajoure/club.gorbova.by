# Финальная дельта: закрытая репетиция перед отдельным cutover

Разрешено сейчас: план и репетиция без замены текущих данных и без cutover. Production остаётся единственным writer. Закрытая Pages-копия опубликована отдельно: ajoure/gorbova-copy-site PR1/a972605c7. DNS и открытие приложения этим не разрешены.

## Выявленный разрыв

Restore runbook16.11 и copy_fence20.11 появились до native closure30.11. Они не доказывают сохранность3Auth/DataAPI функций, приватного QA-реестра, restrictive Storage policy,18private buckets и owner initPlan policies PR787. Нельзя запускать прежний commit-copy с прежними513/3526 guards как готовый финальный перенос. DB-снимок15.11 и Storage freeze30.11 — исторические rehearsals, не финальная согласованная дельта.

## Последовательность, ожидающая свежего согласованного снимка

1. По отдельному решению зафиксировать write-pause Source, provider webhook queues и snapshot/cursor. Официальный Lovable export/download, свежие DB/Auth/Storage manifests; без обхода platform boundary. При отсутствии общего snapshot/доказанного reconciliation не переходить дальше.
2. Проверить archive SHA, полный список public/private/Auth таблиц, chunk fingerprints/rowcounts, sequences, grants/RLS/constraints и deployed source SHA. Согласовать соответствующий runtime: frozen8f не автоматически совместим с будущими изменениями main775. Новый snapshot требует новой ревизии, не механической подстановки чисел.
3. Новый restore-worker сначала должен доказать rollback на отдельной разрешённой изоляции, включая injected failures. Текущую проверенную копию ради репетиции не сбрасывать. Restore всего снимка и обратный replay сейчас не отрепетированы повторно и готовыми не считаются.
4. В **одной транзакции** restore применить8reviewed egress fences, copy-only Auth/DataAPI/QA DDL и restrictive Storage policy, заново закрыть все bucket public flags. Восстановить маскирование внешних интеграций/выключенный cron. Существующий approved owner initPlan и роли сохранить. Изменение Source functions/policies требует отдельной ревизии новых хешей.
5. В том же соединении до COMMIT: native Auth/signup/email closed + QA-only token hook, Realtime suspended, server-only Edge guard proofs свежие и подтверждены отдельно Management/API. Затем точный project-ref guard, `SET LOCAL search_path=public,extensions`, локальные attestation settings ниже и `docs/migrations/supabase-2026-11-09/COPY_RESTORE_PRECOMMIT_GUARD.sql` с ON_ERROR_STOP. Скрипт ничего не меняет: проверяет11function definitions+ACL, весь набор Storage policies, QA constraints/ACL+пустоту, pre_request и отсутствие public buckets/cron/queued HTTP. Он намеренно не содержит старых user/object rowcounts.
6. **Отдельная обязательная проверка полноты:** свежие snapshot manifests, таблицы/строки/chunk hashes/sequences/Auth, asset URL rebasing, Storage missing/extra/changed/deleted и содержимое. Gate закрытия не заменяет их. Storage API не входит в SQL transaction: отдельный журнал immutable versions, exact-object reconciliation и readback. Нельзя обещать атомарность DB+Storage или потерять delete/overwrite delta.
7. При любом FAIL/неопределённости — rollback, независимый same-object readback; не новый отчёт/повтор для обхода UNCERTAIN. После отдельно разрешённого успешного commit закрытие остаётся. Повторить native negative и synthetic Auth/Storage QA; обе UI-проверки после разрешённого app release.
8. Providers/keys/adapters, signing-key U4, domain map, финальная дельта и утверждённый traffic switch остаются самостоятельными gates. После открытия target writers rollback требует обратной синхронизации Auth/DB/Storage/платежей; простая смена DNS обратно не является доказанным rollback. Source bridge draftPR771 удаляется после финальной дельты и отдельного production разрешения.

Локальные settings — только дополнительное утверждение вызвавшего worker, **не доказательство настоящего project-ref соединения**. Worker обязан проверить целевой endpoint и собственный target lease до SQL:

```sql
BEGIN;
SET LOCAL search_path=public,extensions;
SET LOCAL gorbova.copy_target_ref='ypwsuumurrtkxatoyqhk';
SET LOCAL gorbova.copy_gate_mode='closed_restore_rehearsal';
-- approved restore + copy fences, then include COPY_RESTORE_PRECOMMIT_GUARD.sql
-- rehearsal ALWAYS ROLLBACK; final COMMIT needs separate approval and all gates.
ROLLBACK;
```

Базовые хеши — принятой закрытой копии30.11 после PR787; это намеренный fail-closed барьер. Каталожные OID/ACL отражают конкретные роли этой копии; пересоздание ролей/объектов нельзя автоматически легализовать перегенерацией expected digest. Guard не читает/печатает secrets, персональные строки, URLs Storage и tokens. Не вызывает внешних провайдеров и не изменяет auth.uid/JWT/SSO verifiers.

SQL-шаблон хранится в каталоге плана, не является runtime/deploy-скриптом и автоматически нигде не подключён. Существующий CI запрет target-ref в production code сохранён без изменений. Его отдельное включение в будущий restore-worker требует новой проверки всех описанных gates.
