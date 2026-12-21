"""Own-copy session/TLS and read-only Management API; secrets stay in memory."""
import datetime as dt
import contextlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import time
import threading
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


def disk_observation(now=None):
    value = management_get('/config/disk/util')
    timestamp = dt.datetime.fromisoformat(value['timestamp'].replace('Z', '+00:00'))
    age = ((now or dt.datetime.now(dt.timezone.utc)) - timestamp).total_seconds()
    metrics = value['metrics']
    size, used = metrics['fs_size_bytes'], metrics['fs_used_bytes']
    if age < -5:
        raise SafetyError('disk_metric_future_timestamp')
    if not 0 <= used < size or used / size >= 0.70:
        raise SafetyError('disk_threshold_70_percent')
    return dict(timestamp=value['timestamp'], age_seconds=age,
                size_bytes=size, used_bytes=used)


def disk_sample(now=None):
    value = disk_observation(now)
    if value['age_seconds'] > 30:
        raise SafetyError('disk_metric_not_fresh_30_seconds')
    return value


INITIAL_DISK_WAIT_SECONDS = 180
MIN_RESOURCE_RESERVE = 2 * 1024 ** 3


def wait_for_fresh_disk_sample():
    # Only the read-only, before-dispatch anchor may wait. No authentication,
    # capacity or transport failure is retried or converted into freshness.
    deadline = time.monotonic() + INITIAL_DISK_WAIT_SECONDS
    while True:
        try:
            return disk_sample()
        except SafetyError as error:
            if str(error) != 'disk_metric_not_fresh_30_seconds':
                raise
        if time.monotonic() >= deadline:
            raise SafetyError('fresh_initial_disk_sample_timeout')
        time.sleep(1)


def lsn_bytes(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9A-F]{1,8}/[0-9A-F]{1,8}', value):
        raise SafetyError('invalid_WAL_position')
    high, low = value.split('/')
    return (int(high, 16) << 32) + int(low, 16)


class ResourceGuard:
    """Fresh DB/WAL/temp accounting; platform samples are a secondary control.

    One genuinely fresh physical anchor is mandatory before dispatch. Direct DB
    samples start BEFORE that anchor so WAL/temp generated while waiting is also
    charged. All WAL and completed temp growth are charged without recycling
    credit; a >=2GiB reviewed reserve covers unreported active temp/ancillary
    growth. This is conservative accounting, not an exact filesystem measure.
    """
    def __init__(self, monitor, reserve_bytes, required_size_bytes, projected_extra_bytes):
        if not (MIN_RESOURCE_RESERVE <= reserve_bytes <= projected_extra_bytes and required_size_bytes > 0):
            raise SafetyError('invalid_reviewed_resource_budget')
        self.monitor = monitor
        self.reserve = reserve_bytes
        self.sql_samples = 0
        self.maximum_accounted_fraction = 0.0
        self.maximum_primary_age_seconds = 0.0
        self._platform_lock = threading.Lock()
        self._runtime_thread = None
        self._platform_error = None
        self.initial = self._fresh_sql_sample()
        initial = wait_for_fresh_disk_sample()
        self.size = initial['size_bytes']
        self.used = initial['used_bytes']
        self._physical = initial
        self._physical_fetched = time.monotonic()
        self._physical_expires = self._physical_fetched + 10
        self.platform_samples = 1
        self.maximum_platform_age_seconds = initial['age_seconds']
        self.anchor_timestamp = initial['timestamp']
        if self.size != required_size_bytes:
            raise SafetyError('disk_allocation_not_reviewed_size')
        if (self.used + projected_extra_bytes + self.reserve) / self.size >= 0.70:
            raise SafetyError('preflight_projected_budget_exceeds_70_percent')
        self.maximum_database_growth = 0
        self.maximum_temp_growth = 0
        self.last_lsn = self.initial['lsn']
        self.last_temp = self.initial['temp_bytes']
        self.check()

    def sql_sample(self):
        try:
            with self.monitor.cursor() as cur:
                cur.execute('BEGIN READ ONLY')
                cur.execute("SET LOCAL statement_timeout='5s'")
                cur.execute("""SELECT pg_database_size(current_database()),
                  pg_current_wal_insert_lsn()::text,
                  (SELECT coalesce(sum(temp_bytes),0)::bigint FROM pg_stat_database),
                  (SELECT md5(jsonb_agg(jsonb_build_array(datid,stats_reset)
                    ORDER BY datid)::text) FROM pg_stat_database),
                  pg_postmaster_start_time(),clock_timestamp()""")
                database, lsn, temp, stats, postmaster, timestamp = cur.fetchone()
                return dict(database_bytes=database, lsn=lsn_bytes(lsn),
                            temp_bytes=temp, stats_fingerprint=stats,
                            postmaster_start=postmaster, timestamp=timestamp)
        finally:
            self.monitor.rollback()

    def _fresh_sql_sample(self):
        started = time.monotonic()
        value = self.sql_sample()
        elapsed = time.monotonic() - started
        age = (dt.datetime.now(dt.timezone.utc) - value['timestamp']).total_seconds()
        if not -5 <= age <= 30 or not 0 <= elapsed <= 30:
            raise SafetyError('primary_resource_sample_not_fresh_30_seconds')
        if any(not isinstance(value[k], int) or value[k] < 0
               for k in ('database_bytes', 'lsn', 'temp_bytes')):
            raise SafetyError('invalid_primary_resource_counters')
        self.sql_samples += 1
        self.maximum_primary_age_seconds = max(self.maximum_primary_age_seconds, age, elapsed)
        return value

    def _physical_sample(self):
        # A stale secondary sample is labelled with its REAL age. It never
        # replaces the primary SQL timestamp or permits lower accounted usage.
        now = time.monotonic()
        if self._platform_error:
            raise SafetyError('secondary_platform_read_failed')
        if self._runtime_thread is not None:
            with self._platform_lock:
                if self._platform_error:
                    raise SafetyError('secondary_platform_read_failed')
                value, fetched = self._physical, self._physical_fetched
            age = value['age_seconds'] + max(0, now - fetched)
            self.maximum_platform_age_seconds = max(self.maximum_platform_age_seconds, age)
            return value
        if now >= self._physical_expires:
            self._physical = disk_observation()
            self._physical_fetched = now
            self._physical_expires = now + 10
            self.platform_samples += 1
        age = self._physical['age_seconds'] + max(0, now - self._physical_fetched)
        self.maximum_platform_age_seconds = max(self.maximum_platform_age_seconds, age)
        return self._physical

    @contextlib.contextmanager
    def runtime(self):
        # A control-plane HTTP request can take up to 20s; it must never block
        # the independent 2s SQL/closure watchdog. Errors remain fail-closed.
        done = threading.Event()
        def refresh():
            while not done.is_set():
                try:
                    value = disk_observation()
                    with self._platform_lock:
                        self._physical = value
                        self._physical_fetched = time.monotonic()
                        self.platform_samples += 1
                except BaseException:
                    with self._platform_lock:
                        self._platform_error = True
                    return
                done.wait(10)
        self._runtime_thread = threading.Thread(target=refresh, daemon=True)
        self._runtime_thread.start()
        try:
            yield
        finally:
            done.set()
            self._runtime_thread.join(25)
            if self._runtime_thread.is_alive():
                raise SafetyError('secondary_platform_observer_not_stopped')
            self._runtime_thread = None

    def check(self):
        physical = self._physical_sample()
        value = self._fresh_sql_sample()
        if (physical['size_bytes'] != self.size or value['lsn'] < self.last_lsn or
                value['temp_bytes'] < self.last_temp or
                value['stats_fingerprint'] != self.initial['stats_fingerprint'] or
                value['postmaster_start'] != self.initial['postmaster_start']):
            raise SafetyError('disk_or_resource_counter_baseline_changed')
        self.last_lsn, self.last_temp = value['lsn'], value['temp_bytes']
        self.maximum_database_growth = max(self.maximum_database_growth,
            value['database_bytes'] - self.initial['database_bytes'])
        self.maximum_temp_growth = max(self.maximum_temp_growth,
            value['temp_bytes'] - self.initial['temp_bytes'])
        estimated = (self.used + self.maximum_database_growth +
                     value['lsn'] - self.initial['lsn'] + self.maximum_temp_growth + self.reserve)
        fraction = max(estimated, physical['used_bytes']) / self.size
        self.maximum_accounted_fraction = max(self.maximum_accounted_fraction, fraction)
        if fraction >= 0.70:
            raise SafetyError('accounted_disk_threshold_70_percent')
        return dict(accounted_bytes=estimated, fraction=fraction,
                    primary_sample_timestamp=value['timestamp'].isoformat(),
                    maximum_fraction=self.maximum_accounted_fraction)

    def metadata(self):
        return dict(primary_source='fresh_SQL_database_size_all_WAL_completed_temp_plus_reserve',
                    primary_maximum_age_seconds=self.maximum_primary_age_seconds,
                    primary_samples=self.sql_samples, freshness_limit_seconds=30,
                    platform_anchor_timestamp=self.anchor_timestamp,
                    platform_maximum_observed_age_seconds=self.maximum_platform_age_seconds,
                    platform_samples=self.platform_samples, reserve_bytes=self.reserve,
                    size_bytes=self.size, maximum_fraction=self.maximum_accounted_fraction,
                    maximum_database_growth_bytes=self.maximum_database_growth,
                    maximum_completed_temp_growth_bytes=self.maximum_temp_growth,
                    exact_filesystem_measurement=False)
