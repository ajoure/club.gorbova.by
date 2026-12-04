Frozen read-handler fixtures copied byte-for-byte from app commit
8f3388b634eec7d9df9570a5888ff6285ccddf26, paths
supabase/functions/roles-admin/index.ts and
supabase/functions/external-document-form/index.ts.

These are test input, not deployable functions. Expected SHA256 values live in
scripts/copy_qa_read_exports.py. Runtime exports still read the explicitly
selected committed app archive and fail on any fingerprint mismatch.
The SDK/serve imports alone are substituted by the offline Deno tests; the
frozen permission/owner checks are exercised unchanged.
