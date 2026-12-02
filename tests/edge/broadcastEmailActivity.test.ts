import { describe, expect, it, vi } from 'vitest';
import { parseBroadcastEmailActivity, assertBroadcastEmailActivityReady } from '../../supabase/functions/_shared/broadcastEmailActivity';
import { parseBroadcastEmailActivity as parseStandalone, assertBroadcastEmailActivityReady as assertStandalone } from '../../supabase/functions/websms-send/broadcastEmailActivity';
import { resolveSmsAudience } from '../../supabase/functions/websms-send/sms-audience';

const campaignId = '11111111-1111-4111-8111-111111111111';

describe.each([
  ['shared', parseBroadcastEmailActivity, assertBroadcastEmailActivityReady],
  ['standalone SMS package', parseStandalone, assertStandalone],
] as const)('email activity contract in %s', (_name, parse, assertReady) => {
  it('accepts positive recorded events with optional concrete campaign', () => {
    for (const event of ['sent', 'opened', 'clicked'] as const) {
      expect(parse({ event })).toEqual({ event });
      expect(parse({ event, campaign_id: campaignId })).toEqual({ event, campaign_id: campaignId });
    }
  });
  it('rejects malformed, negative and ambiguous filter shapes', () => {
    for (const input of [undefined, null, [], {}, 'sent', { event: ['sent'] }, { event: 'read' },
      { event: 'not_opened' }, { event: 'sent', negate: true }, { event: 'clicked', campaign_id: '' },
      { event: 'clicked', campaign_id: null }, { event: 'opened', campaign_id: 'any' }, { event: 'sent', campaign_id: 1 }]) {
      expect(() => parse(input)).toThrow('email_activity_invalid');
    }
  });
  it('leaves legacy requests alone without consulting the database', async () => {
    const db = { rpc: vi.fn() };
    await assertReady(db, {});
    await assertReady(db, { include: [{ product_id: campaignId }] });
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it('rejects an invalid present condition before even checking the database version', async () => {
    const db = { rpc: vi.fn() };
    await expect(assertReady(db, { email_activity: null })).rejects.toThrow('email_activity_invalid');
    await expect(assertReady(db, { email_activity: { event: 'sent', campaign_id: '' } })).rejects.toThrow('email_activity_invalid');
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it('requires the exact installed SQL contract version and propagates outages fail-closed', async () => {
    for (const response of [{ data: null, error: null }, { data: 0, error: null }, { data: 2, error: null },
      { data: '1', error: null }, { data: 1, error: { code: 'PGRST202' } }]) {
      const db = { rpc: vi.fn().mockResolvedValue(response) };
      await expect(assertReady(db, { email_activity: { event: 'clicked' } })).rejects.toThrow('email_activity_backend_unavailable');
      expect(db.rpc).toHaveBeenCalledExactlyOnceWith('broadcast_email_activity_contract_version');
    }
    const unavailable = { rpc: vi.fn().mockRejectedValue(new Error('network unavailable')) };
    await expect(assertReady(unavailable, { email_activity: { event: 'sent' } })).rejects.toThrow('network unavailable');
    const ready = { rpc: vi.fn().mockResolvedValue({ data: 1, error: null }) };
    await expect(assertReady(ready, { email_activity: { event: 'opened', campaign_id: campaignId } })).resolves.toBeUndefined();
  });
});

describe('real SMS audience email filter boundary', () => {
  it('checks SQL version before resolving and forwards the selected letter without broadening', async () => {
    const filter = { event: 'clicked', campaign_id: campaignId };
    const db = { rpc: vi.fn((name: string) => name === 'broadcast_email_activity_contract_version'
      ? Promise.resolve({ data: 1, error: null })
      : { order: () => ({ range: async () => ({ data: [{ profile_id: campaignId, phone_e164: '+99900123456' }], error: null }) }) }) };
    expect(await resolveSmsAudience(db, { email_activity: filter })).toHaveLength(1);
    expect(db.rpc.mock.calls[0][0]).toBe('broadcast_email_activity_contract_version');
    expect(db.rpc).toHaveBeenLastCalledWith('resolve_sms_broadcast_contacts', { _filters: { email_activity: filter } });
  });
  it('never selects recipients if the migration/version is missing', async () => {
    const db = { rpc: vi.fn().mockResolvedValue({ data: null, error: { code: 'PGRST202' } }) };
    await expect(resolveSmsAudience(db, { email_activity: { event: 'sent' } })).rejects.toThrow('email_activity_backend_unavailable');
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith('broadcast_email_activity_contract_version');
  });
});
