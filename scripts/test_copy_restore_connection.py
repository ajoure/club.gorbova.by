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

    @patch('copy_restore_connection.disk_sample',
           return_value={'size_bytes': 1000, 'used_bytes': 200, 'age_seconds': 0})
    def test_projection_rejects_before_connection_or_load(self, _):
        with self.assertRaisesRegex(SafetyError, 'preflight_projected'):
            ResourceGuard(None, 100, 1000, 500)

    @patch('copy_restore_connection.disk_sample',
           return_value={'size_bytes': 1000, 'used_bytes': 200, 'age_seconds': 0})
    def test_unreviewed_resize_refused(self, _):
        with self.assertRaisesRegex(SafetyError, 'disk_allocation'):
            ResourceGuard(None, 100, 2000, 400)

    def test_negative_or_omitted_reserve_refused(self):
        for reserve, extra in ((-1, 200), (300, 200)):
            with self.assertRaisesRegex(SafetyError, 'invalid_reviewed'):
                ResourceGuard(None, reserve, 1000, extra)

    def test_cumulative_wal_does_not_credit_recycling(self):
        sample = {'size_bytes': 1000, 'used_bytes': 200, 'age_seconds': 0}
        with patch('copy_restore_connection.disk_sample', return_value=sample), patch.object(ResourceGuard, 'sql_sample', side_effect=[(50, 100), (100, 400), (100, 450)]):
            guard = ResourceGuard(None, 100, 1000, 400)
            with patch('copy_restore_connection.disk_sample', return_value=sample | {'used_bytes': 50}):
                self.assertEqual(guard.check()['accounted_bytes'], 650)
                with self.assertRaisesRegex(SafetyError, 'accounted_disk'):
                    guard.check()

    def test_physical_cache_keeps_original_age_and_sql_checks_every_time(self):
        first = {'size_bytes': 1000, 'used_bytes': 200, 'age_seconds': 0}
        with patch('copy_restore_connection.time.monotonic', side_effect=[0, 1, 2, 11]), patch('copy_restore_connection.disk_sample', side_effect=[first, first]) as metric, patch.object(ResourceGuard, 'sql_sample', return_value=(50,100)) as db:
            guard = ResourceGuard(None, 100, 1000, 400)
            guard.check();guard.check()
            self.assertEqual(metric.call_count,1)
            self.assertEqual(db.call_count,3)
            guard.check()
            self.assertEqual(metric.call_count,2)
            self.assertEqual(db.call_count,4)

    def test_near_stale_physical_sample_refreshes_without_extended_window(self):
        old = {'size_bytes': 1000, 'used_bytes': 200, 'age_seconds': 29.5}
        with patch('copy_restore_connection.time.monotonic', side_effect=[0, 0.1]), patch('copy_restore_connection.disk_sample', side_effect=[old,SafetyError('disk_metric_not_fresh_30_seconds')]), patch.object(ResourceGuard, 'sql_sample',return_value=(50,100)):
            guard=ResourceGuard(None,100,1000,400)
            with self.assertRaisesRegex(SafetyError,'not_fresh'):
                guard.check()


if __name__ == '__main__':
    unittest.main()
