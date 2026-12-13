#!/usr/bin/env python3
"""Archive-only schema metadata and source callback fence review. Never execute SQL."""
import argparse, collections, hashlib, json, os, re, subprocess, sys
from pathlib import Path
from pglast import parse_sql
from pglast.stream import RawStream
from copy_restore_plan import PROTECTED_FUNCTIONS

def statements(content):
    content = b'\n'.join(x for x in content.splitlines() if not x.startswith(b'\\'))
    # stmt_location is a byte offset, not a Unicode character offset. Deparse
    # each AST independently so preceding Cyrillic text cannot corrupt flags.
    for raw in parse_sql(content.decode('utf-8')):
        yield type(raw.stmt).__name__, RawStream()(raw.stmt), raw.stmt

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--archive', type=Path, required=True)
    p.add_argument('--pg-restore', type=Path, required=True)
    p.add_argument('--report', type=Path, required=True)
    p.add_argument('--expected-sha256', required=True)
    a = p.parse_args()
    if a.report.exists(): p.error('existing_report_no_overwrite')
    with a.archive.open('rb') as stream:
        archive_sha256 = hashlib.file_digest(stream, 'sha256').hexdigest()
    if archive_sha256 != a.expected_sha256:
        p.error('archive_checksum_mismatch')
    # Raw SQL and function bodies remain in this process only.
    command = [str(a.pg_restore), '--schema-only', '--no-owner', '--file', '-']
    for schema in ('public', 'private', 'referral_private', 'drizzle'):
        command.extend(['--schema', schema])
    command.append(str(a.archive))
    raw = subprocess.check_output(command, stderr=subprocess.DEVNULL)
    parsed = list(statements(raw))
    kinds = collections.Counter(x[0] for x in parsed)
    tables, enums, functions = {}, {}, []
    risks = {'http': r'\b(?:extensions\.)?http(?:_get|_post)?\s*\(',
             'pg_net': r'\bnet\.http_\w+\s*\(',
             'vault': r'\bvault\.decrypted_secrets\b',
             'source_ref': 'hdjgkjceownmmnrqqtuz',
             'dynamic_sql': r'\bEXECUTE\s+',
             'cron': r'\bcron\.(?:schedule|unschedule|alter_job)\s*\('}
    for kind, text, node in parsed:
        if kind == 'CreateStmt':
            key = (node.relation.schemaname or 'public') + '.' + node.relation.relname
            cols = []
            for entry in node.tableElts or ():
                if type(entry).__name__ != 'ColumnDef': continue
                cols.append({'name': entry.colname, 'type': RawStream()(entry.typeName),
                             'constraints_md5': hashlib.md5(str(tuple(RawStream()(x) for x in entry.constraints or ())).encode()).hexdigest()})
            tables[key] = cols
        elif kind == 'CreateEnumStmt':
            enums['.'.join(x.sval for x in node.typeName)] = [x.sval for x in node.vals]
        elif kind == 'CreateFunctionStmt':
            functions.append({'identity': '.'.join(x.sval for x in node.funcname),
                              'definition_sha256': hashlib.sha256(text.encode()).hexdigest(),
                              'flags': [name for name, pattern in risks.items() if re.search(pattern, text, re.I)]})
    report = {'state': 'archive_schema_metadata_review',
              'archive_sha256': archive_sha256,
              'statement_kinds': dict(kinds), 'tables': tables, 'enum_types': enums,
              'functions': functions, 'function_flag_counts': {k: sum(k in x['flags'] for x in functions) for k in risks},
              'protected_callbacks_present': sorted({x['identity'] for x in functions if x['identity'].startswith('public.') and x['identity'].split('.',1)[1] in PROTECTED_FUNCTIONS}),
              'callback_safety_proven': False,
              'raw_schema_SQL_persisted': False, 'database_connections': 0, 'restore_allowed': False}
    with os.fdopen(os.open(a.report, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as stream:
        json.dump(report, stream, indent=2); stream.write('\n')
    print(json.dumps({k:report[k] for k in ('state','statement_kinds','function_flag_counts','callback_safety_proven','restore_allowed')}))

if __name__ == '__main__':
    try:
        main()
    except Exception:
        print(json.dumps({'state':'STOP_schema_metadata_review','payload_suppressed':True}))
        raise SystemExit(2)
