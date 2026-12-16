/** A durable paid hold is an accepted callback, never proof of granted access. */
export function isPaidFulfillmentHold(value:unknown):boolean {
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const result=value as Record<string,unknown>;
 if(['legacy_window_unproven','missing_projection','receipt_identity_mismatch'].includes(String(result.reason))&&(result.manual_review===true||result.kind==='manual_review'))return true;
 return isPaidFulfillmentHold(result.outcome)||isPaidFulfillmentHold(result.grant_result);
}
export function paidFulfillmentHoldAck(reason:unknown='legacy_window_unproven'){
 return {accepted:true,manual_review:true,skipped:true,reason:['missing_projection','receipt_identity_mismatch'].includes(String(reason))?String(reason):'legacy_window_unproven'};
}

export function paidFulfillmentHoldReason(value:unknown):string {
 if(!value||typeof value!=='object'||Array.isArray(value))return 'legacy_window_unproven';
 const result=value as Record<string,unknown>;
 if(result.reason==='receipt_identity_mismatch')return 'receipt_identity_mismatch';
 if(result.reason==='missing_projection')return 'missing_projection';
 if(result.reason==='legacy_window_unproven')return 'legacy_window_unproven';
 return isPaidFulfillmentHold(result.outcome)?paidFulfillmentHoldReason(result.outcome):paidFulfillmentHoldReason(result.grant_result);
}

/** Internal control flow: accepted durable hold, not an execution failure. */
export class PaidFulfillmentReviewError extends Error {
 constructor(readonly reason:string){super(reason);this.name='PaidFulfillmentReviewError';}
}
