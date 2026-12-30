import {listPendingInstallments} from './pending-installments.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { subscriptionKind } from '../_shared/subscription-self-service.ts';
const headers = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'authorization, apikey, content-type, x-client-info','Content-Type':'application/json'};
Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null,{headers});
  if (req.method !== 'POST') return new Response(null,{status:405,headers});
  const db = createClient(Deno.env.get('SUPABASE_URL')!,Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const token = req.headers.get('Authorization')?.replace(/^Bearer /,'');
  if (!token) return new Response(null,{status:401,headers});
  const {data,error} = await db.auth.getUser(token);
  if(error || !data.user) return new Response(null,{status:401,headers});
  try {
    const body = await req.json();
    if(body.action==='pending-installments') {
      try { return new Response(JSON.stringify({items:await listPendingInstallments(db,data.user.id)}),{headers}); }
      catch { return new Response(JSON.stringify({error:'pending_installments_unavailable'}),{status:503,headers}); }
    }
    const kind = await subscriptionKind(db,{userId:data.user.id,subscriptionId:body.subscription_id,providerId:body.provider_subscription_id});
    return new Response(JSON.stringify({kind}),{headers});
  } catch { return new Response(JSON.stringify({kind:'unknown'}),{headers}); }
});
