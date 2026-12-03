import ts from 'typescript';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, relative, dirname } from 'node:path';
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
// Adapt every direct runtime env read in the exported tree, including shared modules.
// This never rewrites production source or overrides the platform Deno.env object.
export function bindCopyApiKeys(source, importPath, filename = 'runtime.ts') {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const changes = [];
  const visit = node => {
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'Deno.env.get') {
      changes.push([node.expression.getStart(file), node.expression.end]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (source.includes('__copyRuntimeEnv')) throw new Error('copy_api_env_already_bound');
  if (!changes.length) return source;
  for (const [start, end] of changes.reverse()) source = source.slice(0, start) + '__copyRuntimeEnv' + source.slice(end);
  const output = 'import { copyRuntimeEnv as __copyRuntimeEnv } from ' + JSON.stringify(importPath) + ';\n' + source;
  if (ts.createSourceFile(filename, output, ts.ScriptTarget.Latest, true).parseDiagnostics.length) throw new Error('copy_api_env_syntax:' + filename);
  return output;
}
function bindCopyApiKeyTree(root) {
  const helper = join(root, '_shared/copy-api-keys.ts');
  if (!existsSync(helper)) throw new Error('copy_api_key_helper_required');
  const walk = dir => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) { walk(path); continue; }
      if (!/\.[cm]?[jt]sx?$/.test(item.name) || path === helper || /[._-]test\.[jt]s$/.test(item.name)) continue;
      let rel = relative(dirname(path), helper).split('\\').join('/');
      if (!rel.startsWith('.')) rel = './' + rel;
      writeFileSync(path, bindCopyApiKeys(readFileSync(path, 'utf8'), rel, path));
    }
  };
  walk(root);
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const root = process.argv[2];
  if (!root) throw new Error('scratch_path_required');
  bindCopyApiKeyTree(root);
  let count = 0;
  for (const item of readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory() || item.name.startsWith('_')) continue;
    const entry = join(root,item.name,'index.ts');
    try { const source = readFileSync(entry,'utf8');writeFileSync(entry,wrapEntrypoint(source,item.name));count++; }
    catch (e) { if (e.code === 'ENOENT') continue;throw new Error('copy_guard_wrap_failed:'+item.name); }
  }
  console.log(JSON.stringify({ wrapped:count }));
}
