# Copy-only signing-key rotation

Decision q887c2a authorizes rotating the copy's signing keys and rejecting old
copy tokens. Production, Lovable, DNS and copied customer identities are outside
this operation. The application stays at its separately accepted frozen SHA.

Legacy HS256 cannot be revoked while legacy anon/service_role API keys remain
enabled. Migrate the copy API clients first, with both generations active.
The copy export reads platform-provided default publishable/secret key maps;
malformed maps fail closed. Only exported files are adapted. Source handlers,
auth mutation verifier, QA leases, read-only fences and 37 verify_jwt settings
remain unchanged. Server API keys require an uncached Native API probe.

1. Acquire the copy target mutex; reconcile all QA/provider workers.
2. Inspect Management signing/API key metadata without exporting values. Reuse
   valid default publishable/secret keys, or create missing defaults only after
   recording dispatch intent and reconciling the exact named target on timeout.
3. Build the frozen copy frontend with its publishable key. Export/deploy frozen
   copy functions using the reviewed adapter. Verify native Auth, Data API,
   Storage, guarded functions and disabled outbound paths before disabling
   legacy keys. Publish the exact artifact through a separate Pages PR.
4. Hold one disposable QA user's pre-rotation JWT in process memory only.
   Verify the token natively before changing signing state; never log it.
5. Create one new ES256 standby key through Management. Persist only its id,
   algorithm and status. Reconcile that id and respect state-change throttling.
6. Rotate the new key into use. Confirm fresh QA JWTs use the new kid, without
   printing JWTs. Disable legacy API keys only after dependency acceptance.
7. Revoke legacy HS256 and former ES256 keys. Verify exact states, Native
   rejection of old copy tokens and successful fresh QA sign-in/lease-bound
   reads. Account for gateway/JWKS cache time.
8. Remove the disposable cohort and all its marked/automatic fixture rows.
   Read back baseline counts, unchanged readonly fences and disabled dispatch.

On verification failure stop new writes and inspect the same key/status/request.
Do not repeat uncertain creates, change Source keys, disable verify_jwt, weaken
the auth verifier or trust locally decoded claims. Merging this tooling alone
performs no signing-key changes.

References, checked 03 December 2026:
- https://supabase.com/docs/guides/auth/signing-keys
- https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys
- https://supabase.com/docs/guides/functions/auth-headers
- https://supabase.com/docs/reference/api/v1-update-project-legacy-api-keys
