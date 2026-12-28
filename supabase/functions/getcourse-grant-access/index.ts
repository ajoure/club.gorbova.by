import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { requestHasServiceRoleKey } from '../_shared/service-request-auth.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface GrantAccessRequest {
  order_id: string;
  force?: boolean;
  dry_run?: boolean;
}

interface DryRunResult {
  eligible: boolean;
  reason?: string;
  resolved_email?: string;
  resolved_offer_id?: number;
  deal_number?: number;
  current_status?: string;
}

interface GrantAccessResponse {
  ok: boolean;
  status: 'success' | 'failed' | 'skipped' | 'dry_run';
  gc_order_id?: string;
  gc_deal_number?: number;
  error?: string;
  error_type?: 'rate_limit' | 'validation' | 'auth' | 'network' | 'no_email' | 'no_gc_offer' | 'unknown';
  skipped_reason?: string;
  dry_run?: boolean;
  dry_run_result?: DryRunResult;
}

// Generate a consistent deal_number from orderNumber for GetCourse updates
function generateDealNumber(orderNumber: string): number {
  let hash = 0;
  for (let i = 0; i < orderNumber.length; i++) {
    const char = orderNumber.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash);
}

// Determine error type from GetCourse error message
function getErrorType(error: string): 'rate_limit' | 'validation' | 'auth' | 'network' | 'unknown' {
  const errorLower = error.toLowerCase();
  if (errorLower.includes('лимит') || errorLower.includes('limit')) return 'rate_limit';
  if (errorLower.includes('авторизац') || errorLower.includes('auth') || errorLower.includes('401')) return 'auth';
  if (errorLower.includes('network') || errorLower.includes('fetch') || errorLower.includes('timeout')) return 'network';
  if (errorLower.includes('invalid') || errorLower.includes('required') || errorLower.includes('validation')) return 'validation';
  return 'unknown';
}

async function sendToGetCourse(
  userData: { email: string; phone?: string | null; firstName?: string | null; lastName?: string | null },
  offerId: number,
  orderNumber: string,
  amount: number,
  tariffCode: string
): Promise<{ success: boolean; error?: string; gcOrderId?: string; gcDealNumber?: number }> {
  const apiKey = Deno.env.get('GETCOURSE_API_KEY');
  const accountName = 'gorbova';
  
  if (!apiKey) {
    console.log('GetCourse API key not configured, skipping');
    return { success: false, error: 'API key not configured' };
  }
  
  if (!offerId || offerId <= 0) {
    console.log(`Invalid getcourse_offer_id: ${offerId} for tariff: ${tariffCode}`);
    return { success: false, error: `Invalid GetCourse offer ID: ${offerId}` };
  }
  
  try {
    console.log(`[GC-GRANT] Sending: email=${userData.email}, offerId=${offerId}, orderNumber=${orderNumber}`);
    
    const dealNumber = generateDealNumber(orderNumber);
    console.log(`[GC-GRANT] Generated deal_number=${dealNumber} from orderNumber=${orderNumber}`);
    
    const params = {
      user: {
        email: userData.email,
        phone: userData.phone || undefined,
        first_name: userData.firstName || undefined,
        last_name: userData.lastName || undefined,
      },
      system: {
        refresh_if_exists: 1,
      },
      deal: {
        deal_number: dealNumber,
        offer_code: offerId.toString(),
        deal_cost: amount,
        deal_status: 'payed',
        deal_is_paid: 1,
        payment_type: 'CARD',
        manager_email: 'info@ajoure.by',
        deal_comment: `Оплата через сайт club.gorbova.by. Order: ${orderNumber}`,
      },
    };
    
    console.log('[GC-GRANT] Request params:', JSON.stringify(params, null, 2));
    
    const formData = new URLSearchParams();
    formData.append('action', 'add');
    formData.append('key', apiKey);
    formData.append('params', btoa(unescape(encodeURIComponent(JSON.stringify(params)))));
    
    const response = await fetch(`https://${accountName}.getcourse.ru/pl/api/deals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formData.toString(),
    });
    
    const responseText = await response.text();
    console.log('[GC-GRANT] Response:', responseText);
    
    let data;
    try {
      data = JSON.parse(responseText);
    } catch {
      console.error('[GC-GRANT] Failed to parse response:', responseText);
      return { success: false, error: `Invalid response: ${responseText.substring(0, 200)}` };
    }
    
    if (data.result?.success === true) {
      console.log('[GC-GRANT] Success, deal_id:', data.result?.deal_id, 'deal_number:', dealNumber);
      return { success: true, gcOrderId: data.result?.deal_id?.toString(), gcDealNumber: dealNumber };
    } else {
      const errorMsg = data.result?.error_message || data.error_message || 'Unknown error';
      console.error('[GC-GRANT] Error:', errorMsg);
      return { success: false, error: errorMsg };
    }
  } catch (error: unknown) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error('[GC-GRANT] API error:', errorMsg);
    return { success: false, error: errorMsg };
  }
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
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // This function performs privileged order reads/writes and an external
    // GetCourse mutation. Accept only the exact internal key or a signed-in
    // operator with the matching admin-section permission.
    const isServiceRoleCall = requestHasServiceRoleKey(req, supabaseServiceKey);
    if (!isServiceRoleCall) {
      const authHeader = req.headers.get('Authorization') || req.headers.get('authorization') || '';
      if (!authHeader.toLowerCase().startsWith('bearer ')) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Unauthorized', error_type: 'auth' }),
          { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const token = authHeader.slice(7).trim();
      const authClient = createClient(supabaseUrl, supabaseAnonKey);
      const { data: { user }, error: authError } = await authClient.auth.getUser(token);
      if (authError || !user) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Invalid token', error_type: 'auth' }),
          { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      const [paymentsAccess, integrationsAccess, adminRole, superAdminRole] = await Promise.all([
        supabase.rpc('has_admin_section_access', {
          _user_id: user.id,
          _section_code: 'payments',
          _min_level: 'edit',
        }),
        supabase.rpc('has_admin_section_access', {
          _user_id: user.id,
          _section_code: 'integrations',
          _min_level: 'edit',
        }),
        supabase.rpc('has_role_v2', { _user_id: user.id, _role_code: 'admin' }),
        supabase.rpc('has_role_v2', { _user_id: user.id, _role_code: 'super_admin' }),
      ]);

      const rbacError = paymentsAccess.error || integrationsAccess.error ||
        adminRole.error || superAdminRole.error;
      if (rbacError) {
        console.error('[GC-GRANT] RBAC check failed:', rbacError.message);
        return new Response(
          JSON.stringify({ ok: false, error: 'RBAC check failed', error_type: 'auth' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }

      if (!paymentsAccess.data && !integrationsAccess.data && !adminRole.data && !superAdminRole.data) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Forbidden', error_type: 'auth' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        );
      }
    }

    const body: GrantAccessRequest = await req.json();
    const { order_id, force = false, dry_run = false } = body;

    if (!order_id) {
      return new Response(
        JSON.stringify({ ok: false, error: 'order_id is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log(`[GC-GRANT] Processing order_id=${order_id}, force=${force}, dry_run=${dry_run}`);

    // Fetch order with all related data
    const { data: order, error: orderError } = await supabase
      .from('orders_v2')
      .select(`
        *,
        tariffs!inner(id, name, code, getcourse_offer_id),
        products_v2!inner(id, name, code)
      `)
      .eq('id', order_id)
      .maybeSingle();

    if (orderError || !order) {
      console.error('[GC-GRANT] Order not found:', orderError);
      return new Response(
        JSON.stringify({ ok: false, error: 'Order not found', error_type: 'validation' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Arbitrary finite referral windows are not supported by the deal API.
    // Never silently create an unbounded external access from a bonus order.
    if (order.meta?.financial_kind === 'referral_redemption') {
      return new Response(JSON.stringify({ ok: true, status: 'skipped', reason: 'referral_in_app_only' }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // Get offer if exists (for offer-level getcourse_offer_id)
    let offer: any = null;
    const offerId = (order.meta as any)?.offer_id;
    if (offerId) {
      const { data: offerData } = await supabase
        .from('tariff_offers')
        .select('id, getcourse_offer_id, offer_type')
        .eq('id', offerId)
        .maybeSingle();
      offer = offerData;
    }

    // Get profile for additional user data
    let profile: any = null;
    if (order.user_id) {
      const { data: profileData } = await supabase
        .from('profiles')
        .select('first_name, last_name, phone, email')
        .eq('user_id', order.user_id)
        .maybeSingle();
      profile = profileData;
    }

    // Determine getcourse_offer_id: offer-level > tariff-level
    const tariff = order.tariffs as any;
    const getcourseOfferIdRaw = offer?.getcourse_offer_id || tariff?.getcourse_offer_id;
    
    // Validate offer ID - must be a positive number
    const getcourseOfferId = Number(getcourseOfferIdRaw);
    const isValidOfferId = Number.isFinite(getcourseOfferId) && getcourseOfferId > 0;
    
    // Determine customer email: order > profile
    const customerEmail = order.customer_email || profile?.email;

    // Pre-calculate deal number for dry-run
    const dealNumber = generateDealNumber(order.order_number);
    const currentStatus = (order.meta as any)?.gc_sync_status;

    // Check eligibility - no email
    if (!customerEmail) {
      console.log('[GC-GRANT] Skipped: no customer email');
      
      if (dry_run) {
        const response: GrantAccessResponse = {
          ok: true,
          status: 'dry_run',
          dry_run: true,
          dry_run_result: {
            eligible: false,
            reason: 'no_email',
            current_status: currentStatus,
          },
        };
        return new Response(JSON.stringify(response), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      
      await supabase.from('orders_v2').update({
        gc_next_retry_at: null, // Clear retry timer on skip
        meta: {
          ...((order.meta as object) || {}),
          gc_sync_status: 'skipped',
          gc_sync_error: 'No customer email',
          gc_sync_error_type: 'no_email',
          gc_synced_at: new Date().toISOString(),
          gc_next_retry_at: null,
        }
      }).eq('id', order.id);

      await supabase.from('audit_logs').insert({
        actor_user_id: order.user_id || '00000000-0000-0000-0000-000000000000',
        action: 'gc_sync_skipped',
        meta: { order_id: order.id, reason: 'no_email' },
      });

      const response: GrantAccessResponse = {
        ok: true,
        status: 'skipped',
        skipped_reason: 'no_email',
        error: 'No customer email',
        error_type: 'no_email',
      };
      return new Response(JSON.stringify(response), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // Check eligibility - no valid GC offer
    if (!isValidOfferId) {
      console.log('[GC-GRANT] Skipped: no valid GetCourse offer configured, raw value:', getcourseOfferIdRaw);
      
      if (dry_run) {
        const response: GrantAccessResponse = {
          ok: true,
          status: 'dry_run',
          dry_run: true,
          dry_run_result: {
            eligible: false,
            reason: 'no_gc_offer',
            resolved_email: customerEmail,
            current_status: currentStatus,
          },
        };
        return new Response(JSON.stringify(response), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      
      await supabase.from('orders_v2').update({
        gc_next_retry_at: null, // Clear retry timer on skip
        meta: {
          ...((order.meta as object) || {}),
          gc_sync_status: 'skipped',
          gc_sync_error: 'No GetCourse offer configured',
          gc_sync_error_type: 'no_gc_offer',
          gc_synced_at: new Date().toISOString(),
          gc_next_retry_at: null,
        }
      }).eq('id', order.id);

      await supabase.from('audit_logs').insert({
        actor_user_id: order.user_id || '00000000-0000-0000-0000-000000000000',
        action: 'gc_sync_skipped',
        meta: { order_id: order.id, reason: 'no_gc_offer' },
      });

      const response: GrantAccessResponse = {
        ok: true,
        status: 'skipped',
        skipped_reason: 'no_gc_offer',
        error: 'No GetCourse offer configured',
        error_type: 'no_gc_offer',
      };
      return new Response(JSON.stringify(response), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // Idempotency check
    if (!force && currentStatus === 'success') {
      console.log('[GC-GRANT] Already synced successfully, skipping (use force=true to retry)');
      
      if (dry_run) {
        const response: GrantAccessResponse = {
          ok: true,
          status: 'dry_run',
          dry_run: true,
          dry_run_result: {
            eligible: true,
            reason: 'already_synced',
            resolved_email: customerEmail,
            resolved_offer_id: getcourseOfferId,
            deal_number: (order.meta as any)?.gc_deal_number,
            current_status: currentStatus,
          },
        };
        return new Response(JSON.stringify(response), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      
      const response: GrantAccessResponse = {
        ok: true,
        status: 'success',
        gc_order_id: (order.meta as any)?.gc_order_id,
        gc_deal_number: (order.meta as any)?.gc_deal_number,
      };
      return new Response(JSON.stringify(response), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // Dry run - return what would happen (eligible)
    if (dry_run) {
      const response: GrantAccessResponse = {
        ok: true,
        status: 'dry_run', // Clearly indicates this is just a simulation
        dry_run: true,
        dry_run_result: {
          eligible: true,
          resolved_email: customerEmail,
          resolved_offer_id: getcourseOfferId,
          deal_number: dealNumber,
          current_status: currentStatus,
        },
      };
      console.log('[GC-GRANT] Dry run complete, eligible');
      return new Response(JSON.stringify(response), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // Record attempt in audit
    await supabase.from('audit_logs').insert({
      actor_user_id: order.user_id || '00000000-0000-0000-0000-000000000000',
      action: 'gc_sync_attempt',
      meta: { 
        order_id: order.id, 
        order_number: order.order_number,
        gc_offer_id: getcourseOfferId,
        email: customerEmail,
      },
    });

    // Call GetCourse API
    const gcResult = await sendToGetCourse(
      {
        email: customerEmail,
        phone: profile?.phone || order.customer_phone || null,
        firstName: profile?.first_name || null,
        lastName: profile?.last_name || null,
      },
      getcourseOfferId,
      order.order_number,
      Number(order.final_price) || 0,
      tariff?.code || tariff?.name || 'unknown'
    );

    // Determine error type and next retry time
    let errorType: string | null = null;
    let nextRetryAt: string | null = null;
    const currentRetryCount = ((order.meta as any)?.gc_retry_count || 0);
    
    if (gcResult.error) {
      errorType = getErrorType(gcResult.error);
      if (errorType === 'rate_limit') {
        // Set next retry for 24 hours later
        nextRetryAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      }
    }

    // Update order meta AND the real column
    await supabase.from('orders_v2').update({
      gc_next_retry_at: gcResult.success ? null : (nextRetryAt ? new Date(nextRetryAt) : null),
      meta: {
        ...((order.meta as object) || {}),
        gc_sync_status: gcResult.success ? 'success' : 'failed',
        gc_sync_error: gcResult.error || null,
        gc_sync_error_type: errorType,
        gc_order_id: gcResult.gcOrderId || (order.meta as any)?.gc_order_id || null,
        gc_deal_number: gcResult.gcDealNumber || (order.meta as any)?.gc_deal_number || null,
        gc_synced_at: new Date().toISOString(),
        gc_retry_count: gcResult.success ? 0 : currentRetryCount + 1,
        gc_next_retry_at: gcResult.success ? null : nextRetryAt,
      }
    }).eq('id', order.id);

    // Audit log success/failure
    await supabase.from('audit_logs').insert({
      actor_user_id: order.user_id || '00000000-0000-0000-0000-000000000000',
      action: gcResult.success ? 'gc_sync_success' : 'gc_sync_failed',
      meta: { 
        order_id: order.id, 
        order_number: order.order_number,
        gc_offer_id: getcourseOfferId,
        gc_order_id: gcResult.gcOrderId,
        gc_deal_number: gcResult.gcDealNumber,
        error: gcResult.error,
        error_type: errorType,
      },
    });

    const response: GrantAccessResponse = {
      ok: true,
      status: gcResult.success ? 'success' : 'failed',
      gc_order_id: gcResult.gcOrderId,
      gc_deal_number: gcResult.gcDealNumber,
      error: gcResult.error,
      error_type: errorType as any,
    };

    console.log('[GC-GRANT] Complete:', response);
    return new Response(JSON.stringify(response), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  } catch (error: any) {
    console.error('[GC-GRANT] Unexpected error:', error);
    return new Response(
      JSON.stringify({ ok: false, error: error.message, error_type: 'unknown' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
})(req);
});
