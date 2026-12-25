# План: hotfix PR843 — убрать обращение к `last_error` из receipt RPC

Статус: только подготовка. Управляемое применение ждёт явной команды «применяй» на точный SHA. Прежний вариант с добавлением столбца снят по поручению.

## Результат read-only сверки head `c11b5ab4c1dc8d21f2ce882bde67edc338a103fb`

- От `570b945a` отличаются ровно три файла: новый SQL, новый тест `tests/sql/repayment-receipt-schema-hotfix.mjs`, одна добавленная строка в `.github/workflows/installment-replacement.yml`. Функции и frontend не менялись.
- SQL `20261224160000_fix_installment_replacement_receipt_schema.sql`: SHA256 `cecedb240f71cc37b61b50155c40cb4535fdf6db0c9f259972e13d03200d9470` — совпадает.
- Тело `record_installment_replacement_receipt_v1` равно телу из 0055 после удаления единственного фрагмента `last_error=NULL,` в одном `UPDATE public.provider_subscriptions`; других отличий нет.
- Сигнатура, `RETURNS jsonb`, `SECURITY DEFINER`, `search_path`, `lock_timeout`, REVOKE/GRANT — как в 0055. В файле только `CREATE OR REPLACE`, `REVOKE`, `GRANT`.
- 0054 не расширен и не затронут.
- Critical/high в дельте не найдено.

## Шаги после «применяй»

1. Сверить merged SHA и SHA256 SQL-файла; при расхождении — STOP.
2. Одна попытка управляемого применения файла байт-в-байт как записи `0056`.
3. Read-back: md5 тела функции = `b3ee45177d4f0bd214133866c9ec7918`; сигнатура и права прежние; в журнале 57 записей; остальные функции 0055 и 0054 без изменений.
4. STOP при любой ошибке или неопределённости, без повтора. Deploy функций и Publish не требуются.

## Остаётся в силе

- Аудит схемы из предыдущего ответа: в живой базе столбца `provider_subscriptions.last_error` нет; второе обращение — в `record_bepaid_failed_attempt_v1` (0054, строка 32). После этого hotfix запись неуспешной попытки, включая `record_installment_replacement_failure_v1`, продолжит падать с 42703 — осознанно вне scope.
- Очередь из 5 записей — STOP. Записать квитанцию может только replay в выделенную ветку `bepaid-webhook`; триггеры БД (CRM-автоматизация, реферальная обработка, перенос этапа Telegram-воронки) срабатывают по данным и флага подавления не имеют. Исполнение не разрешено и не предлагается.

## Технические детали

- Тест поднимает временный локальный PostgreSQL, удаляет вымышленный столбец из фикстуры, ожидает 42703 до hotfix и успешный сценарий partial/paid/округление/повтор UID после. Сам тест и CI мной не запускались.
- Мелочи (low): в `paths` workflow нет самого нового теста; версия PostgreSQL в CI берётся из ubuntu-latest и не закреплена на 17.

## DoD

- CI точного SHA зелёный; после команды — read-back по п.3.
- Очередь, 0054, сообщения, списания, replay, deploy и Publish не тронуты.
