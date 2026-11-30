#!/usr/bin/env python3
"""Copy a frozen encrypted Storage delta, without plaintext names in files/logs."""
import argparse
import base64
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from deploy_copy_functions import TARGET, SOURCE

ALLOWED = {'avatars': 3, 'documents': 34, 'telegram-media': 66, 'ticket-attachments': 2}


def identity(item):
    return hashlib.md5((item['b'] + '/' + item['n']).encode()).hexdigest()


def validate(items, expected):
    if len(items) != expected or Counter(x.get('b') for x in items) != Counter(ALLOWED):
        raise RuntimeError('manifest_count_drift')
    keys = set()
    for x in items:
        if not isinstance(x.get('n'), str) or any(p in ('', '.', '..') for p in x['n'].split('/')):
            raise RuntimeError('invalid_object_name')
        if any(ord(c) < 32 for c in x['n']) or not isinstance(x.get('s'), int) or x['s'] < 0:
            raise RuntimeError('invalid_object_metadata')
        k = identity(x)
        if k in keys:
            raise RuntimeError('duplicate_object')
        keys.add(k)


def journal_state(path):
    state = {}
    if path.exists():
        for line in path.read_text().splitlines():
            row = json.loads(line)
            state[row['key']] = row['status']
    if any(v in ('dispatching', 'uncertain') for v in state.values()):
        raise RuntimeError('unresolved_dispatch_read_target_and_source_before_retry')
    return state


def record(path, item, status):
    # Deliberately no bucket/name, URL, provider body, key, or original exception.
    row = {'key': identity(item), 'size': item['s'], 'status': status}
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, 'a') as handle:
        handle.write(json.dumps(row) + '\n')
        handle.flush()
        os.fsync(handle.fileno())


def service_key():
    p = subprocess.run(['supabase', 'projects', 'api-keys', '--project-ref', TARGET, '-o', 'json'],
                       stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
    if p.returncode:
        raise RuntimeError('cli_credentials_unavailable')
    for row in json.loads(p.stdout):
        if row.get('name') == 'service_role' and row.get('api_key'):
            return row['api_key']
    raise RuntimeError('target_service_key_missing')


def object_path(item):
    return urllib.parse.quote(item['b'], safe='') + '/' + urllib.parse.quote(item['n'], safe='/')


def headers(key):
    return {'Authorization': 'Bearer ' + key, 'apikey': key}


def info(item, key):
    # Same GET route used by storage-js FileApi.info(). No object bytes.
    request = urllib.request.Request(f'https://{TARGET}.supabase.co/storage/v1/object/info/' + object_path(item),
                                     headers=headers(key))
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            value = json.load(response)
            metadata = value.get('metadata') or {}
            return int(value.get('size', metadata.get('size', -1))), value.get('etag', metadata.get('eTag', ''))
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        try:
            value = json.loads(error.read(4096))
        except Exception:
            value = {}
        if error.code == 400 and (str(value.get('statusCode')) == '404' or value.get('code') == 'NoSuchKey'):
            return None
        raise RuntimeError('target_readback_failed') from None


def verified(item, actual):
    if actual is None or actual[0] != item['s']:
        return False
    expected = re.fullmatch(r'"?([0-9a-f]{32})"?', item.get('e') or '')
    return not expected or actual[1].strip('"').lower() == expected[1]


def sign(item, key):
    req = urllib.request.Request(f'https://{TARGET}.supabase.co/storage/v1/object/upload/sign/' + object_path(item),
                                 data=b'{}', method='POST', headers={**headers(key), 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=30) as r:
        relative = json.load(r)['url']
    url = f'https://{TARGET}.supabase.co/storage/v1' + relative
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != 'https' or parsed.hostname != TARGET + '.supabase.co':
        raise RuntimeError('upload_origin_rejected')
    return url


def copy_private(item, url):
    # The existing source bridge only streams the exact same object into a
    # target-issued upload URL. No source keys, writes, or deploy are involved.
    body = json.dumps({'items': [{'bucket': item['b'], 'name': item['n'], 'upload_url': url,
                                 'content_type': item.get('m')}]}).encode()
    req = urllib.request.Request(f'https://{SOURCE}.supabase.co/functions/v1/copy-private-storage-bridge',
                                 data=body, method='POST', headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=180) as response:
        results = json.load(response).get('results')
    if not isinstance(results, list) or len(results) != 1 or results[0].get('ok') is not True:
        raise RuntimeError('bridge_result_not_success')


def copy_public(item, url):
    source = f'https://{SOURCE}.supabase.co/storage/v1/object/public/' + object_path(item)
    with urllib.request.urlopen(source, timeout=60) as body:
        req = urllib.request.Request(url, data=body, method='PUT', headers={
            'Content-Type': item.get('m') or 'application/octet-stream',
            'Content-Length': str(item['s']), 'x-upsert': 'false'})
        with urllib.request.urlopen(req, timeout=180) as response:
            response.read(1024)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-ref', required=True, choices=[TARGET])
    parser.add_argument('--encrypted-manifest', required=True, type=Path)
    parser.add_argument('--manifest-sha256', required=True)
    parser.add_argument('--gpg-home', required=True, type=Path)
    parser.add_argument('--journal', required=True, type=Path)
    parser.add_argument('--expected-objects', type=int, default=105)
    parser.add_argument('--execute', action='store_true')
    args = parser.parse_args()
    raw = args.encrypted_manifest.read_bytes()
    if hashlib.sha256(raw).hexdigest() != args.manifest_sha256:
        raise RuntimeError('encrypted_manifest_hash_drift')
    encrypted = base64.b64decode(json.loads(raw)['encrypted_manifest'])
    result = subprocess.run(['gpg', '--homedir', str(args.gpg_home), '--batch', '--decrypt'],
                            input=encrypted, capture_output=True)
    if result.returncode:
        raise RuntimeError('manifest_decrypt_failed')
    items = json.loads(result.stdout)
    validate(items, args.expected_objects)
    done = journal_state(args.journal)
    print(json.dumps({'stage': 'plan', 'objects': len(items), 'bytes': sum(x['s'] for x in items),
                      'completed': len(done), 'execute': args.execute}), flush=True)
    if not args.execute:
        return
    lock = Path('/Users/fs/CodexWorkspace/Coordination/locks/supabase-' + TARGET + '.lock')
    with lock.open('x') as handle:
        handle.write('owner=codex\ntask=GORBOVA-SUPABASE-MIGRATION\npurpose=copy_storage_delta\n')
    try:
        key = service_key()
        copied = 0
        for item in items:
            actual = info(item, key)
            if actual is not None:
                if not verified(item, actual):
                    raise RuntimeError('existing_object_mismatch_no_overwrite')
                record(args.journal, item, 'verified_existing')
                continue
            if identity(item) in done:
                raise RuntimeError('completed_object_missing_no_replay')
            url = sign(item, key)
            record(args.journal, item, 'dispatching')
            try:
                (copy_public if item['b'] == 'avatars' else copy_private)(item, url)
                if not verified(item, info(item, key)):
                    raise RuntimeError('post_upload_readback_failed')
            except Exception:
                record(args.journal, item, 'uncertain')
                raise RuntimeError('upload_uncertain_stop_and_readback') from None
            record(args.journal, item, 'copied')
            copied += 1
            print(json.dumps({'stage': 'copied_verified', 'count': copied}), flush=True)
        print(json.dumps({'stage': 'complete', 'copied': copied, 'errors': 0}), flush=True)
    finally:
        lock.unlink()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # urllib exceptions may contain student paths or one-time URLs.
        print(json.dumps({'stage': 'STOP', 'error_type': type(error).__name__,
                          'reason': str(error) if type(error) is RuntimeError else 'details_suppressed'}))
        raise SystemExit(1)
