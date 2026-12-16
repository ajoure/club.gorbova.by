import {loadPaidPrimaryExpected,type SnapshotSource} from './paid_primary_snapshot.ts';
import {planPaidPrimaryRecords,type PaidPrimaryRecordContext} from './paid_primary_records.ts';
import {commitPaidPrimaryPlan,type PaidPrimaryCommitResult} from './paid_primary_plan.ts';

/** Caller auth/routing is enforced before entry; all effects become durable intents. */
export async function prepareAndCommitPaidPrimary(
  db:any, source:SnapshotSource, context:PaidPrimaryRecordContext,
  requested:{telegram:boolean;getcourse:boolean;notifyCustomer:boolean},
):Promise<PaidPrimaryCommitResult> {
  const expected=await loadPaidPrimaryExpected(db,source);
  const plan=planPaidPrimaryRecords(expected,context);
  // Only stable lineage and resolved flags are persisted, never JWTs, payment
  // tokens, response bodies, user-supplied SQL or an arbitrary request body.
  plan.effects=[
    {stage:'secondary'},
    ...(requested.telegram?[{stage:'telegram',payload:{notify_customer:requested.notifyCustomer}}]:[]),
    ...(requested.getcourse?[{stage:'getcourse'}]:[]),
    {stage:'documents'}, {stage:'notification'},
  ];
  return await commitPaidPrimaryPlan(db,{orderId:source.orderId,receiptId:source.receiptId,
    productId:source.productId,expected,plan});
}
