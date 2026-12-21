import { assertEquals } from 'jsr:@std/assert@1';
import { proveOneTimeDuplicate } from './replay_guard.ts';
const order={status:'paid',id:'o',user_id:'u',product_id:'p',tariff_id:'t',meta:{payment_flow:'admin_one_time'}};
const row={id:'a',order_id:'o',user_id:'u',product_id:'p',tariff_id:'t',status:'active',access_start_at:'2026-12-21',access_end_at:'2027-01-21',created_at:'2026-12-21T12:15:44Z',meta:{granted_by:'grant-access-for-order',initial_order_id:'o'}};
const twin={...row,id:'b',created_at:'2026-12-21T12:15:44.177Z'};
Deno.test('active twins select earliest without a write',()=>assertEquals(proveOneTimeDuplicate(order,[row,twin],[])?.id,'a'));
Deno.test('canceled twin does not destroy remaining source',()=>assertEquals(proveOneTimeDuplicate(order,[row,{...twin,status:'canceled',access_end_at:'2026-12-21'}],[])?.id,'a'));
for(const patch of [{user_id:'other'},{tariff_id:'other'},{status:'revoked'},{access_start_at:'2026-12-20'},{created_at:'2026-12-20'},{meta:{...row.meta,manual_access_edit_last_at:''}}])Deno.test(`unproven twin ${JSON.stringify(patch)}`,()=>assertEquals(proveOneTimeDuplicate(order,[row,{...twin,...patch}],[]),null));
Deno.test('provider chain remains fail closed',()=>assertEquals(proveOneTimeDuplicate(order,[row,twin],[{}]),null));
