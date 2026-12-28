import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { reusePendingSubscriptionCheckout } from '../_shared/pending-subscription-checkout.ts';
import { requestCheckoutProvider, claimPendingPurchase, lookupPendingCheckout, finishCheckoutAttempt } from '../_shared/pending-purchase.ts';
import { resolveOrderRouting, buildNegativeSnapshot } from '../_shared/crm-routing.ts';
import {cbAlumniOfferAllowed} from '../_shared/sales-runtime/checkout-auth.ts';
import { courseAccessEnd } from '../_shared/course-access-window.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { resolvePublicReturnOrigin } from '../_shared/access-alias-origin.ts';
import { buildPurchaseSnapshot } from '../_shared/build-purchase-snapshot.ts';
import {
  validateReplacementSubscription,
  classifySameProductState,
} from '../_shared/subscription-conflict.ts';
import { referralDiscountMeta, resolveReferralCheckoutDiscount } from '../_shared/referral-checkout-discount.ts';
import { guardProviderSubscriptionOffer } from '../_shared/provider-subscription-offer-guard.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface CreateSubscriptionCheckoutRequest {
  productId: string;
  tariffCode?: string;
  offerId?: string;
  customerEmail: string;
  customerPhone?: string;
  customerFirstName?: string;
  customerLastName?: string;
  existingUserId?: string;
  // PATCH-4: Guard - require explicit user choice for subscription creation
  explicit_user_choice?: boolean;
  /** PATCH PAYMENT-CONFLICT: ID заменяемой подписки (только same user+product+tariff). */
  replacement_of_subscription_v2_id?: string;
}

// PATCH-P0.9.1: Strict isolation
import { getBepaidCredsStrict, createBepaidAuthHeader, isBepaidCredsError } from '../_shared/bepaid-credentials.ts';

function generateOrderNumber(): string {
  const now = Date.now();
  const random = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `SUB-26-${now.toString(36).toUpperCase()}${random}`;
}

function safeParseFullName(fullName: string | null | undefined): { firstName: string | undefined; lastName: string | undefined } {
  if (!fullName?.trim()) return { firstName: undefined, lastName: undefined };
  
  const parts = fullName.trim().split(/\s+/);
  
  if (parts.length === 1) {
    return { firstName: parts[0], lastName: undefined };
  }
  
  return {
    firstName: parts[0] || undefined,
    lastName: parts.slice(1).join(' ') || undefined,
  };
}

Deno.serve(async (req) => {
if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }
return withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  const incidentId = crypto.randomUUID();
  let checkoutStage = 'request_received';

  try {
    console.log('[bepaid-sub-checkout] request_started', { incident_id: incidentId });
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    checkoutStage = 'request_parse';
    const body: CreateSubscriptionCheckoutRequest = await req.json();
    const { productId, tariffCode, offerId, customerEmail, customerPhone, customerFirstName, customerLastName, existingUserId, explicit_user_choice, replacement_of_subscription_v2_id } = body;

    // PATCH-4: Guard - require explicit user choice
    if (!explicit_user_choice) {
      console.error('[bepaid-sub-checkout] Missing explicit_user_choice flag - rejecting');
      // Audit log for blocked attempt
      await supabase.from('audit_logs').insert({
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'bepaid-create-subscription-checkout',
        action: 'bepaid.subscription.create_blocked',
        meta: {
          reason: 'missing_explicit_user_choice',
          product_id: productId,
        },
      });
      return new Response(JSON.stringify({ 
        error: 'Subscription creation requires explicit user choice',
        code: 'MISSING_EXPLICIT_CHOICE' 
      }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (!productId || !customerEmail) {
      return new Response(JSON.stringify({ error: 'productId and customerEmail are required' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // PATCH-P0.9.1: Strict creds
    checkoutStage = 'credentials';
    const credsResult = await getBepaidCredsStrict(supabase);
    if (isBepaidCredsError(credsResult)) {
      console.error('[bepaid-sub-checkout] No bePaid credentials found:', credsResult.error);
      return new Response(JSON.stringify({ error: credsResult.error, code: 'BEPAID_CREDS_MISSING' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const bepaidCreds = credsResult;

    // Validate shop ID
    if (bepaidCreds.shop_id !== '33524') {
      console.error('[bepaid-sub-checkout] Invalid shop_id:', bepaidCreds.shop_id);
      return new Response(JSON.stringify({ error: 'Invalid bePaid configuration' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Restricted course offers are resolved only for an existing recipient.
    // Reject before any guest user/profile creation or provider call.
    if (!await cbAlumniOfferAllowed(supabase,offerId,existingUserId,true)) return new Response(JSON.stringify({error:'alumni_eligibility_required'}), {status:403,headers:{...corsHeaders,'Content-Type':'application/json'}});

    // Find or create user
    let userId = existingUserId;
    let profileId: string | null = null;

    if (!userId) {
      // PATCH-2: Use profiles table instead of listUsers() + handle email collisions
      const { data: profilesByEmail, error: profilesError } = await supabase
        .from('profiles')
        .select('user_id, id')
        .ilike('email', customerEmail.trim());

      if (profilesError) {
        console.error('[bepaid-sub-checkout] Profiles lookup failed:', profilesError);
        return new Response(JSON.stringify({ error: 'profiles lookup failed' }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // PATCH-2: Email collision → 409 + stop (no auto-creation)
      if (profilesByEmail && profilesByEmail.length > 1) {
        console.error('[bepaid-sub-checkout] Multiple profiles found for email, stopping');
        return new Response(JSON.stringify({
          error: 'Multiple profiles found for this email. Please contact support.',
          code: 'EMAIL_COLLISION',
        }), {
          status: 409,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const profileByEmail = profilesByEmail?.[0] || null;

      if (profileByEmail?.user_id) {
        userId = profileByEmail.user_id;
        profileId = profileByEmail.id;
        console.log('[bepaid-sub-checkout] Found existing user via profiles');
      } else {
        // Create new user
        const tempPassword = Math.random().toString(36).slice(-12) + 'Aa1!';
        const { data: newUser, error: createError } = await supabase.auth.admin.createUser({
          email: customerEmail.toLowerCase().trim(),
          password: tempPassword,
          email_confirm: true,
          user_metadata: {
            full_name: `${customerFirstName || ''} ${customerLastName || ''}`.trim() || null,
            phone: customerPhone || null,
          },
        });

        if (createError) {
          console.error('[bepaid-sub-checkout] User creation error:', createError);
          return new Response(JSON.stringify({ error: 'Failed to create user' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        userId = newUser.user.id;
      }
    }

    // Get/create profile
    const { data: profile } = await supabase
      .from('profiles')
      .select('id, full_name, email')
      .eq('user_id', userId)
      .maybeSingle();

    profileId = profile?.id || null;

    // Get product and tariff
    const { data: product } = await supabase
      .from('products_v2')
      .select('id, name, code, public_id')
      .eq('id', productId)
      .single();

    if (!product) {
      return new Response(JSON.stringify({ error: 'Product not found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get tariff by code or first active for product
    let tariff: any = null;
    if (tariffCode) {
      const { data } = await supabase
        .from('tariffs')
        .select('id, name, code, access_days, public_id, meta')
        .eq('product_id', productId)
        .eq('code', tariffCode)
        .eq('is_active', true)
        .maybeSingle();
      tariff = data;
    }
    
    if (!tariff) {
      const { data } = await supabase
        .from('tariffs')
        .select('id, name, code, access_days, public_id, meta')
        .eq('product_id', productId)
        .eq('is_active', true)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      tariff = data;
    }

    if (!tariff) {
      return new Response(JSON.stringify({ error: 'No active tariff found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get price
    let amountCents = 0;
    let currency = 'BYN';
    let intervalDays = 30;

    // Resolve and validate the selected offer. A finite installment must never
    // fall through to this renewable subscription writer.
    const effectiveOfferId = offerId;
    if (!effectiveOfferId) {
      return new Response(JSON.stringify({
        error: 'offerId is required for provider-managed subscription checkout',
        code: 'INVALID_OFFER',
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    checkoutStage = 'offer_resolve';
    const { data: offerData, error: offerError } = await supabase
      .from('tariff_offers')
      .select('id, tariff_id, is_active, payment_method, is_installment, installment_count, auto_charge_amount, amount, meta')
      .eq('id', effectiveOfferId)
      .maybeSingle();

    if (offerError) {
      console.error('[bepaid-sub-checkout] Offer lookup failed:', offerError);
      return new Response(JSON.stringify({ error: 'Failed to resolve offer', code: 'INVALID_OFFER' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const offerGuard = guardProviderSubscriptionOffer(offerData, tariff.id);
    if (!offerGuard.ok) {
      await supabase.from('audit_logs').insert({
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'bepaid-create-subscription-checkout',
        action: 'bepaid.subscription.create_blocked',
        target_user_id: userId,
        meta: {
          reason: offerGuard.code,
          product_id: productId,
          tariff_id: tariff.id,
          offer_id: effectiveOfferId,
          payment_method: offerData?.payment_method ?? null,
          installment_count: offerData?.installment_count ?? null,
        },
      });
      return new Response(JSON.stringify({
        error: offerGuard.code === 'FINITE_INSTALLMENT_REQUIRES_INSTALLMENT_CHECKOUT'
          ? 'Рассрочку необходимо оформить через конечный план платежей.'
          : 'Некорректный оффер подписки.',
        code: offerGuard.code,
      }), {
        status: offerGuard.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (!offerData) return new Response(JSON.stringify({error:'offer_not_found'}), {status:400,headers:{...corsHeaders,'Content-Type':'application/json'}});
    const offerMeta = (offerData.meta || {}) as Record<string, any>;
    const recurringConfig = offerMeta.recurring || {};
    const amount = offerData.auto_charge_amount || offerData.amount;
    if (amount && Number(amount) > 0) {
      amountCents = Math.round(Number(amount) * 100);
    }
    if (recurringConfig.billing_period_mode === 'month') {
      intervalDays = 30;
    } else if (recurringConfig.billing_period_days) {
      intervalDays = Number(recurringConfig.billing_period_days);
    }

    // Fallback to tariff price
    if (!amountCents) {
      const { data: priceData } = await supabase
        .from('tariff_prices')
        .select('final_price, price')
        .eq('tariff_id', tariff.id)
        .eq('is_active', true)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (priceData) {
        const price = priceData.final_price || priceData.price;
        amountCents = Math.round(Number(price) * 100);
      }
    }

    if (!amountCents || amountCents <= 0) {
      return new Response(JSON.stringify({ error: 'Could not determine subscription amount' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    checkoutStage = 'referral_quote';
    const referralQuote = await resolveReferralCheckoutDiscount({
      supabase, userId: userId!, productId, amountMinor: amountCents,
      allowImmediateDiscount: false,
    });
    const baseAmountCents = amountCents;
    amountCents = referralQuote.finalAmountMinor;
    const referralMeta = referralDiscountMeta(referralQuote);

    const pendingProposal = {
      user_id:userId, product_id:productId, tariff_id:tariff.id, offer_id:effectiveOfferId || null,
      deal_date:new Date().toISOString(),
      final_price:amountCents/100, currency, meta:{...referralMeta, replacement_of_subscription_v2_id:replacement_of_subscription_v2_id ?? null},
      purchase_snapshot: {access_days:tariff.access_days || 30,is_trial:false},
    };
    checkoutStage = 'pending_checkout_lookup';
    let recoveredCheckout: Awaited<ReturnType<typeof reusePendingSubscriptionCheckout>>;
    try {
      recoveredCheckout = await reusePendingSubscriptionCheckout(supabase,pendingProposal,'bepaid');
    } catch (error) {
      const reconciliationCodes = new Set([
        'orphan_provider_subscription_requires_reconciliation',
        'multiple_pending_provider_checkouts_require_reconciliation',
        'existing_provider_subscription_requires_reconciliation',
        'multiple_live_provider_subscriptions_require_reconciliation',
        'pending_purchase_payment_requires_reconciliation',
        'pending_checkout_payment_requires_reconciliation',
      ]);
      const reason = error instanceof Error ? error.message : String(error);
      if (!reconciliationCodes.has(reason)) throw error;
      console.warn('[bepaid-sub-checkout] checkout_reconciliation_required', {
        incident_id: incidentId,
        stage: checkoutStage,
        reason,
      });
      return new Response(JSON.stringify({
        success: false,
        error: 'Найдена незавершённая оплата. Обратитесь в поддержку и сообщите код обращения.',
        code: 'CHECKOUT_RECONCILIATION_REQUIRED',
        incident_id: incidentId,
      }), {
        status: 409,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    if(recoveredCheckout) return new Response(JSON.stringify(recoveredCheckout), {headers:{...corsHeaders,'Content-Type':'application/json'}});
    const reusedCheckout = await lookupPendingCheckout(supabase,pendingProposal,'subscription','bepaid');
    if (reusedCheckout) return new Response(JSON.stringify(reusedCheckout), {headers:{...corsHeaders,'Content-Type':'application/json'}});

    // === PATCH PAYMENT-CONFLICT: shared exact-pair guard + replacement validation ===
    if (!userId || !productId || !tariff?.id) {
      console.error('[bepaid-sub-checkout] STOP-guard: missing user/product/tariff for conflict check', {
        has_user: !!userId, has_product: !!productId, has_tariff: !!tariff?.id,
      });
      return new Response(JSON.stringify({ error: 'Не удалось определить пользователя, продукт или тариф.' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (replacement_of_subscription_v2_id) {
      const repl = await validateReplacementSubscription(supabase, {
        replacement_of_subscription_v2_id,
        user_id: userId,
        product_id: productId,
        tariff_id: tariff.id,
      });
      if (repl.status === 'error') {
        return new Response(JSON.stringify({ success: false, error: repl.error }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      console.log('[bepaid-sub-checkout] replacement verified (shared)', {
        replacement_of_subscription_v2_id, user_id: userId, product_id: productId, tariff_id: tariff.id,
      });
    } else {
      // PATCH H3.x-a (B-2 root-fix): tariff-sensitive classification.
      const cls = await classifySameProductState(supabase, {
        user_id: userId, product_id: productId, tariff_id: tariff.id,
      });
      if (cls.status === 'error') {
        return new Response(JSON.stringify({ success: false, error: cls.error }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      if (cls.decision === 'extend_same_tariff' && cls.existing) {
        const ex = cls.existing;
        console.log('[bepaid-sub-checkout] H3.x-a extend_same_tariff — already has active subscription', {
          existing_sub_id: ex.subscription_v2_id, user_id: userId, product_id: productId, tariff_id: tariff.id,
        });
        await supabase.from('audit_logs').insert({
          actor_type: 'system',
          actor_user_id: null,
          actor_label: 'bepaid-create-subscription-checkout',
          action: 'subscription.reused_existing_public_link',
          target_user_id: userId,
          meta: {
            decision: 'extend_same_tariff',
            existing_subscription_v2_id: ex.subscription_v2_id,
            existing_status: ex.status,
            existing_provider_subscription_id: ex.provider_subscription_id,
            existing_provider_state: ex.provider_state,
            requested_product_id: productId,
            requested_tariff_id: tariff.id,
            stage: 'pre_insert_block',
          },
        });
        return new Response(JSON.stringify({
          success: false,
          error: 'already_has_active_subscription',
          conflict: {
            subscription_v2_id: ex.subscription_v2_id,
            status: ex.status,
            next_charge_at: ex.next_charge_at,
            access_end_at: ex.access_end_at,
            bepaid_subscription_id: ex.provider_subscription_id,
            provider_subscription_id: ex.provider_subscription_id,
            product_id: productId,
            tariff_id: tariff.id,
            display_next_charge_at: ex.next_charge_at,
            display_access_end_at: ex.access_end_at,
            timezone_used: 'Europe/Minsk',
          },
        }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      if (cls.decision === 'replace_other_tariff' && cls.existing) {
        const ex = cls.existing;
        console.log('[bepaid-sub-checkout] H3.x-a replace_other_tariff WITHOUT replacement_id — conflict', {
          existing_sub_id: ex.subscription_v2_id,
          existing_tariff_id: ex.tariff_id,
          requested_tariff_id: tariff.id,
        });
        return new Response(JSON.stringify({
          success: false,
          error: 'existing_subscription_conflict',
          conflict: {
            subscription_v2_id: ex.subscription_v2_id,
            status: ex.status,
            next_charge_at: ex.next_charge_at,
            access_end_at: ex.access_end_at,
            bepaid_subscription_id: ex.provider_subscription_id,
            provider_subscription_id: ex.provider_subscription_id,
            product_id: productId,
            tariff_id: ex.tariff_id ?? tariff.id,
            display_next_charge_at: ex.next_charge_at,
            display_access_end_at: ex.access_end_at,
            timezone_used: 'Europe/Minsk',
          },
        }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      // no_existing → продолжаем создавать новый order + subscription.
    }

    const subCheckoutAccessDays = tariff.access_days || 30;
    const subCheckoutNow = new Date();
    const subCheckoutPlannedEnd = courseAccessEnd(tariff.meta) || new Date(subCheckoutNow.getTime() + subCheckoutAccessDays * 86_400_000);

    const orderNumber = generateOrderNumber();
    const amountMoney = amountCents / 100;
    const routing = await resolveOrderRouting(supabase, {offer_id:effectiveOfferId,tariff_id:tariff.id,product_id:productId});
    const routingSnapshot = routing.ok && routing.snapshot ? routing.snapshot : buildNegativeSnapshot({
      reason:routing.reason || 'unknown',offer_id:effectiveOfferId || null,tariff_id:tariff.id,product_id:productId,
      resolved_via:routing.resolved_via ?? 'none', candidates_count:routing.candidates_count ?? 0,
    });
    checkoutStage = 'purchase_claim';
    const checkoutClaim = await claimPendingPurchase(supabase, {
        user_id: userId,
        profile_id: profileId,
        product_id: productId,
        tariff_id: tariff.id,
        offer_id: effectiveOfferId || null,
        order_number: orderNumber,
        base_price: baseAmountCents / 100,
        final_price: amountMoney,
        is_trial: false,
        paid_amount: 0,
        currency,
        status: 'pending',
        deal_date: new Date().toISOString(),
        pipeline_id:routing.ok ? routing.snapshot?.pipeline_id : null,
        pipeline_stage_id:routing.ok ? routing.snapshot?.stage_on_pending : null,
        meta: {
          crm_routing_snapshot:routingSnapshot,
          replacement_of_subscription_v2_id:replacement_of_subscription_v2_id ?? null,
          payment_type: 'subscription',
          payment_flow: 'provider_managed_checkout',
          source: 'bepaid-create-subscription-checkout',
          expected_amount: amountMoney,
          ...referralMeta,
        },
        purchase_snapshot: buildPurchaseSnapshot({
          product_id: productId,
          product_public_id: product.public_id,
          product_name: product.name,
          product_code: product.code,
          tariff_id: tariff.id,
          tariff_public_id: tariff.public_id,
          tariff_name: tariff.name,
          tariff_code: tariff.code,
          offer_id: effectiveOfferId || null,
          price: amountMoney,
          currency,
          access_days: subCheckoutAccessDays,
          planned_access_start_at: subCheckoutNow.toISOString(),
          planned_access_end_at: subCheckoutPlannedEnd.toISOString(),
          extra: { payment_flow: 'provider_managed_checkout' },
        }),
      }, 'subscription', 'bepaid');
    if (checkoutClaim.reusedResult) return new Response(JSON.stringify(checkoutClaim.reusedResult), {headers:{...corsHeaders,'Content-Type':'application/json'}});
    const order = checkoutClaim.order;


    // STOP-guard: order must have an id before creating subscription
    if (!order?.id) {
      console.error('[bepaid-sub-checkout] STOP-guard: order.id missing after insert');
      await supabase.from('audit_logs').insert({
        action: 'checkout_missing_order_stop',
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'bepaid-create-subscription-checkout',
        meta: { user_id: userId, product_id: productId, tariff_id: tariff.id },
      });
      return new Response(JSON.stringify({ error: 'Order creation returned no id' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // PATCH H3.x-a (B-1 partial / best-effort re-check) ===
    // Полный atomic-lock — отдельный H3.x-a-migration (RPC pg_advisory_xact_lock).
    if (!replacement_of_subscription_v2_id) {
      const recheck = await classifySameProductState(supabase, {
        user_id: userId, product_id: productId, tariff_id: tariff.id,
      });
      if (recheck.status === 'ok' && recheck.decision === 'extend_same_tariff' && recheck.existing) {
        const ex = recheck.existing;
        console.warn('[bepaid-sub-checkout] H3.x-a race_insert_avoided — parallel sub appeared between classify and insert', {
          existing_sub_id: ex.subscription_v2_id, user_id: userId, product_id: productId, tariff_id: tariff.id, order_id: order.id,
        });
        await supabase.from('audit_logs').insert({
          actor_type: 'system',
          actor_user_id: null,
          actor_label: 'bepaid-create-subscription-checkout',
          action: 'subscription.race_insert_avoided',
          target_user_id: userId,
          meta: {
            existing_subscription_v2_id: ex.subscription_v2_id,
            existing_provider_subscription_id: ex.provider_subscription_id,
            cancelled_order_id: order.id,
            product_id: productId, tariff_id: tariff.id,
            stage: 'pre_insert_recheck',
            note: 'best_effort_no_db_lock_pending_h3xa_migration',
          },
        });
        await supabase.from('orders_v2').update({
          status: 'failed',
          meta: { source: 'bepaid-create-subscription-checkout', race_insert_avoided: true, race_insert_avoided_at: new Date().toISOString() },
        }).eq('id', order.id);
        await finishCheckoutAttempt(supabase, checkoutClaim.attemptId, 'failed', {success:false,error:'already_has_active_subscription'});
        return new Response(JSON.stringify({
          success: false,
          error: 'already_has_active_subscription',
          conflict: {
            subscription_v2_id: ex.subscription_v2_id,
            status: ex.status,
            next_charge_at: ex.next_charge_at,
            access_end_at: ex.access_end_at,
            bepaid_subscription_id: ex.provider_subscription_id,
            provider_subscription_id: ex.provider_subscription_id,
            product_id: productId,
            tariff_id: tariff.id,
            display_next_charge_at: ex.next_charge_at,
            display_access_end_at: ex.access_end_at,
            timezone_used: 'Europe/Minsk',
          },
        }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Create subscription (pre-payment) with a valid enum status
    const accessDays = tariff.access_days || 30;
    const { data: subscription, error: subError } = await supabase
      .from('subscriptions_v2')
      .insert({
        user_id: userId,
        profile_id: profileId,
        product_id: productId,
        tariff_id: tariff.id,
        order_id: order.id, // FIX-A: always link order
        // subscription_status enum: active, trial, past_due, canceled, expired
        // Pre-payment state should NOT grant access; use past_due until webhook confirms payment.
        status: 'past_due',
        billing_type: 'provider_managed',
        auto_renew: true,
        is_trial: false,
        meta: {
          pending_provider_managed: true,
          checkout_order_id: order.id,
          offer_id: effectiveOfferId,
          access_days: accessDays, // Store in meta instead
        },
      })
      .select('id')
      .single();

    if (subError) {
      console.error('[bepaid-sub-checkout] Subscription creation error:', subError);
      // STOP-guard: order created but subscription insert failed — mark order diagnostically
      await supabase.from('audit_logs').insert({
        action: 'checkout_subscription_insert_failed',
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'bepaid-create-subscription-checkout',
        meta: { user_id: userId, order_id: order.id, error: subError.message },
      });
      // Mark the order so repair can pick it up
      await supabase.from('orders_v2').update({
        meta: {
          payment_flow: 'provider_managed_checkout',
          source: 'bepaid-create-subscription-checkout',
          expected_amount: amountMoney,
          orphaned_checkout: true,
          error: subError.message,
        },
      }).eq('id', order.id);
      await finishCheckoutAttempt(supabase, checkoutClaim.attemptId, 'failed', {success:false,error:'subscription_precreate_failed'});
      return new Response(JSON.stringify({ error: 'Failed to create subscription' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // STOP-guard: subscription insert returned no id
    if (!subscription?.id) {
      console.error('[bepaid-sub-checkout] STOP-guard: subscription.id missing after insert');
      await supabase.from('audit_logs').insert({
        action: 'checkout_subscription_insert_failed',
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'bepaid-create-subscription-checkout',
        meta: { user_id: userId, order_id: order.id, error: 'insert returned no id' },
      });
      return new Response(JSON.stringify({ error: 'Subscription creation returned no id' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Prepare bePaid subscription request
    const baseUrl = `${resolvePublicReturnOrigin(req.headers.get('origin'))}/purchases`;
    const trackingId = `subv2:${subscription.id}:order:${order.id}`;
    const notificationUrl = `${supabaseUrl}/functions/v1/bepaid-webhook`;
    const successReturnUrl = `${baseUrl}?bepaid_sub=success&sub_id=${subscription.id}&order=${order.id}`;

    // PATCH-M: Build descriptive title and description for bePaid checkout
    const productName = product.name || 'Подписка';
    const tariffName = tariff.name || tariff.code || '';
    const intervalLabel = intervalDays === 30 ? 'месяц' : `${intervalDays} дней`;
    
    // Compose display title: "ProductName — TariffName" or just "ProductName"
    const planTitle = tariffName ? `${productName} — ${tariffName}` : productName;
    const planDescription = `Подписка. Автосписание каждые ${intervalLabel}. Можно отменить в любой момент.`;
    
    // Determine billing mode for meta storage
    const billingMode = intervalDays === 30 ? 'monthly' : 'days_30';

    // bePaid Subscriptions API docs: https://docs.bepaid.by/ru/payment_management/subscriptions/subscriptions/
    // Key points from docs:
    // 1. plan.shop_id must be a number
    // 2. plan.plan.amount is in MINOR currency units (e.g., 2000 = 20.00 BYN)
    // 3. settings.language for localization
    // 4. customer.ip is REQUIRED
    const bepaidPayload = {
      notification_url: notificationUrl,
      return_url: successReturnUrl,
      tracking_id: trackingId,
      customer: {
        email: customerEmail,
        first_name: customerFirstName || undefined,
        last_name: customerLastName || undefined,
        ip: '127.0.0.1',  // Required by bePaid - will be replaced by actual checkout
      },
      plan: {
        shop_id: Number(bepaidCreds.shop_id),
        currency,
        title: planTitle,  // PATCH-M: Descriptive title
        description: planDescription,  // PATCH-M: Clear description
        plan: {
          amount: amountCents,
          interval: intervalDays,
          interval_unit: 'day',
        },
      },
      settings: {
        language: 'ru',
      },
    };

    // PATCH-2: Log without PII
    console.log('[bepaid-sub-checkout] Creating bePaid subscription:', {
      subscription_v2_id: subscription.id,
      order_id: order.id,
      amount_cents: amountCents,
      interval_days: intervalDays,
    });

    // PATCH-P0.9.1: Strict auth + attempt marker
    await supabase.from('audit_logs').insert({
      actor_type: 'system',
      actor_user_id: null,
      actor_label: 'bepaid-create-subscription-checkout',
      action: 'bepaid.request.attempt',
      meta: {
        fn: 'bepaid-create-subscription-checkout',
        endpoint: '/subscriptions',
        shop_id_last4: bepaidCreds.shop_id.slice(-4),
        test_mode: bepaidCreds.test_mode,
        provider: 'bepaid'
      }
    });

    const bepaidAuth = createBepaidAuthHeader(bepaidCreds);
    checkoutStage = 'provider_request';
    const bepaidResponse = await requestCheckoutProvider(supabase,checkoutClaim.attemptId,()=>fetch('https://api.bepaid.by/subscriptions', {
      method: 'POST',
      headers: {
        'Authorization': bepaidAuth,
        'RequestID': checkoutClaim.attemptId,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(bepaidPayload),
    }));

    const bepaidResult = await requestCheckoutProvider(supabase,checkoutClaim.attemptId,()=>bepaidResponse.json());
    
    // PATCH-2: Log without PII - safe subset only
    console.log('[bepaid-sub-checkout] bePaid response:', {
      http_status: bepaidResponse.status,
      subscription_id: bepaidResult?.subscription?.id || bepaidResult?.id || null,
      has_redirect: !!(bepaidResult?.subscription?.checkout_url || bepaidResult?.subscription?.redirect_url),
    });

    if (!bepaidResponse.ok || bepaidResult.errors) {
      // PATCH-2: Log error details for debugging (no PII - just error message)
      console.error('[bepaid-sub-checkout] bePaid error:', {
        status: bepaidResponse.status,
        message: bepaidResult.message || 'unknown',
        errors: bepaidResult.errors || {},
      });
      // Update order status to failed
      await supabase.from('orders_v2').update({ status: 'failed' }).eq('id', order.id);
      // subscription_status enum uses 'canceled' (one L)
      await supabase.from('subscriptions_v2').update({ status: 'canceled' }).eq('id', subscription.id);
      
      await finishCheckoutAttempt(supabase, checkoutClaim.attemptId, (bepaidResponse.status >= 500 || [408,409,429].includes(bepaidResponse.status)) ? 'unknown' : 'failed', {success:false,error:'bepaid_subscription_create_failed'});
      return new Response(JSON.stringify({ 
        error: 'Failed to create bePaid subscription',
        details: bepaidResult.message || bepaidResult.errors?.base?.[0] || 'Unknown error',
      }), {
        status: bepaidResponse.status || 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const bepaidSubscription = bepaidResult.subscription || bepaidResult;
    const bepaidSubId = bepaidSubscription.id;
    const redirectUrl = bepaidSubscription.checkout_url || bepaidSubscription.redirect_url;

    if (!bepaidSubId || !redirectUrl) {
      await finishCheckoutAttempt(supabase, checkoutClaim.attemptId, 'unknown', {success:false,error:'bepaid_subscription_response_incomplete'});
      console.error('[bepaid-sub-checkout] No subscription ID in response');
      return new Response(JSON.stringify({ error: 'No subscription ID returned from bePaid' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Create provider_subscriptions record
    // PATCH-2: Store safe subset only, no PII
    // PATCH-M: Store display_title, display_description for admin visibility
    // PATCH-PRE-CREATE-LINKAGE (2026-06-29): always persist order_id + meta.tracking_id
    // on provider_subscriptions so grant-access-for-order (Provider-Linked Extend Priority)
    // can find this pre-created subv2 by either column. Previously order_id and
    // meta.tracking_id were NULL → GAFO's resolveProviderLinkedSubscription returned
    // no_provider_linked → parallel duplicate subv2 was created (iris.fess2020
    // 2026-05-27 fixture, sbs_74ab05548e94d57f).
    const { error: provSubError } = await supabase
      .from('provider_subscriptions')
      .upsert({
        provider: 'bepaid',
        provider_subscription_id: bepaidSubId,
        user_id: userId,
        subscription_v2_id: subscription.id,
        profile_id: profileId,
        order_id: order.id,
        state: 'pending',
        amount_cents: amountCents,
        currency,
        interval_days: intervalDays,
        raw_data: {
          subscription_id: bepaidSubId,
          state: bepaidSubscription.state,
          created_at: bepaidSubscription.created_at,
          checkout_url_present: !!redirectUrl,
        },
        meta: {
          checkout_attempt_id:checkoutClaim.attemptId,checkout_url:redirectUrl,checkout_created_at:new Date().toISOString(),
          tracking_id: trackingId,
          display_title: planTitle,
          display_description: planDescription,
          product_name: product.name,
          tariff_name: tariff.name || tariff.code,
          billing_mode: billingMode,
          interval_days: intervalDays,
          patch: 'patch-pre-create-linkage-2026-06-29',
        },
      }, { 
        onConflict: 'provider,provider_subscription_id',
        ignoreDuplicates: false 
      });

    if (provSubError) {
      console.error('[bepaid-sub-checkout] Failed to save provider_subscriptions:', provSubError);
    }

    // Update subscription meta with bePaid subscription ID
    // PATCH-M: Store display metadata for admin visibility
    await supabase
      .from('subscriptions_v2')
      .update({
        meta: {
          pending_provider_managed: true,
          checkout_order_id: order.id,
          tracking_id: trackingId, // PATCH-PRE-CREATE-LINKAGE
          offer_id: effectiveOfferId,
          bepaid_subscription_id: bepaidSubId,
          bepaid_subscription_created_at: new Date().toISOString(),
          display_title: planTitle,
          display_description: planDescription,
          product_name: product.name,
          tariff_name: tariff.name || tariff.code,
          billing_mode: billingMode,
          interval_days: intervalDays,
        },
      })
      .eq('id', subscription.id);

    // Audit log
    await supabase.from('audit_logs').insert({
      actor_type: 'system',
      actor_user_id: null,
      actor_label: 'bepaid-create-subscription-checkout',
      action: 'bepaid.subscription_checkout.create',
      target_user_id: userId,
      meta: {
        subscription_v2_id: subscription.id,
        order_id: order.id,
        bepaid_subscription_id: bepaidSubId,
        amount_cents: amountCents,
        currency,
        interval_days: intervalDays,
      },
    });

    console.log(`[bepaid-sub-checkout] Created subscription checkout for user ${userId}`);

    const readyResult = {
      success: true,
      bepaid_subscription_id: bepaidSubId,
      redirect_url: redirectUrl,
      order_id: order.id,
      subscription_id: subscription.id,
      amount: amountCents / 100,
      currency,
      interval_days: intervalDays,

    };
    if (provSubError) throw new Error('provider_subscription_persist_failed');
    checkoutStage = 'attempt_finalize';
    await finishCheckoutAttempt(supabase, checkoutClaim.attemptId, 'ready', readyResult);
    return new Response(JSON.stringify(readyResult), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (e: any) {
    console.error('[bepaid-sub-checkout] unexpected_error', {
      incident_id: incidentId,
      stage: checkoutStage,
      error_name: e instanceof Error ? e.name : 'UnknownError',
      error_message: e instanceof Error ? e.message : String(e),
    });
    return new Response(JSON.stringify({
      success: false,
      error: 'Не удалось открыть страницу оплаты. Попробуйте ещё раз через несколько секунд.',
      code: 'SUBSCRIPTION_CHECKOUT_INTERNAL_ERROR',
      incident_id: incidentId,
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
})(req);
});
