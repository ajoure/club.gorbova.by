import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BroadcastSegmentFilter, broadcastSegmentError, assertBroadcastSegmentPreview } from './BroadcastSegmentFilter';
import type { TelegramFunnelSegment } from './funnels/contracts';
import { isFullBroadcastAudience } from '@/lib/broadcastConfirmation';

vi.mock('@tanstack/react-query', () => ({ useQuery: ({queryKey}: {queryKey: string[]}) => ({ data: queryKey[0] === 'broadcast-email-activity-campaigns' ? [{id:'22222222-2222-4222-8222-222222222222',name:'Контрольное письмо'}] : [], error: null }) }));
vi.mock('./funnels/FunnelActor', () => ({
  FunnelActorBoundary: ({ children }: { children: React.ReactNode }) => children,
  useFunnelActor: () => ({ actorId: 'test-actor', generation: 1 }),
}));
const segment: TelegramFunnelSegment = { version: 1, root: { id: 'group', op: 'and', args: [
  { id: 'tag-a', kind: 'tag', tag: 'Группа А', negate: false },
  { id: 'tag-b', kind: 'tag', tag: 'Группа Б', negate: false },
  { id: 'unpaid', kind: 'product', relation: 'purchased', product_id: '11111111-1111-4111-8111-111111111111', negate: true },
] } };

describe('broadcast funnel segment editor', () => {
  it('requires canonical counts for selected segments and preserves legacy preview responses', () => {
    expect(() => assertBroadcastSegmentPreview(undefined, { telegram_count: 7 })).not.toThrow();
    expect(() => assertBroadcastSegmentPreview(segment, { funnel_total: 0, funnel_available_count: 0 })).not.toThrow();
    for (const preview of [{ telegram_count: 7 }, { funnel_total: 4, funnel_available_count: null }, { funnel_total: '4', funnel_available_count: 2 }, { funnel_total: 4, funnel_available_count: -1 }, { funnel_total: Number.NaN, funnel_available_count: 2 }]) {
      expect(() => assertBroadcastSegmentPreview(segment, preview)).toThrow('численность сегмента');
    }
  });
  it('uses the funnel validator and never treats invalid or null conditions as absent', () => {
    expect(broadcastSegmentError(undefined)).toBeNull();
    expect(broadcastSegmentError(segment)).toBeNull();
    expect(broadcastSegmentError(null)).toBeTruthy();
    expect(broadcastSegmentError({ version: 1, root: { id: 'x', op: 'and', args: [] } })).toBeTruthy();
    expect(broadcastSegmentError({ ...segment, extra: true })).toBeTruthy();
  });
  it('adds and explicitly removes the optional segment without mutating other filters', () => {
    function Editor() {
      const [value, setValue] = useState<TelegramFunnelSegment | undefined>();
      return <BroadcastSegmentFilter value={value} onChange={setValue}/>;
    }
    render(<Editor/>);
    expect(screen.queryByRole('combobox', { name: 'Связь условий' })).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Сегмент как в «Воронках»' }));
    expect(screen.getByRole('combobox', { name: 'Связь условий' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Заполните все условия');
    fireEvent.click(screen.getByRole('switch', { name: 'Сегмент как в «Воронках»' }));
    expect(screen.queryByRole('combobox', { name: 'Связь условий' })).toBeNull();
  });
  it('renders the same AND/OR, group and product conditions as funnels', () => {
    render(<BroadcastSegmentFilter value={segment} onChange={() => {}}/>);
    expect(screen.getByRole('combobox', { name: 'Связь условий' })).toBeTruthy();
    expect(screen.getAllByLabelText('Группа / метка')).toHaveLength(2);
    expect(screen.getByRole('combobox', { name: 'Условие по продукту' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('handles malformed stored segments without broadening the audience or crashing', () => {
    render(<BroadcastSegmentFilter value={{ version: 1, root: null } as unknown as TelegramFunnelSegment} onChange={() => {}}/>);
    expect(screen.getByRole('button', { name: 'Задать условия сегмента' })).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
  });
  it.each(['telegram', 'email', 'sms'] as const)('keeps full-audience protection for %s and recognises segment narrowing', channel => {
    expect(isFullBroadcastAudience({}, channel)).toBe(true);
    expect(isFullBroadcastAudience({ funnel_segment: segment }, channel)).toBe(false);
    expect(isFullBroadcastAudience({ include: ['id'] }, channel)).toBe(false);
    expect(isFullBroadcastAudience({ education: { module_id: 'id' } }, channel)).toBe(false);
  });
});


it('edits email events and Yes/No inside the canonical nested builder', () => {
  function Editor() {
    const [value,setValue] = useState<TelegramFunnelSegment>({version:1,root:{id:'and',op:'and',args:[{id:'mail',kind:'email_activity',event:'sent',negate:false}]}});
    return <><BroadcastSegmentFilter value={value} onChange={v => setValue(v!)}/><output data-testid="ast">{JSON.stringify(value)}</output></>;
  }
  render(<Editor/>);
  expect(screen.getByRole('combobox',{name:'Связь условий'})).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox',{name:'Событие письма'}),{target:{value:'opened'}});
  fireEvent.change(screen.getByRole('combobox',{name:'Наличие условия'}),{target:{value:'true'}});
  expect(JSON.parse(screen.getByTestId('ast').textContent!).root.args[0]).toMatchObject({kind:'email_activity',event:'opened',negate:true});
  expect(screen.getByText(/картинки-пикселя/).textContent).toContain('Переход по ссылке надёжнее');
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.change(screen.getByRole('combobox',{name:'Письмо условия'}),{target:{value:''}});
  expect(screen.getByRole('alert').textContent).toContain('Заполните все условия');
  fireEvent.change(screen.getByRole('combobox',{name:'Письмо условия'}),{target:{value:'22222222-2222-4222-8222-222222222222'}});
  expect(JSON.parse(screen.getByTestId('ast').textContent!).root.args[0].campaign_id).toBe('22222222-2222-4222-8222-222222222222');
  fireEvent.change(screen.getByRole('combobox',{name:'Письмо условия'}),{target:{value:'any'}});
  expect(screen.queryByRole('alert')).toBeNull();
});
