import {describe,it,expect} from 'vitest';
import {canShowBepaidCancellation} from './subscriptionCancellation';
const base={isExpired:false,isCanceled:false,isStripe:false};
describe('self-service cancellation eligibility',()=>{
 it.each(['active','trial','past_due','failed_attempt'])('offers cancellation for %s without changing access',status=>expect(canShowBepaidCancellation({...base,status})).toBe(true));
 it.each(['past_due','failed_attempt'])('can stop provider retries after paid access expires: %s',status=>expect(canShowBepaidCancellation({...base,status,isExpired:true})).toBe(true));
 it.each(['active','trial','pending','canceled','expired','superseded'])('does not reopen terminal, unpaid or expired access: %s',status=>expect(canShowBepaidCancellation({...base,status,isExpired:true})).toBe(false));
 it.each([true,null])('retains the Stripe/unknown-provider guard %s',isStripe=>expect(canShowBepaidCancellation({...base,status:'past_due',isStripe})).toBe(false));
 it('retains the completed cancellation guard',()=>expect(canShowBepaidCancellation({...base,status:'failed_attempt',isCanceled:true})).toBe(false));
});
