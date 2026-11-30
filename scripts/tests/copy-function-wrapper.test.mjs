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
