import {type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {useAuth} from '@/contexts/AuthContext';
import {cardRemovalKind,installmentCardNotice,unknownCardNotice} from '@/lib/cardRemovalPolicy';
export function CardRemovalControls({methodId,children}:{methodId:string;children:ReactNode}) {
  const {user}=useAuth();
  const {data,isLoading,isFetching,isError}=useQuery({queryKey:['card-removal-policy',user?.id,methodId],enabled:Boolean(user),staleTime:0,
    queryFn:()=>cardRemovalKind(user!.id,methodId)});
  if(!isLoading && !isFetching && !isError && (data==='monthly' || data==='unlinked')) return <>{children}</>;
  return <p className="text-sm text-muted-foreground">{data==='installment' ? installmentCardNotice : unknownCardNotice}</p>;
}
