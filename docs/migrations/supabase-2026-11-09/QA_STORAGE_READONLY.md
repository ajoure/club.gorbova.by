# Own-copy QA Storage write fence

PostgREST QA read-only transactions do not cover the separate native Storage API. This copy-only additive SQL creates six restrictive false INSERT/UPDATE/DELETE policies on storage.objects/storage.buckets for anon/authenticated. Existing permissive/ restrictive verifiers and SELECT policies remain unchanged, every bucket stays private; service_role retains normal RLS bypass for controlled migration/fixture cleanup. No Source migration, role, key, storage object or bucket is changed by this PR.

Before permanent managed apply: frozen own-copy guards, QA0/baseline513/12099/3526, rollback rehearsal and green CI. After apply: exact six false expressions/commands/roles, original unrelated storage policies unchanged, native authenticated denied writes and positive authenticated read using only disposable operator-owned files/bucket, scoped service cleanup and baseline readback. Never probe delete/update against real copied objects/buckets. Prior Native owner-write20/20 is a proof from before QA view mode; current QA intentionally denies writes.

Closing QA for final-delta rehearsal must drop these six named policies along with the QA read-only pre_request and original-public QA SELECT policy inside the same rollback-only transaction, then run the unchanged frozen restore guard. No restore/cutover is authorized by this PR.

The temporary UI worker checks all six exact false policies/roles before creating any cohort, in addition to the PostgREST hook. Missing write fences stop activation. Use the integrated reviewed tree after PR790/791/792; do not activate an older worker that lacks either the guarded OTP protocol or this Storage preflight.
