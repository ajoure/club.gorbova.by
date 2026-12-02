import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BroadcastEmailActivityFilter, broadcastEmailActivityError, assertBroadcastEmailActivityPreview, type BroadcastEmailActivity } from './BroadcastEmailActivityFilter';
import { isFullBroadcastAudience } from '@/lib/broadcastConfirmation';

const campaignId = '11111111-1111-4111-8111-111111111111';
const fixtures = vi.hoisted(() => ({
  campaigns: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Эфир: годовая отчётность', created_at: '2026-11-20T10:00:00Z' }],
}));
vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({ data: fixtures.campaigns, error: null, isLoading: false, refetch: vi.fn() }) }));
vi.mock('./funnels/FunnelActor', () => ({
  FunnelActorBoundary: ({ children }: { children: React.ReactNode }) => children,
  useFunnelActor: () => ({ actorId: 'test-actor', generation: 1 }),
}));

describe('broadcast email activity filter', () => {
  it('distinguishes an absent filter from malformed persisted conditions', () => {
    expect(broadcastEmailActivityError(undefined)).toBeNull();
    expect(broadcastEmailActivityError({ event: 'sent' })).toBeNull();
    expect(broadcastEmailActivityError({ event: 'clicked', campaign_id: campaignId })).toBeNull();
    for (const value of [null, [], {}, { event: 'read' }, { event: 'sent', campaign_id: '' }, { event: 'sent', campaign_id: null }, { event: 'opened', extra: true }]) {
      expect(broadcastEmailActivityError(value)).toContain('недоступны');
    }
  });
  it('rejects older preview responses which silently ignore a selected filter', () => {
    expect(() => assertBroadcastEmailActivityPreview(undefined, { total_count: 7 })).not.toThrow();
    expect(() => assertBroadcastEmailActivityPreview({ event: 'sent' }, { email_activity_applied: true })).not.toThrow();
    for (const marker of [undefined, false, 'true', 1]) {
      expect(() => assertBroadcastEmailActivityPreview({ event: 'sent' }, { email_activity_applied: marker })).toThrow('подтвердить условие');
    }
    expect(() => assertBroadcastEmailActivityPreview(null, { email_activity_applied: true })).toThrow();
  });
  it('requires an explicit choice of a particular letter and removes it when returning to any letter', () => {
    const changed = vi.fn();
    function Editor() {
      const [value, setValue] = useState<BroadcastEmailActivity | undefined>();
      return <BroadcastEmailActivityFilter value={value} onChange={next => { changed(next); setValue(next); }}/>;
    }
    render(<Editor/>);
    fireEvent.click(screen.getByRole('switch', { name: 'Условие по письмам' }));
    expect(changed).toHaveBeenLastCalledWith({ event: 'sent' });
    fireEvent.change(screen.getByLabelText('Какое письмо'), { target: { value: 'campaign' } });
    expect(screen.getByRole('alert').textContent).toContain('Выберите событие и письмо');
    fireEvent.change(screen.getByLabelText('Письмо из истории рассылок'), { target: { value: campaignId } });
    expect(changed).toHaveBeenLastCalledWith({ event: 'sent', campaign_id: campaignId });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(screen.getByLabelText('Событие письма'), { target: { value: 'clicked' } });
    expect(changed).toHaveBeenLastCalledWith({ event: 'clicked', campaign_id: campaignId });
    fireEvent.change(screen.getByLabelText('Какое письмо'), { target: { value: 'any' } });
    expect(changed).toHaveBeenLastCalledWith({ event: 'clicked' });
    expect(screen.queryByLabelText('Письмо из истории рассылок')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Условие по письмам' }));
    expect(changed).toHaveBeenLastCalledWith(undefined);
    expect(screen.queryByLabelText('Событие письма')).toBeNull();
  });
  it('explains that an open signal does not prove a human read the message', () => {
    render(<BroadcastEmailActivityFilter value={{ event: 'opened' }} onChange={() => {}}/>);
    expect(screen.getByText(/не доказывает прочтение человеком/)).toBeTruthy();
    expect(screen.getByText(/Отсутствие отметки не доказывает/)).toBeTruthy();
  });
  it('renders a malformed stored filter without dropping it or crashing', () => {
    const onChange = vi.fn();
    render(<BroadcastEmailActivityFilter value={null as unknown as BroadcastEmailActivity} onChange={onChange}/>);
    expect(screen.getByRole('switch', { name: 'Условие по письмам' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Задать условие по письмам' }));
    expect(onChange).toHaveBeenCalledWith({ event: 'sent' });
  });
  it.each(['telegram', 'email', 'sms'] as const)('recognises email-history narrowing for %s without changing empty-filter protection', channel => {
    expect(isFullBroadcastAudience({}, channel)).toBe(true);
    expect(isFullBroadcastAudience({ email_activity: { event: 'sent' } }, channel)).toBe(false);
    expect(isFullBroadcastAudience({ email_activity: { event: 'clicked', campaign_id: campaignId } }, channel)).toBe(false);
  });
});
