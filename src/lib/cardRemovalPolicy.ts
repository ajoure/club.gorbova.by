import { supabase } from '@/integrations/supabase/client';
export const installmentCardNotice = 'Рассрочка: списания по графику. По вопросам напишите в поддержку';
export const unknownCardNotice = 'Тип подписки не определён. По вопросам напишите в поддержку';
export type CardRemovalKind = 'unlinked' | 'monthly' | 'installment' | 'unknown';
const live = new Set(['active','trial','past_due','redirecting','pending']);
export async function cardRemovalKind(userId:string,methodId:string):Promise<CardRemovalKind> {
  try {
    const linked:Array<{id:string;status:string}> = [];
    for(let offset=0;;offset+=500) {
      const {data,error} = await supabase.from('subscriptions_v2').select('id,status')
        .eq('user_id',userId).eq('payment_method_id',methodId).order('id').range(offset,offset+499);
      if(error || !data) return 'unknown';
      linked.push(...data.filter(row=>live.has(row.status)));
      if(data.length<500) break;
    }
    if(!linked.length) return 'unlinked';
    let unknown=false;
    for(const sub of linked) {
      const {data,error} = await supabase.functions.invoke('subscription-self-service-policy',{body:{subscription_id:sub.id}});
      if(!error && data?.kind==='installment') return 'installment';
      if(error || data?.kind!=='monthly') unknown=true;
    }
    return unknown ? 'unknown' : 'monthly';
  } catch { return 'unknown'; }
}
export async function assertCardRemovalAllowed(userId:string,methodId:string):Promise<void> {
  const kind=await cardRemovalKind(userId,methodId);
  if(kind==='installment') throw new Error(installmentCardNotice);
  if(kind==='unknown') throw new Error(unknownCardNotice);
}
