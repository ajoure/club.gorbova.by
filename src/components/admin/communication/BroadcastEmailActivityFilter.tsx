import { useQuery } from '@tanstack/react-query';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { FunnelActorBoundary, useFunnelActor } from './funnels/FunnelActor';

export interface BroadcastEmailActivity {
  event: 'sent' | 'opened' | 'clicked';
  campaign_id?: string;
}
interface EmailCampaignOption { id: string; name: string; created_at: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = 'Выберите событие и письмо. Пока условие по письмам не готово, расчёт аудитории и отправка недоступны.';

/** Invalid stored filters must not become an unfiltered broadcast. */
export function broadcastEmailActivityError(value: unknown): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid;
  const filter = value as Record<string, unknown>;
  if (Object.keys(filter).some(key => key !== 'event' && key !== 'campaign_id') || typeof filter.event !== 'string' || !['sent', 'opened', 'clicked'].includes(filter.event)) return invalid;
  if (Object.prototype.hasOwnProperty.call(filter, 'campaign_id') && (typeof filter.campaign_id !== 'string' || !uuid.test(filter.campaign_id))) return invalid;
  return null;
}

/** Older APIs must not silently ignore the filter while showing the whole base. */
export function assertBroadcastEmailActivityPreview(value: unknown, preview: Record<string, unknown>): void {
  if (value === undefined) return;
  if (broadcastEmailActivityError(value) || preview.email_activity_applied !== true) {
    throw new Error('Не удалось подтвердить условие по письмам. Повторите расчёт перед отправкой.');
  }
}

export function BroadcastEmailActivityFilter({ value, onChange }: { value?: BroadcastEmailActivity; onChange: (value: BroadcastEmailActivity | undefined) => void }) {
  return <section className="min-w-0 space-y-3 rounded-lg border p-3" aria-label="Условие по письмам">
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor="broadcast-email-activity-enabled">Условие по письмам</Label>
      <Switch id="broadcast-email-activity-enabled" checked={value !== undefined} onCheckedChange={enabled => onChange(enabled ? { event: 'sent' } : undefined)}/>
    </div>
    <p className="text-sm text-muted-foreground">Выберите контакты по истории отправленных писем, открытий или переходов. Условие применяется вместе с остальными фильтрами аудитории.</p>
    {value !== undefined && <FunnelActorBoundary><EmailActivityOptions value={value} onChange={onChange}/></FunnelActorBoundary>}
  </section>;
}

function EmailActivityOptions({ value, onChange }: { value: BroadcastEmailActivity; onChange: (value: BroadcastEmailActivity) => void }) {
  const actor = useFunnelActor();
  const campaigns = useQuery({
    queryKey: ['broadcast-email-activity-campaigns', actor.actorId, actor.generation],
    queryFn: () => actor.rpc<EmailCampaignOption[]>('broadcast_email_activity_campaign_options', {}),
    retry: false,
  });
  const validEvent = value && ['sent', 'opened', 'clicked'].includes(value.event);
  const error = broadcastEmailActivityError(value);
  const selectClass = 'h-10 w-full min-w-0 max-w-full rounded-md border bg-background px-2 text-sm';
  if (!validEvent) return <div className="space-y-2">
    <p role="alert" className="text-sm text-destructive">{invalid}</p>
    <Button type="button" variant="outline" onClick={() => onChange({ event: 'sent' })}>Задать условие по письмам</Button>
  </div>;
  const selected = Object.prototype.hasOwnProperty.call(value, 'campaign_id');
  const missingOption = value.campaign_id && !campaigns.data?.some(item => item.id === value.campaign_id);
  return <div className="min-w-0 space-y-3">
    <div className="space-y-1">
      <Label htmlFor="broadcast-email-activity-event">Событие письма</Label>
      <select id="broadcast-email-activity-event" className={selectClass} value={value.event} onChange={event => onChange({ ...value, event: event.target.value as BroadcastEmailActivity['event'] })}>
        <option value="sent">Отправлялось письмо</option>
        <option value="opened">Открыл письмо (сигнал)</option>
        <option value="clicked">Перешёл по ссылке</option>
      </select>
    </div>
    <div className="space-y-1">
      <Label htmlFor="broadcast-email-activity-scope">Какое письмо</Label>
      <select id="broadcast-email-activity-scope" className={selectClass} value={selected ? 'campaign' : 'any'} onChange={event => onChange(event.target.value === 'any' ? { event: value.event } : { event: value.event, campaign_id: '' })}>
        <option value="any">Любое письмо</option>
        <option value="campaign">Конкретное письмо рассылки</option>
      </select>
    </div>
    {selected && <div className="space-y-1">
      <Label htmlFor="broadcast-email-activity-campaign">Письмо из истории рассылок</Label>
      <select id="broadcast-email-activity-campaign" className={selectClass} value={value.campaign_id || ''} disabled={campaigns.isLoading || !!campaigns.error} onChange={event => onChange({ ...value, campaign_id: event.target.value })}>
        <option value="">Выберите письмо</option>
        {missingOption && <option value={value.campaign_id}>Выбранное письмо недоступно в списке</option>}
        {(campaigns.data || []).map(campaign => <option key={campaign.id} value={campaign.id}>{campaign.name} — {new Date(campaign.created_at).toLocaleDateString('ru-RU')}</option>)}
      </select>
      <p className="text-xs text-muted-foreground">В списке — письма из истории рассылок. Учитываются все отправки выбранной рассылки. «Любое письмо» также учитывает сохранённый журнал других исходящих писем.</p>
      {campaigns.error && <div role="alert" className="space-y-2 text-sm text-destructive"><p>Не удалось загрузить список писем.</p><Button type="button" size="sm" variant="outline" onClick={() => void campaigns.refetch()}>Повторить загрузку писем</Button></div>}
      {!campaigns.isLoading && !campaigns.error && campaigns.data?.length === 0 && <p role="status" className="text-sm text-muted-foreground">В истории пока нет писем рассылок.</p>}
    </div>}
    {value.event === 'opened' && <p className="text-sm text-muted-foreground">Открытие — зафиксированный сигнал загрузки изображения. Его может создать почтовая программа автоматически; он не доказывает прочтение человеком.</p>}
    <p className="text-xs text-muted-foreground">Учитываются только сохранённые события. Отсутствие отметки не доказывает, что письмо не читали или ссылку не открывали.</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}
