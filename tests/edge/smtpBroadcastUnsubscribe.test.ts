import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertBroadcastEmailAllowed, appendBroadcastUnsubscribe, broadcastSuppressionSet, isBroadcastEmailSuppressed, prepareBroadcastUnsubscribe, smtpUnsubscribeToken, SuppressedBroadcastRecipient } from '../../supabase/functions/email-mass-broadcast/unsubscribePolicy';
import { handleUnsubscribeRequest } from '../../supabase/functions/handle-email-unsubscribe/handler';
import { sendEmailViaSMTP } from '../../supabase/functions/email-mass-broadcast/smtp';
import { processManualEmailBatch } from '../../supabase/functions/email-mass-broadcast/manualEmailQueue';

const storedToken = 'a'.repeat(64);
const token = smtpUnsubscribeToken(storedToken);
const email = 'reader@example.invalid';
function like(pattern: string, value: string) {
  let regex = '';
  for (let i=0;i<pattern.length;i++) {
    const c=pattern[i];
    if(c==='\\') { regex += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g,'\\$&'); continue; }
    regex += c==='%' ? '.*' : c==='_' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  }
  return new RegExp('^'+regex+'$','i').test(value);
}
function database() {
  const state: Record<string, any[]> = { suppressed_emails: [], email_unsubscribe_tokens: [] };
  let writes = 0;
  const failures = new Set<string>();
  const db = { state, failures, get writes(){ return writes; }, from(table: string) {
    let rows = state[table]; let op='select', value:any, ignore=false, start=0, end=Infinity;
    const filters:Array<(r:any)=>boolean>=[];
    const execute=()=>{
      if(failures.has(table+':'+op)) return {data:null,error:{code:'SYNTHETIC_FAILURE'}};
      let matched=rows.filter(r=>filters.every(f=>f(r))).slice(start,end);
      if(op==='insert'){writes++;const values=Array.isArray(value)?value:[value];for(const v of values)rows.push({id:'synthetic-'+rows.length,created_at:'2026-01-01',used_at:null,...v});matched=values;}
      if(op==='upsert'){writes++;for(const v of Array.isArray(value)?value:[value]){const existing=rows.find(r=>r.email===v.email);if(!existing)rows.push({id:'synthetic-'+rows.length,...v});else if(!ignore)Object.assign(existing,v);}matched=[];}
      if(op==='update'){writes++;for(const r of matched)Object.assign(r,value);}
      return {data:matched,error:null};
    };
    const q:any={ select(){return q;},eq(k:string,v:any){filters.push(r=>r[k]===v);return q;},is(k:string,v:any){filters.push(r=>(r[k]??null)===v);return q;},not(k:string,_op:string,v:any){filters.push(r=>(r[k]??null)!==v);return q;},ilike(k:string,p:string){filters.push(r=>like(p,r[k]));return q;},order(){return q;},limit(n:number){end=start+n;return q;},range(a:number,b:number){start=a;end=b+1;return q;},insert(v:any){op='insert';value=v;return q;},upsert(v:any,opts:any){op='upsert';value=v;ignore=opts?.ignoreDuplicates;return q;},update(v:any){op='update';value=v;return q;},async maybeSingle(){const r=execute();return {...r,data:r.data?.[0]??null};},then(resolve:any,reject:any){return Promise.resolve(execute()).then(resolve,reject);}};
    return q;
  }};
  return db;
}
function request(method='GET',page=false,t=token,body?:string){return new Request('https://app.example.invalid/functions/v1/handle-email-unsubscribe?token='+t+(page?'&view=page':''),{method,...(body?{body,headers:{'Content-Type':'application/x-www-form-urlencoded'}}:{})});}
function recipientDb(){const db=database();db.state.email_unsubscribe_tokens.push({id:'token-row',token:storedToken,email,used_at:null});return db;}
function smtp(db:ReturnType<typeof database>,onWrite?:(value:string)=>void){
  const commands:string[]=[];const responses=['220 hello\r\n','250 hello\r\n','334 login\r\n','334 password\r\n','235 ok\r\n','250 sender\r\n','250 recipient\r\n','354 data\r\n','250 accepted\r\n','221 bye\r\n'];
  const connect=vi.fn(async()=>({async read(buffer:Uint8Array){const chunk=new TextEncoder().encode(responses.shift()||'');buffer.set(chunk);return chunk.length;},async write(bytes:Uint8Array){const text=new TextDecoder().decode(bytes);commands.push(text);onWrite?.(text);return bytes.length;},close:vi.fn()}));
  vi.stubGlobal('Deno',{connectTls:connect});
  const params={to:email,subject:'Synthetic only',html:'<body>Message</body>',account:{id:'account',email:'sender@example.invalid',smtp_host:'smtp.example.invalid',smtp_port:465,smtp_password:'SYNTHETIC_PASSWORD',smtp_encryption:'SSL'},db,apiBase:'https://app.example.invalid'};
  return {commands,connect,params};
}
afterEach(()=>vi.unstubAllGlobals());

describe('mass SMTP recipient policy',()=>{
 it('normalizes legacy case/whitespace but does not suppress substrings or SQL wildcard addresses',async()=>{const db=database();db.state.suppressed_emails.push({email:'  READER@example.invalid  '},{email:'someone-a_b@example.invalid-more'});expect(await isBroadcastEmailSuppressed(db,' Reader@Example.invalid ')).toBe(true);expect(await isBroadcastEmailSuppressed(db,'a_b@example.invalid')).toBe(false);expect(await isBroadcastEmailSuppressed(db,'axb@example.invalid')).toBe(false);});
 it('honors previously consumed provider tokens even without a webhook suppression',async()=>{const db=database();db.state.email_unsubscribe_tokens.push({email,used_at:'2026-01-01'});await expect(assertBroadcastEmailAllowed(db,email)).rejects.toBeInstanceOf(SuppressedBroadcastRecipient);});
 it('pages suppression preflight beyond the API default page',async()=>{const db=database();db.state.suppressed_emails.push(...Array.from({length:1001},(_,i)=>({id:String(i),email:`r${i}@example.invalid`})));expect((await broadcastSuppressionSet(db)).has('r1000@example.invalid')).toBe(true);});
 it('fails closed on a policy read error before an SMTP connection',async()=>{const db=database();db.failures.add('suppressed_emails:select');const s=smtp(db);await expect(sendEmailViaSMTP(s.params)).rejects.toMatchObject({code:0,ambiguous:false});expect(s.connect).not.toHaveBeenCalled();});
 it('creates an opaque recipient-bound token without putting the address into its URLs',async()=>{const db=database();const link=await prepareBroadcastUnsubscribe(db,email,'https://app.example.invalid');expect(db.state.email_unsubscribe_tokens[0].token).toMatch(/^[0-9a-f]{64}$/);expect(link.pageUrl).not.toContain(email);expect(link.oneClickUrl).not.toContain('view=');expect(new URL(link.pageUrl).search).toBe('');expect(new URL(link.pageUrl).hash).toContain('token=');expect(await prepareBroadcastUnsubscribe(db,email,'https://app.example.invalid')).toEqual(link);expect(db.writes).toBe(1);});
 it('reuses the existing unique-email row and preserves legacy links without a migration',async()=>{const db=recipientDb();db.state.email_unsubscribe_tokens[0].token='legacy-provider-token-opaque';const link=await prepareBroadcastUnsubscribe(db,email,'https://app.example.invalid');expect(db.state.email_unsubscribe_tokens).toHaveLength(1);expect(db.state.email_unsubscribe_tokens[0].token).toBe('legacy-provider-token-opaque');expect(db.writes).toBe(0);const wrapped=new URLSearchParams(new URL(link.pageUrl).hash.slice(1)).get('token')!;const provider=vi.fn();const response=await handleUnsubscribeRequest(request('POST',false,wrapped),{db,corsHeaders:{},providerUnsubscribe:provider});expect(response.status).toBe(200);expect(provider).not.toHaveBeenCalled();expect(await isBroadcastEmailSuppressed(db,email)).toBe(true);});
 it('does not trust an editor-supplied footer marker to bypass the mandatory link',()=>{const html=appendBroadcastUnsubscribe('<body><div data-gorbova-smtp-unsubscribe="v1">fake</div></body>','https://app.example.invalid/?token=test&view=page');expect(html).toContain('token=test&amp;view=page');expect(html).toContain('отпишитесь');expect(html.indexOf('отпишитесь')).toBeLessThan(html.indexOf('</body>'));});
});

describe('anonymous unsubscribe confirmation',()=>{
 it('GET is read-only and discloses neither recipient nor token',async()=>{const db=recipientDb();const response=await handleUnsubscribeRequest(request(),{db,corsHeaders:{}});const body=await response.text();expect(JSON.parse(body)).toEqual({valid:true});expect(body).not.toContain(email);expect(body).not.toContain(token);expect(response.headers.get('referrer-policy')).toBe('no-referrer');expect(response.headers.get('cache-control')).toContain('no-store');expect(db.writes).toBe(0);});
 it('anonymous POST and RFC8058 one-click persist local suppression and replay safely',async()=>{const db=recipientDb();const deps={db,corsHeaders:{}};for(let i=0;i<2;i++)expect(await (await handleUnsubscribeRequest(request('POST',false,token,'List-Unsubscribe=One-Click'),deps)).json()).toEqual({success:true});expect(db.state.suppressed_emails).toHaveLength(1);expect(db.state.email_unsubscribe_tokens[0].used_at).toBeNull();expect(await isBroadcastEmailSuppressed(db,email)).toBe(true);});
 it('returns a generic unavailable response when the database throws',async()=>{const db={from(){throw Error('SYNTHETIC_PRIVATE_DETAIL');}};const response=await handleUnsubscribeRequest(request('POST'),{db,corsHeaders:{}});expect(response.status).toBe(503);expect(await response.text()).not.toContain('SYNTHETIC_PRIVATE_DETAIL');});
 it('rejects unknown tokens without writes',async()=>{const db=recipientDb();expect((await handleUnsubscribeRequest(request('POST',false,'unknown'),{db,corsHeaders:{}})).status).toBe(404);expect(db.writes).toBe(0);});
 it('never reports success if suppression cannot be persisted',async()=>{const db=recipientDb();db.failures.add('suppressed_emails:upsert');expect((await handleUnsubscribeRequest(request('POST'),{db,corsHeaders:{}})).status).toBe(503);expect(db.state.email_unsubscribe_tokens[0].used_at).toBeNull();});
 it('keeps local suppression if a legacy provider stamp fails, and retry can finish',async()=>{const db=recipientDb();db.state.email_unsubscribe_tokens[0].token='legacy-provider-token';const deps={db,corsHeaders:{},providerUnsubscribe:async()=>({subscribed:false})};db.failures.add('email_unsubscribe_tokens:update');expect((await handleUnsubscribeRequest(request('POST',false,'legacy-provider-token'),deps)).status).toBe(503);expect(await isBroadcastEmailSuppressed(db,email)).toBe(true);db.failures.clear();expect((await handleUnsubscribeRequest(request('POST',false,'legacy-provider-token'),deps)).status).toBe(200);expect(db.state.email_unsubscribe_tokens[0].used_at).toBeTruthy();});
 it('SMTP opt-out leaves the old provider link usable for a later provider opt-out',async()=>{const db=recipientDb();const providerState=vi.fn(async()=>({subscribed:true})),providerUnsubscribe=vi.fn(async()=>({subscribed:false}));const deps={db,corsHeaders:{},providerState,providerUnsubscribe};await handleUnsubscribeRequest(request('POST'),deps);expect(db.state.email_unsubscribe_tokens[0].used_at).toBeNull();const get=await handleUnsubscribeRequest(request('GET',false,storedToken),deps);expect(await get.json()).toEqual({valid:true});expect(providerState).toHaveBeenCalledOnce();expect((await handleUnsubscribeRequest(request('POST',false,storedToken),deps)).status).toBe(200);expect(providerUnsubscribe).toHaveBeenCalledOnce();expect(db.state.email_unsubscribe_tokens[0].used_at).toBeTruthy();});
 it('does not overwrite bounce suppression, call a provider, or need admin auth for SMTP tokens',async()=>{const db=recipientDb();db.state.suppressed_emails.push({email,reason:'bounce'});const provider=vi.fn();await handleUnsubscribeRequest(request('POST'),{db,corsHeaders:{},providerUnsubscribe:provider});expect(db.state.suppressed_emails[0].reason).toBe('bounce');expect(provider).not.toHaveBeenCalled();});
 it('retains old provider links and persists local exclusion before a provider failure',async()=>{const db=recipientDb();db.state.email_unsubscribe_tokens[0].token='legacy-token';const provider=vi.fn(async()=>{throw Error('synthetic provider down');});expect((await handleUnsubscribeRequest(request('POST',false,'legacy-token'),{db,corsHeaders:{},providerUnsubscribe:provider})).status).toBe(503);expect(await isBroadcastEmailSuppressed(db,email)).toBe(true);expect(provider).toHaveBeenCalledOnce();});
});

describe('actual SMTP transport and claimed queue boundary',()=>{
 it('adds a real untracked footer and one-click MIME headers before SMTP acceptance',async()=>{const db=recipientDb();const s=smtp(db);await sendEmailViaSMTP(s.params);const data=s.commands.find(x=>x.startsWith('From:'))!;expect(data).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');expect(data).toContain('/functions/v1/handle-email-unsubscribe?token=');const base64=data.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--boundary_')[0].replace(/\s/g,'');const html=Buffer.from(base64,'base64').toString('utf8');expect(html).toContain('отпишитесь от рассылки');expect(html).toContain('/email-unsubscribe.html#token=');expect(html).not.toContain('/broadcast-track/');});
 it('does not connect for an already suppressed queued recipient',async()=>{const db=recipientDb();db.state.suppressed_emails.push({email});const s=smtp(db);const skipped=vi.fn(async()=>{}),accepted=vi.fn();const job={delivery_id:'delivery',account_id:'account',recipient:email,subject:'Synthetic',html:'old queued content',attempts:1};const result=await processManualEmailBatch([job],{now:()=>0,send:()=>sendEmailViaSMTP(s.params).then(()=>{}),skipped,accepted,settle:vi.fn(),cooldown:vi.fn()});expect(result).toMatchObject({skipped:1,accepted:0,failed:0});expect(s.connect).not.toHaveBeenCalled();expect(skipped).toHaveBeenCalledOnce();expect(accepted).not.toHaveBeenCalled();});
 it('rechecks opt-out after SMTP authentication but before recipient envelope or data',async()=>{const db=recipientDb();const s=smtp(db,(value)=>{if(value.startsWith('AUTH LOGIN'))db.state.suppressed_emails.push({email});});await expect(sendEmailViaSMTP(s.params)).rejects.toBeInstanceOf(SuppressedBroadcastRecipient);expect(s.commands.some(x=>x.startsWith('MAIL FROM:')||x.startsWith('RCPT TO:')||x==='DATA\r\n')).toBe(false);});
 it('does not send remaining claimed jobs when suppression journaling fails',async()=>{const jobs=[{delivery_id:'a',account_id:'x',recipient:email,subject:'',html:'',attempts:1},{delivery_id:'b',account_id:'x',recipient:email,subject:'',html:'',attempts:1}];const send=vi.fn(async()=>{throw new SuppressedBroadcastRecipient();}),settle=vi.fn();await expect(processManualEmailBatch(jobs,{now:()=>0,send,skipped:async()=>{throw Error('journal failed');},accepted:vi.fn(),settle,cooldown:vi.fn()})).rejects.toThrow('journal failed');expect(send).toHaveBeenCalledOnce();expect(settle).toHaveBeenCalledWith(jobs[1],'queued');});
});
