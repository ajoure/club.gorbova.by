// Enabling GetCourse would activate external deal sends. Keep closed until a
// separately authorized release changes this reviewed server-side constant.
export const PAID_GETCOURSE_RELEASED: boolean = false;
export type PaidEffectRequest = { telegram: boolean; getcourse: boolean; notifyCustomer: boolean };
export function buildPaidFulfillmentEffects(requested: PaidEffectRequest) {
  return [
    { stage: 'secondary' },
    ...(requested.telegram ? [{ stage: 'telegram', payload: { notify_customer: requested.notifyCustomer } }] : []),
    ...(PAID_GETCOURSE_RELEASED && requested.getcourse ? [{ stage: 'getcourse' }] : []),
    { stage: 'documents' }, { stage: 'notification' },
  ];
}
