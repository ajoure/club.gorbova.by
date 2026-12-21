import { assertEquals, assertRejects } from 'jsr:@std/assert@1';
import { siblingCoversTelegramAccess, deletionKeepsTelegramAccess } from './delete-access-policy.ts';
const deleted = { id:'deleted',user_id:'u',products_v2:{telegram_club_id:'club'} };
const sibling = { id:'remaining',user_id:'u',status:'active',access_start_at:'2026-01-01',access_end_at:'2027-01-01',products_v2:{telegram_club_id:'club'} };
const now=Date.parse('2026-12-21');
Deno.test('remaining active subscription to same club preserves Telegram',()=>assertEquals(siblingCoversTelegramAccess(deleted,sibling,now),true));
for(const patch of [{id:'deleted'},{user_id:'other'},{status:'canceled'},{access_end_at:'2026-01-01'},{access_start_at:'2027-01-01'},{products_v2:{telegram_club_id:'other'}}])Deno.test(`no remaining coverage ${JSON.stringify(patch)}`,()=>assertEquals(siblingCoversTelegramAccess(deleted,{...sibling,...patch},now),false));
Deno.test('last subscription permits revoke',async()=>{const q:any={select:()=>q,eq:()=>q,in:()=>q,neq:()=>q,then:(resolve:any)=>Promise.resolve({data:[],error:null}).then(resolve)};assertEquals(await deletionKeepsTelegramAccess({from:()=>q},deleted),false);});
Deno.test('lookup failure stops deletion rather than revoke',async()=>{const q:any={select:()=>q,eq:()=>q,in:()=>q,neq:()=>q,then:(resolve:any)=>Promise.resolve({data:null,error:{}}).then(resolve)};await assertRejects(()=>deletionKeepsTelegramAccess({from:()=>q},deleted),Error,'delete_remaining_access_lookup_failed');});
