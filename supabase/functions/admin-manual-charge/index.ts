import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { authorizeZg27Dispatch, previewZg27Charges, zg27ChargeGate } from '../_shared/zg27-charge-gate.ts';
import { resolveZg27DebtToken } from '../_shared/zg27-debt-proof.ts';
import { settleZg27InstallmentReceipt } from '../_shared/zg27-installment-receipt.ts';
import { claimPendingPurchase, finishCheckoutAttempt } from '../_shared/pending-purchase.ts';
import { chargeAttemptState, chargeRequest } from '../_shared/pending-charge.ts';
import { resolveOrderRouting, buildNegativeSnapshot, applyCrmStageOnTerminal } from '../_shared/crm-routing.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { buildAdminNotifyMessage } from '../_shared/admin-notify-message.ts';
import { resolveAdminProfileName } from '../_shared/admin-profile-name.ts';
import { getOrderUserId } from '../_shared/user-resolver.ts';
import { getBepaidCredsStrict, createBepaidAuthHeader, isBepaidCredsError } from '../_shared/bepaid-credentials.ts';
import { buildPurchaseSnapshot } from '../_shared/build-purchase-snapshot.ts';
import { courseAccessEnd } from '../_shared/course-access-window.ts';
import { isCalendarMonthProduct, calcCalendarMonthEnd } from '../_shared/resolve-access-window.ts';
import { isRetryExhausted, resolveEffectiveRetryPolicy } from '../_shared/renewal-retry-policy.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface ManualChargeRequest {
  action: 'manual_charge' | 'charge_installment' | 'preview_zg27';
  user_id?: string;
  payment_method_id?: string;
  amount?: number; // in kopecks
  description?: string;
  installment_id?: string;
  product_id?: string;
  tariff_id?: string;
}

Deno.serve(async (req) => {
if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }
return withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Auth check - must be admin
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ success: false, error: 'Not authorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: userError } = await supabase.auth.getUser(token);
    
    if (userError || !user) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid token' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Check admin permission
    const { data: hasPermission } = await supabase.rpc('has_permission', {
      _user_id: user.id,
      _permission_code: 'entitlements.manage',
    });

    if (!hasPermission) {
      return new Response(JSON.stringify({ success: false, error: 'Access denied' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body: ManualChargeRequest = await req.json();
    const { action } = body;
    if(action==='preview_zg27')return new Response(JSON.stringify(await previewZg27Charges(supabase)),{headers:{...corsHeaders,'Content-Type':'application/json'}});

    // PATCH-D: Get bePaid credentials STRICTLY from integration_instances (NO env fallback)
    const credsResult = await getBepaidCredsStrict(supabase);
    
    if (isBepaidCredsError(credsResult)) {
      console.error('[manual-charge] bePaid credentials error:', credsResult.error);
      return new Response(JSON.stringify({ success: false, error: credsResult.error }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    
    const bepaidCreds = credsResult;
    console.log('[manual-charge] Using bePaid credentials from:', bepaidCreds.creds_source);

    // Use credentials from strict helper
    const shopId = bepaidCreds.shop_id;
    const testMode = bepaidCreds.test_mode;
    const bepaidAuth = createBepaidAuthHeader(bepaidCreds);

    type ChargeCardResult = {
      success: boolean;
      outcome_unknown?: boolean;
      uid?: string;
      error?: string;
      response?: any;
      requires_3ds?: boolean;
      redirect_url?: string | null;
      status?: string | null;
      code?: string | null;
    };

    // Helper function to charge a card
    async function chargeCard(
      paymentToken: string,
      amountKopecks: number,
      currency: string,
      description: string,
      trackingId: string,
      meta?: { order_id?: string; payment_id?: string; checkout_attempt_id?: string; zg27_claim?: string },
    ): Promise<ChargeCardResult> {
      // Canonical origin — ВСЕГДА https://gorbova.by (admin может быть в Lovable preview).
      const origin = 'https://gorbova.by';

      // bePaid webhook receiver (so we can finalize payment after 3DS)
      const notificationUrl = `${supabaseUrl}/functions/v1/bepaid-webhook`;
      const returnUrl = `${origin}/admin/payments?payment=processing&payment=${trackingId}`;

      const chargePayload = {
        request: {
          amount: amountKopecks,
          currency,
          description,
          tracking_id: trackingId,
          test: testMode,
          return_url: returnUrl,
          notification_url: notificationUrl,
          // Try to bypass 3DS for saved-token charges (same as direct-charge)
          ...(meta?.zg27_claim ? {} : {skip_three_d_secure_verification:true}),
          credit_card: {
            token: paymentToken,
          },
          additional_data: {
            contract: meta?.zg27_claim ? ['recurring'] : ['recurring', 'unscheduled'],
            // Indicate this is a merchant-initiated transaction (for cards tokenized with recurring)
            ...(meta?.zg27_claim ? {} : {card_on_file:{initiator:'merchant',type:'delayed_charge'}}),
            order_id: meta?.order_id,
            payment_id: meta?.payment_id ?? trackingId,
          },
        },
      };

      console.log('bePaid gateway URLs:', { origin, returnUrl, notificationUrl });
      console.log('Charging card', {
        trackingId,
        amount: chargePayload.request.amount,
        currency: chargePayload.request.currency,
      });

      const sendCharge = () => fetch('https://gateway.bepaid.by/transactions/payments', {
        method: 'POST',
        headers: {
          'Authorization': bepaidAuth,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-API-Version': '2',
          ...(meta?.checkout_attempt_id ? {'RequestID':meta.checkout_attempt_id} : meta?.zg27_claim ? {'RequestID':trackingId} : {}),
        },
        body: JSON.stringify(chargePayload),
      });

      const chargeResponse = meta?.checkout_attempt_id ? await chargeRequest(supabase,meta.checkout_attempt_id,sendCharge) : await sendCharge();
      const chargeResult = meta?.checkout_attempt_id ? await chargeRequest(supabase,meta.checkout_attempt_id,()=>chargeResponse.json()) : await chargeResponse.json();
      if(meta?.checkout_attempt_id) {
        const state=chargeAttemptState(chargeResponse.status,chargeResult.transaction);
        await finishCheckoutAttempt(supabase,meta.checkout_attempt_id,state,state==='ready' ? {
          success:true,status:'processing',order_id:meta.order_id,payment_id:trackingId,
          requires_3ds:chargeResult.transaction?.status==='incomplete',redirect_url:chargeResult.transaction?.redirect_url ?? null,
        } : {success:false,error:state==='failed'?'payment_declined':'charge_outcome_unknown'});
        if(state==='unknown') return {success:false,outcome_unknown:true,error:'charge_outcome_unknown'};
      }
      console.log('bePaid response received', {
        status: chargeResponse.status,
        transactionStatus: chargeResult?.transaction?.status ?? null,
        transactionCode: chargeResult?.transaction?.code ?? null,
        topLevelKeys: Object.keys(chargeResult || {}).slice(0, 20),
      });

      if (!chargeResponse.ok) {
        return {
          success: false,
          error: chargeResult.message || chargeResult.error || `bePaid error: ${chargeResponse.status}`,
          response: chargeResult,
          status: chargeResult.transaction?.status ?? null,
          code: chargeResult.transaction?.code ?? null,
          redirect_url: chargeResult.transaction?.redirect_url ?? null,
        };
      }

      const txStatus = chargeResult.transaction?.status ?? null;
      const txUid = chargeResult.transaction?.uid;
      const txCode = chargeResult.transaction?.code;
      const redirectUrl = chargeResult.transaction?.redirect_url ?? null;

      if (txStatus === 'successful') {
        return { success: true, uid: txUid, response: chargeResult, status: txStatus, code: txCode, redirect_url: redirectUrl };
      }

      // Handle 3D-Secure / redirect required
      if (txStatus === 'incomplete' && (txCode === 'P.4011' || txCode === 'P.4012' || txCode?.startsWith('P.40'))) {
        return {
          success: false,
          requires_3ds: true,
          redirect_url: redirectUrl,
          uid: txUid,
          status: txStatus,
          code: txCode,
          error: 'Карта требует 3D-Secure верификацию. Для ручного списания используйте карту без 3DS или попросите клиента оплатить через форму.',
          response: chargeResult,
        };
      }

      // Handle other incomplete statuses
      if (txStatus === 'incomplete') {
        return {
          success: false,
          status: txStatus,
          code: txCode,
          redirect_url: redirectUrl,
          error: `Платёж не завершён: ${chargeResult.transaction?.message || chargeResult.transaction?.friendly_message || 'требуется дополнительная верификация'}`,
          response: chargeResult,
        };
      }

      // Handle failed/declined
      if (txStatus === 'failed' || txStatus === 'declined') {
        return {
          success: false,
          status: txStatus,
          code: txCode,
          redirect_url: redirectUrl,
          error: chargeResult.transaction?.message || 'Платёж отклонён',
          response: chargeResult,
        };
      }

      return {
        success: false,
        status: txStatus,
        code: txCode,
        redirect_url: redirectUrl,
        error: chargeResult.transaction?.message || `Неизвестный статус: ${txStatus}`,
        response: chargeResult,
      };
    }

    // ACTION: Manual charge
    if (action === 'manual_charge') {
      const { user_id: inputUserId, payment_method_id, amount, description, product_id, tariff_id } = body;

      if (!inputUserId || !payment_method_id || !amount || !product_id || !tariff_id) {
        return new Response(JSON.stringify({ success: false, error: 'Missing required fields: user_id, payment_method_id, amount, product_id, tariff_id' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Normalize user_id (handle profile.id vs user_id confusion)
      const resolved = await getOrderUserId(supabase, inputUserId);
      const user_id = resolved.userId;
      
      if (resolved.wasNormalized) {
        console.log(`[admin-manual-charge] Normalized user_id: ${inputUserId} -> ${user_id} (was profile.id)`);
      }

      // Get payment method
      const { data: paymentMethod, error: pmError } = await supabase
        .from('payment_methods')
        .select('*')
        .eq('id', payment_method_id)
        .eq('user_id', user_id)
        .eq('status', 'active')
        .single();

      if (pmError || !paymentMethod) {
        return new Response(JSON.stringify({ success: false, error: 'Payment method not found' }), {
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Check if card supports recurring (was tokenized with contract: ["recurring"])
      // Cards tokenized BEFORE the fix have supports_recurring = NULL, so check !== true
      if (paymentMethod.supports_recurring !== true) {
        console.log(`Card ${paymentMethod.id} does not support recurring (supports_recurring=${paymentMethod.supports_recurring}) - was tokenized before the fix`);
        return new Response(
          JSON.stringify({
            success: false,
            error:
              'Эта карта была привязана до обновления системы и не поддерживает автоматические списания. Попросите клиента перепривязать карту в Личном кабинете.',
            requires_rebind: true,
          }),
          {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          }
        );
      }

      // Get product and tariff info for order details
      const { data: product } = await supabase
        .from('products_v2')
        .select('name, code, public_id')
        .eq('id', product_id)
        .single();

      const { data: tariff } = await supabase
        .from('tariffs')
        .select('name, duration_days, access_duration_days, access_days, code, public_id, meta')
        .eq('id', tariff_id)
        .single();

      // Generate order number
      const { data: orderNumberData } = await supabase.rpc('generate_order_number');
      const orderNumber = orderNumberData || `ORD-ADM-${Date.now()}`;

      const manualAccessDays = tariff?.access_days || tariff?.access_duration_days || tariff?.duration_days || 30;
      const manualNow = new Date();
      const manualPlannedEnd = courseAccessEnd(tariff?.meta) || new Date(manualNow.getTime() + manualAccessDays * 86_400_000);

      const routing=await resolveOrderRouting(supabase,{product_id,tariff_id});
      const proposedOrder={
          order_number: orderNumber,
          user_id,
          product_id,
          tariff_id,
          base_price: amount / 100, // Convert from kopecks to BYN
          final_price: amount / 100,
          paid_amount: 0,
          currency: 'BYN',
          status: 'pending',
          customer_email: paymentMethod.meta?.email || null,
          deal_date: new Date().toISOString(),
          meta: {
            type: 'admin_manual_charge',
            description,
            charged_by: user.id,
            charged_by_action: 'admin_charge_dialog',
            product_name: product?.name,
            tariff_name: tariff?.name,
          },
          purchase_snapshot: buildPurchaseSnapshot({
            product_id,
            product_public_id: product?.public_id,
            product_name: product?.name,
            product_code: product?.code,
            tariff_id,
            tariff_public_id: tariff?.public_id,
            tariff_name: tariff?.name,
            tariff_code: tariff?.code,
            price: amount / 100,
            currency: 'BYN',
            access_days: manualAccessDays,
            planned_access_start_at: manualNow.toISOString(),
            planned_access_end_at: manualPlannedEnd.toISOString(),
            reconcile_source: 'admin_manual',
            extra: { charged_by: user.id },
          }),
        };
      const checkoutClaim=await claimPendingPurchase(supabase,{
        ...proposedOrder,
        pipeline_id:routing.ok ? routing.snapshot?.pipeline_id ?? null : null,
        pipeline_stage_id:routing.ok ? routing.snapshot?.stage_on_pending ?? null : null,
        meta:{...proposedOrder.meta,crm_routing_snapshot:routing.ok && routing.snapshot ? routing.snapshot : buildNegativeSnapshot({
          reason:routing.reason || 'unknown',offer_id:null,tariff_id,product_id,resolved_via:routing.resolved_via ?? 'none',
          candidates_count:routing.candidates_count ?? 0,primary_reason:routing.primary_reason ?? null,
        })},
      },'one_time','bepaid','','charge');
      if(checkoutClaim.reusedResult) return new Response(JSON.stringify(checkoutClaim.reusedResult),{
        headers:{...corsHeaders,'Content-Type':'application/json'},
      });
      const order=checkoutClaim.order;

      // Create payment record
      const { data: payment, error: paymentError } = await supabase
        .from('payments_v2')
        .insert({
          order_id: order.id,
          user_id,
          amount: amount / 100, // Convert from kopecks to BYN
          currency: 'BYN',
          status: 'processing',
          provider: 'bepaid',
          payment_token: paymentMethod.provider_token,
          is_recurring: false,
          meta: { 
            checkout_attempt_id:checkoutClaim.attemptId,
            type: 'admin_manual_charge',
            description,
            charged_by: user.id,
            payment_method_id,
          },
        })
        .select()
        .single();

      if (paymentError) {
        console.error('Payment record error:', paymentError);
        await finishCheckoutAttempt(supabase,checkoutClaim.attemptId,'failed',{success:false,error:'payment_record_failed'});
        return new Response(JSON.stringify({ success: false, error: 'Failed to create payment record' }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Charge the card
      const chargeResult = await chargeCard(
        paymentMethod.provider_token,
        amount,
        'BYN',
        description || 'Ручное списание',
        payment.id,
        { order_id: order.id, payment_id: payment.id,checkout_attempt_id:checkoutClaim.attemptId },
      );

      if(chargeResult.outcome_unknown) return new Response(JSON.stringify({success:false,error:'charge_outcome_unknown',order_id:order.id}),{
        status:503,headers:{...corsHeaders,'Content-Type':'application/json'},
      });
      if(!chargeResult.success && !chargeResult.requires_3ds && ['incomplete','pending','processing'].includes(chargeResult.status || '')) {
        await supabase.from('payments_v2').update({provider_payment_id:chargeResult.uid || chargeResult.response?.transaction?.uid}).eq('id',payment.id).eq('status','processing');
        return new Response(JSON.stringify({success:true,status:'processing',order_id:order.id,payment_id:payment.id}),{
          headers:{...corsHeaders,'Content-Type':'application/json'},
        });
      }
      if (chargeResult.success) {
        // Update payment as succeeded
        await supabase
          .from('payments_v2')
          .update({
            status: 'succeeded',
            paid_at: new Date().toISOString(),
            provider_payment_id: chargeResult.uid,
            provider_response: chargeResult.response,
            card_brand: paymentMethod.brand,
            card_last4: paymentMethod.last4,
          })
          .eq('id', payment.id).eq('status','processing');

        const {error:moneyError}=await supabase.rpc('crm_refresh_paid_purchase',{p_order_id:order.id});
        if(moneyError) throw new Error('manual_charge_money_rollup_failed');
        await applyCrmStageOnTerminal(supabase,order.id,'success','admin_manual_charge_paid');

        // Phase 1: Calculate access dates using calendar month from config
        const now = new Date();
        const isClubProduct = await isCalendarMonthProduct(supabase, product_id);
        
        let accessEnd: Date;
        if (isClubProduct) {
          accessEnd = calcCalendarMonthEnd(now);
          console.log(`[admin-manual-charge] Calendar month product: ${now.toISOString()} → ${accessEnd.toISOString()}`);
        } else {
          // For non-calendar-month products: use tariff duration (fallback to 30 days, NOT 365)
          const durationDays = tariff?.access_duration_days || tariff?.duration_days || 30;
          accessEnd = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
        }

        // NOTE: Subscription creation is now handled by grant-access-for-order
        // to avoid duplicates and properly extend existing subscriptions

        // Grant access via centralized function (handles entitlements, Telegram, GetCourse)
        try {
          const grantResult = await supabase.functions.invoke('grant-access-for-order', {
            body: {
              orderId: order.id,
              grantTelegram: true,
              grantGetcourse: true,
            },
          });
          console.log('Access grant result:', grantResult.data);
          if (grantResult.error) {
            console.error('Access grant error:', grantResult.error);
          }
        } catch (grantError) {
          console.error('Access grant exception (non-critical):', grantError);
        }

        // Notify admins about the payment
        try {
          const { data: customerProfile } = await supabase
            .from('profiles')
            .select('full_name, first_name, last_name, email, telegram_username')
            .eq('user_id', user_id)
            .single();

          const notifyMessage = buildAdminNotifyMessage({
            operation_type: 'manual_charge',
            client_name: resolveAdminProfileName(customerProfile),
            email: customerProfile?.email,
            telegram_username: customerProfile?.telegram_username,
            product_name: product?.name,
            tariff_name: tariff?.name,
            amount: amount / 100,
            currency: 'BYN',
            
            source_label: 'Ручное списание админом',
            admin_label: user.email,
          });

          const { data: notifyData, error: notifyInvokeError } = await supabase.functions.invoke('telegram-notify-admins', {
            body: { 
              message: notifyMessage, 
              parse_mode: 'HTML',
              source: 'admin_manual_charge',
              order_id: order.id,
              payment_id: payment.id,
            },
          });
          
          if (notifyInvokeError) {
            console.error('Admin notification invoke error:', notifyInvokeError);
          } else if (notifyData?.sent === 0) {
            console.warn('Admin notification sent=0:', notifyData);
          } else {
            console.log('Admin notification sent for manual charge:', notifyData);
          }
        } catch (notifyError) {
          console.error('Admin notification error (non-critical):', notifyError);
        }

        // Audit log
        await supabase.from('audit_logs').insert({
          actor_user_id: user.id,
          target_user_id: user_id,
          action: 'payment.admin_manual_charge',
          meta: {
            payment_id: payment.id,
            order_id: order.id,
            order_number: orderNumber,
            // subscription_id handled by grant-access-for-order
            product_id,
            tariff_id,
            product_name: product?.name,
            tariff_name: tariff?.name,
            amount: amount / 100,
            currency: 'BYN',
            description,
            bepaid_uid: chargeResult.uid,
            card_brand: paymentMethod.brand,
            card_last4: paymentMethod.last4,
            access_start: now.toISOString(),
            access_end: accessEnd.toISOString(),
          },
        });

        console.log(`Manual charge successful: order=${orderNumber}, payment=${payment.id}, amount=${amount / 100} BYN`);

        return new Response(JSON.stringify({
          success: true,
          payment_id: payment.id,
          order_id: order.id,
          order_number: orderNumber,
          // subscription handled by grant-access-for-order
          bepaid_uid: chargeResult.uid,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } else {
        // If 3DS is required, keep records in "processing" so the webhook can finalize after verification
        if (chargeResult.requires_3ds && chargeResult.redirect_url) {
          await supabase
            .from('payments_v2')
            .update({
              status: 'processing',
              provider_payment_id: chargeResult.uid || null,
              provider_response: chargeResult.response,
              error_message: chargeResult.error,
            })
            .eq('id', payment.id).eq('status','processing');

          await supabase
            .from('orders_v2')
            .update({
              status: 'pending',
              meta: {
                ...order.meta,
                requires_3ds: true,
                redirect_url: chargeResult.redirect_url,
                error: chargeResult.error,
              },
            })
            .eq('id', order.id);

          await supabase.from('audit_logs').insert({
            actor_user_id: user.id,
            target_user_id: user_id,
            action: 'payment.admin_manual_charge_requires_3ds',
            meta: {
              payment_id: payment.id,
              order_id: order.id,
              order_number: orderNumber,
              code: chargeResult.code,
              redirect_url: chargeResult.redirect_url,
            },
          });

          return new Response(
            JSON.stringify({
              success: false,
              error: chargeResult.error,
              requires_3ds: true,
              redirect_url: chargeResult.redirect_url,
              payment_id: payment.id,
              order_number: orderNumber,
            }),
            {
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            }
          );
        }

        // Non-3DS failure: mark as failed/cancelled
        await supabase
          .from('payments_v2')
          .update({
            status: 'failed',
            error_message: chargeResult.error,
            provider_response: chargeResult.response,
          })
          .eq('id', payment.id).eq('status','processing');

        await supabase
          .from('orders_v2')
          .update({
            status: 'failed',
            meta: {
              ...order.meta,
              error: chargeResult.error,
            },
          })
          .eq('id', order.id).eq('status','pending');

        // Audit log for failed charge
        await supabase.from('audit_logs').insert({
          actor_user_id: user.id,
          target_user_id: user_id,
          action: 'payment.admin_manual_charge_failed',
          meta: {
            payment_id: payment.id,
            order_id: order.id,
            order_number: orderNumber,
            product_id,
            tariff_id,
            amount: amount / 100,
            error: chargeResult.error,
            card_brand: paymentMethod.brand,
            card_last4: paymentMethod.last4,
          },
        });

        return new Response(
          JSON.stringify({
            success: false,
            error: chargeResult.error,
            payment_id: payment.id,
            order_number: orderNumber,
          }),
          {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          }
        );
      }
    }

    // ACTION: Charge installment
    if (action === 'charge_installment') {
      const { installment_id } = body;

      if (!installment_id) {
        return new Response(JSON.stringify({ success: false, error: 'Missing installment_id' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Get installment with subscription and payment method
      const { data: installment, error: instError } = await supabase
        .from('installment_payments')
        .select(`
          *,
          subscriptions_v2 (
            id, user_id, payment_method_id, payment_token, meta,
            products_v2 ( name, currency )
          )
        `)
        .eq('id', installment_id)
        .eq('status', 'pending')
        .single();

      if (instError || !installment) {
        return new Response(JSON.stringify({ success: false, error: 'Installment not found or already processed' }), {
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const gate = await zg27ChargeGate(supabase, installment, crypto.randomUUID(), 'manual');
      if (!gate.allowed) return new Response(JSON.stringify({success:false,error:gate.reason}),{status:409,headers:{...corsHeaders,'Content-Type':'application/json'}});
      const subscription = installment.subscriptions_v2;
      if (gate.applicable) {
        const proof = await resolveZg27DebtToken(supabase,installment.subscription_id,installment.id);
        if (!proof) throw Error('zg27_debt_changed_after_claim');
        subscription.payment_token = proof.token;
      }
      if (!subscription?.payment_token) {
        return new Response(JSON.stringify({ success: false, error: 'No payment token for subscription' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // ZG27 is already atomically claimed by the common gate.
      const legacyClaim = !gate.applicable ? await supabase
        .from('installment_payments')
        .update({ 
          status: 'processing',
          last_attempt_at: new Date().toISOString(),
          charge_attempts: (installment.charge_attempts || 0) + 1,
        })
        .eq('id', installment_id).eq('status','pending').select('id') : null;
      if(legacyClaim && (legacyClaim.error||legacyClaim.data?.length!==1))throw Error('installment_already_claimed_or_cancelled');

      // Create payment record
      const { data: payment, error: paymentError } = await supabase
        .from('payments_v2')
        .insert({
          order_id: installment.order_id,
          user_id: installment.user_id,
          amount: installment.amount,
          currency: installment.currency,
          status: 'processing',
          provider: 'bepaid',
          payment_token: subscription.payment_token,
          is_recurring: true,
          installment_number: installment.payment_number,
          meta: {
            type: gate.applicable ? 'installment_auto_charge' : 'installment_charge',
            installment_id: installment.id,
            subscription_id: subscription.id,
            charged_by: user.id,
          },
        })
        .select()
        .single();

      if (paymentError) {
        console.error('Payment record error:', paymentError);
        await supabase
          .from('installment_payments')
          .update({ status: 'pending', error_message: 'Failed to create payment record' })
          .eq('id', installment_id);
        return new Response(JSON.stringify({ success: false, error: 'Failed to create payment record' }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      if (gate.applicable) {
        const linked=await supabase.from('installment_payments').update({payment_id:payment.id}).eq('id',installment.id).eq('status','processing').select('id');
        if(linked.error||linked.data?.length!==1)throw Error('zg27_attempt_link_failed');
      }
      // Charge the card
      const currency = subscription.products_v2?.currency || 'BYN';
      const productName = subscription.products_v2?.name || 'Продукт';
      if(gate.applicable)await authorizeZg27Dispatch(supabase,gate.claim_id,payment.id);
      const chargeResult = await chargeCard(
        subscription.payment_token,
        Math.round(Number(installment.amount) * 100),
        currency,
        `Рассрочка ${installment.payment_number}/${installment.total_payments}: ${productName}`,
        payment.id,
        { order_id: installment.order_id, payment_id: payment.id, zg27_claim: gate.applicable ? gate.claim_id : undefined },
      );

      if (gate.applicable) {
        const tx=chargeResult.response?.transaction;
        if (!tx) return new Response(JSON.stringify({success:false,status:'processing',outcome_unknown:true,payment_id:payment.id}),{headers:{...corsHeaders,'Content-Type':'application/json'}});
        const settled=await settleZg27InstallmentReceipt(supabase,payment.id,tx);
        return new Response(JSON.stringify({success:settled.status==='succeeded',status:settled.status,payment_id:payment.id}),{headers:{...corsHeaders,'Content-Type':'application/json'}});
      }
      if (chargeResult.success) {
        // Update payment
        await supabase
          .from('payments_v2')
          .update({
            status: 'succeeded',
            paid_at: new Date().toISOString(),
            provider_payment_id: chargeResult.uid,
            provider_response: chargeResult.response,
          })
          .eq('id', payment.id);

        // Schedule receipt fetch (fire and forget - cron will catch any missed)
        fetch(
          `${Deno.env.get('SUPABASE_URL')}/functions/v1/bepaid-fetch-receipt`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
            },
            body: JSON.stringify({ payment_id: payment.id }),
          }
        ).then(async (res) => {
          const result = await res.json();
          console.log(`Receipt fetch result for ${payment.id}:`, result);
        }).catch((e) => {
          console.warn(`Failed to fetch receipt for ${payment.id}:`, e);
        });

        // Update installment
        await supabase
          .from('installment_payments')
          .update({
            status: 'succeeded',
            paid_at: new Date().toISOString(),
            payment_id: payment.id,
            error_message: null,
          })
          .eq('id', installment_id);

        // Update order paid_amount
        const { data: currentOrder } = await supabase
          .from('orders_v2')
          .select('paid_amount')
          .eq('id', installment.order_id)
          .single();

        await supabase
          .from('orders_v2')
          .update({ 
            paid_amount: (currentOrder?.paid_amount || 0) + Number(installment.amount),
          })
          .eq('id', installment.order_id);

        // Audit log
        await supabase.from('audit_logs').insert({
          actor_user_id: user.id,
          target_user_id: installment.user_id,
          action: 'payment.installment_charged',
          meta: {
            installment_id: installment.id,
            payment_id: payment.id,
            payment_number: installment.payment_number,
            amount: installment.amount,
            bepaid_uid: chargeResult.uid,
          },
        });

        console.log(`Installment charge successful: ${installment_id}, payment: ${payment.id}`);

        return new Response(JSON.stringify({
          success: true,
          payment_id: payment.id,
          installment_id,
          bepaid_uid: chargeResult.uid,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } else {
        // Update payment as failed
        await supabase
          .from('payments_v2')
          .update({
            status: 'failed',
            error_message: chargeResult.error,
            provider_response: chargeResult.response,
          })
          .eq('id', payment.id);

        const newAttempts = (installment.charge_attempts || 0) + 1;
        const retryPolicy = resolveEffectiveRetryPolicy(subscription.meta);
        const newStatus = isRetryExhausted(newAttempts, retryPolicy) ? 'failed' : 'pending';
        
        await supabase
          .from('installment_payments')
          .update({ 
            status: newStatus,
            charge_attempts: newAttempts,
            error_message: chargeResult.error,
          })
          .eq('id', installment_id);

        return new Response(
          JSON.stringify({
            success: false,
            error: chargeResult.error,
            requires_3ds: !!chargeResult.requires_3ds,
            redirect_url: chargeResult.redirect_url || null,
            payment_id: payment.id,
            installment_id,
          }),
          {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          }
        );
      }
    }

    return new Response(JSON.stringify({ success: false, error: 'Invalid action' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error) {
    console.error('Admin manual charge error:', error);
    return new Response(JSON.stringify({ 
      success: false, 
      error: error instanceof Error ? error.message : 'Unknown error' 
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
})(req);
});
