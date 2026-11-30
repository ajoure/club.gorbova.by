# План выполнения owner Storage policies в копии

Native owner QA выявил SQL latency: authenticated Storage object INSERT/SELECT ~7.7с за запрос, service-role быстрый. GET делает две такие проверки и выходит за15с. Statement statistics и EXPLAIN подтвердили2полных profiles scans внутри owner-подзапросов, несмотря на profiles_user_id_key. JIT выключен, новых прав/ключей для диагностики не выдавали.

Прямая проверка одного owner-подзапроса под authenticated: user_id=auth.uid() → SeqScan/cost10867.2; user_id=(SELECT auth.uid()) → profiles_user_id_key IndexScan/cost3.4. Supabase рекомендует initPlan для stable JWT functions: https://supabase.com/docs/guides/database/postgres/row-level-security#call-functions-with-select .

copy_storage_policy_plan.sql — только own-copy managed operation, не Source auto-migration.4точно захешированных старых owner policies меняют лишь profiles.user_id=auth.uid() на тот же вызов через scalar SELECT. Bucket/folder/owner условия, profiles RLS, роли/commands/permissive и остальные Storage policies сохраняются. Postcheck нормализует только добавленный SELECT и требует совпадения исходных predicates; unrelated policy digest неизменен. auth.uid обязан быть STABLE, функция/JWT/SSO verifier не меняются.

Применение после CI на ref ypwsuumurrtkxatoyqhk: managed migration → catalog/source read-back и query plan → повторный Native owner/foreign QA с finally cleanup. До этого owner acceptance остаётсяNOTPASS. При snapshot/counters/policy hash drift — остановить эту операцию. Source/DNS/Publish/ключи/доставки не затрагиваются.
