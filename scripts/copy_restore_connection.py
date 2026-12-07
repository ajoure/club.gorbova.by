"""Own-copy session/TLS and read-only Management API; secrets stay in memory."""
import datetime as dt
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import time
import urllib.request

import psycopg

# Reuse the repository-approved single copy target pin; production config and
# the legacy-ref verifier remain unchanged.
from deploy_copy_functions import TARGET
APP_SCHEMAS = ('public', 'private', 'referral_private', 'drizzle')


class SafetyError(Exception):
    pass


def linked_credentials(workdir):
    workdir = Path(workdir)
    if (workdir / 'supabase/.temp/project-ref').read_text().strip() != TARGET:
        raise SafetyError('linked_project_not_exact_copy')
    env = {k: v for k, v in os.environ.items()
           if not k.startswith('PG') and k not in ('DATABASE_URL', 'SUPABASE_DB_PASSWORD')}
    result = subprocess.run(
        ['supabase', 'db', 'dump', '--linked', '--dry-run', '--workdir', str(workdir)],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=90)
    if result.returncode:
        raise SafetyError('linked_CLI_credentials_unavailable')
    fields = {}
    for line in result.stdout.splitlines():
        match = re.fullmatch(r'\s*(?:export\s+)?(PGHOST|PGPORT|PGUSER|PGPASSWORD|PGDATABASE)=(.*)', line)
        if match:
            values = shlex.split(match[2])
            if len(values) != 1:
                raise SafetyError('invalid_CLI_credential_expression')
            fields[match[1]] = values[0]
    validate_route(fields)
    return fields


def validate_route(fields):
    if set(fields) != {'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE'}:
        raise SafetyError('incomplete_CLI_connection_fields')
    if not (fields['PGHOST'].endswith('.pooler.supabase.com')
            and fields['PGUSER'].endswith('.' + TARGET)
            and fields['PGPORT'] == '5432'
            and fields['PGDATABASE'] == 'postgres'):
        raise SafetyError('not_pinned_copy_session_pool_route')
    return True


def connect(fields, ca, application_name):
    validate_route(fields)
    if not Path(ca).is_file():
        raise SafetyError('trusted_CA_missing')
    db = psycopg.connect(host=fields['PGHOST'], port=fields['PGPORT'],
                           user=fields['PGUSER'], password=fields['PGPASSWORD'],
                           dbname='postgres', sslmode='verify-full',
                           sslrootcert=str(ca), connect_timeout=15,
                           application_name=application_name, autocommit=True)

    try:
        # CLI issues a member login, not a direct postgres login. Use the same
        # explicit role switch as pg_dump --role=postgres; never grant a role.
        with db.cursor() as cur:
            cur.execute('SET ROLE postgres')
            cur.execute('SELECT current_user')
            if cur.fetchone() != ('postgres',):
                raise SafetyError('existing_postgres_role_not_available')
        return db
    except Exception:
        db.close()
        raise SafetyError('existing_postgres_role_not_available') from None


def native_schema_dump(fields, ca, pg_dump):
    validate_route(fields)
    env = {k: v for k, v in os.environ.items() if not k.startswith('PG')}
    env.update(fields)
    env.update(PGSSLMODE='verify-full', PGSSLROOTCERT=str(ca),
               PGCONNECT_TIMEOUT='15', PGAPPNAME='copy-restore-schema-preflight')
    command = [str(pg_dump), '--schema-only', '--no-owner', '--role', 'postgres',
               '--file', '-']
    for schema in APP_SCHEMAS:
        command.extend(['--schema', schema])
    result = subprocess.run(command, stdin=subprocess.DEVNULL,
                            capture_output=True, env=env, timeout=120)
    if result.returncode:
        raise SafetyError('native_schema_dump_failed_payload_suppressed')
    return result.stdout


def management_get(path):
    if path not in ('/config/disk', '/config/disk/util', '/functions', '/secrets',
                    '/config/auth', '/config/auth/signing-keys',
                    '/config/auth/signing-keys/legacy'):
        raise SafetyError('Management_read_path_not_allowed')
    token = os.environ.get('SUPABASE_ACCESS_TOKEN')
    if not token:
        raise SafetyError('protected_Management_token_missing')
    request = urllib.request.Request(
        'https://api.supabase.com/v1/projects/' + TARGET + path,
        headers={'Authorization': 'Bearer ' + token}, method='GET')
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.load(response)
    except Exception:
        raise SafetyError('Management_read_failed_no_mutation') from None


def disk_sample(now=None):
    value = management_get('/config/disk/util')
    timestamp = dt.datetime.fromisoformat(value['timestamp'].replace('Z', '+00:00'))
    age = ((now or dt.datetime.now(dt.timezone.utc)) - timestamp).total_seconds()
    metrics = value['metrics']
    size, used = metrics['fs_size_bytes'], metrics['fs_used_bytes']
    if not -5 <= age <= 30:
        raise SafetyError('disk_metric_not_fresh_30_seconds')
    if not 0 <= used < size or used / size >= 0.70:
        raise SafetyError('disk_threshold_70_percent')
    return dict(timestamp=value['timestamp'], age_seconds=age,
                size_bytes=size, used_bytes=used)


def lsn_bytes(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9A-F]{1,8}/[0-9A-F]{1,8}', value):
        raise SafetyError('invalid_WAL_position')
    high, low = value.split('/')
    return (int(high, 16) << 32) + int(low, 16)


class ResourceGuard:
    """Conservative all-WAL accounting; never credits WAL recycling."""
    def __init__(self, monitor, reserve_bytes, required_size_bytes, projected_extra_bytes):
        if not (0 <= reserve_bytes <= projected_extra_bytes and required_size_bytes > 0):
            raise SafetyError('invalid_reviewed_resource_budget')
        self.monitor = monitor
        self.reserve = reserve_bytes
        initial = self._physical_sample()
        self.size = initial['size_bytes']
        self.used = initial['used_bytes']
        self.maximum_accounted_fraction = 0.0
        if self.size != required_size_bytes:
            raise SafetyError('disk_allocation_not_reviewed_size')
        if (self.used + projected_extra_bytes) / self.size >= 0.70:
            raise SafetyError('preflight_projected_budget_exceeds_70_percent')
        self.initial_database, self.initial_lsn = self.sql_sample()

    def sql_sample(self):
        try:
            with self.monitor.cursor() as cur:
                cur.execute('BEGIN READ ONLY')
                cur.execute("SET LOCAL statement_timeout='5s'")
                cur.execute("SELECT pg_database_size(current_database()),pg_current_wal_insert_lsn()::text")
                database, lsn = cur.fetchone()
                return database, lsn_bytes(lsn)
        finally:
            self.monitor.rollback()

    def _physical_sample(self):
        # Management metrics are refreshed at most every ten seconds; WAL and
        # DB growth are still read on EVERY monitor check. Cached physical data
        # never gets an extended freshness window or resets its observed age.
        now = time.monotonic()
        if not hasattr(self, '_physical') or now >= self._physical_expires:
            value = disk_sample()
            self._physical = value
            self._physical_fetched = now
            self._physical_expires = now + min(10, max(0, 29 - value['age_seconds']))
        age = self._physical['age_seconds'] + max(0, now - self._physical_fetched)
        if age > 30:
            raise SafetyError('disk_metric_not_fresh_30_seconds')
        return self._physical

    def check(self):
        physical = self._physical_sample()
        database, lsn = self.sql_sample()
        if physical['size_bytes'] != self.size or lsn < self.initial_lsn:
            raise SafetyError('disk_size_or_WAL_baseline_changed')
        estimated = self.used + max(0, database - self.initial_database) + lsn - self.initial_lsn + self.reserve
        fraction = max(estimated, physical['used_bytes']) / self.size
        self.maximum_accounted_fraction = max(self.maximum_accounted_fraction, fraction)
        if fraction >= 0.70:
            raise SafetyError('accounted_disk_threshold_70_percent')
        return dict(accounted_bytes=estimated, fraction=fraction,
                    maximum_fraction=self.maximum_accounted_fraction)
