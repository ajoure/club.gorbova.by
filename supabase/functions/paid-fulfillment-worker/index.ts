import { createClient } from 'npm:@supabase/supabase-js@2';
import { createPaidFulfillmentWorker } from './handler.ts';
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
function createDb() {
  const url = Deno.env.get('SUPABASE_URL');
  if (!url || !serviceKey) throw new Error('paid_worker_environment_missing');
  return createClient(url, serviceKey, { auth: { persistSession: false } });
}
Deno.serve(createPaidFulfillmentWorker({ serviceKey, db: createDb,
  verifyRealtimeCredential: async (candidate) => {
    const { data, error } = await createDb().rpc('verify_bepaid_webhook_realtime_queue_cron_secret', { _candidate: candidate });
    return !error && data === true;
  },
}));
