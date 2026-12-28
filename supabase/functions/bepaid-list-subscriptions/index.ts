import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// PATCH-I+: Hosts matrix for fallback
const BEPAID_HOSTS = ['api.bepaid.by', 'merchant.bepaid.by'];

// PATCH-I++: Paths matrix for list/details
const LIST_PATHS = [
  '/subscriptions',
  '/api/subscriptions',
  '/v2/subscriptions',
];

const DETAIL_PATHS = [
  '/subscriptions',
  '/api/subscriptions',
  '/v2/subscriptions',
];

// PATCH-H/J: Centralized status normalization
function normalizeStatus(status: string | undefined): string {
  if (!status) return 'unknown';
  if (status === 'cancelled') return 'canceled';
  return status;
}

interface BepaidSubscription {
  id: string;
  status: string;
  state?: string;
  plan?: {
    title?: string;
    amount?: number;
    currency?: string;
    interval?: string;
    trial_period?: number;
  };
  created_at?: string;
  next_billing_at?: string;
  credit_card?: {
    last_4?: string;
    brand?: string;
    holder?: string;
  };
  customer?: {
    email?: string;
    first_name?: string;
    last_name?: string;
  };
  last_transaction?: {
    uid?: string;
    status?: string;
  };
  _details_missing?: boolean;
}

interface SubscriptionWithLink {
  id: string;
  status: string;
  plan_title: string;
  plan_amount: number;
  plan_currency: string;
  customer_email: string;
  customer_name: string;
  card_last4: string;
  card_brand: string;
  created_at: string;
  next_billing_at: string;
  linked_subscription_id: string | null;
  linked_user_id: string | null;
  linked_profile_name: string | null;
  is_linked_full: boolean;
  snapshot_state?: string;
  snapshot_at?: string;
  cancellation_capability?: string;
  needs_support?: boolean;
  details_missing?: boolean;
  linked_order_id?: string | null;
  linked_order_number?: string | null;
  linked_payment_id?: string | null;
  linked_provider_payment_id?: string | null;
  // PATCH-2: payment source tracking
  payment_id_source?: string;
  provider_payment_id_raw?: string | null;
  canceled_at?: string | null;
  // PATCH-SV2-ORDER: conflict diagnostics (read-only)
  link_conflict?: boolean;
  meta_order_id?: string | null;
  sv2_order_id?: string | null;
  // Internal fields for stats (stripped before response)
  _sv2_order_unresolved?: boolean;
  _linked_order_id_old?: string | null;
}

interface CredentialsResult {
  shopId: string;
  secretKey: string;
  source: 'integration_instance_only';
  instanceStatus?: string;
}

interface HostAttempt {
  host: string;
  path: string;
  status: number;
  items_count?: number;
  body_preview?: string;
}

// PATCH-I+: Credentials ONLY from integration_instances (no env fallback)
async function getBepaidCredentialsStrict(supabase: any): Promise<CredentialsResult | null> {
  const { data: instance } = await supabase
    .from('integration_instances')
    .select('config, status')
    .eq('provider', 'bepaid')
    .in('status', ['active', 'connected'])
    .maybeSingle();

  const shopIdFromInstance = instance?.config?.shop_id;
  const secretFromInstance = instance?.config?.secret_key;
  
  if (shopIdFromInstance && secretFromInstance) {
    console.log(`[bepaid-list-subs] Using creds from integration_instances only: shop_id=${shopIdFromInstance}, status=${instance?.status}`);
    return { 
      shopId: String(shopIdFromInstance), 
      secretKey: String(secretFromInstance),
      source: 'integration_instance_only',
      instanceStatus: instance?.status
    };
  }

  // PATCH-I+: NO env fallback - strict mode
  return null;
}

// PATCH-I++: Multi-host/path details fetch
async function fetchDetailsMultiPath(id: string, authString: string): Promise<{ data: BepaidSubscription | null; attempts: HostAttempt[] }> {
  const attempts: HostAttempt[] = [];
  
  for (const host of BEPAID_HOSTS) {
    for (const basePath of DETAIL_PATHS) {
      const url = `https://${host}${basePath}/${id}`;
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Basic ${authString}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
        });
        
        let bodyPreview = '';
        if (!response.ok) {
          const text = await response.text();
          bodyPreview = text.slice(0, 100);
        }
        
        attempts.push({ host, path: basePath, status: response.status, body_preview: bodyPreview });
        
        if (response.ok) {
          const data = await response.json();
          const sub = data.subscription || data;
          if (sub?.id) {
            return { data: sub, attempts };
          }
        }
      } catch (e) {
        attempts.push({ host, path: basePath, status: 0, body_preview: String(e).slice(0, 100) });
      }
    }
  }
  
  return { data: null, attempts };
}

// PATCH-U3: Multi-page list fetch with pagination
async function fetchListAllPages(authString: string, maxPages: number = 100): Promise<{ items: BepaidSubscription[]; attempts: HostAttempt[]; truncated: boolean }> {
  const attempts: HostAttempt[] = [];
  const allItems: BepaidSubscription[] = [];
  const seenIds = new Set<string>();
  let truncated = false;
  
  for (const host of BEPAID_HOSTS) {
    for (const basePath of LIST_PATHS) {
      let page = 1;
      let foundItems = true;
      
      while (foundItems && page <= maxPages) {
        const url = `https://${host}${basePath}?page=${page}&per_page=50`;
        
        try {
          const response = await fetch(url, {
            method: 'GET',
            headers: {
              Authorization: `Basic ${authString}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
          });
          
          attempts.push({ host, path: `${basePath}?page=${page}`, status: response.status, items_count: 0 });
          
          if (response.ok) {
            const rawText = await response.text();
            let data: any;
            try { data = JSON.parse(rawText); } catch { data = {}; }
            const subs = data.subscriptions || data.data || [];
            
            if (Array.isArray(subs) && subs.length > 0) {
              attempts[attempts.length - 1].items_count = subs.length;
              
              for (const sub of subs) {
                if (sub?.id && !seenIds.has(sub.id)) {
                  seenIds.add(sub.id);
                  allItems.push(sub);
                }
              }
              
              page++;
              // If less than 50 items, we've reached the end
              if (subs.length < 50) {
                foundItems = false;
              }
            } else {
              // PATCH: Log empty response for diagnostics (no PII)
              const keys = typeof data === 'object' && data ? Object.keys(data).join(',') : 'non-object';
              console.warn(`[bepaid-list-subs] API returned 0 items. host=${host}, path=${basePath}, page=${page}, status=${response.status}, response_keys=${keys}, body_len=${rawText.length}, preview=${rawText.slice(0, 200)}`);
              foundItems = false;
            }
          } else {
            // PATCH: Log non-OK response
            const errText = await response.text().catch(() => '');
            console.warn(`[bepaid-list-subs] API non-OK. host=${host}, path=${basePath}, page=${page}, status=${response.status}, body=${errText.slice(0, 200)}`);
            foundItems = false;
          }
        } catch (e) {
          attempts.push({ host, path: `${basePath}?page=${page}`, status: 0, body_preview: String(e).slice(0, 50) });
          foundItems = false;
        }
      }

      if (foundItems && page > maxPages) {
        truncated = true;
        console.error(`[bepaid-list-subs] Pagination safety limit reached. host=${host}, path=${basePath}, max_pages=${maxPages}, items=${allItems.length}`);
      }
      
      // If we got items from this host/path combo, return
      if (allItems.length > 0) {
        return { items: allItems, attempts, truncated };
      }
    }
  }
  
  return { items: allItems, attempts, truncated };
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

    // Auth check - only admins
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return new Response(JSON.stringify({ error: 'Invalid token' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const [{ data: hasAdmin }, { data: hasSuperAdmin }] = await Promise.all([
      supabase.rpc('has_role_v2', { _user_id: user.id, _role_code: 'admin' }),
      supabase.rpc('has_role_v2', { _user_id: user.id, _role_code: 'super_admin' }),
    ]);

    const isAdmin = hasAdmin === true || hasSuperAdmin === true;
    if (!isAdmin) {
      return new Response(JSON.stringify({ error: 'Admin access required' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const url = new URL(req.url);
    const maxDetailsLimit = Math.min(parseInt(url.searchParams.get('limit') || '60'), 100);

    // PATCH-I+: Strict credentials from integration_instances only
    const credentials = await getBepaidCredentialsStrict(supabase);
    if (!credentials) {
      console.error('[bepaid-list-subs] No credentials found in integration_instances');
      return new Response(JSON.stringify({ 
        subscriptions: [], 
        stats: { total: 0, active: 0, trial: 0, canceled: 0, orphans: 0, linked: 0 }, 
        error: 'Учетные данные bePaid не настроены в интеграциях',
        debug: {
          creds_source: 'none',
          shop_id_present: false,
          secret_present: false,
        }
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const authString = btoa(`${credentials.shopId}:${credentials.secretKey}`);

    // PATCH-U3: DB-first - Load ALL provider_subscriptions as base layer
    const { data: providerSubs } = await supabase
      .from('provider_subscriptions')
      .select('provider_subscription_id, subscription_v2_id, user_id, profile_id, meta, state, next_charge_at, card_brand, card_last4, amount_cents, currency, interval_days, raw_data, updated_at, created_at')
      .eq('provider', 'bepaid');

    const providerSubsMap = new Map<string, any>();
    for (const ps of providerSubs || []) {
      providerSubsMap.set(ps.provider_subscription_id, ps);
    }

    // PATCH P2.10: Fetch plan title + next_charge from subscriptions_v2 + products + tariffs
    // NOTE: No FK from subscriptions_v2 to products_v2/tariffs, so separate queries needed
    const v2Ids = [...new Set(
      (providerSubs || []).map(ps => ps.subscription_v2_id).filter(Boolean) as string[]
    )];
    const subV2DetailsMap = new Map<string, { product_name: string | null; tariff_name: string | null; next_charge_at: string | null; access_end_at: string | null; order_id: string | null }>();

    // Batch fetch (STOP-guard: max 500 per batch)
    const V2_BATCH_SIZE = 500;
    for (let i = 0; i < v2Ids.length; i += V2_BATCH_SIZE) {
      const batch = v2Ids.slice(i, i + V2_BATCH_SIZE);
      const { data: v2Rows } = await supabase
        .from('subscriptions_v2')
        .select('id, next_charge_at, access_end_at, product_id, tariff_id, order_id')
        .in('id', batch);

      if (!v2Rows || v2Rows.length === 0) continue;

      // Collect product_ids and tariff_ids for separate lookups
      const productIds = [...new Set(v2Rows.map(r => r.product_id).filter(Boolean) as string[])];
      const tariffIds = [...new Set(v2Rows.map(r => r.tariff_id).filter(Boolean) as string[])];

      // Parallel fetch products and tariffs names
      const [{ data: products }, { data: tariffs }] = await Promise.all([
        productIds.length > 0 
          ? supabase.from('products_v2').select('id, name').in('id', productIds) 
          : { data: [] as { id: string; name: string }[] },
        tariffIds.length > 0 
          ? supabase.from('tariffs').select('id, name').in('id', tariffIds) 
          : { data: [] as { id: string; name: string }[] },
      ]);

      const productMap = new Map((products || []).map(p => [p.id, p.name]));
      const tariffMap = new Map((tariffs || []).map(t => [t.id, t.name]));

      for (const v2 of v2Rows) {
        subV2DetailsMap.set(v2.id, {
          product_name: v2.product_id ? productMap.get(v2.product_id) || null : null,
          tariff_name: v2.tariff_id ? tariffMap.get(v2.tariff_id) || null : null,
          next_charge_at: v2.next_charge_at,
          access_end_at: v2.access_end_at,
          order_id: v2.order_id || null,
        });
      }
    }
    console.log(`[bepaid-list-subs] PATCH P2.10: loaded ${subV2DetailsMap.size} v2 details for ${v2Ids.length} ids (batches: ${Math.ceil(v2Ids.length / V2_BATCH_SIZE)})`);

    // PATCH-SV2-ORDER: Bulk-load orders by sv2.order_id for direct chain resolution
    const sv2OrderIds = [...new Set(
      [...subV2DetailsMap.values()].map(d => d.order_id).filter(Boolean) as string[]
    )];
    const v2OrderIdMap = new Map<string, { order_id: string; order_number: string | null }>();
    if (sv2OrderIds.length > 0) {
      for (let i = 0; i < sv2OrderIds.length; i += V2_BATCH_SIZE) {
        const batch = sv2OrderIds.slice(i, i + V2_BATCH_SIZE);
        const { data: v2Orders } = await supabase
          .from('orders_v2')
          .select('id, order_number')
          .in('id', batch);
        for (const o of v2Orders || []) {
          v2OrderIdMap.set(o.id, { order_id: o.id, order_number: o.order_number });
        }
      }
    }
    console.log(`[bepaid-list-subs] PATCH-SV2-ORDER: loaded ${v2OrderIdMap.size} orders by sv2.order_id (requested: ${sv2OrderIds.length})`);

    // PATCH-3: Track sv2 loaded stats for gap analysis
    let sv2LoadedTotal = subV2DetailsMap.size;
    let sv2LoadedNoOrder = [...subV2DetailsMap.values()].filter(d => !d.order_id).length;

    // Get our DB subscriptions_v2 mappings
    const { data: dbSubs } = await supabase
      .from('subscriptions_v2')
      .select('id, user_id, meta, status')
      .not('meta->bepaid_subscription_id', 'is', null);

    const bepaidIdToOurSub = new Map<string, { id: string; user_id: string; status: string }>();
    for (const sub of dbSubs || []) {
      const bepaidId = (sub.meta as any)?.bepaid_subscription_id;
      if (bepaidId) {
        bepaidIdToOurSub.set(String(bepaidId), { id: sub.id, user_id: sub.user_id, status: sub.status });
      }
    }

    // PATCH-U4: Get linked orders via orders_v2.meta->bepaid_subscription_id
    const { data: linkedOrders } = await supabase
      .from('orders_v2')
      .select('id, order_number, meta, user_id, profile_id')
      .not('meta->bepaid_subscription_id', 'is', null);

    const bepaidIdToOrder = new Map<string, { 
      order_id: string; 
      order_number: string | null;
      user_id: string | null;
      profile_id: string | null;
    }>();
    
    for (const o of linkedOrders || []) {
      const bepaidSubId = (o.meta as any)?.bepaid_subscription_id;
      if (bepaidSubId) {
        bepaidIdToOrder.set(String(bepaidSubId), {
          order_id: o.id,
          order_number: o.order_number,
          user_id: o.user_id,
          profile_id: o.profile_id,
        });
      }
    }

    // PATCH-U4: Get payments by order_id to find linked_payment_id
    const orderIds = [...bepaidIdToOrder.values()].map(o => o.order_id).filter(Boolean);
    const { data: orderPayments } = orderIds.length > 0 ? await supabase
      .from('payments_v2')
      .select('id, order_id, provider_payment_id, status')
      .in('order_id', orderIds)
      .eq('status', 'succeeded')
      .order('created_at', { ascending: false }) : { data: [] };

    // Map order_id -> latest payment
    const orderIdToPayment = new Map<string, { payment_id: string; provider_payment_id: string | null }>();
    for (const p of orderPayments || []) {
      if (p.order_id && !orderIdToPayment.has(p.order_id)) {
        orderIdToPayment.set(p.order_id, {
          payment_id: p.id,
          provider_payment_id: p.provider_payment_id,
        });
      }
    }

    // PATCH-U4 fallback: Also check payments_v2.meta->bepaid_subscription_id
    const { data: linkedPaymentsDirect } = await supabase
      .from('payments_v2')
      .select('id, order_id, meta, profile_id, provider_payment_id, status, orders_v2(id, order_number)')
      .not('meta->bepaid_subscription_id', 'is', null);

    const bepaidIdToPaymentDirect = new Map<string, { 
      payment_id: string; 
      order_id: string | null; 
      order_number: string | null;
      profile_id: string | null;
      provider_payment_id: string | null;
    }>();
    
    for (const p of linkedPaymentsDirect || []) {
      const bepaidSubId = (p.meta as any)?.bepaid_subscription_id;
      if (bepaidSubId) {
        bepaidIdToPaymentDirect.set(String(bepaidSubId), {
          payment_id: p.id,
          order_id: p.order_id,
          order_number: (p.orders_v2 as any)?.order_number || null,
          profile_id: p.profile_id,
          provider_payment_id: p.provider_payment_id,
        });
      }
    }

    // Debug counters
    let apiListCount = 0;
    let detailsFetched = 0;
    let detailsFailed = 0;
    let dbEnriched = 0;
    const listAttempts: HostAttempt[] = [];
    const detailErrorsByStatus: Record<number, number> = {};
    const upsertedIds: string[] = [];

    // PATCH-U3: Step 1 - Fetch ALL pages from API
    const { items: apiItems, attempts: apiAttempts, truncated: apiListTruncated } = await fetchListAllPages(authString);
    listAttempts.push(...apiAttempts);
    apiListCount = apiItems.length;

    // Persist every provider row returned by the list endpoint. Previously a new
    // subscription was only inserted when it also needed a detail request. A
    // complete list item (card + next charge already present) therefore remained
    // invisible to DB-backed cards, reconciliation and cancellation tools.
    for (const sub of apiItems) {
      if (!sub?.id) continue;
      const existing = providerSubsMap.get(sub.id);
      const state = normalizeStatus(sub.state || sub.status);
      const existingMeta = (existing?.meta as Record<string, any>) || {};
      const listSnapshot = {
        ...((existingMeta?.provider_snapshot as Record<string, any>) || {}),
        state,
        next_billing_at: sub.next_billing_at,
        credit_card: sub.credit_card,
        plan: sub.plan,
        customer: sub.customer,
        last_transaction: sub.last_transaction,
        created_at: sub.created_at,
      };
      const write = {
        provider: 'bepaid',
        provider_subscription_id: sub.id,
        state,
        next_charge_at: sub.next_billing_at || existing?.next_charge_at || null,
        card_last4: sub.credit_card?.last_4 || existing?.card_last4 || null,
        card_brand: sub.credit_card?.brand || existing?.card_brand || null,
        amount_cents: sub.plan?.amount ?? existing?.amount_cents ?? null,
        currency: sub.plan?.currency || existing?.currency || 'BYN',
        raw_data: { ...((existing?.raw_data as Record<string, any>) || {}), ...sub },
        meta: {
          ...existingMeta,
          provider_snapshot: listSnapshot,
          snapshot_at: new Date().toISOString(),
          discovered_via: existingMeta.discovered_via || 'bepaid_list',
        },
        updated_at: new Date().toISOString(),
      };
      const { error: persistError } = await supabase
        .from('provider_subscriptions')
        .upsert(write, { onConflict: 'provider,provider_subscription_id' });
      if (persistError) {
        console.error(`[bepaid-list-subs] Failed to persist provider subscription ${sub.id}: ${persistError.message}`);
      } else if (!existing) {
        providerSubsMap.set(sub.id, write);
        upsertedIds.push(sub.id);
      }
    }

    // Merge API data with DB data
    const allSubscriptions: BepaidSubscription[] = [];
    const fetchedIds = new Set<string>();

    // Add API items first
    for (const sub of apiItems) {
      if (sub?.id) {
        fetchedIds.add(sub.id);
        allSubscriptions.push(sub);
      }
    }

    // PATCH-U3: Add any provider_subscriptions not in API list (DB-first)
    for (const ps of providerSubs || []) {
      const psId = ps.provider_subscription_id;
      if (!psId || fetchedIds.has(psId)) continue;
      
      // Create from DB record
      fetchedIds.add(psId);
      const rawData = ps.raw_data as any;
      const meta = ps.meta as any;
      const snapshot = meta?.provider_snapshot;
      
      allSubscriptions.push({
        id: psId,
        status: ps.state || 'unknown',
        state: ps.state,
        plan: snapshot?.plan || rawData?.plan,
        created_at: rawData?.created_at || snapshot?.created_at || ps.created_at || ps.updated_at || '',
        next_billing_at: ps.next_charge_at || snapshot?.next_billing_at,
        credit_card: {
          last_4: ps.card_last4 || snapshot?.credit_card?.last_4,
          brand: ps.card_brand || snapshot?.credit_card?.brand,
          holder: snapshot?.credit_card?.holder,
        },
        customer: snapshot?.customer || rawData?.customer,
        _details_missing: !snapshot && !rawData?.plan,
      });
      dbEnriched++;
    }

    // PATCH-U3: Enrich subscriptions that are missing next_billing_at or card data
    const needsDetails = allSubscriptions.filter(sub => {
      const ps = providerSubsMap.get(sub.id);
      const hasNextBilling = sub.next_billing_at || ps?.next_charge_at;
      const hasCard = sub.credit_card?.last_4 || ps?.card_last4;
      // Only fetch details if we're missing critical fields
      return !hasNextBilling && !hasCard && sub.status !== 'canceled' && sub.status !== 'terminated';
    }).slice(0, maxDetailsLimit);

    console.log(`[bepaid-list-subs] Need to fetch details for ${needsDetails.length} subscriptions (limit=${maxDetailsLimit})`);

    for (const sub of needsDetails) {
      const { data: detailData, attempts } = await fetchDetailsMultiPath(sub.id, authString);
      
      for (const a of attempts) {
        if (a.status !== 200 && a.status !== 0) {
          detailErrorsByStatus[a.status] = (detailErrorsByStatus[a.status] || 0) + 1;
        }
      }
      
      if (detailData) {
        detailsFetched++;
        
        // Merge detail data into subscription
        const idx = allSubscriptions.findIndex(s => s.id === sub.id);
        if (idx >= 0) {
          allSubscriptions[idx] = {
            ...allSubscriptions[idx],
            ...detailData,
            status: normalizeStatus(detailData.state || detailData.status || sub.status),
          };
        }
        
        // PATCH-U3: Save to provider_subscriptions for future DB-first reads
        const ps = providerSubsMap.get(sub.id);
        const updateData: Record<string, any> = {};
        
        if (detailData.next_billing_at && !ps?.next_charge_at) {
          updateData.next_charge_at = detailData.next_billing_at;
        }
        if (detailData.credit_card?.last_4 && !ps?.card_last4) {
          updateData.card_last4 = detailData.credit_card.last_4;
        }
        if (detailData.credit_card?.brand && !ps?.card_brand) {
          updateData.card_brand = detailData.credit_card.brand;
        }
        if (detailData.plan?.amount && !ps?.amount_cents) {
          const amountCents = detailData.plan.amount > 1000 ? detailData.plan.amount : detailData.plan.amount * 100;
          updateData.amount_cents = amountCents;
        }
        if (detailData.plan?.currency && !ps?.currency) {
          updateData.currency = detailData.plan.currency;
        }
        
        // Upsert to provider_subscriptions
        if (Object.keys(updateData).length > 0) {
          // Build snapshot for meta
          const newSnapshot = {
            state: normalizeStatus(detailData.state || detailData.status),
            next_billing_at: detailData.next_billing_at,
            credit_card: detailData.credit_card,
            plan: detailData.plan,
            customer: detailData.customer,
            last_transaction: detailData.last_transaction,
          };
          
          const existingMeta = (ps?.meta as Record<string, any>) || {};
          updateData.meta = {
            ...existingMeta,
            provider_snapshot: newSnapshot,
            snapshot_at: new Date().toISOString(),
          };
          updateData.state = normalizeStatus(detailData.state || detailData.status);
          updateData.raw_data = detailData;
          updateData.updated_at = new Date().toISOString();
          
          if (ps) {
            // Update existing
            await supabase
              .from('provider_subscriptions')
              .update(updateData)
              .eq('provider', 'bepaid')
              .eq('provider_subscription_id', sub.id);
          } else {
            // Insert new
            await supabase
              .from('provider_subscriptions')
              .upsert({
                provider: 'bepaid',
                provider_subscription_id: sub.id,
                ...updateData,
              }, { onConflict: 'provider,provider_subscription_id' });
          }
          upsertedIds.push(sub.id);
        }
      } else {
        detailsFailed++;
      }
    }

    // Get profiles for linking
    const userIds = [...new Set([
      ...[...bepaidIdToOurSub.values()].map((s) => s.user_id),
      ...(providerSubs || []).map(ps => ps.user_id).filter(Boolean),
      ...[...bepaidIdToOrder.values()].map(o => o.user_id).filter(Boolean),
    ])];
    
    const { data: profiles } = userIds.length > 0 ? await supabase
      .from('profiles')
      .select('user_id, full_name, email')
      .in('user_id', userIds) : { data: [] };

    const userIdToProfile = new Map(profiles?.map((p) => [p.user_id, { name: p.full_name, email: p.email }]) || []);

    // PATCH-1: Helper to compute linkage for a subscription (used in pre-pass and .map())
    const ACTIVE_CONTOUR = new Set(['active', 'trial', 'past_due', 'pending', 'failed_attempt']);
    
    function computeLinkage(sub: BepaidSubscription) {
      const ourSub = sub.id ? bepaidIdToOurSub.get(String(sub.id)) : undefined;
      const providerSub = providerSubsMap.get(String(sub.id));
      const linkedOrder = bepaidIdToOrder.get(String(sub.id));
      const linkedPaymentDirect = bepaidIdToPaymentDirect.get(String(sub.id));
      
      const linkedUserId = ourSub?.user_id || providerSub?.user_id || linkedOrder?.user_id || linkedPaymentDirect?.profile_id || null;
      const linkedSubId = ourSub?.id || providerSub?.subscription_v2_id || null;
      
      // SoT for linkedOrderId (same logic used in pre-pass and final .map())
      const sv2OrderId = linkedSubId ? subV2DetailsMap.get(linkedSubId)?.order_id : undefined;
      const linkedOrderFromV2 = sv2OrderId ? v2OrderIdMap.get(sv2OrderId) : undefined;
      const sv2OrderUnresolved = !!(sv2OrderId && !linkedOrderFromV2);
      const metaOrderId = linkedOrder?.order_id || linkedPaymentDirect?.order_id || null;
      const hasConflict = !!(linkedOrderFromV2 && metaOrderId && linkedOrderFromV2.order_id !== metaOrderId);
      // sv2 wins; if sv2OrderUnresolved → null (don't use meta either for this chain)
      const linkedOrderId = sv2OrderUnresolved ? null : (linkedOrderFromV2?.order_id || metaOrderId);
      
      const rawStatus = sub.state || sub.status || 'unknown';
      const normalizedStatus = normalizeStatus(rawStatus);
      const isActiveContour = ACTIVE_CONTOUR.has(normalizedStatus);
      
      return { ourSub, providerSub, linkedOrder, linkedPaymentDirect, linkedUserId, linkedSubId, sv2OrderId, linkedOrderFromV2, sv2OrderUnresolved, metaOrderId, hasConflict, linkedOrderId, normalizedStatus, isActiveContour };
    }

    // PATCH-1: Pre-pass to collect missingOrderIds (active contour, linkedOrderId!=null, linkedSubId==null)
    const missingOrderIds: string[] = [];
    let dealLinkMismatchBefore = 0;
    
    for (const sub of allSubscriptions) {
      const link = computeLinkage(sub);
      if (link.isActiveContour && link.linkedOrderId && !link.linkedSubId) {
        missingOrderIds.push(link.linkedOrderId);
        dealLinkMismatchBefore++;
      }
    }
    
    // PATCH-1: Bulk query subscriptions_v2 by order_id for recovery (NOT from subV2DetailsMap)
    const orderIdToSv2 = new Map<string, string>();
    let ambiguousOrderToSv2Count = 0;
    
    if (missingOrderIds.length > 0) {
      const uniqueMissingOrderIds = [...new Set(missingOrderIds)];
      for (let i = 0; i < uniqueMissingOrderIds.length; i += V2_BATCH_SIZE) {
        const batch = uniqueMissingOrderIds.slice(i, i + V2_BATCH_SIZE);
        const { data: sv2ByOrder } = await supabase
          .from('subscriptions_v2')
          .select('id, order_id, user_id')
          .in('order_id', batch);
        
        if (sv2ByOrder && sv2ByOrder.length > 0) {
          // PATCH-3: Track these for gap stats
          sv2LoadedTotal += sv2ByOrder.filter(r => !subV2DetailsMap.has(r.id)).length;
          sv2LoadedNoOrder += sv2ByOrder.filter(r => !r.order_id && !subV2DetailsMap.has(r.id)).length;
          
          // Group by order_id, only use 1:1 mappings (STOP-guard: >1 = ambiguous)
          const byOrderId = new Map<string, typeof sv2ByOrder>();
          for (const row of sv2ByOrder) {
            if (!row.order_id) continue;
            const existing = byOrderId.get(row.order_id) || [];
            existing.push(row);
            byOrderId.set(row.order_id, existing);
          }
          for (const [orderId, rows] of byOrderId) {
            if (rows.length === 1) {
              orderIdToSv2.set(orderId, rows[0].id);
            } else {
              ambiguousOrderToSv2Count++;
            }
          }
        }
      }
    }
    
    let subRecoveredViaOrder = 0;
    console.log(`[bepaid-list-subs] PATCH-1: deal_link_mismatch_before=${dealLinkMismatchBefore}, missingOrderIds=${[...new Set(missingOrderIds)].length}, orderIdToSv2=${orderIdToSv2.size}, ambiguous=${ambiguousOrderToSv2Count}`);

    // PATCH-3: Count ps_active_no_sv2 from already loaded data
    let psActiveNoSv2 = 0;
    for (const ps of providerSubs || []) {
      const psState = normalizeStatus(ps.state);
      if (ACTIVE_CONTOUR.has(psState) && !ps.subscription_v2_id) {
        psActiveNoSv2++;
      }
    }

    // Build result with normalized status
    const result: SubscriptionWithLink[] = allSubscriptions.map((sub) => {
      const link = computeLinkage(sub);
      const { ourSub, providerSub, linkedOrder, linkedPaymentDirect, linkedUserId, sv2OrderId, linkedOrderFromV2, sv2OrderUnresolved, metaOrderId, hasConflict, normalizedStatus, isActiveContour } = link;
      let { linkedSubId, linkedOrderId } = link;
      
      // PATCH-1: Recovery — if linkedSubId missing but linkedOrderId found, try orderIdToSv2 (active contour only)
      if (!linkedSubId && linkedOrderId && isActiveContour) {
        const recoveredSv2Id = orderIdToSv2.get(linkedOrderId);
        if (recoveredSv2Id) {
          linkedSubId = recoveredSv2Id;
          subRecoveredViaOrder++;
        }
      }
      
      // Get payment from order if exists
      const paymentFromOrder = linkedOrder?.order_id ? orderIdToPayment.get(linkedOrder.order_id) : undefined;
      
      const profile = linkedUserId ? userIdToProfile.get(linkedUserId) : null;

      // PATCH P2.10: next_billing fallback chain (API > DB provider > v2 > v2 access_end > snapshot)
      const v2Details = providerSub?.subscription_v2_id ? subV2DetailsMap.get(providerSub.subscription_v2_id) : undefined;
      const nextBillingAt = sub.next_billing_at || 
                           providerSub?.next_charge_at || 
                           v2Details?.next_charge_at ||
                           v2Details?.access_end_at ||
                           (providerSub?.meta as any)?.provider_snapshot?.next_billing_at || 
                           '';

      // Card data
      const cardLast4 = sub.credit_card?.last_4 || providerSub?.card_last4 || '';
      const cardBrand = sub.credit_card?.brand || providerSub?.card_brand || '';

      // PATCH P2.9: amount_cents is always in minor units (kopecks). Use currency exponent.
      const currencyExponent: Record<string, number> = { BYN: 100, USD: 100, EUR: 100, RUB: 100 };
      const planCurrency = sub.plan?.currency || providerSub?.currency || 'BYN';
      const planAmountRaw = providerSub?.amount_cents ?? sub.plan?.amount ?? 0;
      const divisor = currencyExponent[planCurrency] || 100;
      const planAmount = planAmountRaw / divisor;

      const providerMeta = providerSub?.meta as Record<string, any> | undefined;
      const snapshot = providerMeta?.provider_snapshot;
      
      // PATCH-TITLE: Use display_title from meta as fallback for plan title
      const displayTitleFromMeta = providerMeta?.display_title;
      const rawDataPlanTitle = (providerSub?.raw_data as any)?.plan?.title;
      
      // PATCH P2.10: Build v2 plan title from products + tariffs
      const v2ProductName = v2Details?.product_name;
      const v2TariffName = v2Details?.tariff_name;
      const v2Title = v2ProductName && v2TariffName 
        ? `${v2ProductName} — ${v2TariffName}` 
        : (v2ProductName || v2TariffName || null);

      // Extract canceled_at from bePaid data or snapshot
      const canceledAt = (sub as any).cancelled_at || (sub as any).canceled_at || 
                         snapshot?.cancelled_at || snapshot?.canceled_at || null;

      const linkedOrderNumber = linkedOrderFromV2?.order_number || linkedOrder?.order_number || linkedPaymentDirect?.order_number || null;
      
      // PATCH-2: Payment ID with safe fallback from raw_data and source tracking
      const baseLinkPaymentId = paymentFromOrder?.payment_id || linkedPaymentDirect?.payment_id || null;
      const baseProviderPaymentId = paymentFromOrder?.provider_payment_id || linkedPaymentDirect?.provider_payment_id || null;
      
      let paymentIdSource: string = 'none';
      let finalProviderPaymentId = baseProviderPaymentId;
      let providerPaymentIdRaw: string | null = null;
      
      if (paymentFromOrder?.provider_payment_id) {
        paymentIdSource = 'payments_v2.order_id';
      } else if (linkedPaymentDirect?.provider_payment_id) {
        paymentIdSource = 'payments_v2.meta';
      } else {
        // PATCH-2: Safe extract from raw_data — prefer explicit last_transaction fields, then timestamped latest
        const rawData = providerSub?.raw_data as any;
        let rawTxnUid: string | null = null;
        
        if (rawData) {
          // Prefer explicit last_transaction fields
          rawTxnUid = rawData?.last_transaction_uid || rawData?.last_transaction?.uid || null;
          
          // Fallback to transactions array — only pick latest by timestamp, never [0] blindly
          if (!rawTxnUid && Array.isArray(rawData?.transactions) && rawData.transactions.length > 0) {
            let latestTxn: any = null;
            let latestTs = '';
            for (const t of rawData.transactions) {
              const ts = t.created_at || t.paid_at || t.processed_at || '';
              if (ts && ts > latestTs) {
                latestTs = ts;
                latestTxn = t;
              }
            }
            // Only use if we found a timestamped transaction
            if (latestTxn?.uid && latestTs) {
              rawTxnUid = latestTxn.uid;
            }
            // No timestamps → don't pick [0], leave as none
          }
        }
        
        if (rawTxnUid) {
          finalProviderPaymentId = rawTxnUid;
          providerPaymentIdRaw = rawTxnUid;
          paymentIdSource = 'provider_raw';
        }
      }
      
      // Compute linked_before (old logic, meta-only) for stats comparison
      const linkedOrderIdOldLogic = linkedOrder?.order_id || linkedPaymentDirect?.order_id || null;

      return {
        id: String(sub.id),
        status: normalizedStatus,
        plan_title: sub.plan?.title || displayTitleFromMeta || rawDataPlanTitle || v2Title || 'Без названия',
        plan_amount: planAmount,
        plan_currency: sub.plan?.currency || providerSub?.currency || 'BYN',
        customer_email: sub.customer?.email || '',
        customer_name:
          [sub.customer?.first_name, sub.customer?.last_name].filter(Boolean).join(' ') || sub.credit_card?.holder || '',
        card_last4: cardLast4,
        card_brand: cardBrand,
        created_at: sub.created_at || providerSub?.created_at || providerSub?.updated_at || '',
        next_billing_at: nextBillingAt,
        linked_subscription_id: linkedSubId,
        linked_user_id: linkedUserId,
        linked_profile_name: profile?.name || profile?.email || null,
        is_linked_full: !!(linkedUserId && linkedSubId && linkedOrderId),
        snapshot_state: snapshot?.state ? normalizeStatus(snapshot.state) : undefined,
        snapshot_at: providerMeta?.snapshot_at,
        cancellation_capability: providerMeta?.cancellation_capability,
        needs_support: providerMeta?.needs_support,
        details_missing: !!(sub as any)._details_missing && !cardLast4,
        linked_order_id: linkedOrderId,
        linked_order_number: linkedOrderNumber,
        linked_payment_id: baseLinkPaymentId,
        linked_provider_payment_id: finalProviderPaymentId,
        // PATCH-2: payment source tracking (read-only, display only, does NOT affect is_linked_full)
        payment_id_source: paymentIdSource,
        ...(providerPaymentIdRaw ? { provider_payment_id_raw: providerPaymentIdRaw } : {}),
        canceled_at: canceledAt,
        // PATCH-SV2-ORDER: conflict diagnostics (read-only, no DB write)
        ...(hasConflict ? { link_conflict: true, meta_order_id: metaOrderId, sv2_order_id: sv2OrderId } : {}),
        // Internal fields for stats computation
        _sv2_order_unresolved: sv2OrderUnresolved,
        _linked_order_id_old: linkedOrderIdOldLogic,
      };
    });

    result.sort((a, b) => {
      const statusOrder: Record<string, number> = { active: 0, trial: 1, pending: 2, past_due: 3, canceled: 4 };
      const aOrder = statusOrder[a.status] ?? 5;
      const bOrder = statusOrder[b.status] ?? 5;
      if (aOrder !== bOrder) return aOrder - bOrder;
      return (a.next_billing_at || '').localeCompare(b.next_billing_at || '');
    });

    console.log(`[bepaid-list-subs] Result: ${result.length} total, API=${apiListCount}, DB-enriched=${dbEnriched}, details=${detailsFetched}/${detailsFailed}, upserted=${upsertedIds.length}`);

    // PATCH-SV2-ORDER + PATCH-1: Compute linkage diagnostics
    let chainOnly = 0, metaOnly = 0, both = 0, linkConflicts = 0, chainOnlyUnresolved = 0;
    let linkedBefore = 0, linkedAfter = 0;
    let dealLinkMismatchAfter = 0;
    for (const r of result) {
      const hasSv2Order = !!(r.linked_subscription_id && subV2DetailsMap.get(r.linked_subscription_id)?.order_id && v2OrderIdMap.has(subV2DetailsMap.get(r.linked_subscription_id)!.order_id!));
      const hasMetaOrder = !!r._linked_order_id_old;
      if (hasSv2Order && hasMetaOrder) both++;
      else if (hasSv2Order && !hasMetaOrder) chainOnly++;
      else if (!hasSv2Order && hasMetaOrder) metaOnly++;
      if ((r as any).link_conflict) linkConflicts++;
      if (r._sv2_order_unresolved) chainOnlyUnresolved++;
      if (r.linked_user_id && r.linked_subscription_id && r._linked_order_id_old) linkedBefore++;
      if (r.is_linked_full) linkedAfter++;
      // PATCH-1: deal_link_mismatch_after — active contour, linkedOrderId present but is_linked_full=false
      const rStatus = r.status;
      if (ACTIVE_CONTOUR.has(rStatus) && r.linked_order_id && !r.is_linked_full) {
        dealLinkMismatchAfter++;
      }
    }
    const recovered = linkedAfter - linkedBefore;
    console.log(`[bepaid-list-subs] PATCH-1 stats: deal_link_mismatch_before=${dealLinkMismatchBefore}, sub_recovered_via_order=${subRecoveredViaOrder}, deal_link_mismatch_after=${dealLinkMismatchAfter}, ambiguous_order_to_sv2=${ambiguousOrderToSv2Count}`);
    console.log(`[bepaid-list-subs] PATCH-SV2-ORDER stats: chain_only=${chainOnly}, meta_only=${metaOnly}, both=${both}, conflicts=${linkConflicts}, unresolved=${chainOnlyUnresolved}, linked_before=${linkedBefore}, linked_after=${linkedAfter}, recovered=${recovered}`);
    console.log(`[bepaid-list-subs] PATCH-3 stats: ps_active_no_sv2=${psActiveNoSv2}, sv2_loaded_total=${sv2LoadedTotal}, sv2_loaded_no_order=${sv2LoadedNoOrder}`);

    return new Response(
      JSON.stringify({
        subscriptions: result.map(({ _sv2_order_unresolved, _linked_order_id_old, ...rest }) => rest),
        stats: {
          total: result.length,
          active: result.filter((s) => s.status === 'active').length,
          trial: result.filter((s) => s.status === 'trial').length,
          pending: result.filter((s) => s.status === 'pending').length,
          canceled: result.filter((s) => s.status === 'canceled').length,
          not_linked: result.filter((s) => !s.is_linked_full).length,
          linked: linkedAfter,
          // PATCH-SV2-ORDER: linkage diagnostics
          chain_only: chainOnly,
          meta_only: metaOnly,
          both: both,
          link_conflicts: linkConflicts,
          chain_only_unresolved: chainOnlyUnresolved,
          linked_before: linkedBefore,
          linked_after: linkedAfter,
          recovered: recovered,
          // PATCH-1: recovery diagnostics
          deal_link_mismatch_before: dealLinkMismatchBefore,
          sub_recovered_via_order: subRecoveredViaOrder,
          deal_link_mismatch_after: dealLinkMismatchAfter,
          ambiguous_order_to_sv2_count: ambiguousOrderToSv2Count,
          // PATCH-3: gap analysis
          ps_active_no_sv2: psActiveNoSv2,
          sv2_pm_no_order: sv2LoadedNoOrder,
          sv2_order_not_in_map: chainOnlyUnresolved,
        },
        debug: {
          creds_source: credentials.source,
          integration_status: credentials.instanceStatus || null,
          shop_id_present: true,
          secret_present: true,
          hosts_tried: BEPAID_HOSTS,
          paths_tried: LIST_PATHS,
          api_list_count: apiListCount,
          api_list_complete: !apiListTruncated,
          ...(apiListTruncated ? { pagination_error: 'BEPAID_LIST_TRUNCATED' } : {}),
          db_records_count: providerSubs?.length || 0,
          db_enriched_count: dbEnriched,
          details_fetched_count: detailsFetched,
          details_failed_count: detailsFailed,
          detail_errors_by_status: detailErrorsByStatus,
          upserted_count: upsertedIds.length,
          list_attempts: listAttempts.slice(0, 10),
          result_count: result.length,
        },
      }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  } catch (e: any) {
    console.error('Error listing subscriptions:', e);
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
})(req);
});
