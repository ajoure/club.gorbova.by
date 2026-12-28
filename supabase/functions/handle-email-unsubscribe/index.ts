import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { copyMailUnavailable } from '../_shared/copy-provider-config.ts'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { getEmailUnsubscribe, setEmailUnsubscribe } from 'npm:@lovable.dev/email-js@0.1.0'
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors'
import { handleUnsubscribeRequest } from './handler.ts'

const SENDER_DOMAIN = 'sent.gorbova.by'

Deno.serve(async (req) => {
if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })
return withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })
  const blocked = copyMailUnavailable(corsHeaders)
  if (blocked) return blocked
  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) return Response.json({ error: 'unsubscribe_unavailable' }, { status: 503, headers: corsHeaders })
  const providerKey = Deno.env.get('LOVABLE_API_KEY')
  const options = { apiKey: providerKey || '', sendUrl: Deno.env.get('LOVABLE_SEND_URL') }
  return handleUnsubscribeRequest(req, {
    db: createClient(url, key), corsHeaders,
    providerState: providerKey ? (recipient) => getEmailUnsubscribe({ recipient, domain: SENDER_DOMAIN }, options) : undefined,
    providerUnsubscribe: providerKey ? (recipient) => setEmailUnsubscribe({ recipient, domain: SENDER_DOMAIN, subscribed: false }, options) : undefined,
  })
})(req);
})
