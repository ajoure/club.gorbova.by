# Публичные запасные URL собственного экспорта

`copy_app_urls.py` вызывается только внутри sole-ref deploy tool после `git archive` и до Edge deploy. Все8 файлов/9 точных исходных фрагментов проверяются до записи; неожиданный count/изменённая строка останавливают операцию до любого deployment. В рабочий checkout исходника ничего не записывается.

В копии canonical public host фиксируется на `https://new.gorbova.by`;7 handlers получают собственные запасные ссылки, pricing и logo. Удалена непригодная для сайта ветка Telegram mass broadcast, которая могла строить URL из hostname Supabase. Скопированные APP_URL/SITE_URL/PUBLIC_APP_HOST не возвращают эти ссылки на исходный сайт.

Forbidden-host фильтр, origin allowlists, alternate-access verifier, JWT/RLS, provider test flags, payment connection URLs и DB не меняются. Явные success/cancel URLs в конфигурации платёжного connection остаются отдельным sandbox/cutover gate. Этот набор не отправляет Telegram/почту и не выполняет платежей.

Проверки: реальный source checkout неизменен;8/9 преобразований; drift прерывает весь набор до первой записи; frozen runtime8f полностью экспортируется и парсится/оборачивается377/377. Tool SHA, binding-helper SHA и точные изменённые файлы/хеши сохраняются в deployment manifest/summary.

Копия остаётся закрытой, frontend не опубликован. Проверка API/экспортируемого шаблона не считается опубликованным UI или доказательством доставки logo в Telegram. Для клиентской приёмки нужны разрешённая публикация и отдельный тестовый бот.
