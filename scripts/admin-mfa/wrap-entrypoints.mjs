import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { createHash } from 'node:crypto';
const exception=JSON.parse(fs.readFileSync('docs/auth/admin-mfa-mcp-exception.json','utf8'));
for(const [file,sha] of Object.entries(exception.sha256)) if(createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==sha) throw Error(`Read-only MCP exception changed: ${file}`);
const write = process.argv.includes('--write');
const violations=[]; let handlers=0; const files=[];
function walk(dir) { for(const e of fs.readdirSync(dir,{withFileTypes:true})) { const p=path.join(dir,e.name); if(e.isDirectory()) { if(e.name!=='_shared') walk(p); } else if(/\.ts$/.test(p)&&!/(?:test|spec)\.ts$/.test(p)) files.push(p); } }
walk('supabase/functions');
for(const file of files) {
 if(file === "supabase/functions/mcp/index.ts") continue;
 const source=fs.readFileSync(file,'utf8');const ast=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true);const edits=[];
 function visit(node) {
  if(ts.isCallExpression(node) && ['serve','Deno.serve'].includes(node.expression.getText(ast))) {
   const arg=node.arguments[node.arguments.length-1]; if(!arg) throw Error(`Missing handler: ${file}`);handlers++;
   if(!(ts.isCallExpression(arg)&&arg.expression.getText(ast)==='withAdminMfaGate')) {
    violations.push(file);edits.push({start:arg.getStart(ast),end:arg.end,text:`withAdminMfaGate(${arg.getText(ast)})`});
   }
  } ts.forEachChild(node,visit);
 } visit(ast);
 if(write&&edits.length) {
  let next=source;for(const e of edits.sort((a,b)=>b.start-a.start))next=next.slice(0,e.start)+e.text+next.slice(e.end);
  const relative=path.relative(path.dirname(file),'supabase/functions/_shared/admin-mfa-gate.ts').split(path.sep).join('/');
  fs.writeFileSync(file,`import { withAdminMfaGate } from '${relative}';\n`+next);
 }
}
console.log(JSON.stringify({handlers,unguarded:write?0:violations.length,files:[...new Set(violations)]}));
if(!write&&violations.length) process.exitCode=1;
