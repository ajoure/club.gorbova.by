// No --allow-net: these fixtures cannot dispatch any provider request.
import { authenticateBepaidWebhookRequest } from '../../supabase/functions/_shared/bepaid-webhook-auth.ts';
const credentials = { shopId:'synthetic-shop',secretKey:'synthetic-not-a-provider-key',publicKey:null };
const body='{"transaction":{"test":true,"status":"successful","uid":"synthetic-only"}}';
function assert(value: unknown) { if (!value) throw new Error('synthetic_provider_contract_failed'); }
Deno.test('bePaid synthetic Basic credentials accept exact match and reject wrong/missing headers', async () => {
 const request=(authorization='')=>new Request('https://provider-test.invalid',{headers:{authorization}});
 assert((await authenticateBepaidWebhookRequest(request('Basic '+btoa(credentials.shopId+':'+credentials.secretKey)),body,credentials)).ok);
 for (const header of ['', 'Basic '+btoa('synthetic-shop:wrong'), 'Basic invalid']) assert(!(await authenticateBepaidWebhookRequest(request(header),body,credentials)).ok);
});
Deno.test('bePaid RSA signature binds the exact raw body, without network or persistent keys', async () => {
 const keys=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
 const pub=new Uint8Array(await crypto.subtle.exportKey('spki',keys.publicKey));
 const publicKey=btoa(String.fromCharCode(...pub));
 const signature=new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',keys.privateKey,new TextEncoder().encode(body)));
 const req=new Request('https://provider-test.invalid',{headers:{'Content-Signature':btoa(String.fromCharCode(...signature))}});
 assert((await authenticateBepaidWebhookRequest(req,body,{...credentials,publicKey})).ok);
 assert(!(await authenticateBepaidWebhookRequest(req,body+' ',{...credentials,publicKey})).ok);
 assert(!(await authenticateBepaidWebhookRequest(req,body,credentials)).ok);
});
