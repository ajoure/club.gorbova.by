import { describe, it, expect } from 'vitest';
import { adminInstallmentLinkError as check } from '../../supabase/functions/admin-create-public-link/installment-validation';
import { ZG27_PRODUCT_ID, ZG27_TIERS } from '../../supabase/functions/_shared/zg27-policy';
const base = {productId:'other',tariffId:'other',installment:true,totalMinor:59333,offerTotalMinor:89000,cycles:2};
describe('creation-only manual installment guard',()=>{
 it('rejects fractional manual total with exact suggested whole payments',()=>expect(check(base)).toContain('594.00 BYN (2 × 297.00 BYN)'));
 it.each([59400,59200])('admits divisible manual total %s',totalMinor=>expect(check({...base,totalMinor})).toBeNull());
 it('preserves canonical bundle subtotal including addons',()=>expect(check({...base,totalMinor:100133,offerTotalMinor:100133})).toBeNull());
 it('preserves canonical offer rounding',()=>expect(check({...base,offerTotalMinor:59333})).toBeNull());
 it('preserves one-time fractional amount',()=>expect(check({...base,installment:false})).toBeNull());
 it.each([59333,59400,89000])('blocks unsupported ZG27 installment even for total %s',totalMinor=>expect(check({...base,productId:ZG27_PRODUCT_ID,totalMinor})).toContain('Остаток ZG27 берётся не общей ссылкой'));
 it('also recognizes ZG27 tariff',()=>expect(check({...base,tariffId:ZG27_TIERS.repeat.tariffId})).toContain('ZG27'));
 it('does not block ZG27 full-payment path',()=>expect(check({...base,productId:ZG27_PRODUCT_ID,installment:false})).toBeNull());
});
