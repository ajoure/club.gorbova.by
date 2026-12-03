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
// Adapt proven native Deno env reads in the exported tree, including const aliases.
// This never rewrites production source or overrides the platform Deno.env object.
export function bindCopyApiKeys(source, importPath, filename = 'runtime.ts') {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  // Bind symbols in this file only. Resolve lexical shadowing without loading or
  // executing dependencies; matching an alias name alone is not sufficient.
  const host = ts.createCompilerHost({ noLib: true, noResolve: true });
  host.getSourceFile = name => resolve(name) === resolve(filename) ? file : undefined;
  host.fileExists = name => resolve(name) === resolve(filename);
  host.readFile = name => resolve(name) === resolve(filename) ? source : undefined;
  const checker = ts.createProgram([filename], { noLib: true, noResolve: true }, host).getTypeChecker();
  const unwrap = node => {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
      || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)
      || ts.isSatisfiesExpression(node)) node = node.expression;
    return node;
  };
  const propertyBase = (input, name) => {
    const node = unwrap(input);
    if (ts.isPropertyAccessExpression(node) && node.name.text === name) return node.expression;
    if (ts.isElementAccessExpression(node) && node.argumentExpression
      && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === name) return node.expression;
    return null;
  };
  const nativeGlobal = (input, name) => {
    const node = unwrap(input);
    if (!ts.isIdentifier(node) || node.text !== name) return false;
    const symbol = checker.getSymbolAtLocation(node);
    return !(symbol?.declarations ?? []).some(declaration => declaration.getSourceFile() === file);
  };
  const nativeDeno = (input, seen = new Set()) => {
    const node = unwrap(input);
    if (nativeGlobal(node, 'Deno')) return true;
    const global = propertyBase(node, 'Deno');
    if (global && nativeGlobal(global, 'globalThis')) return true;
    if (!ts.isIdentifier(node)) return false;
    const symbol = checker.getSymbolAtLocation(node);
    if (!symbol || seen.has(symbol) || symbol.declarations?.length !== 1) return false;
    const declaration = symbol.declarations[0];
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer
      || !ts.isVariableDeclarationList(declaration.parent)
      || !(declaration.parent.flags & ts.NodeFlags.Const)) return false;
    return nativeDeno(declaration.initializer, new Set([...seen, symbol]));
  };
  const changes = [];
  const visit = node => {
    if (ts.isCallExpression(node)) {
      const environment = propertyBase(node.expression, 'get');
      const receiver = environment && propertyBase(environment, 'env');
      if (receiver && nativeDeno(receiver)) changes.push([node.expression.getStart(file), node.expression.end]);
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
