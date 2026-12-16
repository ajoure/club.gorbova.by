# Атомарная выдача оплаченного доступа

`commit_paid_primary_fulfillment(order_id, receipt_id, product_id, expected, plan)`
доступна только `service_role`. Служебный ключ не заменяет проверки: функция
сама сверяет оплаченный заказ, receipt, пользователя, продукт, тариф, валюту,
тип операции, отсутствие удаления/возврата и точную сохранённую связь группы.
Для дополнений ЦБ сохраняется существующая политика положительного остатка
частично возвращённого группового платежа и запретов revoke/reduce по item.

`expected` содержит полные исходные строки `order`, `receipt`, `entitlement`
или null, `subscription` или null, `cleanup_subscriptions` и необязательную
`collision_entitlement`. PostgREST timestamps сохраняются без Date round trip.
RPC блокирует receipt/order, user+product (включая отсутствие строки), затем
сверяет JSONB snapshots. CAS-конфликт не разрешает старый mutable writer.

`plan` содержит `window:{start,end,rule}`, `entitlement:{mode,record}`,
`subscription:{mode,record}`, `disable_auto_renew_ids`, `effects`. Допускаются
только явно перечисленные поля; user/profile/order/product выводятся в SQL.
Конец периода SQL вычисляет заново из сохранённых правил тарифа/продукта,
замороженного course snapshot, ЗГ27, подтверждённого recovery UID, дополнения
или 3DS/proration. Тело запроса и название context не подтверждают даты.
Нулевые trial и явные авторизованные ручные изменения имеют отдельный путь.

Первичная entitlement/subscription, отключение старого автопродления,
свидетельство операции и outbox фиксируются одной транзакцией. Ключ —
купленный order+product: следующие взносы того же заказа не создают новый
период, новый купленный период с новым заказом сохраняется. Миграция не
пересчитывает старые данные и не создаёт backfill.

Результат `committed`, `replay` или `legacy_fulfilled` содержит operation_id и
сохранённые идентификаторы/даты. Подтверждённая старая выдача принимается без
UPDATE сроков. Если старые внешние действия не имеют durable proof, любой
непустой requested effects создаёт manual_review/missing_projection; пустой
список допускает legacy_fulfilled только первичной выдачи. При противоречивом незамороженном старом окне создаётся только
`manual_review / legacy_window_unproven`. Это HTTP 200 ACK обработанного
события, без `success/granted/fulfilled`. Доказанный замороженный repair сохраняется.
Если replay требует отсутствующую проекцию или повышения notify false→true,
возвращается `manual_review / missing_projection`: полномочия первого запуска
не расширяются, completed/unknown не повторяются, primary не меняется.

Outbox stages: `secondary`, `telegram`, `getcourse`, `documents`, `notification`.
Payload — только DB-derived identity/window/source и проверенный notify flag;
нет ключей, URL или произвольного mutation JSON. Перед каждой проекцией RPC
`paid_fulfillment_intent_is_eligible` повторно проверяет текущий receipt/order,
возвраты и grouped item. Неизвестный результат исполнения — `unknown`, чтение
proof с ошибкой также не превращается в успех. `processing/unknown` никогда не
возвращаются автоматически в pending. Доказанный `rejected` можно повторить не
раньше 15 минут, максимум 8 claims; остальные требуют ручной проверки.

Один `paid-fulfillment-worker` обслуживает сохранённые intents. Его POST требует
точного runtime service key либо существующего realtime cron credential,
подтверждённого RPC `verify_bepaid_webhook_realtime_queue_cron_secret` до чтения
intents. Missing/false/error закрывают доступ. `verify_jwt=false` не отключает
эти проверки. Значения credential не читаются в ходе подготовки релиза. Новый minutely tick читает существующий
`bepaid_webhook_realtime_queue_cron_secret` из Vault во время выполнения; значение не
копируется, старые jobs и cron_auth_vault не меняются.

## Порядок выпуска

1. GitHub CI и native PostgreSQL, затем plan-only Lovable по точному SHA и SQL
   SHA256. Read-only preflight: наличие/поля исходных таблиц, существующая
   metadata записи Vault (только name/count), отсутствие новой job/таблиц/RPC,
   отсутствие незавершённых других операций. При дрейфе остановка.
2. Синхронизировать проверенный merged SHA. Сначала deploy нового
   `paid-fulfillment-worker`: его очередь ещё отсутствует, scheduler не включён.
3. Через Lovable применить ровно managed migration
   `20261216152724_paid_primary_fulfillment_once.sql`. Очередь после неё пуста;
   читать counts/ACL/functions/job command без расшифровки Vault. Обязательные
   generated files платформы проверить отдельным diff/новым SHA/CI.
4. Сначала deploy совместимых consumers: webhook/finalizer/recovery/admin
   entrypoints итогового import/deploy manifest, **кроме**
   `admin-backfill-2026-orders`. Затем активировать новый
   `grant-access-for-order`; после него deploy `admin-backfill-2026-orders` и
   последним `system-health-full-check`. Новый primary со старым webhook мог бы
   повторить inline GetCourse; новый backfill со старым grant также мог бы
   повторить GetCourse из-за нового grantGetcourse=true. Plan-only обязан
   проверить совместимость этого порядка и безопасную границу уже выполняемых
   старых callbacks/requests (включая drain, если он необходим). При отсутствии
   подтверждённой границы выпуск не продолжать. Старые активные writers не
   считать защищёнными до завершения всего шага.
5. Safe OPTIONS/auth-negative worker smoke; штатный health только с допустимыми
   preflight. Read-only наблюдение новых операций/intent states/cron responses.
   Нет реальных callback replay, платежей, уведомлений или корректировки старых
   сроков. `Publish` для этого backend scope не требуется.

Точная конфигурация backend и результаты native tests не заменяют подтверждение
развёрнутой функции. При policy denial/UNCERTAIN операция не повторяется и не
переносится в другой канал. Незавершённый `processing` после краша требует
ручной сверки внешнего результата, а не истечения lease.

Preflight также подтверждает, что `payment_reconcile_queue.status` принимает
`manual_review`: его текущий тип TEXT и отсутствие ограничивающего CHECK
проверяются по production metadata до выпуска. При несовместимом CHECK нужна
отдельная проверенная поправка, не автоматический возврат в retry/error.

Для `order_based_only` сохраняется финансовая подписка существующей внутренней
рассрочки: при подтверждённых `order.meta.installment_count`, положительной сумме
взноса и валидных интервалах RPC атомарно создаёт `billing_type=mit`,
`auto_renew=false`, `meta.model=internal_installment`. Это носитель конечного
графика, а не новый период курса. Повтор и следующий receipt возвращают прежний
subscription_id; график затем использует существующий идемпотентный
`generateInstallmentSchedule` с `scheduleSource=order_meta`. Новые комиссии,
банковские заявки, списания или новые ограничения суммы не добавляются.

Проверка доставки учитывает вид intent. Telegram/GetCourse/secondary требуют
актуальную активную entitlement, сохранённое конечное окно и отсутствие более
поздней замены заказа или ручной правки. Старый intent не перезаписывает новый
период. Documents/notification относятся к доказанному receipt: новый период
другого заказа сам по себе их не отменяет. Удаление, возврат или неверная
lineage закрывают все stages. Статус `partial` допускается после той же SQL
проверки оплаты; неизвестный результат проверки prior purchase переводит
проекцию в unknown, не в ложный not found или выбор запасного правила.

При `partial` первичная выдача и access stages сохраняются. Documents/notification
ожидают полностью оплаченный заказ: claim не меняет state/attempts, пока status
не `paid`. Service-only `list_due_paid_fulfillment_operations(p_include_getcourse boolean DEFAULT false)` исключает такие
неподготовленные stages до LIMIT 20 distinct операций, поэтому они не вытесняют
готовые операции. После `partial`→`paid` выполняются те же pending intents;
completed/unknown и первичные сроки повторно не обрабатываются.

Дополнение совместимости: подтверждённая ручная правка того же заказа имеет
приоритет над frozen snapshot. `manual_access_edit_last_order_id` проверяется
текстом по существующему заказу того же пользователя/продукта; неизвестный,
пустой или недоказанный marker требует review. Новая покупка после явно
отнесённой к другому заказу правки сохраняется. Новый receipt по тому же заказу
вне доказанной конечной рассрочки возвращает `receipt_identity_mismatch`, а не
успешный повтор. `gafo:webhook:` ledger и `admin.grant_access` audit фиксируются
в первичной транзакции; корректный прежний ledger сохраняется, чужая lineage
откатывает транзакцию. Для scheduled access разрешён terminal `manual_review`
при сохранении остальных CHECK, включая activated_at.

Состав deploy (21 функция): paid-fulfillment-worker, grant-access-for-order,
bepaid-webhook, finalize-composable-purchase, payments-reconcile,
bepaid-auto-process, admin-backfill-2026-orders, admin-backfill-order-user-link,
admin-create-deal-from-payment, admin-create-manual-payment,
admin-retry-manual-payment-downstream, admin-materialize-post-cancel-charge,
rr-webhook, rr-fulfill-order, system-health-full-check,
activate-scheduled-product-access, admin-manual-charge, erip-reconcile-pending,
admin-reconcile-processing-payments, admin-historical-manual-installment,
bepaid-create-token. Порядок consumer-first/activation/backfill2026/health выше
обязателен. Применение не начинается до отдельного подтверждения координатором
полномочий на обязательные managed bookkeeping files/commit; этот PR сам по
себе такого разрешения не даёт.

## Первый выпуск: GetCourse выключен

Первый выпуск не включает внешние отправки в GetCourse. Центральный серверный
release flag остаётся `false`: новые платные операции не создают GC intent,
сохранённые GC intents не claim-ятся и не исполняются; legacy inline путь также
закрыт этим флагом. Другие stages и первичная выдача продолжаются. Исправленная
форма запроса к существующему обработчику не означает разрешения его вызывать.
Включение GetCourse требует отдельного решения и отдельной проверки внешнего
обработчика; endpoint, сохранённые legacy данные и история не исправляются этим
выпуском. Рассылок, реальных внешних GC заявок и backfill нет.

GC OFF также применяется к readiness до LIMIT: worker передаёт центральный
false в p_include_getcourse. Сохранённые GC-only операции не вытесняют другие
готовые операции, остаются pending без claims/attempts и без обновления данных.
