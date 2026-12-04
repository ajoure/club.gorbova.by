#!/usr/bin/env python3
"""Build an unpublished copy with fixed host bindings, never edit the checkout."""
import argparse
import base64
import datetime as dt
import hashlib
import io
import json
import os
from pathlib import Path
from copy_api_keys import select_copy_api_keys
from copy_qa_presentation import bind_qa_presentation
import re
import subprocess
import tarfile
from deploy_copy_functions import TARGET,SOURCE

COPY_HOST='new.gorbova.by'
COPY_ORIGIN='https://'+COPY_HOST
TEXT_TYPES={'.html','.js','.css','.json','.map','.svg','.txt','.xml'}


def bind_frontend(root):
    bindings={
        'src/components/layout/DomainRouter.tsx': ('hostname === "gorbova.by" ||', f'hostname === "gorbova.by" || hostname === "{COPY_HOST}" ||'),
        'src/pages/SitePageBySlug.tsx': ('hostname === "gorbova.by" ||', f'hostname === "gorbova.by" || hostname === "{COPY_HOST}" ||'),
        'src/utils/buildPublicPaymentUrl.ts': ('export const CANONICAL_PUBLIC_HOST = "https://gorbova.by";',f'export const CANONICAL_PUBLIC_HOST = "{COPY_ORIGIN}";'),
    }
    for name,(old,new) in bindings.items():
        path=root/name;text=path.read_text()
        if text.count(old)!=1 or new in text:raise RuntimeError('copy_frontend_binding_drift')
        path.write_text(text.replace(old,new))


def git(root,*args):
    return subprocess.check_output(['git','-C',str(root),*args],text=True).strip()


def closed_frontend(dist, sha):
    dist.mkdir(parents=True, exist_ok=False)
    html = '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Копия закрыта</title><style>body{font:18px system-ui;margin:0;min-height:100vh;display:grid;place-items:center;background:#f8fafc;color:#172033}main{padding:24px;max-width:560px}h1{font-size:30px}</style></head><body><main><h1>Копия закрыта</h1><p>Проверка переноса ещё продолжается. Вход, регистрация и оплата временно недоступны.</p></main></body></html>'
    for name in ['index.html','404.html']:(dist/name).write_text(html)
    (dist/'robots.txt').write_text('User-agent: *\nDisallow: /\n')
    (dist/'CNAME').write_text(COPY_HOST+'\n');(dist/'.nojekyll').write_text('')
    return {'source_sha':sha,'dist':str(dist),'access_mode':'closed','noindex':True,'application_included':False,'api_keys_included':False,'published':False}


def bind_qa_application(stage, tools_root):
    bind_qa_presentation(stage)
    target=stage/'src/copy-preview';target.mkdir(exist_ok=False)
    template=(tools_root/'scripts/copy-runtime/CopyQaApplicationGate.tsx').read_text()
    marker="'__GORBOVA_COPY_API_URL__'"
    if template.count(marker)!=1:raise RuntimeError('qa_frontend_binding_drift')
    (target/'CopyQaApplicationGate.tsx').write_text(template.replace(marker,repr('https://'+TARGET+'.supabase.co')))
    (target/'copyQaImages.ts').write_bytes((tools_root/'scripts/copy-runtime/copyQaImages.ts').read_bytes())
    # Native QA auth must precede application API requests; remove the legacy
    # anonymous product preload from this copy-only HTML export.
    html=stage/'index.html';h=html.read_text()
    h=re.sub(r'^.*<link[^>]+rel="preload"[^>]+functions/v1/public-product[^>]*>[^\n]*\n?', '', h, flags=re.MULTILINE)
    html.write_text(h)
    # These existing public requests use only apikey on Source. On the closed
    # QA copy they must carry the current native SDK session to the same API.
    product=stage/'src/hooks/usePublicProduct.tsx';product_source=product.read_text()
    public_header='"apikey": import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,'
    if product_source.count(public_header)!=2 or 'copyQaSupabase' in product_source:raise RuntimeError('qa_catalog_transport_drift')
    product_source='import { supabase as copyQaSupabase } from "@/integrations/supabase/client";\n'+product_source
    qa_header=public_header+'\n            "Authorization": `Bearer ${(await copyQaSupabase.auth.getSession()).data.session?.access_token ?? import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY}`,'
    product.write_text(product_source.replace(public_header,qa_header))
    p=stage/'src/main.tsx';s=p.read_text()
    old='import App from "./App.tsx";'
    if s.count(old)!=1 or s.count('.render(<App />);')!=1:raise RuntimeError('qa_bootstrap_drift')
    s=s.replace(old,'import { lazy, Suspense } from "react";\nimport { CopyQaApplicationGate } from "./copy-preview/CopyQaApplicationGate";\nconst App=lazy(()=>import("./App.tsx"));')
    s=s.replace('.render(<App />);','.render(<CopyQaApplicationGate><Suspense fallback={<p>Загружаем приложение…</p>}><App /></Suspense></CopyQaApplicationGate>);')
    p.write_text(s)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-ref',required=True,choices=[TARGET])
    parser.add_argument('--revision',required=True)
    parser.add_argument('--access-mode',choices=['closed','application','qa'],default='closed')
    parser.add_argument('--artifacts',type=Path,default=Path('/Users/fs/CodexWorkspace/Artifacts/gorbova-supabase-migration-plan-2026-11-09'))
    args=parser.parse_args()
    root=Path(git(Path(__file__).resolve().parent,'rev-parse','--show-toplevel'))
    sha=git(root,'rev-parse','--verify',args.revision+'^{commit}')
    tool_sha=git(root,'rev-parse','HEAD')
    if args.access_mode=='qa':
        if git(root,'status','--porcelain','--untracked-files=no'):raise RuntimeError('qa_build_requires_committed_tooling')
        for gate_path in ['scripts/copy-runtime/CopyQaApplicationGate.tsx','scripts/copy-runtime/copyQaImages.ts']:
            committed=subprocess.check_output(['git','-C',str(root),'show',tool_sha+':'+gate_path])
            if committed!=(root/gate_path).read_bytes():raise RuntimeError('qa_gate_not_exact_committed_source')
    script_hash=hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    stamp=dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    stage=Path('/Users/fs/CodexWorkspace/Temp')/f'gorbova-copy-front-{sha[:9]}-{stamp}'
    stage.mkdir(mode=0o700)
    if args.access_mode == 'closed':
        result=closed_frontend(stage/'dist',sha)
        result['script_sha256']=script_hash
        (stage/'dist/copy-version.json').write_text(json.dumps({k:v for k,v in result.items() if k not in ['dist','published']})+'\n')
        args.artifacts.mkdir(parents=True,exist_ok=True)
        (args.artifacts/f'copy-frontend-closed-build-{stamp}.json').write_text(json.dumps(result,indent=2)+'\n')
        print(json.dumps(result));return
    paths=['src','public','index.html','package.json','package-lock.json','tsconfig.json','tsconfig.app.json','tsconfig.node.json','vite.config.ts','tailwind.config.ts','postcss.config.js','components.json','eslint.config.js','supabase','scripts/verify-auth-mutation-ingress.mjs']
    present=set(git(root,'ls-tree','--name-only',sha).splitlines());paths=[p for p in paths if p.split('/')[0] in present]
    archive=subprocess.check_output(['git','-C',str(root),'archive',sha,*paths])
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:tar.extractall(stage,filter='data')
    bind_frontend(stage)
    if args.access_mode=='qa':bind_qa_application(stage,root)
    p=subprocess.run(['supabase','projects','api-keys','--reveal','--project-ref',TARGET,'-o','json'],capture_output=True,text=True)
    if p.returncode:raise RuntimeError('copy_key_lookup_failed')
    keys=json.loads(p.stdout);anon,_=select_copy_api_keys(keys)
    private=[x['api_key'] for x in keys if x.get('api_key')!=anon and x.get('api_key')]
    if os.environ.get('SUPABASE_ACCESS_TOKEN'):private.append(os.environ['SUPABASE_ACCESS_TOKEN'])
    # CLI lookup above needs the protected management token. Package/build
    # subprocesses receive only ordinary runtime settings and the public copy key.
    ordinary=('PATH','HOME','TMPDIR','TMP','TEMP','USER','LOGNAME','LANG','LC_ALL','LC_CTYPE','CI','NPM_CONFIG_CACHE','NODE_OPTIONS','SSL_CERT_FILE','NODE_EXTRA_CA_CERTS')
    build_env={name:os.environ[name] for name in ordinary if name in os.environ}
    env={**build_env,'VITE_SUPABASE_PROJECT_ID':TARGET,'VITE_SUPABASE_URL':f'https://{TARGET}.supabase.co','VITE_SUPABASE_PUBLISHABLE_KEY':anon,'VITE_PUBLIC_APP_HOST':COPY_ORIGIN}
    for cmd in [['npm','ci','--ignore-scripts','--no-audit','--no-fund','--loglevel=error'],['node','scripts/verify-auth-mutation-ingress.mjs'],['npx','vite','build']]:
        p=subprocess.run(cmd,cwd=stage,env=env,capture_output=True,text=True)
        if p.returncode:raise RuntimeError('copy_build_failed_'+cmd[0])
    dist=stage/'dist';source_mentions=0
    # Do not publish old exports/test datasets with an authenticated QA shell.
    # Runtime bundles remain in assets; static public media stay available.
    removed=0
    for path in list(dist.rglob('*')):
        if not path.is_file():continue
        rel=path.relative_to(dist)
        if path.suffix.lower() in {'.xlsx','.xls','.csv','.sql','.zip','.gz','.bak'} or rel.parts[0] in {'test-data','.well-known'}:
            path.unlink();removed+=1
    for path in dist.rglob('*'):
        if not path.is_file():continue
        data=path.read_bytes()
        if SOURCE.encode() in data:
            if path.suffix not in TEXT_TYPES:raise RuntimeError('unexpected_source_ref_in_binary')
            path.write_bytes(data.replace(SOURCE.encode(),TARGET.encode()))
        data=path.read_bytes()
        source_mentions+=data.count(SOURCE.encode())
        if any(value.encode() in data for value in private):raise RuntimeError('private_key_in_build')
        if path.suffix in TEXT_TYPES:
            for match in re.findall(rb'eyJ[A-Za-z0-9_-]+[.]eyJ[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+',data):
                part=match.split(b'.')[1]
                try:payload=json.loads(base64.urlsafe_b64decode(part+b'='*((4-len(part)%4)%4)))
                except Exception:continue
                if payload.get('role') in ('service_role','authenticated'):raise RuntimeError('private_jwt_in_build')
                if payload.get('role')=='anon' and payload.get('ref')!=TARGET:raise RuntimeError('foreign_anon_in_build')
    if source_mentions:raise RuntimeError('source_ref_in_build')
    index=dist/'index.html';text=index.read_text().replace('<head>','<head>\n<meta name="robots" content="noindex, nofollow" />',1);index.write_text(text)
    (dist/'robots.txt').write_text('User-agent: *\nDisallow: /\n')
    (dist/'404.html').write_bytes(index.read_bytes());(dist/'.nojekyll').write_text('');(dist/'CNAME').write_text(COPY_HOST+'\n')
    result={'source_sha':sha,'copy_tool_sha':tool_sha,'script_sha256':script_hash,'dist':str(dist),'files':sum(p.is_file() for p in dist.rglob('*')),'noindex':True,'source_ref_remaining':False,'private_keys_present':False,'app_host':COPY_ORIGIN,'canonical_payment_host':COPY_ORIGIN,'main_host_binding':True,'access_mode':args.access_mode,'removed_export_assets':removed,'published':False}
    if args.access_mode=='qa' and (git(root,'rev-parse','HEAD')!=tool_sha or git(root,'status','--porcelain','--untracked-files=no')):raise RuntimeError('qa_tooling_changed_during_build')
    if args.access_mode=='qa':
        result['qa_gate_sha256']=hashlib.sha256((root/'scripts/copy-runtime/CopyQaApplicationGate.tsx').read_bytes()).hexdigest()
        result['auth_ingress_verifier_passed']=True
        result['auth_ingress_verifier_sha256']=hashlib.sha256((stage/'scripts/verify-auth-mutation-ingress.mjs').read_bytes()).hexdigest()
    (dist/'copy-version.json').write_text(json.dumps({k:v for k,v in result.items() if k not in ['dist','published']})+'\n')
    args.artifacts.mkdir(parents=True,exist_ok=True)
    (args.artifacts/f'copy-frontend-bound-build-{stamp}.json').write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(result))

if __name__=='__main__':
    try:main()
    except Exception as error:
        print(json.dumps({'stage':'STOP','error_type':type(error).__name__,'reason':str(error) if type(error) is RuntimeError else 'details_suppressed'}));raise SystemExit(1)
