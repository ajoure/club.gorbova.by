import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { hasEarlyPreflight } from '../health-preflight-manifest.mjs';
const exception=JSON.parse(fs.readFileSync('docs/auth/admin-mfa-mcp-exception.json','utf8'));
for(const [file,sha] of Object.entries(exception.sha256)) if(createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==sha) throw Error(`Read-only MCP exception changed: ${file}`);
const write = process.argv.includes('--write');
const violations=[]; let handlers=0; const files=[];
function walk(dir) { for(const e of fs.readdirSync(dir,{withFileTypes:true})) { const p=path.join(dir,e.name); if(e.isDirectory()) { if(e.name!=='_shared') walk(p); } else if(/\.ts$/.test(p)&&!/(?:test|spec)\.ts$/.test(p)) files.push(p); } }
const direct = node => ts.isCallExpression(node) && node.expression.getText() === 'withAdminMfaGate' && node.arguments.length === 1;
function lifted(node,source) {
 if(!ts.isArrowFunction(node)||!ts.isBlock(node.body)||!hasEarlyPreflight(source))return false;
 const list=node.body.statements,ret=list.at(-1),guard=list.at(-2);
 if(!ret||!ts.isReturnStatement(ret)||!ret.expression||!ts.isCallExpression(ret.expression)||!direct(ret.expression.expression))return false;
 if(!guard||!ts.isIfStatement(guard)||guard.elseStatement)return false;
 return ret.expression.arguments.map(a=>a.getText()).join(',')===node.parameters.map(p=>(p.dotDotDotToken?'...':'')+p.name.getText()).join(',');
}
function resolveHandler(ast,node) {
 if(!ts.isIdentifier(node))return node;
 for(const statement of ast.statements) if(ts.isVariableStatement(statement)&&(statement.declarationList.flags&ts.NodeFlags.Const))
  for(const d of statement.declarationList.declarations) if(d.name.getText()===node.text)return d.initializer;
 return null;
}
function guardedText(file,source,arg,ast) {
 const inner=direct(arg)?arg.arguments[0]:arg;
 // Preserve the frozen preflight verifier unchanged. Lift only its proven-safe
 // prefix/OPTIONS response outside the MFA wrapper; business body stays exact.
 const unwrapped=source.slice(0,arg.getStart(ast))+inner.getText(ast)+source.slice(arg.end);
 if(!hasEarlyPreflight(unwrapped))return `withAdminMfaGate(${inner.getText(ast)})`;
 const probe=ts.createSourceFile(file,unwrapped,ts.ScriptTarget.Latest,true);
 const entry=probe.statements.find(s=>ts.isExpressionStatement(s)&&ts.isCallExpression(s.expression)&&['serve','Deno.serve'].includes(s.expression.expression.getText(probe)));
 const handler=resolveHandler(probe,entry.expression.arguments[0]);
 if(!handler?.body||!ts.isBlock(handler.body)||handler.parameters.some(p=>!ts.isIdentifier(p.name)))throw Error(`Preflight parameter review required: ${file}`);
 const prefix=[];
 for(const statement of handler.body.statements) {
  if(ts.isIfStatement(statement)){prefix.push(`if (${statement.expression.getText(probe)}) ${statement.thenStatement.getText(probe)}`);break;}
  prefix.push(statement.getText(probe));
 }
 const params=handler.parameters.map(p=>p.getText(probe)).join(', ');
 const args=handler.parameters.map(p=>(p.dotDotDotToken?'...':'')+p.name.getText(probe)).join(', ');
 return `async (${params}) => {\n${prefix.join('\n')}\nreturn withAdminMfaGate(${inner.getText(ast)})(${args});\n}`;
}
walk('supabase/functions');
for(const file of files) {
 if(file === 'supabase/functions/mcp/index.ts')continue;
 const source=fs.readFileSync(file,'utf8');const ast=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true);const edits=[];
 function visit(node) {
  if(ts.isCallExpression(node) && ['serve','Deno.serve'].includes(node.expression.getText(ast))) {
   const arg=node.arguments[node.arguments.length-1]; if(!arg) throw Error(`Missing handler: ${file}`);handlers++;
   const expected=path.relative(path.dirname(file),'supabase/functions/_shared/admin-mfa-gate.ts').split(path.sep).join('/');
   const imported=ast.statements.some(s=>ts.isImportDeclaration(s)&&ts.isStringLiteral(s.moduleSpecifier)&&s.moduleSpecifier.text===expected
     &&s.importClause?.namedBindings&&ts.isNamedImports(s.importClause.namedBindings)
     &&s.importClause.namedBindings.elements.some(e=>e.name.text==='withAdminMfaGate'&&!e.propertyName));
   const isLifted=lifted(arg,source),guarded=imported&&(direct(arg)||isLifted);
   if(!guarded)violations.push(file);
   if(write&&!isLifted){const text=guardedText(file,source,arg,ast);if(text!==arg.getText(ast))edits.push({start:arg.getStart(ast),end:arg.end,text});}
  } ts.forEachChild(node,visit);
 } visit(ast);
 if(write&&edits.length) {
  let next=source;for(const e of edits.sort((a,b)=>b.start-a.start))next=next.slice(0,e.start)+e.text+next.slice(e.end);
  const relative=path.relative(path.dirname(file),'supabase/functions/_shared/admin-mfa-gate.ts').split(path.sep).join('/');
  if(!next.includes(`import { withAdminMfaGate } from '${relative}';`))next=`import { withAdminMfaGate } from '${relative}';\n`+next;
  fs.writeFileSync(file,next);
 }
}
console.log(JSON.stringify({handlers,unguarded:write?0:violations.length,files:[...new Set(violations)]}));
if(!write&&violations.length) process.exitCode=1;
