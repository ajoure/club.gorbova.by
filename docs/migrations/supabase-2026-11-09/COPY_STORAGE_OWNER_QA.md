# Native owner Storage QA закрытой копии

Этот дополнительный сценарий использует те же reserved.invalid identities, private operator allowlist≤15мин и finally cleanup, что и PR782/783. `--auth-flow admin_link --storage-owner` не включает email provider. NativeAdmin создаёт только эти2подтверждённые технические учётные записи, генерирует одноразовый link **для уже проверенного exact user/run**, Native `/verify` выпускает JWT через существующий QA-only hook. Link/OTP/hash/password/JWT в модель, journal и логи не выводятся; письма не отправляются. CAPTCHA guard сохраняется.

Тесты выполняются в private charter-documents, где исходные политики разрешают обычному authenticated владельцу INSERT/SELECT/DELETE по profiles.id.2маленьких text fixtures содержат только synthetic marker. Проверяются own upload/read/delete, foreign read/upload denial и foreign delete zero. Чужие объекты, документы людей, роли, RLS, bucket/config/keys не меняются. Storage write/delete — только Native API; protected SQL DELETE guard не обходится.

Для каждой операции journal фиксирует intent и точный reserved key. Cleanup сверяет UUID/run/user ownership, created_at и детерминированный payload, удаляет только эти keys через Native Storage API, затем удаляет own referral fixtures и NativeAdmin accounts. Неопределённый upload без metadata не считается доказанным отсутствием: требуется сверка того же key, новые users запрещены до reconciliation. Итоговые users/profiles/objects/registry/http/cron должны совпасть с baseline, email остаётсяoff, keys unchanged.

Команда требует явного sole target ref, verified closed proof и новый receipt. Наличие operator key само по себе не разрешает реальных users/messages. Public frontend/публикация и browser owner-policy UI этим не принимаются.

Транспортный deadline:45с только для binary upload,15с для read/delete. Это не retry и не изменение JWT/SSO/QA TTL. При ошибке сохраняются только тип exception и фиксированный stage, без exception message/URL/token. Первый реальный upload прервался около15с после сохранения объекта; same-object cleanup и базовые счётчики проверены до повторного сценария в новом namespace.
