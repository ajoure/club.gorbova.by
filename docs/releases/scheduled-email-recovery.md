# Плановый email: очередь и буквальный HTML

Плановый отправитель раньше обрабатывал всю аудиторию одним синхронным циклом и сохранял delivery outcomes пачками по100. При обрыве до первого сохранения SMTP-письма уже могли быть приняты, а delivery/campaign оставались pending.

Новые scheduled/recurring batch email проходят через существующую durable payload queue:10jobs/min/account,6sec между началами SMTP, cutoff60sec, промежуточный acceptance до следующего адресата.450 вызывает15min cooldown; максимум8 фактических попыток. У неизвестного SMTP исхода нет автоматического повтора. Отписки проверяются на границе SMTP.

Новый RPC reconcile_broadcast_email_queue синхронизирует acceptance и stale claims только при наличии queue row. Он не backfill старые синхронные кампании. Unknown помечается terminal failed с metadata outcome_unknown, остаётся quarantined. Lifecycle шаблона учитывает pending новых queue-owned кампаний; старые orphan runs не блокируют новый слот. Атомарный email_queue_dispatch_started_at защищает подготовку до создания run/enqueue; прерванная подготовка через10min переводит расписание в paused с metadata error без повторов. last_run_at guard предотвращает остановку recurring до продвижения расписания.

Планировщик после enqueue не записывает ложный finished_at и нулевые счётчики. Потерянный HTTP ответ имеет error email_enqueue_unresolved_no_retry; это требует сверки, не повторной отправки.

HTML-body поля используют format=html-source: URL и HTML сохраняются буквально, вставка plain text черезJSON, токены остаются chips. Telegram message-mode не изменён. Существующий SMTP sanitizer продолжает обработку markdown wrapped целых URL-атрибутов; он не универсален для CSS/srcset. Сохранённые повреждённые шаблоны перечисляются отдельной приватной инвентаризацией, массовой перезаписи БД нет.

## Выпуск
1. Exact PR/CI и одна официальная Lovable plan-only ревизия.
2. Managed apply только supabase/migrations/20261211151500_scheduled_email_queue_lifecycle.sql (точный SHA256), без других pending SQL, включая image-upload. Старые кампании не менять/не enqueue.
3. Deploy только email-mass-broadcast, process-scheduled-broadcasts и system-health-full-check (обновлён source digest) из exact mergedSHA. Генерируемые preflight contracts обновить доPR при необходимости. Проверки без вызова отправителя/worker/scheduler и без настоящих сообщений.
4. Publish послеPASS. На опубликованномURL desktop+mobile проверить HTML-source paste/readback без Save/Send и Telegram composer.

## Проверки
Vitest: real TipTap editor paste inside src, literal codec roundtrip, Telegram regression; SMTP pacing/450/cooldown/exhaustion/journalfailure; isolated PostgreSQL staleclaims/acceptance/dedupe/ACL/new lifecycle alongside orphan legacyrun/recurring race. Deno check entrypoints. Production build.

Досылка старых писем отдельна. Код/merge/deploy не разрешают backfill или повтор.

## Аварийный hold подготовки
После прерывания dispatcher его метка сохраняется, а через10min расписание получает paused и metadata.email_queue_dispatch_error=dispatch_interrupted_no_retry. Это намеренный hold до сверки, не команда повторить кампанию. Обычная кнопка «Включить» метку не снимает: использовать её для этого случая нельзя. Перед восстановлением оператор проверяет точный template/run/campaign, существование очереди и результаты SMTP; подтверждает отсутствие живого прежнего dispatcher. Принятые SMTP и uncertain delivery не возвращаются в queued. Только после этой сверки и отдельного решения по конкретному расписанию допускается адресное снятие точной метки с CAS по её исходному timestamp; новая дата/следующий recurring slot задаются отдельно. Без такой сверки hold сохраняется. UI для отдельной процедуры сверки/снятия метки — follow-up, не часть этого выпуска.

Скорость ограничена консервативно: 5–10 писем в минуту с учётом времени SMTP и минутного cron; аудитория порядка330 адресатов занимает35–70min без временных отказов. Письма по событиям сохраняют прежний синхронный путь, их перевод в очередь отдельно не поручался.
