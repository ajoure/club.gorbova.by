import { readFileSync } from 'node:fs';
import { inspectAuthSource } from '../verify-auth-mutation-ingress.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wrapEntrypoint } from '../wrap_copy_functions.mjs';
test('wrap only the actual entrypoint argument, preserve options and SDK-created handlers', () => {
 for (const source of ['Deno.serve(async req => new Response("ok"));','serve(handler,{port:8080});','Deno.serve(createHandler(server,{functionName:"mcp"}));']) {
  const result=wrapEntrypoint(source);
  assert.equal(result.split('__copyPreviewGuard(').length,2);
  assert.match(result,/copy-preview-access.ts/);
  assert.throws(()=>wrapEntrypoint(result),/drift/);
 }
 assert.throws(()=>wrapEntrypoint('function dead(){Deno.serve(handler)}'),/drift/);
 assert.throws(()=>wrapEntrypoint('serve(a);serve(b);'),/drift/);
});

test('copy QA auth ingress passes the unchanged canonical verifier',()=>{
 const source=readFileSync(new URL('../copy-runtime/CopyQaApplicationGate.tsx',import.meta.url),'utf8');
 assert.deepEqual(inspectAuthSource('src/copy-preview/CopyQaApplicationGate.tsx',source),[]);
});
test('canonical verifier still rejects raw SDK session mutation in QA export',()=>{
 const source='import {supabase} from "../integrations/supabase/client";supabase.auth.setSession({access_token:"synthetic",refresh_token:"synthetic"});';
 assert.ok(inspectAuthSource('src/copy-preview/CopyQaApplicationGate.tsx',source).some(x=>x.code==='RAW_AUTH_MUTATION'));
});

test('export API env adapter binds literal and dynamic reads without changing strings or source guards', async () => {
  const { bindCopyApiKeys } = await import('../wrap_copy_functions.mjs');
  const original = `const a=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'); const b=Deno.env.get(name); const note="Deno.env.get('x')";`;
  const out=bindCopyApiKeys(original,'../_shared/copy-api-keys.ts');
  assert.ok(out.includes("__copyRuntimeEnv('SUPABASE_SERVICE_ROLE_KEY')"));
  assert.ok(out.includes('__copyRuntimeEnv(name)'));
  assert.ok(out.includes(`const note="Deno.env.get('x')"`));
  assert.throws(()=>bindCopyApiKeys(out,'./again.ts'));
});

test('export adapter preserves JSX in shared templates', async()=>{
 const {bindCopyApiKeys}=await import('../wrap_copy_functions.mjs');
 const source="const sender=Deno.env.get('SENDER'); export default () => <div>{sender}</div>;";
 const result=bindCopyApiKeys(source,'./copy-api-keys.ts','template.tsx');
 assert.ok(result.includes('<div>{sender}</div>'));
 assert.ok(result.includes("__copyRuntimeEnv('SENDER')"));
});
