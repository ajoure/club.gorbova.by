export const IMAGE_BUCKET = 'broadcast-email-images';
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const objectName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|gif|webp)$/;
const mimeByExtension: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
export const imageCorsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'if-none-match',
};

type ImageSource = {
  bucketIsPrivate: () => Promise<boolean>;
  download: (path: string) => Promise<{ data: Blob | null; error: unknown }>;
};

/** Public illustrations only. No user-controlled origin/bucket, signed redirect or listing. */
export async function serveBroadcastEmailImage(req: Request, source: ImageSource): Promise<Response> {
  const headers = {
    ...imageCorsHeaders,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Referrer-Policy': 'no-referrer',
  };
  const fail = (status: number) => new Response(null, { status, headers: { ...headers, 'Cache-Control': 'no-store' } });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405);
  const url = new URL(req.url);
  const image = url.searchParams.get('image');
  if (!image || !objectName.test(image) || url.searchParams.size !== 1) return fail(400);
  try {
    // Fail closed on accidental public bucket/configuration drift.
    if (!await source.bucketIsPrivate()) return fail(503);
    const result = await source.download(image);
    if (result.error || !result.data) return fail(404);
    const blob = result.data;
    const mime = mimeByExtension[image.split('.').pop()!];
    if (!blob.size || blob.size > MAX_IMAGE_BYTES || blob.type !== mime) return fail(404);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const prefix = (...signature: number[]) => signature.every((v, i) => bytes[i] === v);
    const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
    const valid = mime === 'image/png' ? prefix(137, 80, 78, 71, 13, 10, 26, 10)
      : mime === 'image/jpeg' ? prefix(255, 216, 255)
      : mime === 'image/gif' ? ['GIF87a', 'GIF89a'].includes(ascii(0, 6))
      : ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
    if (!valid) return fail(404);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const etag = '"' + Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') + '"';
    const successHeaders = {
      ...headers,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Type': mime,
      'Content-Length': String(bytes.byteLength),
      'Content-Disposition': `inline; filename="${image}"`,
      ETag: etag,
    };
    if (req.headers.get('if-none-match') === etag) {
      const { 'Content-Length': _length, ...notModified } = successHeaders;
      return new Response(null, { status: 304, headers: notModified });
    }
    return new Response(req.method === 'HEAD' ? null : bytes, { status: 200, headers: successHeaders });
  } catch {
    return fail(503); // Never return Storage errors, object URLs or credentials.
  }
}
