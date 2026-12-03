# Broadcast email illustrations

The HTML email composer offers administrators and super administrators a public
image upload and copyable URL. It never saves or sends a broadcast. Only PNG,
JPEG, GIF and WebP files up to 5 MiB are accepted. Extension, MIME, magic bytes
and browser decoding are checked before upload. Original filenames and user IDs
are excluded from object paths; UUID v4 paths and `upsert:false` preserve URLs
already embedded in emails. Clipboard failures leave the URL selectable.

## Managed Cloud release order

1. Review and merge the GitHub PR after CI. Pin the exact merged SHA.
2. Through the official Lovable plugin, read the current bucket and policies.
   Stop on source drift, unexpected existing bucket settings or unrelated pending
   changes. Do not edit/create code during execution.
3. Create **only** `broadcast-email-images` using the managed Storage operation:
   public `true`, file size limit **5242880 bytes**, allowed MIME types exactly
   `image/png`, `image/jpeg`, `image/gif`, `image/webp`.
   Cloud does not support bucket DML in managed SQL migrations. If the bucket
   already exists and matches these settings, reuse it; never change another bucket.
4. Apply only `20261203080015_broadcast_email_images.sql` from the exact reviewed
   SHA. Its preflight rejects absent or misconfigured buckets. It adds admin-only
   INSERT plus a restrictive bucket-specific guard. No SELECT/list, UPDATE or DELETE
   privileges are granted. A predicate of `true` for every other bucket preserves
   existing access. Inspect any mandatory platform bookkeeping diff separately;
   no implementation changes are allowed.
5. Read back bucket settings, both policies and migration ledger. Compare the
   fingerprint of all pre-existing Storage policies and all other bucket settings
   before/after. An empty public bucket is safe before the policy is applied.
6. Run UI validation without uploading or sending, then publish the exact verified
   version through the official plugin. Capture and visually verify the published
   composer at desktop and mobile sizes. Record URL, version and viewport privately.

Production acceptance remains SELECT-only under the task's permissions except
for the managed bucket/policy migration and authorized publication. A real image
upload (including an anonymous denied-write probe) requires a separately approved
fixture/write test. Local PostgreSQL tests exercise role/path isolation and fail
closed preflight; mocked UI tests exercise upload/copy/error states. These do not
prove the live Storage HTTP upload path.

Public URLs are intended for non-confidential email illustrations and can be read
by anyone who has the link, without a session or expiring signature. The UI warns
about this. Client signature/decoding checks improve file validation; direct admin
Storage requests remain subject to server role, path, size and MIME restrictions.
There is no image deletion UI; removing an already used illustration may break
old emails and must be a separate deliberate operation. JPEG/PNG offer the widest
email-client compatibility; some clients do not display animated GIF or WebP fully.

## Verification

- `npx vitest run src/lib/broadcastEmailImage.test.ts src/components/admin/communication/BroadcastEmailImageUpload.test.tsx`
- `node --test scripts/tests/broadcast-email-images-db.test.mjs` (local PostgreSQL 17 tools)
- `npx tsc --noEmit -p tsconfig.app.json`
- `npm run build`
