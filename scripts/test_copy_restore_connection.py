import datetime as dt
import unittest
from unittest.mock import patch, MagicMock
from copy_restore_connection import (TARGET, SafetyError, ResourceGuard,
                                    disk_sample, lsn_bytes, validate_route, connect)


class RouteTests(unittest.TestCase):
    def fields(self):
        return dict(PGHOST='aws-0-example.pooler.supabase.com', PGPORT='5432',
                    PGUSER='cli_login_postgres.' + TARGET,
                    PGPASSWORD='dummy-never-log-this', PGDATABASE='postgres')

    def test_only_copy_session_route(self):
        self.assertTrue(validate_route(self.fields()))
        for key, value in [('PGUSER', 'cli_login_postgres.foreign'),
                           ('PGPORT', '6543'), ('PGDATABASE', 'foreign'),
                           ('PGHOST', 'pooler.attacker.invalid')]:
            fields = self.fields() | {key: value}
            with self.assertRaises(SafetyError) as error:
                validate_route(fields)
            self.assertNotIn(fields['PGPASSWORD'], str(error.exception))

    def test_unknown_connection_field_refused(self):
        with self.assertRaises(SafetyError):
            validate_route(self.fields() | {'PGOPTIONS': 'unsafe'})

    def test_lsn_count_and_invalid_shape(self):
        self.assertEqual(lsn_bytes('1/00000002'), (1 << 32) + 2)
        for value in ('0/NO', 'secret', -1, '1/000000000'):
            with self.assertRaises(SafetyError):
                lsn_bytes(value)

    def test_existing_role_switch_required_and_failure_closes_session(self):
        for role in ('postgres','cli_login_postgres'):
            db=MagicMock();cur=db.cursor.return_value.__enter__.return_value
            cur.fetchone.return_value=(role,)
            with patch('copy_restore_connection.psycopg.connect',return_value=db),patch('copy_restore_connection.Path.is_file',return_value=True):
                if role=='postgres':self.assertIs(connect(self.fields(),'fixture-ca','fixture'),db)
                else:
                    with self.assertRaisesRegex(SafetyError,'existing_postgres_role'):connect(self.fields(),'fixture-ca','fixture')
                    db.close.assert_called_once()
            self.assertEqual(cur.execute.call_args_list[0].args,('SET ROLE postgres',))


class DiskTests(unittest.TestCase):
    now = dt.datetime(2026, 12, 7, tzinfo=dt.timezone.utc)

    def value(self, age=0, used=200, size=1000):
        return {'timestamp': (self.now - dt.timedelta(seconds=age)).isoformat(),
                'metrics': {'fs_size_bytes': size, 'fs_used_bytes': used}}

    def test_freshness_and_threshold_cannot_be_relaxed(self):
        for age, used in ((31, 200), (-6, 200), (0, 700)):
            with patch('copy_restore_connection.management_get', return_value=self.value(age, used)):
                with self.assertRaises(SafetyError):
                    disk_sample(now=self.now)
        with patch('copy_restore_connection.management_get', return_value=self.value(30, 699)):
            self.assertEqual(disk_sample(now=self.now)['used_bytes'], 699)

    G = 1024 ** 3

    def primary(self, database=1, wal=1, temp=0, age=0, **changes):
        value = dict(database_bytes=int(database*self.G), lsn=int(wal*self.G),
                     temp_bytes=int(temp*self.G), stats_fingerprint='stable',
                     postmaster_start='same-boot',
                     timestamp=dt.datetime.now(dt.timezone.utc)-dt.timedelta(seconds=age))
        return value | changes

    def physical(self, used=2, age=0, size=16):
        return dict(size_bytes=int(size*self.G), used_bytes=int(used*self.G),
                    age_seconds=age, timestamp=self.now.isoformat())

    def test_waits_only_for_stale_initial_sample(self):
        from copy_restore_connection import wait_for_fresh_disk_sample
        with patch('copy_restore_connection.disk_sample', side_effect=[SafetyError('disk_metric_not_fresh_30_seconds'),self.physical()]) as metric, patch('copy_restore_connection.time.sleep'):
            self.assertEqual(wait_for_fresh_disk_sample(),self.physical())
            self.assertEqual(metric.call_count,2)
        for reason in ('disk_threshold_70_percent','Management_read_failed_no_mutation'):
            with patch('copy_restore_connection.disk_sample',side_effect=SafetyError(reason)) as metric:
                with self.assertRaisesRegex(SafetyError,reason):wait_for_fresh_disk_sample()
                self.assertEqual(metric.call_count,1)

    def test_initial_wait_is_bounded(self):
        from copy_restore_connection import wait_for_fresh_disk_sample
        with patch('copy_restore_connection.disk_sample',side_effect=SafetyError('disk_metric_not_fresh_30_seconds')), patch('copy_restore_connection.time.monotonic',side_effect=[0,181]):
            with self.assertRaisesRegex(SafetyError,'fresh_initial_disk_sample_timeout'):
                wait_for_fresh_disk_sample()

    def guard_patches(self, samples=None, physical=None):
        import contextlib
        stack=contextlib.ExitStack()
        stack.enter_context(patch('copy_restore_connection.wait_for_fresh_disk_sample',return_value=physical or self.physical()))
        stack.enter_context(patch.object(ResourceGuard,'sql_sample',side_effect=samples or [self.primary()]*20))
        return stack

    def test_projection_and_reserve_reject_before_load(self):
        with self.guard_patches():
            with self.assertRaisesRegex(SafetyError,'preflight_projected'):
                ResourceGuard(None,2*self.G,16*self.G,8*self.G)
        for reserve,extra in ((-1,4),(1,4),(3,2)):
            with self.assertRaisesRegex(SafetyError,'invalid_reviewed'):
                ResourceGuard(None,reserve*self.G,16*self.G,extra*self.G)

    def test_unreviewed_resize_refused(self):
        with self.guard_patches():
            with self.assertRaisesRegex(SafetyError,'disk_allocation'):
                ResourceGuard(None,2*self.G,8*self.G,4*self.G)

    def test_all_wal_temp_and_peak_database_growth_never_credit_recycling(self):
        samples=[self.primary(),self.primary(),self.primary(database=2,wal=3,temp=1),
                 self.primary(database=1,wal=3.5,temp=1),self.primary(database=1,wal=8,temp=1)]
        with self.guard_patches(samples):
            guard=ResourceGuard(None,2*self.G,16*self.G,4*self.G)
            self.assertEqual(guard.check()['accounted_bytes'],8*self.G)
            self.assertEqual(guard.check()['accounted_bytes'],8.5*self.G)
            with self.assertRaisesRegex(SafetyError,'accounted_disk'):
                guard.check()

    def test_fresh_primary_accepts_stale_secondary_without_relabelling_timestamp(self):
        with self.guard_patches(), patch('copy_restore_connection.disk_observation',return_value=self.physical(age=300)):
            guard=ResourceGuard(None,2*self.G,16*self.G,4*self.G)
            guard._physical_expires=0
            result=guard.check()
            self.assertLess(result['fraction'],0.70)
            self.assertGreaterEqual(guard.metadata()['platform_maximum_observed_age_seconds'],300)
            self.assertEqual(guard.metadata()['freshness_limit_seconds'],30)
            self.assertFalse(guard.metadata()['exact_filesystem_measurement'])

    def test_stale_primary_refused_even_with_fresh_platform(self):
        for age in (31,-6):
            with self.guard_patches([self.primary(age=age)]):
                with self.assertRaisesRegex(SafetyError,'primary_resource_sample_not_fresh'):
                    ResourceGuard(None,2*self.G,16*self.G,4*self.G)

    def test_counter_reset_or_restart_refused(self):
        for change in ({'lsn':0},{'temp_bytes':-1},{'stats_fingerprint':'reset'},
                       {'postmaster_start':'restarted'}):
            with self.guard_patches([self.primary(),self.primary(),self.primary(**change)]):
                guard=ResourceGuard(None,2*self.G,16*self.G,4*self.G)
                with self.assertRaises(SafetyError):guard.check()

    def test_later_wal_regression_cannot_credit_space(self):
        with self.guard_patches([self.primary(),self.primary(wal=3),self.primary(wal=2)]):
            guard=ResourceGuard(None,2*self.G,16*self.G,4*self.G)
            with self.assertRaisesRegex(SafetyError,'resource_counter_baseline'):
                guard.check()

    def test_secondary_capacity_resize_and_transport_errors_still_stop(self):
        for value in (self.physical(used=12),self.physical(size=32),SafetyError('Management_read_failed_no_mutation')):
            with self.guard_patches():
                guard=ResourceGuard(None,2*self.G,16*self.G,4*self.G)
                guard._physical_expires=0
                with patch('copy_restore_connection.disk_observation',side_effect=value if isinstance(value,Exception) else None,return_value=None if isinstance(value,Exception) else value):
                    with self.assertRaises(SafetyError):guard.check()

    def test_direct_sql_sample_rolls_back_and_has_server_timestamp_and_temp_counters(self):
        db=MagicMock();cur=db.cursor.return_value.__enter__.return_value
        cur.fetchone.return_value=(123,'0/10',456,'stats','boot',dt.datetime.now(dt.timezone.utc))
        guard=ResourceGuard.__new__(ResourceGuard);guard.monitor=db
        sample=guard.sql_sample()
        self.assertEqual(sample['database_bytes'],123);self.assertEqual(sample['lsn'],16)
        self.assertEqual(sample['temp_bytes'],456);db.rollback.assert_called_once()
        query=cur.execute.call_args_list[-1].args[0]
        self.assertIn('pg_stat_database',query);self.assertIn('clock_timestamp()',query)

    def test_slow_platform_HTTP_never_blocks_primary_runtime_monitor(self):
        import threading,time
        entered,release=threading.Event(),threading.Event()
        def slow():
            entered.set();release.wait(2);return self.physical(age=100)
        with self.guard_patches(),patch('copy_restore_connection.disk_observation',side_effect=slow):
            guard=ResourceGuard(None,2*self.G,16*self.G,4*self.G)
            with guard.runtime():
                self.assertTrue(entered.wait(1));start=time.monotonic()
                guard.check();self.assertLess(time.monotonic()-start,.5)
                release.set()
            self.assertIsNone(guard._runtime_thread)

    def test_secondary_runtime_error_is_sticky_after_observer_stops(self):
        import time
        with self.guard_patches(),patch('copy_restore_connection.disk_observation',side_effect=SafetyError('Management_read_failed_no_mutation')):
            guard=ResourceGuard(None,2*self.G,16*self.G,4*self.G)
            with guard.runtime():
                for _ in range(100):
                    if guard._platform_error:break
                    time.sleep(.001)
                with self.assertRaisesRegex(SafetyError,'secondary_platform_read_failed'):guard.check()
            with self.assertRaisesRegex(SafetyError,'secondary_platform_read_failed'):guard.check()


if __name__ == '__main__':
    unittest.main()
