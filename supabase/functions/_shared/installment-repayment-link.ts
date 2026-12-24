import { recoverInstallmentCheckout } from './installment-checkout-recovery.ts';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { loadInstallmentRepaymentContext, quoteInstallmentRepayment } from './installment-repayment-context.ts';
import { RepaymentPlanError } from './installment-repayment-plan.ts';

export type RepaymentLinkRequest = {
  action: 'quote' | 'create' | 'get_active' | 'recover'; evidence_reference?: string; order_id: string; payment_type: 'one_time' | 'subscription';
  count?: number; interval_days?: number; rounding_writeoff_confirmed?: boolean; expected_fingerprint?: string;
  replace_mandate_confirmed?: boolean; request_id?: string; reason?: string;
};

/** Called only after requirePaymentsEdit, inside the canonical public-link writer. */
export async function handleInstallmentRepaymentLink(db: SupabaseClient, actorId: string, input: RepaymentLinkRequest) {
  const context = await loadInstallmentRepaymentContext(db, input.order_id);
  if(input.action==='recover')return await recoverInstallmentCheckout(db,actorId,input.order_id,input.evidence_reference||'');
  if (input.action === 'get_active') {
    const { data: links, error } = await db.from('payment_links')
      .select('id,user_id,public_url,payment_type,currency,status,expires_at,created_at,meta')
      .eq('user_id', context.order.user_id)
      .eq('status', 'active')
      .filter('meta->repayment->>original_order_id', 'eq', context.order.id)
      .order('created_at', { ascending: false })
      .limit(10);
    if (error) throw new RepaymentPlanError('repayment_read_failed');
    const now = Date.now();
    const active = (links || []).find(link => !link.expires_at || Date.parse(link.expires_at) > now);
    if (!active) return { success: true, active_link: null };
    const owned=await db.from('installment_replacement_links').select('state,order_id,subscription_v2_id,schedule_minor,remaining_minor,interval_days').eq('link_id',active.id).maybeSingle();
    if(owned.error||(owned.data&&owned.data.state!=='ready'))throw new RepaymentPlanError('repayment_cancel_requires_review');
    const repayment = (active.meta as Record<string, any> | null)?.repayment as Record<string, any> | undefined;
    if(owned.data&&(owned.data.order_id!==context.order.id||owned.data.subscription_v2_id!==context.sub.id||JSON.stringify(owned.data.schedule_minor)!==JSON.stringify(repayment?.schedule_minor)||Number(owned.data.remaining_minor)!==Number(repayment?.remaining_minor)||Number(owned.data.interval_days)!==Number(repayment?.interval_days)))throw new RepaymentPlanError('invalid_repayment_link');
    if (!repayment || repayment.contract_version !== 1
      || repayment.original_order_id !== context.order.id
      || repayment.subscription_v2_id !== context.sub.id
      || repayment.preserves_purchase !== true
      || repayment.changes_access !== false
      || !['one_time', 'subscription'].includes(String(repayment.payment_type))) {
      throw new RepaymentPlanError('invalid_repayment_link');
    }
    return {
      success: true,
      active_link: {
        payment_link_id: active.id,
        public_url: active.public_url,
        quote: repayment,
      },
    };
  }
  const quote = quoteInstallmentRepayment(context, input);

  if (input.action === 'quote') return { success: true, quote };
  if (input.action !== 'create') throw new RepaymentPlanError('invalid_repayment_action');
  if(context.liveProviders.length)throw new RepaymentPlanError('repayment_live_mandate_requires_reconciliation');
  if(context.sub.auto_renew===true)throw new RepaymentPlanError('repayment_auto_renew_requires_review');
  if (input.expected_fingerprint !== quote.fingerprint) throw new RepaymentPlanError('repayment_quote_changed');
  if (input.replace_mandate_confirmed !== true) {
    throw new RepaymentPlanError('mandate_replacement_confirmation_required');
  }
  if (!/^[0-9a-f-]{36}$/i.test(input.request_id || '')) throw new RepaymentPlanError('repayment_request_id_required');
  if (!(input.reason || '').trim() || input.reason!.length > 1000) throw new RepaymentPlanError('repayment_reason_required');
  const payments=context.payments.map(p=>({id:p.id,updated_at:p.updated_at}));
  // Re-read the whole context: a payment between quote and the timestamp snapshot
  // must not be accepted with the earlier monetary balance.
  const fresh = await loadInstallmentRepaymentContext(db, input.order_id);
  if (fresh.fingerprint !== context.fingerprint) throw new RepaymentPlanError('repayment_quote_changed');
  const token = [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
  const { data, error } = await db.rpc('create_existing_installment_payment_link_v1', {
    p_actor_id: actorId, p_order_id: context.order.id, p_sub_id: context.sub.id,
    p_order_updated_at: context.order.updated_at, p_sub_updated_at: context.sub.updated_at,
    p_expected_payments: payments, p_expected_providers: context.providers.map(p => ({ id: p.id, updated_at: p.updated_at })),
    p_quote: quote, p_token: token, p_request_id: input.request_id, p_reason: input.reason!.trim(),
    p_replace_confirmed: input.replace_mandate_confirmed === true,
  });
  if (error) throw new RepaymentPlanError(/^repayment_[a-z_]+$/.test(error.message) ? error.message : 'repayment_link_write_failed');
  return { success: true, ...data, quote };
}
