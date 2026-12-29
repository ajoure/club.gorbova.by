import { type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
export function SubscriptionSelfServiceControls({subscriptionId,providerId,children,notice=true,showUnknown=true}: {subscriptionId?:string;providerId?:string;children:ReactNode;notice?:boolean;showUnknown?:boolean}) {
  const {user} = useAuth();
  const {data,isLoading} = useQuery({
    queryKey:['subscription-self-service-policy',user?.id,subscriptionId,providerId],
    enabled:Boolean(user && (subscriptionId || providerId)),
    queryFn:async()=>{
      const {data,error} = await supabase.functions.invoke('subscription-self-service-policy',{body:{subscription_id:subscriptionId,provider_subscription_id:providerId}});
      if(error) throw error;
      return data?.kind as string | undefined;
    },
    staleTime:0,
  });
  if(data === 'monthly') return <>{children}</>;
  if(!notice || (!showUnknown && data !== 'installment')) return null;
  return <p className="text-sm text-muted-foreground">{isLoading ? 'Проверяем тип подписки…' : data === 'installment' ? 'Рассрочка: списания по графику. По вопросам напишите в поддержку' : 'Тип подписки не определён. По вопросам напишите в поддержку'}</p>;
}
