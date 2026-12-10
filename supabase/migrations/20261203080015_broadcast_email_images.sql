-- Pending, UNAPPLIED migration from PR801, revised to private-only delivery.
-- Do not apply the former public=true revision. Explicit release approval required.
-- Create the dedicated private bucket through the reviewed Lovable Cloud managed
-- Storage operation BEFORE applying this policy-only migration. Cloud does not
-- support bucket DML through managed SQL migrations.
-- Expected bucket: broadcast-email-images, public=false, file_size_limit=5242880,
-- allowed_mime_types=image/png,image/jpeg,image/gif,image/webp.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'broadcast-email-images'
    AND public IS FALSE AND file_size_limit = 5242880
    AND allowed_mime_types @> ARRAY['image/png','image/jpeg','image/gif','image/webp']::text[]
    AND cardinality(allowed_mime_types) = 4) THEN
    RAISE EXCEPTION 'broadcast-email-images missing or unexpected settings';
  END IF;
END $$;

-- The fixed Edge reader uses a server-only service client. No anonymous SELECT,
-- listing, update or delete policy is added; never overwrite an email's image.
CREATE POLICY broadcast_email_images_admin_insert
ON storage.objects FOR INSERT TO authenticated
WITH CHECK (
  bucket_id = 'broadcast-email-images'
  AND (public.has_role_v2((SELECT auth.uid()), 'admin')
    OR public.has_role_v2((SELECT auth.uid()), 'super_admin'))
  AND name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|gif|webp)$'
);

-- Protect this bucket against unrelated broad permissive policies too.
-- For every other bucket the predicate is true and existing access is unchanged.
-- The helper is executable by authenticated, not anon. Do not put its policy TO
-- public/anon or grant anon EXECUTE: PostgreSQL checks referenced function ACLs
-- even when an old-bucket row would take CASE's ELSE branch.
CREATE POLICY broadcast_email_images_admin_write_guard
ON storage.objects AS RESTRICTIVE FOR ALL TO authenticated
USING (
  CASE WHEN bucket_id = 'broadcast-email-images' THEN
    (public.has_role_v2((SELECT auth.uid()), 'admin')
      OR public.has_role_v2((SELECT auth.uid()), 'super_admin'))
  ELSE true END
)
WITH CHECK (
  CASE WHEN bucket_id = 'broadcast-email-images' THEN
    (public.has_role_v2((SELECT auth.uid()), 'admin')
      OR public.has_role_v2((SELECT auth.uid()), 'super_admin'))
    AND name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|gif|webp)$'
  ELSE true END
);

-- Anonymous clients must not upload here even under a broad permissive policy.
-- This predicate deliberately has no role helper or other restricted function.
CREATE POLICY broadcast_email_images_anon_insert_guard
ON storage.objects AS RESTRICTIVE FOR INSERT TO anon
WITH CHECK (bucket_id <> 'broadcast-email-images');

-- Stable email URLs require immutable objects even if an unrelated permissive
-- policy grants ALL/UPDATE/DELETE/SELECT to authenticated or anon elsewhere.
CREATE POLICY broadcast_email_images_no_client_read
ON storage.objects AS RESTRICTIVE FOR SELECT TO public
USING (bucket_id <> 'broadcast-email-images');

CREATE POLICY broadcast_email_images_no_client_update
ON storage.objects AS RESTRICTIVE FOR UPDATE TO public
USING (bucket_id <> 'broadcast-email-images')
WITH CHECK (bucket_id <> 'broadcast-email-images');

CREATE POLICY broadcast_email_images_no_client_delete
ON storage.objects AS RESTRICTIVE FOR DELETE TO public
USING (bucket_id <> 'broadcast-email-images');
