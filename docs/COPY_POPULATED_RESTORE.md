# Репетиция восстановления населённой копии

`copy_populated_restore.py` предназначен только для закрытой копии
`ypwsuumurrtkxatoyqhk`. Это операторский инструмент с обязательной предварительной
ревизией. Он не публикует приложение, не меняет Source/DNS и не содержит режима
COMMIT. Отсутствие разрешения или доказательства закрывает запуск.

## Область данных и исключения

Для свежего архива 07.12.2026 ожидаются 418 таблиц APP
(`public`, `private`, `referral_private`, `drizzle`) и 26 таблиц Auth, всего
3 059 960 строк. `auth.schema_migrations`, платформенные схемы, Storage,
Vault, cron/net и native migration history не импортируются. Archive inventory
сверяет все 468 COPY-секций, но в БД передаются только разрешённые 444.
Данные Storage требуют отдельного плана дельты; SQL-архив не доказывает
сохранность самих файлов.

Существующие таблицы не удаляются, схемы не переименовываются, CASCADE не
используется. Компилятор разбирает Source и Native schema dump в AST и
допускает только явный совместимый delta. Неизвестный тип SQL, несовместимая
колонка, enum drift или неизвестный получатель привилегий закрывают запуск.
Восемь отключённых callback-функций и их Native ACL сохраняются.
Дополнительные Native функции/объекты сохраняются.

Постоянные `public.copy_telegram_ingress_accept` и
`copy_preview.telegram_ingress_updates` не входят в импорт. Все прежние строки
ledger должны остаться побайтно эквивалентными; новые настоящие входящие допустимы.
Токен бота остаётся в Keychain. Инструмент не вызывает Telegram API и не
выполняет send/setWebhook/возврат в amoCRM.

## Условия запуска

До первой изменяющей операции нужны:

1. Exact SHA256 архива и привязанная к нему inventory; полный read/decompression.
2. Согласованный schema plan и typed contract Native baseline → planned delta.
3. Семантическая ревизия исполняемых CHECK/generated/index выражений, транзитивных
   зависимостей, callback fences, ACL и отсутствия внешних эффектов. Обязательные
   `--binding-review` и `--auth-enum-review` связываются с SHA архива, а APP enum
   manifest получается прямо из Source AST. `binding_manifest_sha256` в review
   закрепляет их metadata. JSON-флаги review сами по себе недостаточны.
4. Удерживаемый канонический Target lock `supabase-<copy-ref>.lock` с точными
   owner/task/фактическим session (параметр `--coordination-session` либо
   `AGENT_SESSION`), отсутствие чужого писателя и QA-регистраций,
   точные NOWAIT locks всех изменяемых отношений, включая пустую `qa_users`.
5. Проверенный бюджет диска: до dispatch требуется физический anchor платформы
   не старше30сек (read-only ожидание не более180сек). Основной runtime sample —
   прямой SQL размера БД, всего WAL и совокупных завершённых temp-записей,
   с server timestamp не старше30сек. SQL baseline берётся ДО ожидания anchor,
   поэтому весь WAL/temp ожидания также учитывается. Прибавляется reviewed
   резерв не менее2ГиБ для ещё не отражённых активных temp и ancillary growth;
   это консервативная оценка, а не точное измерение filesystem. Параллельные
   maintenance/query workers в owned-транзакциях локально выключены.
   Платформа остаётся вторым контролем: её реальный возраст явно фиксируется,
   старый timestamp не подменяется временем HTTP. Используется максимум прямого
   учёта и наблюдаемого physical usage, всегда строго ниже70%. Пиковый прирост
   БД, весь WAL и completed temp никогда не уменьшаются при recycling/cleanup.
   Изменение размера, рестарт, сброс/регресс counters, отсутствие API или старый
   primary SQL sample закрывают запуск. Размер совпадает с reviewed budget.
6. Защищённый baseline строк, схемы, sequences, конфигурации и live RPC closure.
   Файлы baseline/report — 0600, создаются без перезаписи. Данные, пароли,
   SQL тела, Telegram payload и открытые идентификаторы в отчёт не попадают.

Коллекции Management API `/functions` и `/secrets` сравниваются по стабильным
`slug`/`name`, поскольку порядок ответа не гарантирован. Все поля каждой записи
участвуют в отпечатке; дублирующийся или отсутствующий идентификатор закрывает
запуск. Массивы Auth/config не переупорядочиваются. Устаревший начальный anchor остаётся NO_GO даже после увеличения диска;
получение HTTP-ответа сейчас не делает прежний timestamp свежим. Во время trial
свежесть30сек относится к прямому primary SQL sample; platform secondary имеет
собственный явно сохранённый возраст. Temp counters не показывают ещё открытые
файлы: именно поэтому резерв обязателен, exact-filesystem proof не заявляется.
Никакие права на temp_file_limit не выдаются и не обходятся.

Увеличение диска и связанные расходы не выполняются этим инструментом и требуют
отдельного решения Сергея. Предварительная оценка 8GB не прошла порог; полный
прогон до устранения этого условия не запускать. Текущие операционные доказательства
и решения находятся в Artifacts и Coordination, не в публичном Git.

## Проверки и откат

Replica mode подавляет только разрешённые обычные триггеры. ALWAYS/REPLICA и
неожиданные event triggers блокируют запуск; нельзя считать возврат в origin
проверкой уже загруженных FK. Все строки разрешённых таблиц сверяются по именованным
COPY-колонкам: число плюс сумма SHA256 строк по модулю 2^256. Порядок строк не
важен, повторения сохраняются в отпечатке. FK проверяются по всем строкам,
MATCH FULL учитывает частичные NULL; неизвестный оператор/тип закрывает проверку.
До COPY и после post-data выполняется Native binding proof: строгий разбор
internal expression trees, проверка функций/операторов/типов и IO handlers,
collations, index opclasses/families/support routines, text-search цепочки.
Два пользовательских JSON validators связаны с reviewed hashes тел и свойствами;
два стандартных SQL wrappers конкатенации — с точными контрактами pg_proc.dat.
Неизвестные bindings и TEMP objects, способные затенить типы, блокируют проверку.
Каталог читается без исполнения выражений. Named COPY покрывает каждую Native
негenerated-колонку, поэтому DEFAULT не используется как fallback.

Generated columns пересчитываются и проверяются отдельно: это не доказательство
равенства сохранённым generated-значениям Source.

Только четыре принадлежащих APP sequence допускают `RESTART → setval` внутри
транзакции; TEMP-тест подтверждает откат sequence после RESTART, включая CACHE
и `is_called=false`. Managed `auth.refresh_tokens_id_seq` не изменяется:
UPDATE-привилегия не означает владение и право на transactional RESTART.
Дополнительные Native sequence также сохраняются. Следовательно, эта репетиция
не доказывает окончательное выравнивание Auth sequence для cutover.

После проверки данных/схемы выполняется безусловный ROLLBACK. Независимое
соединение проверяет окончание той же транзакции, точное исходное состояние
APP/Auth/QA/конфигурации/sequences и сохранность прежнего ledger. Отказ монитора
должен закрыть все последующие SQL/COPY; потеря транспорта требует проверки того
же backend и baseline. Новый report path не разрешает повтор неопределённого
прогона. UNCERTAIN не повторяется.

Тайминг засчитывается только после полного цикла restore → verify → ROLLBACK →
independent readback. Быстрое чтение архива и локальные тесты не заменяют этот
замер. Транзакционный откат доказывает возврат состояния копии в рамках прогона;
он не доказывает обратный перенос новых production-записей после будущего cutover.
Такой reverse replay, Storage delta и критерии окна проверяются отдельно по
RUNBOOK_CUTOVER и требуют отдельного GO на переключение.

## Локальные проверки без данных и доступов

CI устанавливает `psycopg[binary]==3.3.9` и `pglast==8.8`, выполняет synthetic
unit tests, а в изолированном PostgreSQL17 — TEMP/ROLLBACK proof из
`copy_restore_scratch_proof.sql` и synthetic contracts schema delta, Native
bindings и column coverage. Все fixture изменения откатываются. Ни архива, ни Supabase-ключей в CI нет.
Оператор использует штатный Keychain Vault для секрета в переменной окружения;
значения не передаются в аргументах и не выводятся. Перед применением CLI-флагов
прочитать `--help`; отсутствие `--run-rollback-rehearsal` не разрешает мутации.

Канонический Target lock удерживается оператором до окончания readback. Runner
только проверяет его inode/содержимое и никогда не снимает чужую блокировку.
Дополнительный постоянный `.flock` sidecar сериализует сам runner; он не
подменяет coordination lock и не удаляется между запусками.

## Transport, watchdog и продолжение до первой загрузки

Control-plane HTTP выполняется отдельным конечным observer только в runtime
контексте runner. Он закрывается при выходе; его задержка не блокирует независимый
двухсекундный SQL/closure watchdog. Ошибка observer остаётся sticky fail-closed,
даже если поток уже завершён. Начальный физический anchor и SQL freshness30сек,
70%, all-WAL/temp accounting и резерв не меняются.

Для независимого readback получается новый штатный CLI login context того же
copy ref/actor: временный secret не переиспользуется после длинного прогона.
Если readback тоже падает, тип/безопасная причина первичной ошибки остаются в
отчёте; данные/пароли/SQL payload не записываются.

Обычный новый dispatch по-прежнему запрещён при любом canonical receipt.
Узкий `--continue-recovered-predata` может продолжить тот же attempt_id только
после полного `PASS_READONLY_RECOVERY`, привязанного хешем, с повторной проверкой
исходного baseline/config/ledger и новым bound review. Поддерживается только
известный предыдущий runner `ed1d1ebfa`: у него full COPY/binding proof строго
предшествует TRUNCATE; отсутствие обоих proof в терминальном отчёте доказывает,
что data-stage не начинался. Проверяется хеш связанного launch/report и точный
старый code SHA. Старый journal сохраняется в immutable history, attempt_id и
`new_dispatch_allowed=false` не сбрасываются. Это продолжение незавершённой
подготовки, не повтор загрузки данных и не универсальный retry.

При UNKNOWN/UNCERTAIN, неполной сверке, любом full-COPY proof, расхождении baseline,
уже успешном прогоне или неизвестном code SHA продолжение закрыто. Новый runner
также пишет durable `data_load_dispatched=true` ДО TRUNCATE; такой run продолжать
этим способом нельзя даже после успешного rollback. Frozen SQL verifier,
единственный Target mutex и запрет новых dispatch остаются.

Две sequence public_id каталога документов — standalone, без `OWNED BY`:
`document_package_field_public_id_seq` → `document_package_field_catalog.public_id`
и `document_package_role_public_id_seq` → `document_package_role_catalog.public_id`.
Это точный allowlist, не общий fallback для неизвестных sequence. Проверяется
существование, role owner=current_user и отсутствие неожиданной dependency;
структура/права Native не меняются. Обе public_id-колонки должны быть явно в COPY,
обычные назначающие триггеры подавлены replica mode. Максимум разбирается как
числовая часть строго pf-/ln-XXXXXX; неверный формат или коллизия останавливают
все RESTART/setval. Четыре APP sequence по-прежнему используют только
transactional RESTART→setval; Auth/дополнительные Native sequence сохраняются.
Проверка включает реальные synthetic standalone sequence PostgreSQL17.

Для сохранённого runner6f92 также распознаётся pre-data recovery, только если его
durable data_load_dispatched строго false и отсутствуют full data proof. История
и тот же attempt_id сохраняются; UNKNOWN и любой достигнутый data gate закрыты.
