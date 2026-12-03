#!/usr/bin/env python3
"""Deploy only the temporary own-copy test callback from a clean reviewed SHA."""
import argparse, hashlib, json, os, subprocess, tempfile
from deploy_copy_functions import TARGET
from pathlib import Path

FUNCTION = 'copy-bepaid-test-callback'
ROOT = Path(__file__).resolve().parents[1]
LOCK = Path('/Users/fs/CodexWorkspace/Coordination/locks/supabase-'+TARGET+'.lock')
FILES = {
    'index.ts': 'scripts/copy-runtime/copy-bepaid-test-callback.ts',
    'copy-bepaid-test-contract.ts': 'scripts/copy-runtime/copy-bepaid-test-contract.ts',
    'bepaid-webhook-auth.ts': 'supabase/functions/_shared/bepaid-webhook-auth.ts',
}

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--project-ref', required=True, choices=[TARGET])
    p.add_argument('--sha', required=True)
    p.add_argument('--receipt', required=True, type=Path)
    p.add_argument('--execute', action='store_true')
    a = p.parse_args()
    git = lambda *args: subprocess.check_output(['git', *args], cwd=ROOT, text=True).strip()
    assert git('rev-parse', 'HEAD') == a.sha and not git('status', '--porcelain')
    contents = {dest: (ROOT/src).read_text() for dest, src in FILES.items()}
    marker = "'__GORBOVA_COPY_API_URL__'"
    assert contents['copy-bepaid-test-contract.ts'].count(marker) == 1
    contents['copy-bepaid-test-contract.ts'] = contents['copy-bepaid-test-contract.ts'].replace(marker, repr('https://'+TARGET+'.supabase.co'))
    manifest = {dest: hashlib.sha256(body.encode()).hexdigest() for dest, body in contents.items()}
    if not a.execute:
        print(json.dumps({'target': TARGET, 'function': FUNCTION, 'sha': a.sha, 'files': manifest, 'dispatches': 0}))
        return
    assert 'task=GORBOVA-COPY-BEPAID-TEST' in LOCK.read_text()
    assert os.environ.get('SUPABASE_ACCESS_TOKEN')
    # Existing receipt is an unresolved intent: inspect the same remote function first.
    with a.receipt.open('x') as out:
        json.dump({'target': TARGET, 'function': FUNCTION, 'sha': a.sha, 'files': manifest, 'state': 'dispatching'}, out)
    with tempfile.TemporaryDirectory(prefix='copy-bepaid-test-') as scratch:
        folder = Path(scratch)/'supabase/functions'/FUNCTION
        folder.mkdir(parents=True)
        for dest, body in contents.items():
            (folder/dest).write_text(body)
        (Path(scratch)/'supabase/config.toml').write_text('[functions.'+FUNCTION+']\nverify_jwt = false\n')
        result = subprocess.run(['supabase', 'functions', 'deploy', FUNCTION, '--project-ref', TARGET,
                                 '--no-verify-jwt', '--use-api', '--workdir', scratch],
                                text=True, capture_output=True, timeout=180)
        # Never persist raw CLI output, which may contain a private provider response.
    receipt = json.loads(a.receipt.read_text())
    receipt.update(state='cli_completed_readback_required' if result.returncode == 0 else 'requires_reconciliation',
                   exit_code=result.returncode)
    a.receipt.write_text(json.dumps(receipt, indent=2)+'\n')
    print(json.dumps(receipt))

if __name__ == '__main__':
    main()
