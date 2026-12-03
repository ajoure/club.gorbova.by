import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { emptySegment, SegmentBuilder } from './funnels/SegmentBuilder';
import { FunnelActorBoundary, useFunnelActor } from './funnels/FunnelActor';
import { parseTelegramFunnelSegment, type NamedOption, type TelegramFunnelSegment } from './funnels/contracts';

/** An enabled but incomplete segment must never silently become the whole base. */
export function broadcastSegmentError(value: unknown): string | null {
  if (value === undefined) return null;
  try { parseTelegramFunnelSegment(value); return null; }
  catch { return 'Заполните все условия сегмента. Пока сегмент не готов, расчёт аудитории и отправка недоступны.'; }
}

/** Require the preview contract so a partially deployed API cannot ignore this filter. */
export function assertBroadcastSegmentPreview(segment: unknown, preview: Record<string, unknown>): void {
  if (segment === undefined) return;
  if (!['funnel_total', 'funnel_available_count'].every(key => typeof preview[key] === 'number' && Number.isSafeInteger(preview[key]) && Number(preview[key]) >= 0)) {
    throw new Error('Не удалось подтвердить численность сегмента. Повторите расчёт перед отправкой.');
  }
}

export function BroadcastSegmentFilter(props: { value?: TelegramFunnelSegment; onChange: (value: TelegramFunnelSegment | undefined) => void }) {
  return <section className="min-w-0 space-y-3 rounded-lg border p-3" aria-label="Сегмент аудитории">
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor="broadcast-segment-enabled">Сегмент как в «Воронках»</Label>
      <Switch id="broadcast-segment-enabled" checked={props.value !== undefined} onCheckedChange={enabled => props.onChange(enabled ? emptySegment() : undefined)}/>
    </div>
    <p className="text-sm text-muted-foreground">Объединяйте группы через И/ИЛИ и исключайте покупателей. Сегмент применяется вместе с фильтрами ниже; число получателей показано перед отправкой.</p>
    {props.value !== undefined && <FunnelActorBoundary><SegmentOptions {...props}/></FunnelActorBoundary>}
  </section>;
}

function SegmentOptions({ value, onChange }: { value?: TelegramFunnelSegment; onChange: (value: TelegramFunnelSegment | undefined) => void }) {
  const actor = useFunnelActor();
  // Reuse the same actor-scoped dictionaries as the Telegram funnel editor.
  const products = useQuery({ queryKey: ['telegram-funnel-products', actor.actorId, actor.generation], queryFn: () => actor.read<NamedOption[]>(client => client.from('products_v2').select('id,name').order('name')) });
  const flows = useQuery({ queryKey: ['telegram-funnel-flows', actor.actorId, actor.generation], queryFn: () => actor.read<NamedOption[]>(client => client.from('flows').select('id,name,product_id').order('start_date', { ascending: false })) });
  const tags = useQuery({ queryKey: ['telegram-funnel-segment-tags', actor.actorId, actor.generation], queryFn: async () => [...new Set((await actor.read<{ tag: string }[]>(client => client.from('telegram_funnel_profile_tags').select('tag').order('tag').limit(5000))).map(row => String(row.tag)))], retry: false });
  const campaigns = useQuery({ queryKey: ['broadcast-email-activity-campaigns', actor.actorId, actor.generation], queryFn: () => actor.rpc<NamedOption[]>('broadcast_email_activity_campaign_options', {}), retry: false });
  const error = broadcastSegmentError(value);
  // Accept incomplete editor inputs (empty product/tag) but never render a malformed tree.
  let editable = false;
  try {
    const draft = JSON.parse(JSON.stringify(value), (key, v) => key === 'year' ? 2026 : v === '' ? '11111111-1111-4111-8111-111111111111' : v);
    parseTelegramFunnelSegment(draft);
    editable = true;
  } catch { /* A corrupt stored segment can only be reset, not silently dropped. */ }
  return <div className="min-w-0 space-y-3">
    {(products.error || flows.error || tags.error || campaigns.error) && <p role="alert" className="text-sm text-destructive">Не удалось загрузить варианты условий. Повторите открытие конструктора.</p>}
    {editable ? <SegmentBuilder value={value!} onChange={onChange} products={products.data || []} flows={flows.data || []} tags={tags.data || []} emailCampaigns={campaigns.data || []}/> : <Button type="button" variant="outline" onClick={() => onChange(emptySegment())}>Задать условия сегмента</Button>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}
