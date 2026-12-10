#!/usr/bin/env python3
"""One own-copy, rollback-only rehearsal. Default mode is read-only preflight.

No credentials, SQL bodies, COPY rows or database exception messages are emitted.
An externally reviewed manifest is mandatory: missing proof is NO_GO, never an
invitation to infer that executable expressions or the live closure are safe.
"""
from __future__ import annotations
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import stat
import threading
import uuid
import time

from psycopg import sql
import copy_restore_connection as connection
import copy_restore_verify as verify
from copy_archive_inventory import COPY, MODULUS
from copy_restore_plan import APP_SCHEMAS, compile_plan
from copy_restore_catalog import CatalogBlocked, capture_catalog_contract, verify_catalog
from copy_restore_bindings import BindingBlocked, BindingManifest, make_manifest, verify_bindings

TARGET = connection.TARGET
AUTH_EXCLUDED = 'auth.schema_migrations'
IDENT = re.compile(r'^[a-z_][a-z0-9_]*$')
SHA = re.compile(r'^[a-f0-9]{64}$')


class Stop(Exception):
    pass


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str,
                                    separators=(',', ':')).encode()).hexdigest()


def exclusive_json(path, value):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(value, stream, sort_keys=True, indent=2, default=str)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    fsync_directory(Path(path).parent)


def fsync_directory(path):
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


MUTEX = Path('/Users/fs/CodexWorkspace/Coordination/locks/owncopy-populated-restore-' + TARGET + '.flock')
JOURNAL = MUTEX.with_suffix('.receipt.json')
COORDINATION_LOCK = MUTEX.parent / ('supabase-' + TARGET + '.lock')
COORDINATION_TASK = 'GORBOVA-COPY-FINAL-DELTA-GUARD'


class CoordinationLock:
    """Observe an existing root-owned canonical lock; never claim or remove it."""
    def __init__(self, session, pinned):
        self.session, self.pinned = session, pinned
    @staticmethod
    def _read(session):
        if not isinstance(session, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,160}', session):
            raise Stop('actual_coordination_session_required')
        try:
            fd = os.open(COORDINATION_LOCK, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
            try:
                before = os.fstat(fd)
                if not stat.S_ISREG(before.st_mode) or before.st_size > 4096:
                    raise Stop('canonical_coordination_lock_shape_invalid')
                content = os.read(fd, 4097)
                after = os.fstat(fd)
                named = os.stat(COORDINATION_LOCK, follow_symlinks=False)
            finally:
                os.close(fd)
        except OSError:
            raise Stop('canonical_coordination_lock_missing_or_unreadable') from None
        def version(value):
            return (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)
        if len(content) > 4096 or version(before) != version(after) or version(after) != version(named):
            raise Stop('canonical_coordination_lock_changed_during_read')
        try:
            fields = {}
            for line in content.decode('utf-8').splitlines():
                key, value = line.split('=', 1)
                if key in fields:
                    raise ValueError()
                fields[key] = value
        except (UnicodeError, ValueError):
            raise Stop('canonical_coordination_lock_metadata_invalid') from None
        if fields.get('owner') != 'codex' or fields.get('task') != COORDINATION_TASK or fields.get('session') != session:
            raise Stop('canonical_coordination_lock_foreign_owner_task_or_session')
        return version(after), hashlib.sha256(content).hexdigest()
    @classmethod
    def capture(cls, session):
        return cls(session, cls._read(session))
    def check(self, *ignored):
        if self._read(self.session) != self.pinned:
            raise Stop('canonical_coordination_lock_inode_or_content_changed')
    def metadata(self):
        return {'canonical_resource': 'supabase-' + TARGET,
                'metadata_sha256': self.pinned[1], 'owner_task_session_verified': True}


class DispatchJournal:
    def __init__(self, path, value):
        self.path, self.value = Path(path), value
    @classmethod
    def claim(cls, args, baseline, pid, coordination_metadata=None, recovered_predata=None):
        value = {'target': TARGET, 'archive_sha256': args.expected_sha,
                 'attempt_id': str(uuid.uuid4()), 'state': 'DISPATCHED_BEFORE_BEGIN',
                 'backend_pid': pid, 'baseline_sha256': digest(baseline),
                 'coordination_lock': coordination_metadata,
                 'report_file': str(args.report.resolve()),
                 'baseline_file': str(Path(str(args.report) + '.baseline.json').resolve()),
                 'started_at_utc': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                 'rehearsal_authorization_consumed': True, 'new_dispatch_allowed': False}
        value['data_load_dispatched'] = False
        if recovered_predata is None:
            exclusive_json(JOURNAL, value)
        else:
            previous = recovered_predata['journal']
            if digest(json.loads(JOURNAL.read_text())) != recovered_predata['journal_sha256']:
                raise Stop('recovered_predata_journal_changed_before_claim')
            number = previous.get('run_number', 1)
            history = Path(previous['report_file'] + '.journal-history.json')
            exclusive_json(history, previous)
            value.update(attempt_id=previous['attempt_id'], run_number=number + 1,
                prior_journal_file=str(history), prior_journal_sha256=digest(previous),
                continuation_kind='verified_rollback_before_any_data_load')
            temp = JOURNAL.with_name('.' + JOURNAL.name + '.' + str(uuid.uuid4()) + '.next')
            exclusive_json(temp, value)
            os.replace(temp, JOURNAL)
            fsync_directory(JOURNAL.parent)
        return cls(JOURNAL, value)
    def phase(self, state, **safe_fields):
        value = dict(self.value, state=state, **safe_fields)
        temp = self.path.with_name('.' + self.path.name + '.' + str(uuid.uuid4()) + '.next')
        exclusive_json(temp, value)
        os.replace(temp, self.path)
        fsync_directory(self.path.parent)
        self.value = value


def require_unconsumed_dispatch():
    if JOURNAL.exists():
        # Terminal success also consumes the one authorized rehearsal. There is
        # no force/delete/retry CLI. Recovery is independently read-only using
        # this journal's same immutable baseline, never a new report dispatch.
        raise Stop('canonical_rehearsal_receipt_exists_readonly_recovery_only')


def recovered_predata_source(args):
    """Only continue the SAME workflow after an exact, proven pre-data rollback.

    No uncertain outcome, completed run or dispatched TRUNCATE/COPY can enter
    this path. The default new-dispatch prohibition remains unchanged.
    """
    value = json.loads(JOURNAL.read_text())
    if (value.get('target') != TARGET or value.get('state') != 'RECOVERY_READBACK_PASS' or
            value.get('recovery_readback_passed') is not True or
            value.get('rehearsal_authorization_consumed') is not True or
            value.get('new_dispatch_allowed') is not False or value.get('data_load_dispatched', False) is not False or
            value.get('archive_sha256') != args.expected_sha):
        raise Stop('predata_continuation_requires_verified_rollback_without_data_dispatch')
    recovery_path = Path(value['recovery_report_file'])
    if hashlib.sha256(recovery_path.read_bytes()).hexdigest() != value.get('recovery_report_sha256'):
        raise Stop('predata_recovery_report_digest_mismatch')
    recovery = json.loads(recovery_path.read_text())
    if (recovery.get('state') != 'PASS_READONLY_RECOVERY' or recovery.get('restore_started') is not False or recovery.get('new_dispatch_allowed') is not False or recovery.get('target') != TARGET or recovery.get('attempt_id') != value['attempt_id'] or
            any(recovery.get('readback', {}).get(key) is not True for key in
                ('original_transaction_ended', 'full_native_baseline_restored', 'ledger_preexisting_rows_preserved'))):
        raise Stop('predata_recovery_full_readback_required')
    previous_path = Path(value['report_file'])
    previous = json.loads(previous_path.read_text())
    if (previous.get('state') != 'STOP_ROLLBACK_REHEARSAL' or previous.get('restore_started') is not True or
            any(key in previous.get('binding_proofs', {}) for key in
                ('explicit_COPY_full', 'before_copy', 'after_post_data'))):
        raise Stop('predata_only_continuation_data_stage_may_have_started')
    # Before the durable data marker existed, only this reviewed runner version
    # is recognised: its explicit/full binding proof strictly precedes TRUNCATE.
    manifest = json.loads(args.review_manifest.read_text())
    launch = json.loads(Path(manifest['prior_launch_file']).read_text())
    previous_code = launch.get('code_sha')
    known_predata = (previous_code == 'ed1d1ebfa547c6ff21bc4966c43f9c53643d9250' or
        previous_code == '6f92f28f4cee729dc9fdf121a0cd34880c3e5173' and
        value.get('data_load_dispatched') is False)
    if (launch.get('report_sha256') != hashlib.sha256(previous_path.read_bytes()).hexdigest() or
            not known_predata or
            manifest.get('continued_attempt_id') != value['attempt_id'] or
            manifest.get('prior_recovery_sha256') != value['recovery_report_sha256'] or
            manifest.get('recovered_predata_reviewed') is not True):
        raise Stop('predata_continuation_exact_previous_code_and_review_required')
    baseline = json.loads(Path(value['baseline_file']).read_text())
    if digest(baseline) != value['baseline_sha256']:
        raise Stop('predata_previous_baseline_digest_mismatch')
    return dict(journal=value, baseline=baseline, journal_sha256=digest(value))


def recovered_predata_baseline_gate(previous, baseline):
    old = previous['baseline']
    if (row_snapshot_baseline(old) != row_snapshot_baseline(baseline) or
            old['configuration_sha256'] != baseline['configuration_sha256'] or
            any(baseline['ledger_identity_row_digests'].get(key) != value
                for key, value in old['ledger_identity_row_digests'].items())):
        raise Stop('predata_continuation_original_baseline_no_longer_current')


@contextlib.contextmanager
def target_mutex():
    # Persistent inode; never unlink a flock file (that permits split locks).
    fd = os.open(MUTEX, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop('canonical_target_mutex_busy') from None
        yield
    finally:
        os.close(fd)


def bounded_call(action, seconds, failure):
    result, errors = [], []
    finished = threading.Event()
    def work():
        try:
            result.append(action())
        except BaseException as error:
            errors.append(error)
        finally:
            finished.set()
    thread = threading.Thread(target=work, daemon=True)
    thread.start()
    if not finished.wait(seconds):
        raise Stop(failure)
    if errors:
        raise errors[0]
    return result[0]


def bounded_close(db):
    try:
        bounded_call(db.close, 2, 'UNCERTAIN_transport_close_deadline')
    except BaseException:
        pass


@contextlib.contextmanager
def managed_connection(db):
    try:
        yield db
    finally:
        bounded_close(db)


class CheckedCopy:
    def __init__(self, value, pulse):
        self.value, self.pulse = value, pulse
    def __enter__(self):
        self.pulse()
        self.stream = self.value.__enter__()
        return self
    def __exit__(self, *exc):
        return self.value.__exit__(*exc)
    def write(self, data):
        self.pulse(len(data))
        self.stream.write(data)
        self.pulse()
    def __iter__(self):
        iterator = iter(self.stream)
        while True:
            self.pulse()
            try:
                value = next(iterator)
            except StopIteration:
                return
            self.pulse(len(value))
            yield value


class CheckedCursor:
    def __init__(self, value, pulse):
        self.value, self.pulse = value, pulse
    def __getattr__(self, name):
        value = getattr(self.value, name)
        if callable(value):
            raise Stop('unchecked_cursor_method_forbidden')
        return value
    @property
    def connection(self):
        return CheckedDB(self.value.connection, self.pulse)
    def __enter__(self):
        self.pulse()
        self.value.__enter__()
        return self
    def __exit__(self, *exc):
        return self.value.__exit__(*exc)
    def execute(self, *args, **kwargs):
        self.pulse()
        self.value.execute(*args, **kwargs)
        self.pulse()
        return self
    def executemany(self, *args, **kwargs):
        self.pulse()
        self.value.executemany(*args, **kwargs)
        self.pulse()
        return self
    def fetchone(self):
        self.pulse()
        value = self.value.fetchone()
        self.pulse()
        return value
    def fetchall(self):
        self.pulse()
        value = self.value.fetchall()
        self.pulse()
        return value
    def copy(self, *args, **kwargs):
        self.pulse()
        return CheckedCopy(self.value.copy(*args, **kwargs), self.pulse)


class CheckedDB:
    def __init__(self, value, pulse):
        self.value, self.pulse = value, pulse
    def __getattr__(self, name):
        if name == 'pgconn':
            raise Stop('raw_connection_escape_forbidden')
        value = getattr(self.value, name)
        if callable(value):
            raise Stop('unchecked_connection_method_forbidden')
        return value
    def execute(self, *args, **kwargs):
        return self.cursor().execute(*args, **kwargs)
    def cursor(self, *args, **kwargs):
        self.pulse()
        return CheckedCursor(self.value.cursor(*args, **kwargs), self.pulse)


def fetch(db, query, params=()):
    with db.cursor() as cur:
        cur.execute(query, params)
        return cur.fetchall()


def identity(db):
    row = fetch(db, """SELECT current_user,pg_backend_pid(),
      (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()),
      (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname=current_user)""")[0]
    if row[0] != 'postgres' or row[2:] != (True, True):
        raise Stop('postgres_TLS_bypassrls_required')
    return row[1]


def begin(db, readonly=False):
    with db.cursor() as cur:
        # Owning transaction uses READ COMMITTED until deterministic table locks
        # are held: role/catalog probes must not pin an older MVCC snapshot and
        # hide a write committed immediately before lock acquisition. The full
        # locked table set then supplies stable row contents through rollback.
        isolation = 'REPEATABLE READ READ ONLY' if readonly else 'READ COMMITTED'
        cur.execute('BEGIN ISOLATION LEVEL ' + isolation)
        for statement in ("SET LOCAL search_path=''", "SET LOCAL statement_timeout='120s'",
                          "SET LOCAL max_parallel_maintenance_workers=0", "SET LOCAL max_parallel_workers_per_gather=0",
                          "SET LOCAL lock_timeout='2s'", "SET LOCAL idle_in_transaction_session_timeout='120s'"):
            cur.execute(statement)
    verify.require_bypassrls(db)
    verify.configure_copy_text(db)


def table_columns(db):
    rows = fetch(db, """SELECT n.nspname,c.relname,a.attname FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
      WHERE (n.nspname=ANY(%s) OR (n.nspname='copy_preview' AND c.relname='qa_users'))
      AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
      ORDER BY n.nspname,c.relname,a.attnum""", (sorted(APP_SCHEMAS | {'auth'}),))
    result = {}
    for schema, table, column in rows:
        result.setdefault(schema + '.' + table, []).append(column)
    return result


# Full catalog rows are hashed in memory, including function bodies, ACLs,
# defaults, policies and platform Auth schema. No SQL or raw catalog is persisted.
CATALOG = """SELECT 'class',c.oid::text,to_jsonb(c)::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'attribute',a.attrelid::text||':'||a.attnum,to_jsonb(a)::text FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'proc',p.oid::text,to_jsonb(p)::text FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'constraint',c.oid::text,to_jsonb(c)::text FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'default',a.oid::text,to_jsonb(a)::text FROM pg_catalog.pg_attrdef a JOIN pg_catalog.pg_class c ON c.oid=a.adrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'trigger',t.oid::text,to_jsonb(t)::text FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'policy',p.oid::text,to_jsonb(p)::text FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid=p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'namespace',n.oid::text,to_jsonb(n)::text FROM pg_catalog.pg_namespace n WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'index',i.indexrelid::text,to_jsonb(i)::text FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'sequence',s.seqrelid::text,to_jsonb(s)::text FROM pg_catalog.pg_sequence s JOIN pg_catalog.pg_class c ON c.oid=s.seqrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'type',t.oid::text,to_jsonb(t)::text FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'enum',e.oid::text,to_jsonb(e)::text FROM pg_catalog.pg_enum e JOIN pg_catalog.pg_type t ON t.oid=e.enumtypid JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'default_acl',a.oid::text,to_jsonb(a)::text FROM pg_catalog.pg_default_acl a JOIN pg_catalog.pg_namespace n ON n.oid=a.defaclnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'description',d.classoid::text||':'||d.objoid||':'||d.objsubid,to_jsonb(d)::text
FROM pg_catalog.pg_description d WHERE d.objoid IN (
 SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s))
UNION ALL SELECT 'rewrite',r.oid::text,to_jsonb(r)::text FROM pg_catalog.pg_rewrite r
JOIN pg_catalog.pg_class c ON c.oid=r.ev_class JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
ORDER BY 1,2"""


def catalog_hash(db, schemas):
    return digest(fetch(db, CATALOG, (list(schemas),) * 15))


def sequences(db):
    result = {}
    for schema, name in fetch(db, """SELECT n.nspname,c.relname FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='S'
      AND n.nspname=ANY(%s) ORDER BY 1,2""", (sorted(APP_SCHEMAS | {'auth'}),)):
        result[schema + '.' + name] = list(fetch(db, sql.SQL('SELECT last_value,is_called FROM {}').format(sql.Identifier(schema, name)))[0])
    return result


def closure_hash(db):
    # Only the live RPC closure, never other copy_preview tables (qa_users is
    # intentionally truncated in the owning transaction). Exclude maintenance
    # counters; pin structural properties, ownership, ACL, expression semantics.
    return digest(fetch(db, """SELECT 'proc',p.oid::text,to_jsonb(p)::text
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname='copy_telegram_ingress_accept'
      UNION ALL SELECT 'class',c.oid::text,
        (to_jsonb(c)-'relpages'-'reltuples'-'relallvisible'-'relallfrozen'-'relfrozenxid'-'relminmxid')::text
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='copy_preview' AND c.relname='telegram_ingress_updates'
      UNION ALL SELECT 'attribute',a.attnum::text,to_jsonb(a)::text
      FROM pg_catalog.pg_attribute a WHERE a.attrelid='copy_preview.telegram_ingress_updates'::regclass
      UNION ALL SELECT 'constraint',c.oid::text,to_jsonb(c)::text
      FROM pg_catalog.pg_constraint c WHERE c.conrelid='copy_preview.telegram_ingress_updates'::regclass
      UNION ALL SELECT 'default',a.oid::text,to_jsonb(a)::text
      FROM pg_catalog.pg_attrdef a WHERE a.adrelid='copy_preview.telegram_ingress_updates'::regclass
      UNION ALL SELECT 'trigger',t.oid::text,to_jsonb(t)::text
      FROM pg_catalog.pg_trigger t WHERE t.tgrelid='copy_preview.telegram_ingress_updates'::regclass
      UNION ALL SELECT 'policy',p.oid::text,to_jsonb(p)::text
      FROM pg_catalog.pg_policy p WHERE p.polrelid='copy_preview.telegram_ingress_updates'::regclass
      UNION ALL SELECT 'index',i.indexrelid::text,to_jsonb(i)::text
      FROM pg_catalog.pg_index i WHERE i.indrelid='copy_preview.telegram_ingress_updates'::regclass
      UNION ALL SELECT 'role',r.oid::text,
        jsonb_build_array(r.rolname,r.rolsuper,r.rolinherit,r.rolcreaterole,r.rolcreatedb,
          r.rolcanlogin,r.rolreplication,r.rolbypassrls,r.rolconfig)::text
      FROM pg_catalog.pg_roles r WHERE r.rolname='service_role'
      UNION ALL SELECT 'namespace',n.oid::text,to_jsonb(n)::text
      FROM pg_catalog.pg_namespace n WHERE n.nspname='copy_preview'
      ORDER BY 1,2"""))


def qa_schema_hash(db):
    return digest(fetch(db, """SELECT 'class',c.oid::text,to_jsonb(c)::text
      FROM pg_catalog.pg_class c WHERE c.oid='copy_preview.qa_users'::regclass
      UNION ALL SELECT 'attribute',a.attnum::text,to_jsonb(a)::text
      FROM pg_catalog.pg_attribute a WHERE a.attrelid='copy_preview.qa_users'::regclass
      UNION ALL SELECT 'constraint',c.oid::text,to_jsonb(c)::text
      FROM pg_catalog.pg_constraint c WHERE c.conrelid='copy_preview.qa_users'::regclass
      UNION ALL SELECT 'default',a.oid::text,to_jsonb(a)::text
      FROM pg_catalog.pg_attrdef a WHERE a.adrelid='copy_preview.qa_users'::regclass
      UNION ALL SELECT 'trigger',t.oid::text,to_jsonb(t)::text
      FROM pg_catalog.pg_trigger t WHERE t.tgrelid='copy_preview.qa_users'::regclass
      UNION ALL SELECT 'policy',p.oid::text,to_jsonb(p)::text
      FROM pg_catalog.pg_policy p WHERE p.polrelid='copy_preview.qa_users'::regclass
      UNION ALL SELECT 'index',i.indexrelid::text,to_jsonb(i)::text
      FROM pg_catalog.pg_index i WHERE i.indrelid='copy_preview.qa_users'::regclass
      UNION ALL SELECT 'type',t.oid::text,to_jsonb(t)::text
      FROM pg_catalog.pg_type t WHERE t.typrelid='copy_preview.qa_users'::regclass
      ORDER BY 1,2"""))


def snapshot(db):
    cols = table_columns(db)
    return {'tables': {key: verify.copy_fingerprint(db, *key.split('.'), columns)
                       for key, columns in sorted(cols.items())},
            'columns_sha256': digest(cols),
            'schema_sha256': digest([catalog_hash(db, sorted(APP_SCHEMAS | {'auth'})), qa_schema_hash(db)]),
            'sequences': sequences(db), 'closure_sha256': closure_hash(db),
            'event_triggers_sha256': digest(fetch(db,
                'SELECT to_jsonb(e)::text FROM pg_catalog.pg_event_trigger e ORDER BY oid'))}


def ledger_recovery_digests(ledger):
    # Recovery proof contains only a digest of the composite ledger identity and
    # the full-row digest. No payload, nonce, chat_id or raw ledger identifier.
    return {digest(list(key)): row[-1].hex() for key, row in ledger.rows.items()}


def row_snapshot_baseline(baseline):
    return {key: value for key, value in baseline.items()
            if key not in {'configuration_sha256', 'ledger_identity_row_digests'}}


def configuration_value(path, value):
    # These API collections have identities, but no ordering contract. Preserve
    # every field and reject ambiguous identities; do not reorder Auth settings.
    identity_key = {'/functions': 'slug', '/secrets': 'name'}.get(path)
    if identity_key is None:
        return value
    if not isinstance(value, list) or any(
            not isinstance(row, dict) or
            not isinstance(row.get(identity_key), str) or not row[identity_key]
            for row in value):
        raise Stop('configuration_collection_identity_shape_invalid')
    identities = [row[identity_key] for row in value]
    if len(set(identities)) != len(identities):
        raise Stop('configuration_collection_duplicate_identity')
    return sorted(value, key=lambda row: row[identity_key])


def configuration():
    return {path: digest(configuration_value(path, connection.management_get(path))) for path in
            ('/config/auth', '/config/auth/signing-keys', '/config/auth/signing-keys/legacy',
             '/functions', '/secrets', '/config/disk')}


def validate_inventory(value):
    tables = value['tables']
    allowed = sorted(key for key in tables if key.split('.')[0] in APP_SCHEMAS or
                     (key.startswith('auth.') and key != AUTH_EXCLUDED))
    if sum(k.startswith('auth.') for k in allowed) != 26 or len(allowed) != 444:
        raise Stop('exact_418_APP_26_Auth_scope_required')
    for key in allowed:
        parts = key.split('.')
        item = tables[key]
        if len(parts) != 2 or not all(IDENT.fullmatch(p) for p in parts) or not item['columns'] or len(set(item['columns'])) != len(item['columns']) or not all(IDENT.fullmatch(c) for c in item['columns']):
            raise Stop('unsupported_inventory_identifiers')
    if sum(tables[k]['rows'] for k in allowed) != 3059960:
        raise Stop('frozen_source_row_count_mismatch')
    return allowed


@contextlib.contextmanager
def archive_process(args, schema=False):
    env = {k: v for k, v in os.environ.items() if not k.startswith('PG')}
    cmd = [str(args.pg_restore), '--schema-only' if schema else '--data-only', '--no-owner', '--file', '-']
    if schema:
        for name in sorted(APP_SCHEMAS):
            cmd += ['--schema', name]
    cmd.append(str(args.archive))
    process = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, env=env)
    try:
        yield process.stdout
        if process.wait(timeout=120):
            raise Stop('archive_reader_failed')
    finally:
        process.stdout.close()
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def source_enum_manifest(plan):
    enums = {}
    for key, entry in plan.catalog_source.items():
        if entry.kind != 'enum':
            continue
        name = '.'.join(part.sval for part in entry.node.typeName)
        labels = tuple(part.sval for part in entry.node.vals)
        if key != 'enum:' + name or name in enums:
            raise Stop('source_AST_enum_identity_mismatch')
        enums[name] = labels
    return enums


def load_binding_manifest(args, plan):
    if args.binding_review is None or args.auth_enum_review is None:
        raise Stop('binding_and_Auth_enum_reviews_required')
    return make_manifest(args.binding_review.read_bytes(), source_enum_manifest(plan),
                         args.expected_sha, args.auth_enum_review.read_bytes())


def relation_pairs(allowed):
    if len(allowed) != 444 or len(set(allowed)) != 444:
        raise Stop('exact_444_restore_relation_scope_required')
    pairs = []
    for key in sorted(allowed):
        parts = key.split('.')
        if len(parts) != 2 or parts[0] not in APP_SCHEMAS | {'auth'} or not all(IDENT.fullmatch(part) for part in parts):
            raise Stop('invalid_restore_relation_identity')
        pairs.append(tuple(parts))
    if sum(pair[0] == 'auth' for pair in pairs) != 26:
        raise Stop('exact_26_Auth_binding_scope_required')
    return tuple(pairs) + (('copy_preview', 'qa_users'),)


def guard_column_coverage(db, inventory, allowed):
    """Explicit COPY includes every Native non-generated column; no defaults."""
    pairs = [tuple(key.split('.')) for key in sorted(allowed)]
    if not pairs or len(set(pairs)) != len(pairs):
        raise Stop('explicit_COPY_relation_scope_invalid')
    rows = fetch(db, """SELECT n.nspname,c.relname,a.attname,a.attgenerated
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
      JOIN ROWS FROM (pg_catalog.unnest(%s::text[]), pg_catalog.unnest(%s::text[]))
        AS requested(schema_name,table_name)
        ON requested.schema_name=n.nspname AND requested.table_name=c.relname
      WHERE c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
      ORDER BY n.nspname,c.relname,a.attnum""", ([p[0] for p in pairs], [p[1] for p in pairs]))
    columns, generated = {}, {}
    for schema, table, column, flag in rows:
        key = schema + '.' + table
        if flag not in ('', 's', 'v'):
            raise Stop('unknown_native_generated_column_kind')
        (generated if flag else columns).setdefault(key, []).append(column)
    if set(columns) != set(allowed):
        raise Stop('explicit_COPY_native_relation_coverage_mismatch')
    for key in allowed:
        expected = inventory['tables'][key]['columns']
        actual = columns[key]
        if (len(actual) != len(set(actual)) or len(expected) != len(set(expected)) or
            set(actual) != set(expected) or set(expected) & set(generated.get(key, []))):
            raise Stop('explicit_COPY_must_cover_all_native_nongenerated_columns')
    return {'relations': len(allowed), 'all_nongenerated_columns_explicit': True,
            'generated_columns_excluded': sum(len(v) for v in generated.values())}


def binding_proof(db, pairs, manifest, proofs, timings, label, scope):
    with timed_phase(timings, 'binding_' + label + '_seconds'):
        result = verify_bindings(db, pairs, manifest)
    proofs[label] = {'scope': scope, 'relation_count': len(pairs), **result}
    return result


def source_sequences(line):
    """Parse the only accepted setval form; never execute archive SQL."""
    match = re.fullmatch(rb"SELECT pg_catalog\.setval\('([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)', (-?[0-9]+), (true|false)\);\n", line)
    if not match:
        raise Stop('unsupported_source_sequence_metadata')
    return match[1].decode() + '.' + match[2].decode(), (int(match[3]), match[4] == b'true')


def stream_restore(db, lines, inventory, allowed, pulse):
    seen, sequences_out = set(), {}
    iterator = iter(lines)
    for line in iterator:
        pulse()
        match = COPY.fullmatch(line)
        if match:
            key = match[1].decode() + '.' + match[2].decode()
            if key in seen or key not in inventory['tables']:
                raise Stop('duplicate_or_unknown_copy_section')
            seen.add(key)
            columns = [c.strip().strip('"') for c in match[3].decode().split(',')]
            item = inventory['tables'][key]
            if columns != item['columns']:
                raise Stop('copy_column_order_mismatch')
            rows = total = 0
            sink = contextlib.nullcontext(None)
            if key in allowed:
                sink = db.cursor()
            with sink as cur:
                copying = contextlib.nullcontext(None) if cur is None else cur.copy(sql.SQL('COPY {} ({}) FROM STDIN').format(sql.Identifier(*key.split('.')), sql.SQL(',').join(map(sql.Identifier, columns))))
                with copying as target:
                    for row in iterator:
                        pulse(len(row))
                        if row == b'\\.\n':
                            break
                        if not row.endswith(b'\n') or len(row) > max(8 * 1024 * 1024, item['maximum_row_bytes']):
                            raise Stop('incomplete_or_oversize_copy_row')
                        rows += 1
                        total = (total + int.from_bytes(hashlib.sha256(row).digest(), 'big')) % MODULUS
                        if target is not None:
                            target.write(row)
                    else:
                        raise Stop('incomplete_copy_section')
            if rows != item['rows'] or format(total, '064x') != item['row_multiset_sha256_sum']:
                raise Stop('streamed_archive_fingerprint_mismatch')
        elif b'setval(' in line:
            key, value = source_sequences(line)
            if key in sequences_out:
                raise Stop('duplicate_source_sequence')
            sequences_out[key] = value
        elif line.startswith(b'COPY '):
            raise Stop('unsupported_copy_header')
        # Other archive SQL is deliberately not executed.
    if seen != set(inventory['tables']):
        raise Stop('incomplete_archive_inventory_coverage')
    return sequences_out


class Watchdog:
    """Checks independently even while the owning backend blocks in COPY/DDL."""
    def __init__(self, guard, db, closure_check, before_check=lambda: None):
        self.guard, self.db, self.closure_check = guard, db, closure_check
        self.before_check = before_check
        self.done = threading.Event()
        self.request = threading.Event()
        self.checked = threading.Event()
        self.byte_count = 0
        self.failure = None
        self.last_checked = time.monotonic()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.deadline_thread = threading.Thread(target=self._deadline, daemon=True)

    def _cancel(self, reason):
        if self.failure is None:
            self.failure = reason
        self.checked.set()
        try:
            self.db.cancel_safe(timeout=1)
        except BaseException:
            pass

    def _deadline(self):
        while not self.done.wait(0.05):
            if self.failure or time.monotonic() - self.last_checked > 2:
                self._cancel(self.failure or 'resource_monitor_stale_two_seconds')

    def _run(self):
        while not self.done.is_set():
            self.request.wait(0.5)
            self.request.clear()
            if self.done.is_set():
                return
            try:
                self.before_check()
                self.guard.check()
                self.closure_check()
                self.last_checked = time.monotonic()
                self.checked.set()
            except BaseException:
                self._cancel('resource_or_live_closure_monitor_failed')
                return

    def pulse(self, byte_count=0):
        if self.failure:
            raise Stop(self.failure)
        if self.byte_count + byte_count >= 64 * 1024 * 1024:
            self.checked.clear()
            self.request.set()
            if not self.checked.wait(60):
                self._cancel('resource_monitor_timeout')
                raise Stop('resource_monitor_timeout')
            self.byte_count = 0
            if self.failure:
                raise Stop(self.failure)
        self.byte_count += byte_count

    def __enter__(self):
        self.last_checked = time.monotonic()
        self.thread.start()
        self.deadline_thread.start()
        return self

    def __exit__(self, *exc):
        self.done.set()
        self.request.set()
        self.thread.join(timeout=60)
        self.deadline_thread.join(timeout=1)
        if self.thread.is_alive() or self.deadline_thread.is_alive():
            raise Stop('monitor_did_not_stop')
        if self.failure or exc[0] is None:
            self.pulse()


def review_gate(manifest, plan, args, baseline, *, catalog_verifier=None, binding_manifest=None):
    if not isinstance(binding_manifest, BindingManifest):
        raise Stop('reviewed_binding_manifest_required')
    required = {'binding_manifest_sha256': digest(binding_manifest.metadata()), 'archive_sha256': args.expected_sha, 'plan_sha256': plan.metadata()['plan_sha256'],
                'baseline_schema_sha256': baseline['schema_sha256'],
                'closure_sha256': baseline['closure_sha256'],
                'executable_expressions_reviewed': True,
                'callback_fences_and_ACLs_reviewed': True,
                'live_RPC_dependency_closure_reviewed': True,
                'no_external_effects_reviewed': True}
    if any((manifest.get(k) is not True) if v is True else (manifest.get(k) != v)
           for k, v in required.items()):
        raise Stop('external_review_manifest_missing_or_not_bound')
    app_sequences = manifest.get('app_sequence_allowlist')
    if (not isinstance(app_sequences, list) or len(app_sequences) != 4 or
        any(not isinstance(key, str) or key.count('.') != 1 or
            key.split('.')[0] not in APP_SCHEMAS or
            not all(IDENT.fullmatch(part) for part in key.split('.')) for key in app_sequences) or
        len(set(app_sequences)) != 4):
        raise Stop('exact_four_reviewed_APP_sequence_names_required')
    if not SHA.fullmatch(str(manifest.get('evidence_sha256', ''))):
        raise Stop('external_review_evidence_digest_required')
    if catalog_verifier is None:
        raise Stop('typed_during_restore_schema_verifier_not_yet_available')
    return catalog_verifier


def trigger_guards(db, relations):
    # Replica mode must never activate always/replica application triggers.
    events = fetch(db, 'SELECT evtenabled FROM pg_catalog.pg_event_trigger')
    if len(events) != 6 or any(row[0] != 'O' for row in events):
        raise Stop('native_event_trigger_state_not_origin')
    if fetch(db, """SELECT 1 FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE (n.nspname||'.'||c.relname)=ANY(%s) AND t.tgenabled IN ('A','R') LIMIT 1""",
             (list(relations),)):
        raise Stop('always_or_replica_trigger_in_restore_scope')


STANDALONE_SEQUENCE_COLUMNS = {
    'public.document_package_field_public_id_seq':
        ('public', 'document_package_field_catalog', 'public_id'),
    'public.document_package_role_public_id_seq':
        ('public', 'document_package_role_catalog', 'public_id'),
}
STANDALONE_SEQUENCE_PATTERNS = {
    'public.document_package_field_public_id_seq': '^pf-[0-9]{6}$',
    'public.document_package_role_public_id_seq': '^ln-[0-9]{6}$',
}


def sequence_owners(db, keys):
    rows = fetch(db, """SELECT sn.nspname||'.'||seq.relname,
      tn.nspname,tab.relname,a.attname
      FROM pg_catalog.pg_class seq
      JOIN pg_catalog.pg_namespace sn ON sn.oid=seq.relnamespace
      JOIN pg_catalog.pg_depend d ON d.classid='pg_catalog.pg_class'::regclass
        AND d.objid=seq.oid AND d.refclassid='pg_catalog.pg_class'::regclass
        AND d.deptype IN ('a','i')
      JOIN pg_catalog.pg_class tab ON tab.oid=d.refobjid
      JOIN pg_catalog.pg_namespace tn ON tn.oid=tab.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid=tab.oid AND a.attnum=d.refobjsubid
      WHERE seq.relkind='S' AND (sn.nspname||'.'||seq.relname)=ANY(%s)""", (sorted(keys),))
    result = {}
    for key, schema, table, column in rows:
        if key in result:
            raise Stop('ambiguous_sequence_owner')
        if key in STANDALONE_SEQUENCE_COLUMNS:
            raise Stop('reviewed_standalone_sequence_has_unexpected_ownership_dependency')
        result[key] = (schema, table, column)
    for key in set(keys) - set(result):
        if key not in STANDALONE_SEQUENCE_COLUMNS:
            raise Stop('missing_reviewed_sequence_owner')
        # These two generators are trigger-based standalone sequences, not
        # SERIAL/IDENTITY OWNED BY dependencies. Do not invent that dependency
        # or grant permissions. Pin their actual role ownership and exact use.
        found = fetch(db, """SELECT 1 FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE (n.nspname||'.'||c.relname)=%s AND c.relkind='S'
          AND pg_catalog.pg_get_userbyid(c.relowner)=current_user
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
            WHERE d.classid='pg_catalog.pg_class'::regclass AND d.objid=c.oid
            AND d.refclassid='pg_catalog.pg_class'::regclass AND d.deptype IN ('a','i'))""", (key,))
        if found != [(1,)]:
            raise Stop('reviewed_standalone_sequence_role_or_dependency_mismatch')
        result[key] = STANDALONE_SEQUENCE_COLUMNS[key]
    if set(result) != set(keys):
        raise Stop('missing_reviewed_sequence_owner')
    return result


def guard_explicit_sequence_columns(db, inventory, keys):
    for owner in sequence_owners(db, keys).values():
        schema, table, column = owner
        if column not in inventory['tables'].get(schema + '.' + table, {}).get('columns', []):
            raise Stop('sequence_default_must_not_be_called_during_COPY')


def sequence_column_maximum(db, key, owner):
    schema, table, column = owner
    if key in STANDALONE_SEQUENCE_COLUMNS:
        invalid, maximum = fetch(db, sql.SQL("""SELECT
          count(*) FILTER(WHERE {column} IS NULL OR {column} !~ %s),
          max(CASE WHEN {column} ~ %s THEN substring({column} FROM 4)::bigint END)
          FROM {table}""").format(column=sql.Identifier(column),
            table=sql.Identifier(schema, table)), (STANDALONE_SEQUENCE_PATTERNS[key],)*2)[0]
        if invalid:
            raise Stop('standalone_sequence_public_id_format_not_reviewed')
    else:
        maximum = fetch(db, sql.SQL('SELECT max({}) FROM {}').format(
            sql.Identifier(column), sql.Identifier(schema, table)))[0][0]
    return maximum


def apply_sequences(db, metadata, native_sequences, reviewed_app_sequences):
    app = {key: value for key, value in metadata.items() if key.split('.')[0] in APP_SCHEMAS}
    auth = {key: value for key, value in metadata.items() if key.startswith('auth.')}
    if set(app) != set(reviewed_app_sequences) or len(app) != 4:
        raise Stop('exact_four_reviewed_APP_sequences_required')
    if set(auth) != {'auth.refresh_tokens_id_seq'}:
        raise Stop('source_Auth_sequence_declaration_mismatch')
    for key, value in {**app, **auth}.items():
        if not isinstance(value[0], int) or value[0] < 1:
            raise Stop('unsupported_source_sequence_value')
    # Auth is platform configuration. No setval/restart/nextval for it.
    if 'auth.refresh_tokens_id_seq' not in native_sequences:
        raise Stop('native_Auth_sequence_missing')
    for key, owner in sequence_owners(db, set(app) | set(auth)).items():
        schema, table, column = owner
        maximum = sequence_column_maximum(db, key, owner)
        value, called = metadata[key]
        if maximum is not None and (maximum > value or (maximum == value and not called)):
            raise Stop('source_sequence_metadata_would_collide_with_restored_rows')
    with db.cursor() as cur:
        for key, (value, called) in sorted(app.items()):
            schema, name = key.split('.')
            # RESTART obtains a transactional sequence storage rewrite BEFORE
            # setval. No unrestarted setval is reachable, including is_called=false.
            cur.execute(sql.SQL('ALTER SEQUENCE {} RESTART WITH {}').format(
                sql.Identifier(schema, name), sql.Literal(value)))
            cur.execute('SELECT pg_catalog.setval(%s::regclass,%s,%s)', (key, value, called))
    current = sequences(db)
    if current['auth.refresh_tokens_id_seq'] != native_sequences['auth.refresh_tokens_id_seq']:
        raise Stop('protected_Auth_sequence_changed')
    for key in native_sequences:
        if key not in app and current.get(key) != native_sequences[key]:
            raise Stop('native_extra_sequence_changed')


def perform_restore(db, args, inventory, allowed, plan, baseline, guard,
                    monitor, manifest, catalog_verifier, phase=lambda *args, **kwargs: None, coordination=None, binding_manifest=None, proofs=None, timings=None):
    """Only called after all external review and resource gates have passed."""
    if coordination is None:
        raise Stop('canonical_coordination_lock_required_for_mutation')
    coordination.check()
    if not isinstance(binding_manifest, BindingManifest):
        raise Stop('reviewed_binding_manifest_required')
    pairs = relation_pairs(allowed)
    proofs = {} if proofs is None else proofs
    timings = {} if timings is None else timings
    begin(db)
    backend_state = fetch(db, 'SELECT backend_start,xact_start FROM pg_catalog.pg_stat_activity WHERE pid=pg_backend_pid()')[0]
    phase('BEGIN_CONFIRMED', backend_start=str(backend_state[0]), transaction_start=str(backend_state[1]))
    trigger_guards(db, allowed + ['copy_preview.qa_users'])
    native = table_columns(db)
    expected_existing = set(allowed) & set(native)
    if (len(expected_existing) != 441 or sum(key.startswith('auth.') for key in expected_existing) != 26
            or len(set(allowed) - set(native)) != 3):
        raise Stop('expected_415_APP_26_Auth_native_tables_required')
    qa = fetch(db, 'SELECT count(*) FROM copy_preview.qa_users')[0][0]
    if qa:
        raise Stop('native_QA_register_must_be_empty')
    if closure_hash(db) != baseline['closure_sha256']:
        raise Stop('live_closure_changed_before_restore')
    # Explicit restore table list. The separate live-ledger probe below stays
    # compatible with genuine concurrent INSERT writers.
    lock_set = sorted(expected_existing | {'copy_preview.qa_users'})
    with db.cursor() as cur:
        cur.execute("SET LOCAL session_replication_role='replica'")
        cur.execute('SET LOCAL check_function_bodies=false')
        cur.execute(sql.SQL('LOCK TABLE {} IN ACCESS EXCLUSIVE MODE NOWAIT').format(
            sql.SQL(',').join(sql.Identifier(*k.split('.')) for k in lock_set)))
        # Compatible with concurrent genuine INSERT writers; fails immediately
        # if a conflicting closure DDL/table lock would stall the live ledger.
        cur.execute('LOCK TABLE copy_preview.telegram_ingress_updates IN ROW EXCLUSIVE MODE NOWAIT')
    # Freeze and recheck the full immutable baseline after locks; a table or
    # sequence changed between preflight and lock acquisition must never be
    # silently adopted as the baseline for this one authorized attempt.
    expected_baseline = row_snapshot_baseline(baseline)
    if snapshot(db) != expected_baseline:
        raise Stop('native_baseline_changed_before_first_DDL')
    if fetch(db, 'SELECT count(*) FROM copy_preview.qa_users')[0][0]:
        raise Stop('native_QA_register_changed_before_lock')
    contract = capture_catalog_contract(db, plan)
    phase('LOCKS_AND_TYPED_BASELINE_CAPTURED')
    def monitor_closure():
        coordination.check()
        # Monitor uses its own short read-only transaction and never the owner.
        try:
            begin(monitor, readonly=True)
            if closure_hash(monitor) != baseline['closure_sha256']:
                raise Stop('live_closure_changed_during_restore')
        finally:
            bounded_call(monitor.rollback, 10, 'UNCERTAIN_monitor_rollback_client_deadline')
    coordination.check()
    with guard.runtime(), Watchdog(guard, db, monitor_closure, coordination.check) as watchdog:
        db = CheckedDB(db, watchdog.pulse)
        with db.cursor() as cur:
            for operation in plan.pre_data:
                watchdog.pulse()
                cur.execute(operation.sql)
            guard_explicit_sequence_columns(db, inventory,
                set(manifest['app_sequence_allowlist']) | {'auth.refresh_tokens_id_seq'})
            proofs['explicit_COPY_full'] = guard_column_coverage(db, inventory, allowed)
            binding_proof(db, pairs, binding_manifest, proofs, timings, 'before_copy', 'full_444_APP_Auth_plus_QA')
            phase('PRE_DATA_APPLIED_BEFORE_TRUNCATE', data_load_dispatched=True)
            cur.execute(sql.SQL('TRUNCATE TABLE {}').format(sql.SQL(',').join(
                sql.Identifier(*k.split('.')) for k in sorted(set(allowed) | {'copy_preview.qa_users'}))))
        with archive_process(args) as stream:
            source_seq = stream_restore(db, stream, inventory, set(allowed), watchdog.pulse)
        phase('COPY_COMPLETE_BEFORE_VERIFY')
        verify.verify_archive_tables(db, {'tables': {k: inventory['tables'][k] for k in allowed}}, allowed)
        with db.cursor() as cur:
            for operation in plan.post_data:
                watchdog.pulse()
                cur.execute(operation.sql)
        verify.verify_foreign_keys(db, verify.collect_foreign_keys(db, allowed + ['copy_preview.qa_users']))
        verify.verify_generated_columns(db, allowed)
        apply_sequences(db, source_seq, baseline['sequences'], manifest['app_sequence_allowlist'])
        # Required callback is independent typed catalog equivalence, including
        # native overlay; a bool in a review manifest cannot substitute for it.
        catalog_verifier(db, plan, contract)
        binding_proof(db, pairs, binding_manifest, proofs, timings, 'after_post_data', 'full_444_APP_Auth_plus_QA')
        phase('FULL_RESTORE_VERIFIED_BEFORE_ROLLBACK')
        if closure_hash(db) != baseline['closure_sha256']:
            raise Stop('live_closure_changed_inside_restore')
        watchdog.pulse()
    guard.check()


def independent_readback(fields, args, baseline, ledger, original_pid, coordination):
    coordination.check()
    # CLI login contexts are temporary. A new readback connection must obtain a
    # new official context, never reuse a password retained across a long trial.
    fields = connection.linked_credentials(args.cli_workdir)
    with managed_connection(connection.connect(fields, args.ca, 'copy-restore-independent-readback')) as db:
        raw_db = db
        db = CheckedDB(db, coordination.check)
        identity(db)
        # Same pooled server PID may now be idle; only its transaction matters.
        if fetch(db, 'SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid=%s AND xact_start IS NOT NULL', (original_pid,)):
            raise Stop('UNCERTAIN_original_backend_transaction_still_open')
        begin(db, readonly=True)
        try:
            current = snapshot(db)
            expected = row_snapshot_baseline(baseline)
            if current != expected:
                raise Stop('UNCERTAIN_independent_original_baseline_mismatch')
            if ledger is None:
                current_ledger = ledger_recovery_digests(verify.capture_ledger_baseline(db))
                if any(current_ledger.get(key) != value for key, value in baseline['ledger_identity_row_digests'].items()):
                    raise Stop('UNCERTAIN_recovery_preexisting_ledger_changed')
            else:
                verify.verify_ledger_baseline(db, ledger)
        finally:
            bounded_call(raw_db.rollback, 10, 'UNCERTAIN_readonly_rollback_client_deadline')
    coordination.check()
    if digest(configuration()) != baseline['configuration_sha256']:
        raise Stop('UNCERTAIN_native_configuration_changed')
    return {'original_transaction_ended': True, 'full_native_baseline_restored': True,
            'ledger_preexisting_rows_preserved': True, 'auth_sequence_restored': False}


@contextlib.contextmanager
def timed_phase(timings, name):
    start = time.monotonic()
    try:
        yield
    finally:
        timings[name] = round(time.monotonic() - start, 6)


def rollback_trial(db, mutate, readback, timings=None, phase=lambda *args, **kwargs: None, diagnostics=None):
    """No reconnect/retry/commit path, including early and mid-COPY exceptions."""
    failed = None
    timings = {} if timings is None else timings
    try:
        with timed_phase(timings, 'restore_and_verify_seconds'):
            mutate()
    except BaseException as error:
        failed = error
        if diagnostics is not None:
            diagnostics['primary_failure'] = {'error_type': type(error).__name__,
                'sqlstate': getattr(error, 'sqlstate', None),
                'reason': str(error) if isinstance(error, (Stop, connection.SafetyError))
                    and re.fullmatch(r'[A-Za-z0-9_]+', str(error)) else 'payload_suppressed'}
    finally:
        try:
            phase('ROLLBACK_REQUESTED')
        except BaseException:
            failed = Stop('UNCERTAIN_durable_journal_update_failed')
        try:
            with timed_phase(timings, 'rollback_seconds'):
                bounded_call(db.rollback, 10, 'UNCERTAIN_rollback_client_deadline')
        except BaseException:
            bounded_close(db)
            failed = Stop('UNCERTAIN_rollback_transport_requires_same_baseline_readback')
    # Readback uses a fresh connection, never retries the mutating connection.
    try:
        phase('INDEPENDENT_READBACK_REQUESTED')
    except BaseException:
        failed = Stop('UNCERTAIN_durable_journal_update_failed')
    with timed_phase(timings, 'independent_readback_seconds'):
        bounded_call(readback, 180, 'UNCERTAIN_independent_readback_client_deadline')
    if failed is not None:
        raise failed


def recover_journal(args, report, coordination):
    coordination.check()
    value = json.loads(JOURNAL.read_text())
    if (value.get('target') != TARGET or value.get('new_dispatch_allowed') is not False or
        value.get('rehearsal_authorization_consumed') is not True or
        (args.expected_sha is not None and value.get('archive_sha256') != args.expected_sha)):
        raise Stop('recovery_journal_target_or_authorization_binding_mismatch')
    baseline = json.loads(Path(value['baseline_file']).read_text())
    if digest(baseline) != value.get('baseline_sha256'):
        raise Stop('recovery_immutable_baseline_binding_mismatch')
    fields = connection.linked_credentials(args.cli_workdir)
    with timed_phase(report['timings'], 'independent_readback_seconds'):
        result = bounded_call(lambda: independent_readback(fields, args, baseline, None,
            value['backend_pid'], coordination), 180, 'UNCERTAIN_independent_readback_client_deadline')
    coordination.check()
    journal = DispatchJournal(JOURNAL, value)
    report.update(state='PASS_READONLY_RECOVERY', restore_started=False, readback=result,
                  attempt_id=value['attempt_id'], new_dispatch_allowed=False)
    exclusive_json(args.report, report)
    journal.phase('RECOVERY_READBACK_PASS', recovery_readback_passed=True,
        recovery_report_file=str(args.report.resolve()),
        recovery_report_sha256=hashlib.sha256(args.report.read_bytes()).hexdigest())
    return 0


def _main_locked(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-ref', required=True, choices=[TARGET])
    for name in ('archive', 'inventory', 'cli-workdir', 'ca', 'pg-restore', 'pg-dump', 'budget', 'report'):
        parser.add_argument('--' + name, type=Path, required=name in ('cli-workdir', 'ca', 'report'))
    parser.add_argument('--expected-sha')
    parser.add_argument('--recover-journal', action='store_true')
    parser.add_argument('--coordination-session', default=os.environ.get('AGENT_SESSION'))
    parser.add_argument('--review-manifest', type=Path)
    parser.add_argument('--binding-review', type=Path)
    parser.add_argument('--auth-enum-review', type=Path)
    parser.add_argument('--run-rollback-rehearsal', action='store_true')
    parser.add_argument('--continue-recovered-predata', action='store_true')
    args = parser.parse_args(argv)
    baseline_path = Path(str(args.report) + '.baseline.json')
    if args.report.exists() or baseline_path.exists():
        raise Stop('existing_report_or_baseline_refuse_retry')
    journal = None
    guard = None
    report = {'state': 'NO_GO', 'restore_started': False, 'target': TARGET,
              'commit_mode_available': False, 'auth_sequence_restored': False,
              'started_at_utc': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'timings': {}}
    try:
        coordination = None
        if args.run_rollback_rehearsal or args.recover_journal:
            coordination = CoordinationLock.capture(args.coordination_session)
            report['coordination_lock'] = coordination.metadata()
        if args.recover_journal:
            if args.run_rollback_rehearsal or args.continue_recovered_predata:
                raise Stop('readonly_recovery_cannot_dispatch_rehearsal')
            return recover_journal(args, report, coordination)
        previous = recovered_predata_source(args) if args.continue_recovered_predata else None
        if previous is None:
            require_unconsumed_dispatch()
        if any(getattr(args, name) is None for name in ('archive', 'inventory', 'pg_restore', 'pg_dump', 'budget', 'binding_review', 'auth_enum_review')):
            raise Stop('preflight_archive_inventory_tools_budget_binding_reviews_required')
        if not isinstance(args.expected_sha, str) or not SHA.fullmatch(args.expected_sha):
            raise Stop('invalid_expected_archive_sha')
        with args.archive.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != args.expected_sha:
                raise Stop('archive_checksum_mismatch')
        inventory = json.loads(args.inventory.read_text())
        if inventory['archive_sha256'] != args.expected_sha:
            raise Stop('inventory_archive_binding_mismatch')
        allowed = validate_inventory(inventory)
        budget = json.loads(args.budget.read_text())
        if budget.get('reviewed') is not True:
            raise Stop('reviewed_budget_required')
        fields = connection.linked_credentials(args.cli_workdir)
        with managed_connection(connection.connect(fields, args.ca, 'copy-restore-resource-monitor')) as monitor:
            identity(monitor)
            guard = connection.ResourceGuard(monitor, budget['reserve_bytes'], budget['required_size_bytes'], budget['projected_extra_bytes'])
            with managed_connection(connection.connect(fields, args.ca, 'copy-restore-rollback-only')) as db:
                pid = identity(db)
                native = connection.native_schema_dump(fields, args.ca, args.pg_dump)
                with archive_process(args, schema=True) as stream:
                    source = stream.read()
                plan = compile_plan(source, native)
                bindings = load_binding_manifest(args, plan)
                report['binding_manifest'] = bindings.metadata()
                report['binding_proofs'] = {}
                begin(db, readonly=True)
                try:
                    baseline = snapshot(db)
                    typed_preflight = capture_catalog_contract(db, plan)
                    native_relations = table_columns(db)
                    existing = sorted(set(allowed) & set(native_relations))
                    if (len(existing) != 441 or sum(key.startswith('auth.') for key in existing) != 26
                            or 'copy_preview.qa_users' not in native_relations):
                        raise Stop('binding_preflight_exact_442_existing_relations_required')
                    report['binding_proofs']['explicit_COPY_existing'] = guard_column_coverage(db, inventory, existing)
                    existing_pairs = tuple(tuple(key.split('.')) for key in existing) + (('copy_preview', 'qa_users'),)
                    binding_proof(db, existing_pairs, bindings, report['binding_proofs'], report['timings'],
                                  'preflight_existing', 'existing_441_APP_Auth_plus_QA_not_full_restore')
                    ledger = verify.capture_ledger_baseline(db)
                    baseline['ledger_identity_row_digests'] = ledger_recovery_digests(ledger)
                finally:
                    bounded_call(db.rollback, 10, 'UNCERTAIN_readonly_rollback_client_deadline')
                config = configuration()
                baseline['configuration_sha256'] = digest(config)
                exclusive_json(baseline_path, baseline)
                report.update(plan=plan.metadata(), typed_catalog_preflight=typed_preflight.metadata(), baseline_captured=True, backend_pid=pid)
                manifest = json.loads(args.review_manifest.read_text()) if args.review_manifest else {}
                checker = review_gate(manifest, plan, args, baseline, catalog_verifier=verify_catalog, binding_manifest=bindings)
                if previous is not None:
                    recovered_predata_baseline_gate(previous, baseline)
                guard.check()
                report['resource_monitor'] = guard.metadata()
                if not args.run_rollback_rehearsal:
                    report.update(state='PASS_PREFLIGHT_ONLY', reason='explicit_rehearsal_flag_absent')
                    exclusive_json(args.report, report)
                    return 0
                coordination.check()
                journal = DispatchJournal.claim(args, baseline, pid, coordination.metadata(), previous)
                report['restore_started'] = True
                def readback():
                    report['readback'] = independent_readback(fields, args, baseline, ledger, pid, coordination)
                rollback_trial(db, lambda: perform_restore(db, args, inventory, allowed, plan,
                    baseline, guard, monitor, manifest, checker, journal.phase, coordination, bindings, report['binding_proofs'], report['timings']), readback, report['timings'], journal.phase, report)
                coordination.check()
                journal.phase('PASS_ROLLBACK_REHEARSAL')
                report['resource_monitor'] = guard.metadata()
                report.update(state='PASS_ROLLBACK_REHEARSAL', reason='rollback_and_independent_readback_passed')
                exclusive_json(args.report, report)
                return 0
    except BaseException as error:
        if guard is not None:
            report['resource_monitor'] = guard.metadata()
        safe = isinstance(error, (Stop, connection.SafetyError, verify.VerificationError))
        reason = (error.args[0] if safe and len(error.args) == 1 and
                  isinstance(error.args[0], str) and re.fullmatch(r'[A-Za-z0-9_]+', error.args[0])
                  else 'preflight_failure_payload_suppressed')
        if journal is not None:
            try:
                journal.phase('UNCERTAIN' if reason.startswith('UNCERTAIN_') else 'STOP_ROLLBACK_REHEARSAL', reason=reason)
            except BaseException:
                reason = 'UNCERTAIN_durable_journal_update_failed'
        if reason.startswith('UNCERTAIN_'):
            report['state'] = 'UNCERTAIN'
        elif report['restore_started']:
            report['state'] = 'STOP_ROLLBACK_REHEARSAL'
        report.update(reason=reason, error_type=type(error).__name__, sqlstate=getattr(error, 'sqlstate', None))
        if isinstance(error, BindingBlocked):
            report['binding_verification'] = error.metadata()
        if isinstance(error, CatalogBlocked):
            report['catalog_verification'] = error.metadata()
        exclusive_json(args.report, report)
        return 2


def main(argv=None):
    with target_mutex():
        return _main_locked(argv)


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception:
        print('{"state":"NO_GO","reason":"runner_failure_payload_suppressed"}')
        raise SystemExit(2)
