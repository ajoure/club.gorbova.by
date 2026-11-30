import ts from 'typescript';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
export function wrapEntrypoint(source, functionName = '__unbound__') {
  if (!/^[a-z0-9_-]+$/.test(functionName)) throw new Error('copy_function_name_invalid');
  const file = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const calls = file.statements.filter(s => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)
    && ['serve', 'Deno.serve'].includes(s.expression.expression.getText(file))).map(s => s.expression);
  if (calls.length !== 1 || !calls[0].arguments.length || source.includes('__copyPreviewGuard')) throw new Error('copy_entrypoint_drift');
  const arg = calls[0].arguments[0];
  const wrapped = source.slice(0,arg.getStart(file)) + '__copyPreviewGuard(' + source.slice(arg.getStart(file),arg.end) + ',' + JSON.stringify(functionName) + ')' + source.slice(arg.end);
  const output = 'import { guardCopyHandler as __copyPreviewGuard } from "../_shared/copy-preview-access.ts";\n'+wrapped;
  if (ts.createSourceFile('index.ts',output,ts.ScriptTarget.Latest,true).parseDiagnostics.length) throw new Error('copy_wrapper_syntax');
  return output;
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const root = process.argv[2];
  if (!root) throw new Error('scratch_path_required');
  let count = 0;
  for (const item of readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory() || item.name.startsWith('_')) continue;
    const entry = join(root,item.name,'index.ts');
    try { const source = readFileSync(entry,'utf8');writeFileSync(entry,wrapEntrypoint(source,item.name));count++; }
    catch (e) { if (e.code === 'ENOENT') continue;throw new Error('copy_guard_wrap_failed:'+item.name); }
  }
  console.log(JSON.stringify({ wrapped:count }));
}
