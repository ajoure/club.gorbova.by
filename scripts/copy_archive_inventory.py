#!/usr/bin/env python3
"""Read a native custom archive without persisting SQL or row values."""
import argparse
import collections
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

COPY = re.compile(rb'^COPY ([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*) \((.*?)\) FROM stdin;\n$')
MODULUS = 1 << 256


class InventoryError(Exception):
    pass


def inventory(lines):
    tables = {}
    current = None
    auth_pairs = []
    for line in lines:
        if current is None:
            match = COPY.fullmatch(line)
            if not match:
                if line.startswith(b'COPY '):
                    raise InventoryError('unsupported_copy_header')
                continue
            key = match[1].decode() + '.' + match[2].decode()
            if key in tables:
                raise InventoryError('duplicate_copy_section')
            columns = [x.strip().strip('"') for x in match[3].decode().split(',')]
            if len(set(columns)) != len(columns):
                raise InventoryError('duplicate_copy_column')
            current = dict(table=key, columns=columns, rows=0,
                           row_multiset_sha256_sum=0, maximum_row_bytes=0)
        elif line == b'\\.\n':
            current['row_multiset_sha256_sum'] = format(current['row_multiset_sha256_sum'], '064x')
            tables[current['table']] = current
            current = None
        else:
            if not line.endswith(b'\n'):
                raise InventoryError('incomplete_copy_row')
            current['rows'] += 1
            current['row_multiset_sha256_sum'] = (current['row_multiset_sha256_sum'] + int.from_bytes(hashlib.sha256(line).digest(), 'big')) % MODULUS
            current['maximum_row_bytes'] = max(current['maximum_row_bytes'], len(line))
            if current['table'] == 'auth.users':
                values = line.rstrip(b'\n').split(b'\t')
                if len(values) != len(current['columns']):
                    raise InventoryError('auth_column_alignment')
                user = values[current['columns'].index('id')]
                password = values[current['columns'].index('encrypted_password')]
                auth_pairs.append(hashlib.sha256(user + b'\0' + password).hexdigest())
    if current is not None:
        raise InventoryError('incomplete_copy_section')
    if not {'auth.users', 'auth.identities'} <= tables.keys():
        raise InventoryError('missing_auth_sections')
    return {'tables': tables,
            'table_count': len(tables),
            'total_rows': sum(x['rows'] for x in tables.values()),
            'auth_uuid_password_pair_fingerprint': hashlib.sha256('\n'.join(sorted(auth_pairs)).encode()).hexdigest(),
            'row_values_persisted': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--expected-sha256', required=True)
    parser.add_argument('--pg-restore', type=Path, required=True)
    parser.add_argument('--report', type=Path, required=True)
    args = parser.parse_args()
    if args.report.exists():
        parser.error('existing_report_must_not_be_overwritten')
    with args.archive.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != args.expected_sha256:
            parser.error('archive_checksum_mismatch')
    env = {k: v for k, v in os.environ.items() if not k.startswith('PG')}
    # Capture stderr only in memory. It must never enter the report or console.
    with subprocess.Popen([str(args.pg_restore), '--data-only', '--file', '-', str(args.archive)],
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, env=env) as process:
        try:
            result = inventory(process.stdout)
        except Exception:
            process.stdout.close()
            process.terminate()
            process.wait()
            raise InventoryError('inventory_failed_payload_suppressed') from None
        if process.wait():
            raise InventoryError('archive_data_read_failed')
    result.update(archive_sha256=args.expected_sha256, database_connections=0,
                  restore_executed=False, state='PASS_readonly_archive_inventory')
    descriptor = os.open(args.report, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        json.dump(result, stream, indent=2)
        stream.write('\n')
    print(json.dumps({k: result[k] for k in ('state', 'table_count', 'total_rows', 'restore_executed')}))


if __name__ == '__main__':
    try:
        main()
    except InventoryError:
        print(json.dumps({'state': 'STOP_inventory_failure', 'payload_suppressed': True}))
        raise SystemExit(2)
