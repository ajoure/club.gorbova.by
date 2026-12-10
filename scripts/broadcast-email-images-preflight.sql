-- SELECT-only preflight/readback. No DML, storage operation or object listing.
-- Save the unrelated_policy_hash before release and compare it after release.
-- The helper ACL must remain unchanged; anon must not gain EXECUTE.
SELECT has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_execute_role_helper,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_can_execute_role_helper,
  md5(coalesce(p.proacl::text, '')) AS role_helper_acl_hash
FROM pg_proc p WHERE p.oid = 'public.has_role_v2(uuid,text)'::regprocedure;

SELECT id, public, file_size_limit, allowed_mime_types
FROM storage.buckets WHERE id = 'broadcast-email-images';

SELECT policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects'
  AND policyname IN ('broadcast_email_images_admin_insert',
    'broadcast_email_images_admin_write_guard', 'broadcast_email_images_anon_insert_guard',
    'broadcast_email_images_no_client_read',
    'broadcast_email_images_no_client_update', 'broadcast_email_images_no_client_delete')
ORDER BY policyname;

SELECT md5(coalesce(jsonb_agg(to_jsonb(p) ORDER BY policyname)::text, '[]')) AS unrelated_policy_hash
FROM pg_policies p
WHERE schemaname = 'storage' AND tablename = 'objects'
  AND policyname NOT IN ('broadcast_email_images_admin_insert',
    'broadcast_email_images_admin_write_guard', 'broadcast_email_images_anon_insert_guard',
    'broadcast_email_images_no_client_read',
    'broadcast_email_images_no_client_update', 'broadcast_email_images_no_client_delete');
