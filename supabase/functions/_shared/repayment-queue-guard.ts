/** Dedicated repayment receipts must never enter a new-sale/access repair. */
export function isRepaymentQueueItem(item: any): boolean {
  const body=item?.raw_payload||{};
  return [item?.tracking_id,body.tracking_id,body.transaction?.tracking_id,body.subscription?.tracking_id]
    .some(v=>typeof v==='string'&&v.startsWith('repayment:'))
    ||[body.additional_data,body.transaction?.additional_data,body.order?.additional_data,body.subscription?.additional_data]
      .some(v=>typeof v?.repayment_link_id==='string'&&v.repayment_link_id.length>0);
}
