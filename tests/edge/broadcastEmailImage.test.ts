import { Blob as NodeBlob } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { serveBroadcastEmailImage, MAX_IMAGE_BYTES } from '../../supabase/functions/broadcast-email-image/handler';

const id = '00000000-0000-4000-8000-000000000001';
const samples = [
  ['png', 'image/png', [137, 80, 78, 71, 13, 10, 26, 10]],
  ['jpg', 'image/jpeg', [255, 216, 255, 224]],
  ['gif', 'image/gif', [...Buffer.from('GIF89a')]],
  ['webp', 'image/webp', [...Buffer.from('RIFF1234WEBP')]],
] as const;
const blob = (bytes: readonly number[], type: string) => new NodeBlob([new Uint8Array(bytes)], { type }) as unknown as Blob;
const source = (data = blob(samples[0][2], 'image/png')) => ({
  bucketIsPrivate: vi.fn(async () => true),
  download: vi.fn(async (_path: string) => ({ data, error: null as unknown })),
});
const req = (image = `${id}.png`, method = 'GET', headers = {}) => new Request(`https://app.example.test/functions/v1/broadcast-email-image?image=${encodeURIComponent(image)}`, { method, headers });

describe('fixed private-bucket illustration reader', () => {
  it.each(samples)('serves %s bytes with cache and safety headers, not a redirect', async (ext, mime, bytes) => {
    const deps = source(blob(bytes, mime));
    const response = await serveBroadcastEmailImage(req(`${id}.${ext}`), deps);
    expect(response.status).toBe(200);
    expect(deps.download).toHaveBeenCalledExactlyOnceWith(`${id}.${ext}`);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
    expect(response.headers.get('content-type')).toBe(mime);
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
  });
  it.each(['', '../'+id+'.png', 'other-bucket/'+id+'.png', 'https://private.example.test/'+id+'.png', id+'.svg', id+'.html', id+'.png/anything', id+'.png?token=x', '00000000-0000-1000-8000-000000000001.png', id.toUpperCase()+'.PNG'])
    ('rejects non-illustration path %s before Storage access', async image => {
      const deps = source(); const response = await serveBroadcastEmailImage(req(image), deps);
      expect(response.status).toBe(400); expect(deps.bucketIsPrivate).not.toHaveBeenCalled(); expect(deps.download).not.toHaveBeenCalled();
      expect(response.headers.get('cache-control')).toBe('no-store');
    });
  it('rejects duplicate parameters, listing and arbitrary URL/bucket controls', async () => {
    for (const query of ['', `image=${id}.png&image=${id}.png`, `image=${id}.png&bucket=private`, `image=${id}.png&url=https://example.test`]) {
      const deps = source(); const response = await serveBroadcastEmailImage(new Request('https://app.example.test/?'+query), deps);
      expect(response.status).toBe(400); expect(deps.download).not.toHaveBeenCalled();
    }
  });
  it('never reads a bucket that is public, missing or misconfigured', async () => {
    const deps = source(); deps.bucketIsPrivate.mockResolvedValue(false);
    const response = await serveBroadcastEmailImage(req(), deps);
    expect(response.status).toBe(503); expect(deps.download).not.toHaveBeenCalled();
  });
  it('supports HEAD and content-based conditional requests without body', async () => {
    const deps = source(); const get = await serveBroadcastEmailImage(req(), deps);
    const head = await serveBroadcastEmailImage(req(`${id}.png`, 'HEAD'), deps);
    expect(head.status).toBe(200); expect(await head.text()).toBe('');
    expect(head.headers.get('etag')).toBe(get.headers.get('etag'));
    const cached = await serveBroadcastEmailImage(req(`${id}.png`, 'GET', { 'If-None-Match': get.headers.get('etag')! }), deps);
    expect(cached.status).toBe(304); expect(await cached.text()).toBe('');
    expect(cached.headers.get('content-length')).toBeNull();
  });
  it('does not contact Storage for OPTIONS/unsupported methods', async () => {
    for (const [method, status] of [['OPTIONS', 204], ['POST', 405], ['DELETE', 405]]) {
      const deps = source(); expect((await serveBroadcastEmailImage(req(`${id}.png`, method), deps)).status).toBe(status);
      expect(deps.bucketIsPrivate).not.toHaveBeenCalled(); expect(deps.download).not.toHaveBeenCalled();
    }
  });
  it.each([
    ['image/svg+xml', [...Buffer.from('<svg></svg>')]],
    ['text/html', [...Buffer.from('<script>secret</script>')]],
    ['image/png', [...Buffer.from('<svg></svg>')]],
    ['image/jpeg', [...samples[0][2]]],
    ['image/png', []],
  ])('does not expose mismatched/active/corrupt content (%s)', async (mime, bytes) => {
    const response = await serveBroadcastEmailImage(req(), source(blob(bytes, mime)));
    expect(response.status).toBe(404); expect(await response.text()).toBe('');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it('does not cache missing, oversized or unavailable objects or reveal provider errors', async () => {
    const missing = source(); missing.download.mockResolvedValue({ data: null, error: { message: 'SECRET_PROVIDER_DETAIL' } });
    const oversized = source(blob(new Array(MAX_IMAGE_BYTES + 1).fill(0), 'image/png'));
    const failed = source(); failed.download.mockRejectedValue(new Error('SECRET_PROVIDER_DETAIL'));
    for (const deps of [missing, oversized, failed]) {
      const response = await serveBroadcastEmailImage(req(), deps);
      expect([404,503]).toContain(response.status); expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('');
    }
  });
});
