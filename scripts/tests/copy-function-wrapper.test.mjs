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
