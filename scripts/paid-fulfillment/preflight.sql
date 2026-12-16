-- READ ONLY. Never SELECT decrypted_secret or the full cron command.
SELECT table_name,column_name,data_type FROM information_schema.columns
WHERE table_schema='public' AND table_name IN('orders_v2','payments_v2','products_v2','tariffs','entitlements','subscriptions_v2','access_grant_ledger','order_groups','order_group_items','payment_refund_requests','composable_refund_intents','payment_methods')
ORDER BY table_name,ordinal_position;
SELECT to_regclass('public.paid_primary_fulfillments') AS operations,to_regclass('public.paid_fulfillment_intents') AS intents;
SELECT count(*) AS existing_scheduler FROM cron.job WHERE jobname='paid-fulfillment-worker-tick';
SELECT name,count(*) AS named_secret_count FROM vault.secrets WHERE name='bepaid_webhook_realtime_queue_cron_secret' GROUP BY name;
SELECT proname,pg_get_function_identity_arguments(oid) AS arguments FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN('list_due_paid_fulfillment_operations','commit_paid_primary_fulfillment','claim_paid_fulfillment_intent','finish_paid_fulfillment_intent','paid_fulfillment_intent_is_eligible');
-- Recovery must be able to persist durable manual_review without requeue.
SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type
FROM pg_attribute a WHERE a.attrelid='public.payment_reconcile_queue'::regclass AND a.attname='status';
SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint
WHERE conrelid='public.payment_reconcile_queue'::regclass AND contype='c';
SELECT proname,prosecdef,pg_get_function_identity_arguments(oid) AS arguments
FROM pg_proc WHERE pronamespace='public'::regnamespace
AND proname='verify_bepaid_webhook_realtime_queue_cron_secret';
-- Must match the frozen five-state CHECK before applying the narrow extension.
SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint
WHERE conrelid='public.scheduled_product_access'::regclass AND contype='c';
