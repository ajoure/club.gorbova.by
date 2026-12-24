# План: hotfix 0056 — отсутствующий столбец `provider_subscriptions.last_error`

Статус: только подготовка. Применение, deploy, Publish, replay, reconcile и любые сообщения — только после отдельной команды «применяй» на точный SHA.

## Подтверждённые факты (read-only, canonical-проект)

- Тела всех 11 функций, созданных в 0055, в живом каталоге побайтно совпадают с файлом миграции (md5 `prosrc` = md5 тела в файле). Функция `record_bepaid_failed_attempt_v1` из 0054 также совпадает с файлом.
- В `public.provider_subscriptions` 20 столбцов, столбца `last_error` нет.
- Несоответствий каталогу ровно два:
  - 0055, `record_installment_replacement_receipt_v1`: `UPDATE public.provider_subscriptions SET last_error=NULL, …` — строка 295 файла, смещение ≈8674 в теле функции.
  - 0054, `record_bepaid_failed_attempt_v1`: `UPDATE public.provider_subscriptions SET state='failed_attempt', last_error=left(p_error,200), …` — строка 32 файла, смещение ≈5354 в теле.
- `record_installment_replacement_failure_v1` собственных несоответствий не содержит, но вызывает функцию из 0054 (строка 714) и поэтому падает с той же ошибкой 42703.
- `finish_installment_replacement_cancel_v1` и остальные функции 0055: несуществующих столбцов, типов и значений enum не найдено.
- Журнал управляемых миграций: применено 56 записей, последняя — `0055_replace_unfulfilled_installment_schedule`; следующий номер — `0056`.

## Шаги

1. Ветка `codex/hotfix-0056-provider-sub-last-error` от `570b945a`, отдельный PR.
2. Миграция `0056_provider_subscriptions_last_error`: единственное изменение — добавить в `public.provider_subscriptions` необязательный текстовый столбец `last_error` без значения по умолчанию. Тела функций 0054/0055 не трогаются, уже проверенная логика остаётся байт-в-байт.
3. Синхронизировать `drizzle/schema.ts`, snapshot и journal штатным способом; копию SQL положить в `supabase/migrations` с меткой времени позже `20261224100000`.
4. Добавить статический тест: все столбцы в `UPDATE … SET` и `INSERT INTO …(…)` функций 0054/0055 должны существовать в схеме Drizzle. Тест обязан падать на текущем `main` и проходить после правки.
5. Проверки PR: тест из п.4, существующие проверки миграций, manifest `--check`, CB21 attestation.
6. После «применяй»: одна попытка применения 0056; read-back — столбец существует, md5 тел функций 0054/0055 прежние, в журнале 57 записей. STOP при любом расхождении, без повтора.

## Очередь: 5 записей (bd964913, 5f75ef9a, a8ce14a0, 64d193cd, 34424b70) — STOP

Этим планом не обрабатываются. По коду безопасного пути с гарантией «без сообщений» сейчас нет:

- `bepaid-queue-cron` → `payments-reconcile` и `bepaid-auto-process` намеренно пропускают платежи погашения (`repayment_route_only`, без записей); при этом cron может отправить служебное оповещение сотрудникам.
- Единственный путь, который записывает такую квитанцию, — выделенная ветка `bepaid-webhook` (`handleExistingInstallmentRepaymentWebhook` → `record_installment_replacement_receipt_v1`). Попасть в неё можно только повтором webhook (`admin-bepaid-webhook-replay`, режим `full`), а это запрещённый сейчас replay; при неполном теле возможен ещё и GET в банк.
- Сама ветка не вызывает email, Telegram и выдачу доступа, но флага подавления триггеров БД нет. При записи успешного платежа и смене статуса заказа срабатывают: `crm_pipeline_automation_enqueue_payment_received`, `crm_pipeline_automation_enqueue_deal_field_changed`, `referral_order_payment_trigger` (`referral_process_order`), `referral_customer_credit_order_trigger`, `telegram_funnel_crm_order_paid` (перенос этапа CRM).
- До отдельного разрешения нужен read-only preflight по этим 5 заказам: значение `feature_crm_pipeline_automation_v1`, число активных правил для их воронки/этапа, привязки `telegram_funnel_crm_bindings`, наличие реферальной связи. Если хотя бы одно условие не нулевое — STOP и отдельное решение.

## Технические детали

- Почему столбец, а не правка функций: изменение аддитивное, мгновенное, не меняет проверенные тела функций (≈12 КБ и ≈7 КБ) и одной строкой чинит оба места. Запись `left(p_error,200)` из 0054 начнёт сохраняться как задумано.
- Ошибка 42703 возникает внутри функции, вся транзакция откатывается: частичных записей платежей по этим квитанциям быть не должно (факт по строкам не проверялся — чтение бизнес-строк не запрашивалось).
- Не проверено инструментом `plpgsql_check`: сверка статическая (INSERT/UPDATE/псевдонимы/ROWTYPE/условия одно-табличных выборок); тела `referral_process_order`, `telegram_funnel_crm_move` и `…_deal_field_changed` не читались.
- Находки журнала, существовавшие ранее и не входящие в scope: нет snapshot у `0011`, две строки истории БД без записи в журнале. Не исправлять в этом hotfix.

## DoD

- PR с одной миграцией 0056 и тестом; CI зелёный на точном SHA.
- После отдельной команды: read-back столбца, неизменные md5 функций, 57 записей журнала.
- Очередь из 5 записей не тронута; сообщения, списания, replay, deploy функций и Publish не выполнялись.
