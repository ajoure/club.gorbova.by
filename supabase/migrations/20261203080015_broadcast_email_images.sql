-- Create the dedicated public bucket through the reviewed Lovable Cloud managed
-- Storage operation BEFORE applying this policy-only migration. Cloud does not
-- support bucket DML through managed SQL migrations.
-- Expected bucket: broadcast-email-images, public=true, file_size_limit=5242880,
-- allowed_mime_types=image/png,image/jpeg,image/gif,image/webp.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'broadcast-email-images'
    AND public IS TRUE AND file_size_limit = 5242880
    AND allowed_mime_types @> ARRAY['image/png','image/jpeg','image/gif','image/webp']::text[]
    AND cardinality(allowed_mime_types) = 4) THEN
    RAISE EXCEPTION 'broadcast-email-images missing or unexpected settings';
  END IF;
END $$;

-- Public URLs do not require a listing policy; never overwrite existing images.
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
CREATE POLICY broadcast_email_images_admin_write_guard
ON storage.objects AS RESTRICTIVE FOR ALL TO public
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
  ELSE true END
);
