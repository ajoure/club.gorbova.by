#!/usr/bin/env python3
"""Plan/deploy exact committed Edge Functions, with independent configuration readback."""
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
from copy_app_urls import bind_copy_app_urls
from copy_qa_read_exports import bind_qa_read_handlers

TARGET = 'ypwsuumurrtkxatoyqhk'
SOURCE = 'hdjgkjceownmmnrqqtuz'
DEFAULT_ARTIFACTS = '/Users/fs/CodexWorkspace/Artifacts/gorbova-supabase-migration-plan-2026-11-09'


def git(root, *args):
    return subprocess.check_output(['git', '-C', str(root), *args], text=True)


def explicit_jwt(text):
    """Missing values inherit from history; an explicit false overrides older true."""
    result = {}
    section = None
    for line in text.splitlines():
        header = re.fullmatch(r'\s*\[functions\.([\w-]+)\]\s*(?:#.*)?', line)
        if header:
            section = header[1]
        elif re.match(r'\s*\[', line):
            section = None
        value = re.fullmatch(r'\s*verify_jwt\s*=\s*(true|false)\s*(?:#.*)?', line)
        if section and value:
            result[section] = value[1] == 'true'
    return result


def manifest(root, revision):
    sha = git(root, 'rev-parse', '--verify', revision + '^{commit}').strip()
    names = sorted({p.split('/')[2] for p in git(root, 'ls-tree', '-r', '--name-only', sha,
                   'supabase/functions').splitlines() if re.fullmatch(r'supabase/functions/[\w-]+/index\.ts', p)})
    if not names:
        raise RuntimeError('No functions found')
    latest = {}
    for commit in git(root, 'rev-list', sha, '--', 'supabase/config.toml').splitlines():
        for name, value in explicit_jwt(git(root, 'show', commit + ':supabase/config.toml')).items():
            latest.setdefault(name, value)
    return {'sha': sha, 'project_ref': TARGET, 'functions': [
        {'name': name, 'verify_jwt': latest.get(name, False)} for name in names]}


def bind_copy_source(scratch):
    # Keep the source production binding untouched. Each copy artifact gets
    # exactly the same strict check bound to the only permitted copy ref.
    bindings = {
        'mcp': f'var projectRef = "{SOURCE}";',
        'system-health-full-check': f'const expectedProjectRef = "{SOURCE}";',
    }
    for name, declaration in bindings.items():
        path = scratch / f'supabase/functions/{name}/index.ts'
        content = path.read_text()
        if content.count(declaration) != 1:
            raise RuntimeError(f'STOP unexpected frozen project binding: {name}')
        path.write_text(content.replace(declaration, declaration.replace(SOURCE, TARGET)))
        if SOURCE in path.read_text():
            raise RuntimeError(f'STOP source ref remains in copy binding: {name}')


def bind_copy_runtime_modules(scratch):
    # Source builds retain an inert placeholder. Only this ref-guarded copy
    # artifact gets a runtime URL; the legacy-ref guard remains unchanged.
    marker = "'__GORBOVA_COPY_API_URL__'"
    for name in ('copy-provider-config.ts', 'copy-preview-access.ts', 'copy-api-keys.ts'):
        path = scratch / 'supabase/functions/_shared' / name
        if not path.exists():
            continue  # historical app releases predate the optional modules
        content = path.read_text()
        if content.count(marker) != 1:
            raise RuntimeError('STOP copy runtime module binding drift: ' + name)
        path.write_text(content.replace(marker, repr('https://' + TARGET + '.supabase.co')))


def deployment_batches(items, size):
    if not 1 <= size <= 25:
        raise ValueError('batch size must be between 1 and 25')
    groups = [[f for f in items if f['verify_jwt'] is jwt and f['name'] != 'training-copy-move']
              for jwt in (False, True)]
    groups.append([f for f in items if f['name'] == 'training-copy-move'])
    return [group[i:i + size] for group in groups for i in range(0, len(group), size)]


def deploy_command(batch):
    cmd = ['functions', 'deploy', *[f['name'] for f in batch], '--project-ref', TARGET, '--use-api', '--jobs', '4']
    if not batch[0]['verify_jwt']:
        cmd.append('--no-verify-jwt')
    if batch[0]['name'] == 'training-copy-move':
        cmd += ['--import-map', 'supabase/functions/deno.json']
    return cmd


def safe_cli(args, cwd):
    # Raw CLI output can contain credentials or signed upload URLs. Keep it in
    # memory only; the durable log contains names, exit codes and digests.
    proc = subprocess.run(['supabase', *args], cwd=cwd, capture_output=True, text=True)
    digest = hashlib.sha256((proc.stdout + proc.stderr).encode()).hexdigest()
    return proc, digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-ref', required=True, choices=[TARGET])
    parser.add_argument('--revision', default='HEAD')
    parser.add_argument('--expected-functions', type=int, default=375)
    parser.add_argument('--expected-jwt', type=int, default=35)
    parser.add_argument('--artifacts', type=Path, default=Path(DEFAULT_ARTIFACTS))
    parser.add_argument('--batch-size', type=int, default=1, choices=range(1, 26))
    parser.add_argument('--only', action='append', help='Deploy only named entries from the verified full manifest')
    parser.add_argument('--execute', action='store_true')
    args = parser.parse_args()
    root = Path(git(Path(__file__).resolve().parent, 'rev-parse', '--show-toplevel').strip())
    plan = manifest(root, args.revision)
    plan.update(copy_deploy_tool_sha=git(root,'rev-parse','HEAD').strip(),
                script_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                preview_guard_sha256=hashlib.sha256((root/'scripts/copy-runtime/copy-preview-access.ts').read_bytes()).hexdigest(),
                wrapper_sha256=hashlib.sha256((root/'scripts/wrap_copy_functions.mjs').read_bytes()).hexdigest(),
                access_mode='qa_read_only',
                public_app_url_binding_sha256=hashlib.sha256((root/'scripts/copy_app_urls.py').read_bytes()).hexdigest())
    count = len(plan['functions'])
    jwt_count = sum(f['verify_jwt'] for f in plan['functions'])
    if (count, jwt_count) != (args.expected_functions, args.expected_jwt):
        raise SystemExit(f'STOP manifest drift: actual={count}/{jwt_count}, expected={args.expected_functions}/{args.expected_jwt}')
    args.artifacts.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    run = args.artifacts / f'copy-functions-{stamp}'
    run.mkdir(mode=0o700)
    (run / 'manifest.json').write_text(json.dumps(plan, indent=2) + '\n')
    print(f'PLAN sha={plan["sha"]} functions={count} jwt={jwt_count} artifacts={run}', flush=True)
    selected = [f for f in plan['functions'] if not args.only or f['name'] in args.only]
    if args.only and set(args.only) != {f['name'] for f in selected}:
        raise SystemExit('STOP selected function absent from manifest')
    if not args.execute:
        return
    if git(root, 'status', '--porcelain', '--untracked-files=no').strip():
        raise SystemExit('STOP tracked worktree changes; commit the reviewed script first')
    lock = Path('/Users/fs/CodexWorkspace/Coordination/locks/supabase-' + TARGET + '.lock')
    # Existing locks, even stale ones, must never be removed or bypassed.
    with lock.open('x') as handle:
        handle.write(f'owner=codex\ntask=GORBOVA-COPY-FUNCTIONS-DEPLOY\nsince={stamp}\npurpose=exact-SHA copy functions deploy\n')
    summary = {'sha': plan['sha'], 'project_ref': TARGET, 'deployed': [], 'verified': False,
               'copy_deploy_tool_sha': plan['copy_deploy_tool_sha'], 'preview_guard_sha256': plan['preview_guard_sha256'],
               'access_mode': plan['access_mode']}
    try:
        with tempfile.TemporaryDirectory(prefix='gorbova-copy-functions-') as tmp:
            scratch = Path(tmp)
            # Export only committed function source, never env files or linked project state.
            archive = subprocess.check_output(['git', '-C', str(root), 'archive', plan['sha'],
                                               'supabase/functions'])
            import io
            with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
                tar.extractall(scratch, filter='data')
            bind_qa_read_handlers(scratch)
            cfg = f'project_id = "{TARGET}"\n\n' + '\n'.join(
                f'[functions.{f["name"]}]\nverify_jwt = {str(f["verify_jwt"]).lower()}\n' for f in plan['functions'])
            (scratch / 'supabase/config.toml').write_text(cfg)
            bind_copy_source(scratch)
            summary['public_app_url_bindings'] = bind_copy_app_urls(scratch)
            guard = root / 'scripts/copy-runtime/copy-preview-access.ts'
            (scratch / 'supabase/functions/_shared/copy-preview-access.ts').write_bytes(guard.read_bytes())
            (scratch / 'supabase/functions/_shared/copy-api-keys.ts').write_bytes((root / 'scripts/copy-runtime/copy-api-keys.ts').read_bytes())
            bind_copy_runtime_modules(scratch)
            wrapped = subprocess.check_output(['node', str(root / 'scripts/wrap_copy_functions.mjs'),
                                               str(scratch / 'supabase/functions')], text=True)
            if json.loads(wrapped)['wrapped'] != len(plan['functions']):
                raise RuntimeError('STOP copy preview wrapper count mismatch')
            for batch in deployment_batches(selected, args.batch_size):
                names = [item['name'] for item in batch]
                proc, digest = safe_cli(deploy_command(batch), scratch)
                record = {'names': names, 'exit_code': proc.returncode, 'output_sha256': digest}
                with (run / 'deploy.jsonl').open('a') as log:
                    log.write(json.dumps(record) + '\n')
                if proc.returncode:
                    summary['failed'] = record
                    raise RuntimeError('STOP batch failed; inspect every named target before retry')
                for name in names:
                    summary['deployed'].append(name)
                    print(f'DEPLOY {len(summary["deployed"])}/{len(selected)} {name} PASS', flush=True)
            proc, digest = safe_cli(['functions', 'list', '--project-ref', TARGET, '--output', 'json'], scratch)
            if proc.returncode:
                raise RuntimeError('STOP configuration readback failed')
            remote = json.loads(proc.stdout)
            actual = {f.get('slug', f.get('name')): f for f in remote}
            mismatches = [f['name'] for f in plan['functions'] if f['name'] not in actual or
                          actual[f['name']].get('verify_jwt') != f['verify_jwt']]
            summary.update(verified=not mismatches, mismatches=mismatches,
                           remote_count=len(remote), extras=sorted(set(actual) - {f['name'] for f in plan['functions']}))
            if mismatches:
                raise RuntimeError('STOP verify_jwt/name mismatch after deploy')
    finally:
        (run / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
        lock.unlink()
    print(f'PASS deployed={len(selected)} errors=0 readback=PASS', flush=True)


if __name__ == '__main__':
    main()
