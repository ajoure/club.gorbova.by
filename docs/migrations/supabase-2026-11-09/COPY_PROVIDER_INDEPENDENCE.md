# Провайдеры изолированной копии

Изменения маршрутизации ограничены точным `SUPABASE_URL=https://ypwsuumurrtkxatoyqhk.supabase.co`. Они не включают новые ключи, получателей, отправки или production deploy.

- Claude text/tool streaming переводится в OpenAI-compatible SSE: role, text deltas, tool indexes/arguments, finish reason, optional usage, DONE только после message_stop. Отмена читателя отменяет upstream; обрыв отдаёт обезличенную ошибку без ложного DONE.
- Неподдержанные image/audio запросы на копии не возвращаются в Lovable. Они получают503 с required_configuration. Наличие OPENAI_API_KEY само по себе не реализует новый адаптер и не включает провайдера.
- Mail на копии блокируется до отдельной настройки Resend/verified sender/разрешённых тестовых получателей. Даже установленный ключ не разрешает отправлять на скопированные реальные адреса. SDK managed-email не вызывается на копии.
- send-invoice больше не создаёт Resend на уровне модуля. OPTIONS работает без ключа; при отсутствующей конфигурации503 с понятным кодом до разбора заказа/БД/отправки.
- Source без copy URL сохраняет прежнюю маршрутизацию. Общая обработка отсутствующего Resend key даёт503 вместо startup500.

Доказательства: Deno тесты адаптера и синтетических stream событий; frontend types/build; Edge contracts; GitHub CI. Положительные image/audio/email сценарии остаются не проверенными до выбора/настройки провайдеров. Это не полная приёмка переноса.
