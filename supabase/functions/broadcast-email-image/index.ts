import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.108.2';
import { IMAGE_BUCKET, MAX_IMAGE_BYTES, imageCorsHeaders, serveBroadcastEmailImage } from './handler.ts';

Deno.serve(async (req) => {
if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: imageCorsHeaders });
return withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: imageCorsHeaders });
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return serveBroadcastEmailImage(req, {
    bucketIsPrivate: async () => {
      const { data, error } = await client.storage.getBucket(IMAGE_BUCKET);
      const expected = ['image/gif', 'image/jpeg', 'image/png', 'image/webp'];
      return !error && data?.public === false && data.file_size_limit === MAX_IMAGE_BYTES
        && JSON.stringify([...(data.allowed_mime_types ?? [])].sort()) === JSON.stringify(expected);
    },
    download: (path) => client.storage.from(IMAGE_BUCKET).download(path),
  });
})(req);
});
