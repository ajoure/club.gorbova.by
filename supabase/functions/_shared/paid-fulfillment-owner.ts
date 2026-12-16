export interface AtomicPaidFulfillment {
  owner:'paid_primary';operation_id:string;kind:'committed'|'replay'|'legacy_fulfilled';
  subscription_id:string|null;
}
export function atomicPaidFulfillment(value:unknown):AtomicPaidFulfillment|null {
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const marker=(value as Record<string,unknown>).paid_fulfillment;
  if(!marker||typeof marker!=='object'||Array.isArray(marker))return null;
  const m=marker as Record<string,unknown>;
  if(m.owner!=='paid_primary'||typeof m.operation_id!=='string'||!m.operation_id||
    !['committed','replay','legacy_fulfilled'].includes(String(m.kind))||
    !(m.subscription_id===null||typeof m.subscription_id==='string'))return null;
  return m as unknown as AtomicPaidFulfillment;
}
