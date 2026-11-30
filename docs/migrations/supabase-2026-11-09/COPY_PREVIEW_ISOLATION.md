# Закрытая копия до публикации

Только ypwsuumurrtkxatoyqhk. Этот набор не публикует фронт и не меняет source/DNS/ключи. SQL находится в scripts, не в автоматически применяемых source migrations.

1. `build_copy_frontend.py` по умолчанию строит только статическую закрытую страницу без JS приложения, API clients или ключей. Режим `--access-mode application` остаётся явной неопубликованной QA-сборкой, не разрешением Publish.
2. Перед каждой copy deploy `wrap_copy_functions.mjs` по TypeScript AST оборачивает ровно один фактический handler каждой функции. OPTIONS возвращается без вызова исходного handler. Остальные запросы разрешены только существующему серверному service-role credential (точное сравнение, не декодирование роли клиента). Подмена role/публичный anon key не даёт обхода. Wrapper внедряется только в экспорт, source entrypoints не меняются.
3. Native Auth: disable_signup=true, email provider=false, остальные providers должны быть выключены; custom access-token hook возвращает403 для выдачи токенов, в том числе refresh. Только стандартный PostgreSQL hook, без нового секрета.
4. Data API: db_pre_request отвергает anon/authenticated, разрешает существующий service_role. Ранее настроенный hook не перезаписывается. Source fence/counters проверяются до DDL.
5. Realtime: native `suspend=true` отключает новые и существующие client connections и Broadcast REST;25 publication members сохраняются, не удаляются. Исходный flag записывается в защищённую квитанцию.
6. Storage: новая restrictive policy закрывает доступ anon/authenticated,6 публичных buckets переводятся в private через Storage API с сохранением file_size_limit/allowed_mime_types. Исходные buckets/objects не удаляются и не перезаписываются. Restore-план хранит прежние public flags, выполнять его без отдельного решения нельзя.

Репетиция: BEGIN → scripts/copy_preview_isolation.sql → проверка → ROLLBACK → независимое отсутствие новых объектов/настроек. Применение после PR/CI: один managed own-copy migration, затем защищённый `isolate_copy_preview.py --project-ref ... --execute --receipt ...`. При uncertain — чтение тех же settings/buckets; не повторять PATCH/PUT вслепую. Реквизиты не печатать.

Проверка: неизменные513users/3526objects/cron0/http0, native Auth settings и отрицательные signup/password запросы только с синтетическим `.invalid` адресом после read-back запрета signup; Data API403; все публичные bucket flags=false; прежние публичные URL недоступны; все Edge Functions имеют wrapper по deployed-source read-back. Service-only функции/AI проверяются защищённым процессом, credentials в browser не передаются.

Это ограничение подготовки. До разрешённого QA/reopen положительный пользовательский login не заявляется. Native Realtime403 отдельно проверяется до разрешённой публикации; возврат Realtime — отдельный QA/reopen шаг. Старые Auth rows не удаляются, ключи не ротируются, Source не трогается. Любой возврат доступа — отдельный явный этап, не автоматический откат.
