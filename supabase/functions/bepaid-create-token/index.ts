import {isPaidFulfillmentHold,paidFulfillmentHoldReason,paidFulfillmentHoldAck} from '../_shared/paid-fulfillment-hold.ts';
import { assertZg27Checkout, Zg27CheckoutError, requireZg27Recipient } from '../_shared/zg27-checkout-guard.ts';
import { requireZg27InstallmentExecution } from '../_shared/zg27-installments.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { getBepaidCredsStrict, createBepaidAuthHeader, isBepaidCredsError } from '../_shared/bepaid-credentials.ts';
import { createPaymentCheckout } from '../_shared/create-payment-checkout.ts';
import { referralDiscountMeta, resolveReferralCheckoutDiscount } from '../_shared/referral-checkout-discount.ts';
import { resolveOrderRouting, buildNegativeSnapshot, auditNegativeSnapshot } from '../_shared/crm-routing.ts';
import { ComposableCheckoutError, resolveComposableCheckout } from '../_shared/resolve-composable-checkout.ts';
import { materializeComposableOrderGroup } from '../_shared/materialize-composable-order-group.ts';
import { resolvePublicReturnOrigin } from '../_shared/access-alias-origin.ts';

import { checkoutDiagnosticContext, composableDiagnosticCodes, logCheckoutFailure, type CheckoutDiagnosticStage } from './diagnostics.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface CreateTokenRequest {
  productId: string;
  customerEmail: string;
  customerPhone?: string;
  customerFirstName?: string;
  customerLastName?: string;
  existingUserId?: string | null;
  description?: string;
  tariffCode?: string; // For tariff identification: 'chat', 'full', 'business'
  skipRedirect?: boolean; // For admin test payments - just create order, don't create bePaid subscription
  isTrial?: boolean; // Trial payment flag
  trialDays?: number; // Trial duration in days
  offerId?: string; // Offer ID for virtual card blocking check
  addonOfferIds?: string[];
  isOneTime?: boolean; // One-time payment (no subscription/recurring), e.g., consultations
  // PATCH-2: MIT flow control - if true, use checkout payment API (NOT subscriptions API)
  // This saves the card token for future MIT charges without creating a bePaid subscription
  useMitTokenization?: boolean;
  customerCreditRequestedMinor?: number;
  customerCreditCheckoutKey?: string;
  partnerBonusRequestedMinor?: number;
  partnerBonusCheckoutKey?: string;
}

interface ProductInfo {
  id: string;
  name: string;
  price: number;
  currency: string;
  isV2: boolean;
}

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function paymentFallbackResponse(error: string, details?: Record<string, unknown>, errorCode?: string, message?: string) {
  return jsonResponse({
    success: false,
    error,
    fallback: true,
    ...(errorCode ? { error_code: errorCode } : {}),
    ...(message ? { message } : {}),
    ...(details ? { details } : {}),
  });
}

/**
 * `grant-access-for-order` deliberately accepts only an admin or the exact
 * service-role secret.  Calling it through `functions.invoke()` from this
 * function can forward the visitor JWT instead, which is rejected with 401
 * and leaves a paid 0-BYN trial without an entitlement.  Keep this internal
 * call explicit so the canonical fulfiller always receives the service role.
 */
async function grantTrialAccessAsService(
  supabaseUrl: string,
  supabaseServiceKey: string,
  orderId: string,
): Promise<{ data: any; error: { message: string } | null }> {
  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/grant-access-for-order`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${supabaseServiceKey}`,
        apikey: supabaseServiceKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ orderId }),
    });
    const data = await response.json().catch(() => null);
    return {
      data,
      error: response.ok ? null : { message: data?.error || `grant_http_${response.status}` },
    };
  } catch (error) {
    return {
      data: null,
      error: { message: error instanceof Error ? error.message : String(error) },
    };
  }
}

Deno.serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  let diagnosticContext = checkoutDiagnosticContext();
  let diagnosticStage: CheckoutDiagnosticStage = 'request_setup';
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Get user from auth header (if logged in)
    const authHeader = req.headers.get('Authorization');
    let authUserId: string | null = null;
    let authUserEmail: string | null = null;
    
    if (authHeader) {
      const { data: { user } } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
      authUserId = user?.id || null;
      authUserEmail = user?.email?.toLowerCase().trim() || null;
    }

    diagnosticStage = 'request_body';
    const { 
      productId, 
      customerEmail, 
      customerPhone,
      customerFirstName,
      customerLastName,
      existingUserId,
      description,
      tariffCode,
      skipRedirect,
      isTrial,
      trialDays,
      offerId,
      addonOfferIds = [],
      isOneTime,
      useMitTokenization, // PATCH-2: MIT flow - use checkout API instead of subscriptions
      customerCreditRequestedMinor,
      customerCreditCheckoutKey,
      partnerBonusRequestedMinor,
      partnerBonusCheckoutKey,
    }: CreateTokenRequest = await req.json();

    diagnosticContext = checkoutDiagnosticContext({ productId, offerId, tariffCode, isOneTime, isTrial });
    diagnosticStage = 'checkout_validation';

    if (useMitTokenization) {
      return jsonResponse({
        success: false,
        error: 'saved_cards_disabled',
        message: 'Сохранение карты отключено. Используйте защищённую страницу оплаты.',
      }, 410);
    }

    if (!productId || !customerEmail) {
      return new Response(
        JSON.stringify({ success: false, error: 'Product ID and email are required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // `skipRedirect` is an internal test path. It creates order records while
    // deliberately bypassing the provider checkout, so it must never be
    // callable by a public/anonymous checkout request.
    if (skipRedirect) {
      if (!authUserId) {
        return jsonResponse({ error: 'Unauthorized', code: 'test_payment_requires_super_admin' }, 401);
      }

      const { data: isSuperAdmin, error: roleError } = await supabase.rpc('has_role_v2', {
        _user_id: authUserId,
        _role_code: 'super_admin',
      });
      if (roleError || !isSuperAdmin) {
        return jsonResponse({ error: 'Forbidden', code: 'test_payment_requires_super_admin' }, 403);
      }
    }

    const emailLower = customerEmail.toLowerCase().trim();
    if (!authUserId || !authUserEmail) {
      return jsonResponse({
        success: false,
        error: 'email_verification_required',
        message: 'Подтвердите email кодом или войдите в аккаунт, чтобы продолжить.',
      }, 401);
    }
    if (emailLower !== authUserEmail) {
      return jsonResponse({
        success: false,
        error: 'authenticated_email_mismatch',
        message: 'Email покупки должен совпадать с подтверждённым email аккаунта.',
      }, 403);
    }

    try {
      const offerIdentity = offerId ? await supabase.from('tariff_offers').select('tariff_id').eq('id', offerId).maybeSingle() : { data: null };
      const quote = await assertZg27Checkout({ db: supabase, userId: authUserId, productId,
        tariffId: offerIdentity.data?.tariff_id, offerId, currency: 'BYN' });
      if (quote.applicable) {
        await requireZg27Recipient(req, supabase, existingUserId || authUserId);
        if (isTrial || addonOfferIds.length || Number(customerCreditRequestedMinor ?? 0) || Number(partnerBonusRequestedMinor ?? 0))
          return jsonResponse({ success: false, error: 'zg27_fixed_price_required' }, 403);
        requireZg27InstallmentExecution({ productId, count: quote.amounts.length, mode: 'provider_managed' });
      }
    } catch (error) {
      return jsonResponse({ success: false, error: error instanceof Zg27CheckoutError ? error.code : 'zg27_requires_application_managed_installments' },
        error instanceof Zg27CheckoutError ? error.status : 409);
    }

    diagnosticStage = 'product_lookup';
    // Try to get product from products_v2 first (new system), then fallback to products (legacy)
    let productInfo: ProductInfo | null = null;
    
    // Try products_v2 first
    const { data: productV2 } = await supabase
      .from('products_v2')
      .select('id, name, currency')
      .eq('id', productId)
      .eq('is_active', true)
      .maybeSingle();
    
    if (productV2) {
      console.log('Found product in products_v2:', productV2.name);
      
      // For v2 products, get price from tariff_offers
      let priceFromOffer = 0;
      
      // PRIORITY 1: If offerId is provided, use that specific offer
      if (offerId) {
        const { data: specificOffer } = await supabase
          .from('tariff_offers')
          .select('amount, trial_days, auto_charge_amount, requires_card_tokenization, offer_type, meta')
          .eq('id', offerId)
          .eq('is_active', true)
          .maybeSingle();
        
        if (specificOffer) {
          if (specificOffer.offer_type === 'lead') {
            return new Response(JSON.stringify({ error: 'Lead offers cannot be paid via bePaid' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          if (specificOffer.offer_type === 'invoice') {
            return new Response(JSON.stringify({ error: 'offer_type_invoice_not_chargeable' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          priceFromOffer = specificOffer.amount;
          console.log('Using specific offer by offerId:', offerId, 'price:', priceFromOffer);
        } else {
          console.warn('Offer not found or inactive:', offerId);
        }
      }
      
      // PRIORITY 2: Fallback to tariffCode-based lookup
      if (priceFromOffer === 0 && tariffCode) {
        // Get tariff by code
        const { data: tariff } = await supabase
          .from('tariffs')
          .select('id, original_price')
          .eq('code', tariffCode)
          .eq('product_id', productId)
          .maybeSingle();
        
        if (tariff) {
          if (isTrial) {
            // Get trial offer
            const { data: trialOffer } = await supabase
              .from('tariff_offers')
              .select('amount, trial_days, auto_charge_amount, requires_card_tokenization')
              .eq('tariff_id', tariff.id)
              .eq('offer_type', 'trial')
              .eq('is_active', true)
              .maybeSingle();
            
            if (trialOffer) {
              priceFromOffer = trialOffer.amount;
              console.log('Using trial offer price:', priceFromOffer);
            } else {
              console.warn('No active trial offer found for tariff:', tariffCode);
            }
          } else {
            // Get primary pay_now offer
            const { data: payOffer } = await supabase
              .from('tariff_offers')
              .select('amount')
              .eq('tariff_id', tariff.id)
              .eq('offer_type', 'pay_now')
              .eq('is_active', true)
              .eq('is_primary', true)
              .maybeSingle();
            
            if (payOffer) {
              priceFromOffer = payOffer.amount;
              console.log('Using primary pay offer price:', priceFromOffer);
            } else {
              // Fallback to first active pay offer
              const { data: firstPayOffer } = await supabase
                .from('tariff_offers')
                .select('amount')
                .eq('tariff_id', tariff.id)
                .eq('offer_type', 'pay_now')
                .eq('is_active', true)
                .order('sort_order', { ascending: true })
                .limit(1)
                .maybeSingle();
              
              if (firstPayOffer) {
                priceFromOffer = firstPayOffer.amount;
                console.log('Using first pay offer price:', priceFromOffer);
              } else {
                priceFromOffer = tariff.original_price || 0;
                console.log('Using tariff original_price:', priceFromOffer);
              }
            }
          }
        }
      }
      
      productInfo = {
        id: productV2.id,
        name: productV2.name,
        price: priceFromOffer,
        currency: productV2.currency,
        isV2: true,
      };
    } else {
      console.warn('Product not found in products_v2:', productId);
      // Legacy products table fallback removed — all products must exist in products_v2
    }
    
    if (!productInfo) {
      console.error('Product not found in products_v2:', productId);
      return new Response(
        JSON.stringify({ success: false, error: 'Product not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Public checkout is always bound to the verified JWT identity. Never trust
    // a client-provided user id and never create/confirm an Auth user here.
    const userId = authUserId;
    const newUserCreated = false;
    if (existingUserId && existingUserId !== authUserId) {
      console.warn('[bepaid-create-token] ignored mismatched existingUserId', {
        authenticated_user_id: authUserId,
      });
    }

    diagnosticStage = 'tariff_lookup';
    // Resolve tariff_id for per-tariff trial scoping
    let resolvedTariffId: string | null = null;
    if (offerId) {
      const { data: ofRow } = await supabase
        .from('tariff_offers')
        .select('tariff_id')
        .eq('id', offerId)
        .maybeSingle();
      resolvedTariffId = (ofRow as any)?.tariff_id || null;
    }
    if (!resolvedTariffId && tariffCode) {
      const { data: tRow } = await supabase
        .from('tariffs')
        .select('id')
        .eq('code', tariffCode)
        .eq('product_id', productId)
        .maybeSingle();
      resolvedTariffId = (tRow as any)?.id || null;
    }

    // Check for existing trial usage for this product+tariff (prevent repeat trials per tariff)
    if (isTrial && (userId || authUserId)) {
      diagnosticStage = 'trial_eligibility';
      const checkUserId = userId || authUserId;
      let trialQuery = supabase
        .from('subscriptions_v2')
        .select('id')
        .eq('user_id', checkUserId)
        .eq('product_id', productId)
        .eq('is_trial', true)
        .limit(1);
      if (resolvedTariffId) trialQuery = trialQuery.eq('tariff_id', resolvedTariffId);
      const { data: existingTrial } = await trialQuery.maybeSingle();

      if (existingTrial) {
        console.log('User already used trial for this product+tariff:', productId, resolvedTariffId);
        // Business rule violation (not a server error): return 200 so clients don't treat it as transport failure
        return new Response(JSON.stringify({
          success: false,
          error: 'Пробный период для этого тарифа уже использован',
          alreadyUsedTrial: true,
        }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    if (customerPhone || customerFirstName) {
      diagnosticStage = 'profile_update';
      const fullName = customerFirstName && customerLastName
        ? `${customerFirstName} ${customerLastName}`.trim()
        : customerFirstName || null;
      await supabase
        .from('profiles')
        .update({
          ...(customerPhone && { phone: customerPhone }),
          ...(fullName && { full_name: fullName }),
        })
        .eq('user_id', userId);
    }

    // ────────────────────────────────────────────────────────────────────────
    // PATCH-DEMO-TRIAL-NO-CARD-ACTIVATION
    // Pre-bePaid early branch: free (amount=0) trial offers that explicitly do
    // NOT require card tokenization must skip the entire bePaid path
    // (no creds load, no subscription API, no MIT) and instead instantly
    // create a paid orders_v2 + call grant-access-for-order.
    // Eligibility (strict, all required):
    //   1. isTrial === true
    //   2. resolved trial offer row exists
    //   3. amount === 0
    //   4. requires_card_tokenization === false
    // ────────────────────────────────────────────────────────────────────────
    if (isTrial && productInfo.isV2) {
      diagnosticStage = 'trial_access';
      let trialOfferRow: {
        id: string;
        amount: number;
        trial_days: number | null;
        auto_charge_amount: number | null;
        requires_card_tokenization: boolean | null;
        tariff_id: string;
      } | null = null;

      if (offerId) {
        const { data } = await supabase
          .from('tariff_offers')
          .select('id, amount, trial_days, auto_charge_amount, requires_card_tokenization, tariff_id')
          .eq('id', offerId)
          .eq('is_active', true)
          .maybeSingle();
        trialOfferRow = (data as any) ?? null;
      }
      if (!trialOfferRow && tariffCode) {
        const { data: tariffRow } = await supabase
          .from('tariffs')
          .select('id')
          .eq('code', tariffCode)
          .eq('product_id', productId)
          .maybeSingle();
        if (tariffRow?.id) {
          const { data } = await supabase
            .from('tariff_offers')
            .select('id, amount, trial_days, auto_charge_amount, requires_card_tokenization, tariff_id')
            .eq('tariff_id', tariffRow.id)
            .eq('offer_type', 'trial')
            .eq('is_active', true)
            .maybeSingle();
          trialOfferRow = (data as any) ?? null;
        }
      }

      const noCardEligible =
        !!trialOfferRow &&
        Number(trialOfferRow.amount) === 0 &&
        trialOfferRow.requires_card_tokenization === false;

      if (noCardEligible && trialOfferRow) {
        console.log('[bepaid-create-token] DEMO-TRIAL-NO-CARD: eligible', {
          offer_id: trialOfferRow.id,
          tariff_id: trialOfferRow.tariff_id,
          trial_days: trialOfferRow.trial_days,
          user_id: userId,
        });

        // Repeat-guard: prior trial order for the same product+tariff by the
        // same authenticated identity.  Email is deliberately only a fallback
        // for legacy calls without userId: an archived/deleted contact can be
        // recreated with the same email but a different auth user, and granting
        // the old order in that case can never give access to the new account.
        // (subscriptions_v2-based guard above does NOT fire for no-card trials,
        // since the no-card path never creates a subscriptions_v2 row.)
        {
          let priorQuery = supabase
            .from('orders_v2')
            .select('id, created_at, user_id, customer_email')
            .eq('product_id', productId)
            .eq('is_trial', true)
            .eq('status', 'paid')
            .limit(1);
          if (trialOfferRow.tariff_id) {
            priorQuery = priorQuery.eq('tariff_id', trialOfferRow.tariff_id);
          }
          if (userId) {
            priorQuery = priorQuery.eq('user_id', userId);
          } else {
            priorQuery = priorQuery.eq('customer_email', emailLower);
          }
          const { data: priorTrial } = await priorQuery.maybeSingle();
          if (priorTrial?.id) {
            // A historical no-card trial can have a paid order but no entitlement
            // if the first fulfillment call failed after the order was written.
            // Repair that exact order idempotently before telling the client that
            // the trial was already used.  This avoids a permanent "paid, but no
            // access" state and never creates a second trial order.
            const repairGrant = await grantTrialAccessAsService(
              supabaseUrl,
              supabaseServiceKey,
              priorTrial.id,
            );
        if(!repairGrant.error&&isPaidFulfillmentHold(repairGrant.data))return new Response(JSON.stringify(paidFulfillmentHoldAck(paidFulfillmentHoldReason(repairGrant.data))),{status:200,headers:{...corsHeaders,'Content-Type':'application/json'}});
            const repairSucceeded = !repairGrant.error && repairGrant.data?.success === true;

            if (repairSucceeded) {
              const origin = req.headers.get('origin') || 'https://lovable.app';
              await supabase.from('audit_logs').insert({
                actor_type: 'system',
                actor_user_id: null,
                actor_label: 'bepaid-create-token',
                action: 'trial.no_card.repaired_existing_access',
                target_user_id: userId,
                meta: {
                  order_id: priorTrial.id,
                  product_id: productId,
                  tariff_id: trialOfferRow.tariff_id,
                  offer_id: trialOfferRow.id,
                },
              });
              return new Response(JSON.stringify({
                success: true,
                orderId: priorTrial.id,
                redirectUrl: `${origin}/purchases?payment=success&order=${priorTrial.id}&trial=activated`,
                isTrialNoCard: true,
                repairedExistingTrial: true,
              }), {
                status: 200,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }

            console.error('[bepaid-create-token] DEMO-TRIAL-NO-CARD: prior trial repair failed', {
              product_id: productId,
              tariff_id: trialOfferRow.tariff_id,
              prior_order_id: priorTrial.id,
            });
            await supabase.from('audit_logs').insert({
              actor_type: 'system',
              actor_user_id: null,
              actor_label: 'bepaid-create-token',
              action: 'trial.no_card.repair_failed',
              target_user_id: userId,
              meta: {
                product_id: productId,
                tariff_id: trialOfferRow.tariff_id,
                offer_id: trialOfferRow.id,
                prior_order_id: priorTrial.id,
                customer_email: emailLower,
                repair_error: String(repairGrant.error?.message || repairGrant.error || repairGrant.data?.error || 'grant_returned_unsuccessful'),
              },
            });
            return new Response(JSON.stringify({
              success: false,
              error: 'Не удалось восстановить ранее активированный демо-доступ. Обратитесь в поддержку: доступ будет проверен без повторной оплаты.',
              repairFailedTrial: true,
            }), {
              status: 200,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
        }


        const trialDaysEff = trialOfferRow.trial_days || trialDays || 1;
        const trialEndAt = new Date(Date.now() + trialDaysEff * 24 * 60 * 60 * 1000).toISOString();
        const origin = req.headers.get('origin') || 'https://lovable.app';
        const orderNumber = `ORD-TRIAL-${Date.now().toString(36).toUpperCase()}`;

        // CRM routing snapshot (Layer A invariant — always materialize)
        const ncRouting = await resolveOrderRouting(supabase, {
          offer_id: trialOfferRow.id,
          tariff_id: trialOfferRow.tariff_id,
          product_id: productId,
        });
        const ncSnapshot = ncRouting.ok && ncRouting.snapshot
          ? ncRouting.snapshot
          : buildNegativeSnapshot({
              reason: ncRouting.reason || 'unknown',
              offer_id: trialOfferRow.id,
              tariff_id: trialOfferRow.tariff_id,
              product_id: productId,
              resolved_via: ncRouting.resolved_via ?? 'none',
              candidates_count: ncRouting.candidates_count ?? 0,
              primary_reason: ncRouting.primary_reason ?? null,
            });

        const ncMeta: Record<string, unknown> = {
          source: 'trial_no_card',
          flow: 'demo_trial_no_card_activation',
          tariff_code: tariffCode || null,
          offer_id: trialOfferRow.id,
          customer_first_name: customerFirstName || null,
          customer_last_name: customerLastName || null,
          customer_phone: customerPhone || null,
          new_user_created: newUserCreated,
          requires_card_tokenization: false,
          auto_charge_after_trial: false,
          crm_routing_snapshot: ncSnapshot,
        };

        const { data: ncOrder, error: ncOrderErr } = await supabase
          .from('orders_v2')
          .insert({
            order_number: orderNumber,
            user_id: userId,
            product_id: productId,
            tariff_id: trialOfferRow.tariff_id,
            base_price: 0,
            final_price: 0,
            paid_amount: 0,
            currency: productInfo.currency,
            is_trial: true,
            trial_end_at: trialEndAt,
            status: 'paid',
            offer_id: trialOfferRow.id,
            customer_email: emailLower,
            deal_date: new Date().toISOString(),
            meta: { ...ncMeta, paid_at: new Date().toISOString() },
            pipeline_id: ncRouting.ok && ncRouting.snapshot ? ncRouting.snapshot.pipeline_id : null,
            pipeline_stage_id: ncRouting.ok && ncRouting.snapshot ? ncRouting.snapshot.stage_on_success : null,
          })
          .select('id')
          .single();

        if (ncOrderErr || !ncOrder?.id) {
          console.error('[bepaid-create-token] DEMO-TRIAL-NO-CARD: orders_v2 insert failed', ncOrderErr);
          return paymentFallbackResponse('Не удалось активировать демо-доступ. Попробуйте ещё раз.', {
            flow: 'demo_trial_no_card_activation',
            stage: 'orders_v2_insert',
          });
        }

        // Audit negative snapshot if applicable
        if (!ncRouting.ok) {
          await auditNegativeSnapshot(supabase, {
            order_id: ncOrder.id,
            offer_id: trialOfferRow.id,
            tariff_id: trialOfferRow.tariff_id,
            product_id: productId,
            reason: ncRouting.reason || 'unknown',
            resolved_via: ncRouting.resolved_via ?? 'none',
            candidates_count: ncRouting.candidates_count ?? 0,
            primary_reason: ncRouting.primary_reason ?? null,
          });
        }

        await supabase.from('audit_logs').insert({
          actor_type: 'system',
          actor_user_id: null,
          actor_label: 'bepaid-create-token',
          action: 'trial.no_card.activate',
          target_user_id: userId,
          meta: {
            order_id: ncOrder.id,
            product_id: productId,
            tariff_code: tariffCode || null,
            offer_id: trialOfferRow.id,
            trial_days: trialDaysEff,
            new_user_created: newUserCreated,
          },
        });

        // A paid demo order is valid only after the entitlement exists. Do not
        // redirect the visitor to a successful purchase page when fulfillment
        // failed; the retry path above repairs this same order idempotently.
        const grantRes = await grantTrialAccessAsService(
          supabaseUrl,
          supabaseServiceKey,
          ncOrder.id,
        );
        if(!grantRes.error&&isPaidFulfillmentHold(grantRes.data))return new Response(JSON.stringify(paidFulfillmentHoldAck(paidFulfillmentHoldReason(grantRes.data))),{status:200,headers:{...corsHeaders,'Content-Type':'application/json'}});
        const grantSucceeded = !grantRes.error && grantRes.data?.success === true;
        if (!grantSucceeded) {
          console.error('[bepaid-create-token] DEMO-TRIAL-NO-CARD: grant-access failed', grantRes.error);
          await supabase.from('audit_logs').insert({
            actor_type: 'system',
            actor_user_id: null,
            actor_label: 'bepaid-create-token',
            action: 'trial.no_card.grant_failed',
            target_user_id: userId,
            meta: {
              order_id: ncOrder.id,
              error: String(grantRes.error?.message || grantRes.error || grantRes.data?.error || 'grant_returned_unsuccessful'),
            },
          });
          return paymentFallbackResponse('Не удалось выдать доступ к базе вопросов. Попробуйте ещё раз.', {
            flow: 'demo_trial_no_card_activation',
            stage: 'grant_access_for_order',
            order_id: ncOrder.id,
          });
        }

        const redirectUrl = `${origin}/purchases?payment=success&order=${ncOrder.id}&trial=activated`;

        return new Response(
          JSON.stringify({
            success: true,
            orderId: ncOrder.id,
            redirectUrl,
            isTrialNoCard: true,
            newUserCreated,
          }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // Provider-aware one-time payment (e.g. consultations). This branch runs before any bePaid
    // credentials/order/bootstrap work, so Stripe-only offers never try bePaid and never fallback to bePaid.
    if (isOneTime) {
      diagnosticStage = 'one_time_tariff';
      console.log('[bepaid-create-token] One-time payment: early provider-aware createPaymentCheckout');

      let tariffIdForCheckout: string | null = null;
      if (tariffCode) {
        const { data: tariffRow } = await supabase
          .from('tariffs')
          .select('id')
          .eq('product_id', productId)
          .eq('code', tariffCode)
          .maybeSingle();
        tariffIdForCheckout = tariffRow?.id ?? null;
      }
      if (!tariffIdForCheckout && offerId) {
        const { data: offerRow } = await supabase
          .from('tariff_offers')
          .select('tariff_id')
          .eq('id', offerId)
          .maybeSingle();
        tariffIdForCheckout = offerRow?.tariff_id ?? null;
      }

      if (!tariffIdForCheckout) {
        logCheckoutFailure(diagnosticContext, diagnosticStage, 'tariff_resolution_failed', null);
        return paymentFallbackResponse('Не удалось определить тариф для оплаты. Попробуйте ещё раз.', {
          flow: 'one_time_checkout_early',
          productId,
          tariffCode: tariffCode || null,
          offerId: offerId || null,
        }, 'tariff_resolution_failed');
      }

      let effectiveProvider: 'bepaid' | 'stripe' = 'bepaid';
      let effectiveAccountCode: string | null = null;
      let allowedPaymentProviders: ('bepaid' | 'stripe')[] = [];
      if (offerId) {
        const { data: offerProviderRow } = await supabase
          .from('tariff_offers')
          .select('meta')
          .eq('id', offerId)
          .maybeSingle();
        const acquiring = ((offerProviderRow?.meta as Record<string, any> | null)?.acquiring ?? {}) as Record<string, any>;
        allowedPaymentProviders = Array.isArray(acquiring.allowed_payment_providers)
          ? acquiring.allowed_payment_providers.filter((p: any) => p === 'bepaid' || p === 'stripe')
          : [];
        const defaultProvider = acquiring.default_provider === 'stripe' || acquiring.default_provider === 'bepaid'
          ? acquiring.default_provider
          : null;
        if (allowedPaymentProviders.length === 1) {
          effectiveProvider = allowedPaymentProviders[0];
        } else if (defaultProvider && allowedPaymentProviders.includes(defaultProvider)) {
          effectiveProvider = defaultProvider;
        }
        effectiveAccountCode = effectiveProvider === 'stripe'
          ? (typeof acquiring?.stripe?.account_code === 'string' ? acquiring.stripe.account_code : null)
          : null;
      }

      const origin = resolvePublicReturnOrigin(req.headers.get('origin'));
      diagnosticStage = 'composable_quote';
      let composableQuote: Awaited<ReturnType<typeof resolveComposableCheckout>> | null = null;
      try {
        composableQuote = offerId
          ? await resolveComposableCheckout(supabase, { parentOfferId: offerId, addonOfferIds })
          : null;
      } catch (error) {
        const typed = error instanceof ComposableCheckoutError && composableDiagnosticCodes.has(error.code);
        const code = typed ? error.code : 'composable_checkout_failed';
        logCheckoutFailure(diagnosticContext, diagnosticStage, code, error);
        // Preserve the legacy HTTP-200 fallback; typed status is additive metadata only.
        return paymentFallbackResponse('Payment service error', {
          provider: 'bepaid', flow: 'unexpected_error',
          ...(typed && [400, 404, 409, 500].includes(error.status) ? { error_status: error.status } : {}),
        }, code, 'Не удалось проверить состав покупки. Сообщите поддержке код ошибки.');
      }
      diagnosticStage = 'create_checkout';
      let checkoutResult: Awaited<ReturnType<typeof createPaymentCheckout>>;
      try {
        checkoutResult = await createPaymentCheckout({
          supabase,
          user_id: userId as string,
          product_id: productId,
          tariff_id: tariffIdForCheckout,
          amount: Math.round((composableQuote?.total ?? productInfo.price) * 100),
          payment_type: 'one_time',
          description: composableQuote
            ? composableQuote.items.map((item) => item.product_name).join('; ')
            : (description || productInfo.name),
          offer_id: offerId,
          origin,
          actor_type: 'system',
          provider: effectiveProvider,
          account_code: effectiveAccountCode,
          currency: productInfo.currency || (effectiveProvider === 'stripe' ? 'BYN' : undefined),
          customer_credit_requested_minor: Math.max(0, Math.round(Number(customerCreditRequestedMinor ?? 0))),
          customer_credit_checkout_key:
            typeof customerCreditCheckoutKey === 'string' && customerCreditCheckoutKey.length <= 200
              ? customerCreditCheckoutKey
              : undefined,
          partner_bonus_requested_minor: isOneTime
            ? Math.max(0, Math.round(Number(partnerBonusRequestedMinor ?? 0)))
            : 0,
          partner_bonus_checkout_key:
            typeof partnerBonusCheckoutKey === 'string' && partnerBonusCheckoutKey.length <= 200
              ? partnerBonusCheckoutKey
              : undefined,
          meta_extra: {
            composable_checkout: composableQuote,
            provider_choice_resolution: {
              mode: 'fixed',
              chosen: effectiveProvider,
              allowed_payment_providers: allowedPaymentProviders.length > 0 ? allowedPaymentProviders : null,
              source: 'tariff_offer_meta_acquiring',
            },
          },
        });
      } catch (error) {
        // The helper may throw AFTER provider/order persistence: never retry or switch provider here.
        logCheckoutFailure(diagnosticContext, diagnosticStage, 'payment_checkout_failed', error);
        return paymentFallbackResponse('Payment service error', {
          provider: 'bepaid', flow: 'unexpected_error',
        }, 'payment_checkout_failed', 'Не удалось завершить подготовку оплаты. Сообщите поддержке код ошибки.');
      }

      if (!checkoutResult.success) {
        logCheckoutFailure(diagnosticContext, diagnosticStage, 'payment_checkout_rejected', { message: checkoutResult.error });
        return paymentFallbackResponse(checkoutResult.error, {
          flow: 'one_time_checkout_early',
          productId,
          offerId: offerId || null,
          provider: effectiveProvider,
        }, 'payment_checkout_rejected');
      }
      if (composableQuote && checkoutResult.order_id) {
        diagnosticStage = 'materialize_order';
        try {
          await materializeComposableOrderGroup(supabase, {
            primaryOrderId: checkoutResult.order_id,
            quote: composableQuote,
            source: 'public_card_checkout',
            idempotencyKey: `card:${checkoutResult.order_id}`,
          });
        } catch (error) {
          logCheckoutFailure(diagnosticContext, diagnosticStage, 'composable_materialization_failed', error);
          return paymentFallbackResponse('Не удалось сохранить состав покупки. Платёж не начат.', {
            flow: 'one_time_checkout_early',
            orderId: checkoutResult.order_id,
          }, 'composable_materialization_failed');
        }
      }

      return new Response(
        JSON.stringify({
          success: true,
          redirectUrl: checkoutResult.redirect_url,
          orderId: checkoutResult.order_id,
          provider: checkoutResult.provider || effectiveProvider,
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // PATCH-D: Get bePaid credentials STRICTLY from integration_instances (NO env fallback).
    // Loaded only for non-Stripe/non-one-time legacy bePaid flows.
    diagnosticStage = 'credentials';
    const credsResult = await getBepaidCredsStrict(supabase);
    if (isBepaidCredsError(credsResult)) {
      console.error('[create-token] bePaid credentials error:', credsResult.error);
      return new Response(
        JSON.stringify({ success: false, error: credsResult.error }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    const bepaidCreds = credsResult;
    console.log('[create-token] Using bePaid credentials from:', bepaidCreds.creds_source);

    // Get payment settings - use integration_instances values if available, fallback to payment_settings
    diagnosticStage = 'payment_settings';
    const { data: settings } = await supabase
      .from('payment_settings')
      .select('key, value');

    const settingsMap: Record<string, string> = settings?.reduce((acc: Record<string, string>, s: { key: string; value: string }) => ({ ...acc, [s.key]: s.value }), {}) || {};
    // PATCH-P0.9: shopId ONLY from strict creds (NO undeclared vars, NO env fallback)
    const shopId = bepaidCreds.shop_id;
    // Always redirect to /purchases after payment so user sees their order in "Мои покупки"
    const successUrl = settingsMap['bepaid_success_url'] || '/purchases?payment=processing';
    const failUrl = settingsMap['bepaid_fail_url'] || '/purchases?payment=failed';
    
    // The canonical host remains the default. The only accepted override is
    // an exact HTTPS `a.*.gorbova.by` access alias; previews and arbitrary
    // request origins are rejected by the shared resolver.
    const origin = resolvePublicReturnOrigin(req.headers.get('origin'));

    // Payment amount
    let paymentAmount = productInfo.price;
    let trialConfig: { trial_days: number; auto_charge_amount: number } | null = null;
    
    // For trial payments, get trial configuration
    if (isTrial && tariffCode && productInfo.isV2) {
      const { data: tariff } = await supabase
        .from('tariffs')
        .select('id, original_price')
        .eq('code', tariffCode)
        .eq('product_id', productId)
        .maybeSingle();
      
      if (tariff) {
        const { data: trialOffer } = await supabase
          .from('tariff_offers')
          .select('amount, trial_days, auto_charge_amount, auto_charge_after_trial')
          .eq('tariff_id', tariff.id)
          .eq('offer_type', 'trial')
          .eq('is_active', true)
          .maybeSingle();
        
        if (trialOffer) {
          paymentAmount = trialOffer.amount;
          
          // Get auto-charge amount from primary pay offer if not set
          let autoChargeAmount = trialOffer.auto_charge_amount;
          if (!autoChargeAmount) {
            const { data: primaryPayOffer } = await supabase
              .from('tariff_offers')
              .select('amount')
              .eq('tariff_id', tariff.id)
              .eq('offer_type', 'pay_now')
              .eq('is_active', true)
              .eq('is_primary', true)
              .maybeSingle();
            
            autoChargeAmount = primaryPayOffer?.amount || tariff.original_price || 0;
          }
          
          trialConfig = {
            trial_days: trialOffer.trial_days || trialDays || 5,
            auto_charge_amount: autoChargeAmount,
          };
          console.log('Trial payment configured:', { paymentAmount, trialConfig });
        }
      }
    }
    
    // For legacy products with trial
    if (isTrial && !productInfo.isV2 && tariffCode) {
      const { data: tariff } = await supabase
        .from('tariffs')
        .select('id, original_price')
        .eq('code', tariffCode)
        .maybeSingle();
      
      if (tariff) {
        const { data: trialOffer } = await supabase
          .from('tariff_offers')
          .select('amount, trial_days, auto_charge_amount')
          .eq('tariff_id', tariff.id)
          .eq('offer_type', 'trial')
          .eq('is_active', true)
          .maybeSingle();
        
        if (trialOffer) {
          paymentAmount = trialOffer.amount;
          trialConfig = {
            trial_days: trialOffer.trial_days || trialDays || 5,
            auto_charge_amount: trialOffer.auto_charge_amount || tariff.original_price || productInfo.price,
          };
          console.log('Legacy trial payment configured:', trialConfig);
        }
      }
    }

    let legacyReferralMeta: Record<string, unknown> = {};
    if (productInfo.isV2 && userId) {
      const quote = await resolveReferralCheckoutDiscount({
        supabase, userId, productId, amountMinor: Math.round(paymentAmount * 100),
        allowImmediateDiscount: Boolean(isOneTime),
      });
      paymentAmount = quote.finalAmountMinor / 100;
      legacyReferralMeta = referralDiscountMeta(quote);
      if (trialConfig?.auto_charge_amount) {
        const recurringQuote = await resolveReferralCheckoutDiscount({
          supabase, userId, productId, amountMinor: Math.round(trialConfig.auto_charge_amount * 100),
          allowImmediateDiscount: false,
        });
        trialConfig.auto_charge_amount = recurringQuote.finalAmountMinor / 100;
      }
    }
    console.log('Final payment amount:', paymentAmount, 'BYN');

    diagnosticStage = 'create_order';
    // Create order in database (using legacy orders table for compatibility)
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .insert({
        user_id: userId,
        product_id: productInfo.isV2 ? null : productId, // Only set for legacy products
        amount: paymentAmount,
        currency: productInfo.currency,
        status: 'pending',
        customer_email: emailLower,
        customer_ip: req.headers.get('x-forwarded-for') || req.headers.get('cf-connecting-ip') || 'unknown',
        meta: { 
          product_name: productInfo.name,
          product_v2_id: productInfo.isV2 ? productId : null,
          description,
          customer_first_name: customerFirstName,
          customer_last_name: customerLastName,
          customer_phone: customerPhone,
          new_user_created: newUserCreated,
          tariff_code: tariffCode || null,
          is_trial: isTrial || false,
          trial_days: trialConfig?.trial_days || null,
          auto_charge_amount: trialConfig?.auto_charge_amount || null,
          ...legacyReferralMeta,
        }
      })
      .select()
      .single();

    if (orderError) {
      logCheckoutFailure(diagnosticContext, diagnosticStage, 'order_creation_failed', orderError);
      return new Response(
        JSON.stringify({ success: false, error: 'Failed to create order', error_code: 'order_creation_failed' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    diagnosticStage = 'persist_result';
    console.log('Created order:', order.id, 'for user:', userId, 'amount:', paymentAmount);

    // For admin test payments, skip bePaid integration.
    // IMPORTANT: create an orders_v2 record as well so admin UI (contacts/deals) can see it.
    if (skipRedirect) {
      console.log('Skip redirect requested, returning order without bePaid integration');

      let returnedOrderId = order.id;
      let v2Created = false;

      if (productInfo.isV2) {
        try {
          // Resolve tariff_id if possible
          let tariffId: string | null = null;
          if (tariffCode) {
            const { data: tariffRow } = await supabase
              .from('tariffs')
              .select('id')
              .eq('product_id', productId)
              .eq('code', tariffCode)
              .maybeSingle();
            tariffId = tariffRow?.id ?? null;
          }

          const orderNumber = `ORD-TEST-${Date.now().toString(36).toUpperCase()}`;

          // CRM routing — Layer A (B.0 invariant): always materialize crm_routing_snapshot
          const testRouting = await resolveOrderRouting(supabase, { offer_id: offerId, tariff_id: tariffId, product_id: productId });
          const testCrmSnapshot = testRouting.ok && testRouting.snapshot
            ? testRouting.snapshot
            : buildNegativeSnapshot({
                reason: testRouting.reason || 'unknown',
                offer_id: offerId ?? null,
                tariff_id: tariffId,
                product_id: productId,
                resolved_via: testRouting.resolved_via ?? 'none',
                candidates_count: testRouting.candidates_count ?? 0,
                primary_reason: testRouting.primary_reason ?? null,
              });
          const testMeta: Record<string, unknown> = {
            source: 'admin_test',
            legacy_order_id: order.id,
            tariff_code: tariffCode || null,
            offer_id: offerId || null,
            test_payment: true,
            crm_routing_snapshot: testCrmSnapshot,
          };

          const { data: orderV2, error: orderV2Error } = await supabase
            .from('orders_v2')
            .insert({
              order_number: orderNumber,
              user_id: userId,
              product_id: productId,
              tariff_id: tariffId,
              base_price: paymentAmount,
              final_price: paymentAmount,
              currency: productInfo.currency,
              is_trial: isTrial || false,
              trial_end_at: (isTrial && trialConfig?.trial_days)
                ? new Date(Date.now() + trialConfig.trial_days * 24 * 60 * 60 * 1000).toISOString()
                : null,
              status: 'pending',
              customer_email: emailLower,
              deal_date: new Date().toISOString(),
              meta: testMeta,
              pipeline_id: testRouting.ok && testRouting.snapshot ? testRouting.snapshot.pipeline_id : null,
              pipeline_stage_id: testRouting.ok && testRouting.snapshot ? testRouting.snapshot.stage_on_pending : null,
            })
            .select('id')
            .single();

          if (orderV2Error) {
            console.error('Failed to create orders_v2 for test payment:', orderV2Error);
          } else if (orderV2?.id) {
            returnedOrderId = orderV2.id;
            v2Created = true;
            // B.0: audit negative snapshot post-INSERT
            if (!testRouting.ok) {
              await auditNegativeSnapshot(supabase, {
                order_id: orderV2.id,
                offer_id: offerId ?? null,
                tariff_id: tariffId,
                product_id: productId,
                reason: testRouting.reason || 'unknown',
                resolved_via: testRouting.resolved_via ?? 'none',
                candidates_count: testRouting.candidates_count ?? 0,
                primary_reason: testRouting.primary_reason ?? null,
              });
            }
          }
        } catch (e) {
          console.error('Failed to create orders_v2 for test payment:', e);
        }
      }

      return new Response(
        JSON.stringify({
          success: true,
          orderId: returnedOrderId,
          legacyOrderId: order.id,
          skipped: true,
          isV2: v2Created,
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Get client IP address for bePaid
    const customerIp = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() 
                    || req.headers.get('cf-connecting-ip') 
                    || req.headers.get('x-real-ip')
                    || '127.0.0.1';

    // Get tariff display name for deterministic plan titles
    let tariffDisplayName = 'Standard';
    if (tariffCode) {
      const { data: tariffData } = await supabase
        .from('tariffs')
        .select('name, code')
        .eq('code', tariffCode)
        .eq('product_id', productId)
        .maybeSingle();
      tariffDisplayName = tariffData?.name || tariffCode.toUpperCase() || 'Standard';
    } else if (offerId) {
      // Get tariff name from offer's tariff
      const { data: offerData } = await supabase
        .from('tariff_offers')
        .select('tariff_id, tariffs(name, code)')
        .eq('id', offerId)
        .maybeSingle();
      const tariffFromOffer = (offerData as any)?.tariffs;
      tariffDisplayName = tariffFromOffer?.name || tariffFromOffer?.code?.toUpperCase() || 'Standard';
    }
    console.log('Tariff display name for plan title:', tariffDisplayName);

    // Build subscription plan based on trial or regular payment
    // Plan title includes tariff for deterministic mapping: "Gorbova Club - CHAT (Trial)"
    const planConfig = isTrial && trialConfig ? {
      title: `${productInfo.name} - ${tariffDisplayName} (Trial)`,
      currency: productInfo.currency,
      shop_id: Number(shopId),
      plan: {
        amount: Math.round(trialConfig.auto_charge_amount * 100), // Convert to cents
        interval: 30,
        interval_unit: 'day',
      },
      trial: {
        amount: Math.round(paymentAmount * 100), // Convert to cents
        interval: trialConfig.trial_days,
        interval_unit: 'day',
      },
    } : {
      title: `${productInfo.name} - ${tariffDisplayName}`,
      currency: productInfo.currency,
      shop_id: Number(shopId),
      plan: {
        amount: Math.round(paymentAmount * 100), // Convert to cents
        interval: 30,
        interval_unit: 'day',
      },
    };

    const buildReturnUrl = (basePath: string, paymentParam: string) => {
      const url = new URL(basePath.startsWith('http') ? basePath : `${origin}${basePath}`);
      url.searchParams.set('payment', paymentParam);
      url.searchParams.set('order', order.id);
      return url.toString();
    };

    // For subscriptions requiring recurring payments, only allow card payments
    // ERIP, Apple Pay, Google Pay do not support server-initiated recurring charges
    // Build tracking_id with offerId for virtual card blocking check
    const trackingId = offerId ? `${order.id}_${offerId}` : order.id;

    const subscriptionPayload = {
      customer: {
        email: emailLower,
        first_name: customerFirstName || undefined,
        last_name: customerLastName || undefined,
        phone: customerPhone || undefined,
        ip: customerIp,
      },
      plan: planConfig,
      tracking_id: trackingId,
      // Always return to a "processing" state; UI will show success ONLY after confirmed provider status.
      return_url: buildReturnUrl(successUrl, 'processing'),
      notification_url: `${supabaseUrl}/functions/v1/bepaid-webhook`,
      settings: {
        language: 'ru',
        // Restrict payment methods to cards only for recurring subscriptions
        // This excludes ERIP, Apple Pay, Google Pay, Samsung Pay which don't support
        // server-initiated recurring charges with saved tokens
        payment_method: {
          types: ['credit_card'],
        },
        // URL для кнопки "Отмена/Назад" на странице оплаты
        cancel_url: buildReturnUrl(failUrl, 'cancelled'),
        // Время показа результата перед редиректом (секунды)
        auto_return: 3,
      },
      additional_data: {
        order_id: order.id,
        product_id: productId,
        tariff_code: tariffCode || null,
        offer_id: offerId || null,
        description: description || null,
        is_trial: isTrial || false,
        // Keep failUrl for audit/debug (bePaid subscriptions API has single return_url).
        fail_return_url: buildReturnUrl(failUrl, 'failed'),
      },
    };

    const bepaidAuth = createBepaidAuthHeader(bepaidCreds);

    // PATCH-2: MIT tokenization flow - use checkout API with recurring contract (NOT subscriptions API)
    // This saves the card for future MIT charges without creating a bePaid subscription
    if (useMitTokenization) {
      console.log('[bepaid-create-token] Using MIT tokenization checkout (NOT subscriptions API)');
      
      const mitCheckoutPayload = {
        checkout: {
          version: '2.1',
          transaction_type: 'payment',
          order: {
            amount: Math.round(paymentAmount * 100),
            currency: productInfo.currency,
            description: description || productInfo.name,
            tracking_id: trackingId,
          },
          settings: {
            language: 'ru',
            return_url: buildReturnUrl(successUrl, 'processing'),
            cancel_url: buildReturnUrl(failUrl, 'cancelled'),
            notification_url: `${supabaseUrl}/functions/v1/bepaid-webhook`,
            auto_return: 3,
            payment_method: {
              types: ['credit_card'],
            },
          },
          customer: {
            email: emailLower,
            first_name: customerFirstName || undefined,
            last_name: customerLastName || undefined,
            phone: customerPhone || undefined,
            ip: customerIp,
          },
          // CRITICAL: Enable recurring contract to save card token for future MIT charges
          additional_data: {
            contract: ['recurring'],
          },
        },
      };

      console.log('[bepaid-create-token] MIT checkout payload (safe):', {
        amount: Math.round(paymentAmount * 100),
        currency: productInfo.currency,
        tracking_id: trackingId,
        has_recurring_contract: true,
      });

      const mitResponse = await fetch('https://checkout.bepaid.by/ctp/api/checkouts', {
        method: 'POST',
        headers: {
          'Authorization': bepaidAuth,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify(mitCheckoutPayload),
      });

      const mitData = await mitResponse.json();
      console.log('[bepaid-create-token] MIT checkout response (safe):', {
        status: mitResponse.status,
        has_token: !!mitData?.checkout?.token,
        has_redirect: !!mitData?.checkout?.redirect_url,
      });

      const mitToken = mitData?.checkout?.token as string | undefined;
      const mitRedirectUrl = mitData?.checkout?.redirect_url as string | undefined;

      if (!mitResponse.ok || !mitToken || !mitRedirectUrl) {
        const errMsg = mitData?.message || mitData?.errors?.[0]?.message || 'Payment service error';
        console.error('[bepaid-create-token] MIT checkout error:', errMsg);

        await supabase
          .from('orders')
          .update({ status: 'failed', error_message: errMsg })
          .eq('id', order.id);

        return paymentFallbackResponse(errMsg, {
          provider: 'bepaid',
          flow: 'mit_checkout',
          orderId: order.id,
          statusCode: mitResponse.status,
          productId,
          offerId: offerId || null,
        });
      }

      // Persist checkout token - NO bePaid subscription created
      await supabase
        .from('orders')
        .update({
          bepaid_token: mitToken,
          status: 'processing',
          meta: {
            ...(order.meta as Record<string, any> || {}),
            bepaid_checkout_token: mitToken,
            payment_flow: 'mit_tokenization', // PATCH-2: Mark as MIT flow
            is_mit: true,
            // NO bepaid_subscription_id here - this is the fix!
          },
        })
        .eq('id', order.id);

      // Audit log for MIT flow
      await supabase.from('audit_logs').insert({
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'bepaid-create-token',
        action: 'bepaid.mit_checkout.create',
        target_user_id: userId,
        meta: {
          order_id: order.id,
          amount: paymentAmount,
          currency: productInfo.currency,
          product_id: productId,
          tariff_code: tariffCode || null,
        },
      });

      return new Response(
        JSON.stringify({
          success: true,
          token: mitToken,
          redirectUrl: mitRedirectUrl,
          orderId: order.id,
          isMitFlow: true, // Signal to frontend this is MIT, not subscription
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // PATCH-10: HARD GUARD - Block legacy subscription path
    // This path creates bePaid-managed subscriptions which should only be used via bepaid-create-subscription-checkout
    const originScreen = req.headers.get('X-Origin-Screen') || 'unknown';
    
    console.error('[bepaid-create-token] BLOCKED: legacy subscription path attempted without explicit choice');
    
    await supabase.from('audit_logs').insert({
      actor_type: 'system',
      actor_user_id: null,
      actor_label: 'bepaid-create-token',
      action: 'bepaid.subscription.create_blocked',
      target_user_id: userId,
      meta: {
        reason: 'legacy_subscription_path_blocked',
        origin_screen: originScreen,
        order_id: order?.id,
        product_id: productId,
        tariff_code: tariffCode || null,
        note: 'Use bepaid-create-subscription-checkout for provider-managed subscriptions',
      },
    });
    
    return new Response(JSON.stringify({
      success: false,
      error: 'Legacy subscription path is disabled. Use bepaid-create-subscription-checkout for provider-managed subscriptions.',
      error_code: 'SUBSCRIPTION_PATH_BLOCKED',
    }), { 
      status: 403, 
      headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
    });

    // NOTE: Code below is now unreachable - kept for reference only
    // For subscriptions/recurring payments (bePaid managed subscription)

    const bepaidResponse = await fetch('https://api.bepaid.by/subscriptions', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${bepaidAuth}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-API-Version': '2',
      },
      body: JSON.stringify(subscriptionPayload),
    });

    const bepaidData = await bepaidResponse.json();
    console.log('bePaid subscription response received', {
      status: bepaidResponse.status,
      topLevelKeys: Object.keys(bepaidData || {}).slice(0, 20),
    });

    const subscriptionId = bepaidData?.id as string | undefined;
    const subscriptionToken = bepaidData?.token as string | undefined;
    const redirectUrl = bepaidData?.redirect_url as string | undefined;

    if (!bepaidResponse.ok || !subscriptionId || !redirectUrl) {
      const errMsg = bepaidData?.message || bepaidData?.error || 'Payment service error';
      console.error('bePaid subscription API error', {
        status: bepaidResponse.status,
        hasMessage: Boolean(errMsg),
        topLevelKeys: Object.keys(bepaidData || {}).slice(0, 20),
      });

      await supabase
        .from('orders')
        .update({ status: 'failed', error_message: errMsg })
        .eq('id', order.id);

      return new Response(
        JSON.stringify({ success: false, error: errMsg }),
        { status: bepaidResponse.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Persist subscription identifiers on our order
    await supabase
      .from('orders')
      .update({
        bepaid_token: subscriptionToken || null,
        status: 'processing',
        meta: {
          ...(order.meta as Record<string, any> || {}),
          bepaid_subscription_id: subscriptionId,
          bepaid_subscription_state: bepaidData?.state || null,
          bepaid_subscription_plan: bepaidData?.plan || null,
        },
      })
      .eq('id', order.id);

    return new Response(
      JSON.stringify({
        success: true,
        token: subscriptionToken,
        redirectUrl,
        orderId: order.id,
        subscriptionId,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    logCheckoutFailure(diagnosticContext, diagnosticStage, 'payment_service_error', error);
    return paymentFallbackResponse('Payment service error', {
      provider: 'bepaid',
      flow: 'unexpected_error',
    }, 'payment_service_error');
  }
});
