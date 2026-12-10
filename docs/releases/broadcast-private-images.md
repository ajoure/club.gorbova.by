# План выпуска private image delivery для рассылок (не выполнен)

## Границы
Этот PR содержит только подготовку кода. Merge, managed bucket creation, применение SQL/RLS, deploy, Publish и тестовая production upload требуют отдельного действующего разрешения. Локальные тесты и CI не доказывают опубликованную работу. Текущий `BROADCAST_EMAIL_IMAGE_UPLOAD_RELEASED=false` сохранён; без нового отдельного изменения флага uploader останется скрыт даже после merge/Publish. HTML-редактор и ввод обычных URL не меняются.

Хранилище private, но ссылка иллюстрации для письма доступна любому её обладателю. Это не защита конфиденциальных клиентских документов. В bucket разрешены только рекламные растровые иллюстрации с UUIDv4 именем; оригинальные имена/контакты не используются.

## SQL вместо не применённого PR801
Исторический SELECT 05.12 при подготовке PR813: всего19 bucket, из них6 public, dedicated broadcast-email-images отсутствует. Этот PR не создаёт и не использует публичный bucket; остальные существующие6 public bucket не меняет и не обещает глобальный ноль публичных bucket. Их закрытие не поручалось. Перед выпуском это нужно проверить заново. Политики и bucket из PR801 не применялись: файл `supabase/migrations/20261203080015_broadcast_email_images.sql` остаётся pending, но теперь содержит private-only версию. Не применять старую public=true редакцию. Если ledger/фактические политики говорят об уже применённом старом файле — STOP, отдельный forward migration/review; историю не переписывать.

- Старый superseded SHA256: `4a2868287bd0afe0b72b2071b3fa05e6c39d8fb9ce80aadab0e7cdd4f45a581a`.
- Прежний private PR813 hash, superseded из-за anon ACL regression: `831509099006769acf6ef3b9692d2bcb24c80c6879de2c044dca934e8b987b7e`.
- Новый ACL-safe candidate SHA256: `e08e16efd6d52ba45591cb76b46819230818c81c4e07891e975d3c370702f181`.
- Нет внешних BEGIN/COMMIT: атомарную транзакцию обеспечивает managed migration. Не выполнять bucket DML через SQL.
- До/после — `scripts/broadcast-email-images-preflight.sql`: bucket/settings, шесть точных policies, fingerprint остальных policies. Первичное состояние ожидается bucket absent / policies0; любое иное состояние требует сверки.

## ACL-исправление pending SQL (10.12)

Свежий read-only preflight координатора 10.12 подтвердил: target bucket0, target policies0, прежние hashes public4a2868… и private831509… не применены, ledger52. Поэтому исправляется только подтверждённый pending payload; применённая история не меняется.

`has_role_v2(uuid,text)` недоступна anon по EXECUTE ACL. Прежняя restrictive policy `FOR ALL TO public` включала вызов этой функции и ломала anon-операции в других бакетах, несмотря на CASE ELSE true. Исправление ограничивает helper policy ролью `authenticated`. Отдельная restrictive `INSERT TO anon` использует только `bucket_id <> 'broadcast-email-images'` и не вызывает helper. Общие restrictive SELECT/UPDATE/DELETE остаются без restricted function calls. Не расширять EXECUTE для anon/PUBLIC и не менять функцию ради этой RLS-ошибки.

Preflight/readback учитывает шесть policies, включая `broadcast_email_images_anon_insert_guard`, и исключает все шесть из fingerprint посторонних policies. Дополнительно сравнить helper ACL hash и эффективные права: anon=false, authenticated=true. Native PostgreSQL fixture явно REVOKE PUBLIC/anon, GRANT authenticated; проверяет anon CRUD старого бакета до/после и при broad permissive ALL, запрет anon INSERT target, admin path guard и отсутствие client SELECT/UPDATE/DELETE. ACL и старые policies должны остаться неизменными.

## Порядок после отдельного разрешения
1. Свежая ревизия официальным Lovable plan-only: canonical project/workspace, очередь/владелец, точный итоговый source SHA/CI, drift pending миграции, состав публикации. Никаких source правок Lovable. Проверить, что код функции и closure совпадают прошедшему PR; managed bookkeeping будет отдельным проверяемым diff.
2. Через разрешённую managed Storage операцию создать **только** `broadcast-email-images`, `public=false`, size5242880, MIME ровно `image/png,image/jpeg,image/gif,image/webp`. Не ослаблять public_buckets_blocked, не создавать публичный bucket. Никаких изменений существующих bucket. При отказе платформы STOP, без другого канала.
3. Применить ровно новый hash policy-only SQL один раз, с ledger/readback и разрешёнными platform bookkeeping файлами. Readback: private/settings exact, шесть policies exact, unrelated_policy_hash и role_helper_acl_hash unchanged; anon EXECUTE=false/authenticated=true; никакие другие данные не менять. Существующую опубликованную функциональность не связывать с этим инфраструктурным шагом.
4. Exact merged SHA deploy **broadcast-email-image**, затем **system-health-full-check** (обновлён generated preflight manifest). Функция публичного GET/HEAD явно `verify_jwt=false`; read adapter читает только fixed private bucket service-client. OPTIONS и invalid path безопасны; реальный upload/объект для smoke — только отдельно разрешённый синтетический fixture. Не вызывать отправителя, worker или scheduler.
5. Проверить публичный URL: no-auth GET/HEAD/ETag304 для разрешённого fixture, абсолютная ссылка не истекает/не redirect и не Storage public/signed URL. Ответ PNG/JPG/GIF/WebP с nosniff, CSP, immutable cache; malformed/foreign/path traversal/SVG/HTML/missing → no-store error без data/credentials. Проверить fail-closed public/misconfigured bucket на изолированном тесте. Подготовка этого PR не выполняет данные запросы в production.
6. После инфраструктурного readback и fixture acceptance — отдельный минимальный PR включения флага, CI и разрешённый Publish точного состава. Публичный default=false до этого не менять. На опубликованном URL ПК1440×900 и мобильный390×844: uploader visible только admin, одна upload, copy stable URL, HTML editor unchanged, изображение открывается по скопированному адресу, без обрезаний. Сохранить два скриншота URL/SHA/viewport без данных клиента; не отправлять настоящее письмо как smoke.

## Откат и пределы
До включения UI безопасно оставить flagfalse; при сбое после включения выключить uploader отдельным reviewed patch/Publish. Уже отправленные/скопированные ссылки и objects не удалять автоматически, не перезаписывать UUID и не заменять backend URL: immutable cache рассчитан на невозобновляемые имена. Не объявлять тестовое отсутствие auth закрытой конфиденциальностью. RLS защищает client INSERT и запрещает client SELECT/UPDATE/DELETE даже при стороннем permissive ALL; service override остаётся доверенным административным действием и этим PR не используется.

Документация Supabase проверена: [private bucket access](https://supabase.com/docs/guides/storage/security/access-control) и [download](https://supabase.com/docs/reference/javascript/storage-from-download). Новые versioning/lifecycle alpha-функции и изменение зависимостей не нужны.
