-- READ ONLY; counts and contracts, no personal data/secrets.
SELECT 'operations' AS kind,count(*) FROM public.paid_primary_fulfillments UNION ALL SELECT 'intents',count(*) FROM public.paid_fulfillment_intents;
SELECT stage,state,count(*) FROM public.paid_fulfillment_intents GROUP BY stage,state ORDER BY stage,state;
SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid IN('public.paid_primary_fulfillments'::regclass,'public.paid_fulfillment_intents'::regclass);
SELECT proname,encode(sha256(convert_to(prosrc,'UTF8')),'hex') AS prosrc_sha256,pg_get_function_identity_arguments(oid) AS arguments,pg_get_function_arguments(oid) AS declared_arguments,prosecdef,proconfig,
 has_function_privilege('anon',oid,'EXECUTE') AS anon_execute,
 has_function_privilege('authenticated',oid,'EXECUTE') AS authenticated_execute,
 has_function_privilege('service_role',oid,'EXECUTE') AS service_execute
FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN('list_due_paid_fulfillment_operations','commit_paid_primary_fulfillment','claim_paid_fulfillment_intent','finish_paid_fulfillment_intent','paid_fulfillment_intent_is_eligible');
SELECT jobname,schedule,active,
 command LIKE '%vault.decrypted_secrets%' AND command LIKE '%bepaid_webhook_realtime_queue_cron_secret%' AS vault_reference,
 command LIKE '%/functions/v1/paid-fulfillment-worker%' AS worker_route
FROM cron.job WHERE jobname='paid-fulfillment-worker-tick';
SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint
WHERE conrelid='public.scheduled_product_access'::regclass AND contype='c';
