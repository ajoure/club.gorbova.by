"""Offline safety regression tests; never opens a database or reads real rows."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

import copy_populated_restore as runner


class FakeDB:
    def __init__(self, fail_copy=False, fail_rollback=False):
        self.events = []
        self.fail_copy, self.fail_rollback = fail_copy, fail_rollback
    def rollback(self):
        self.events.append('rollback')
        if self.fail_rollback:
            raise RuntimeError('private password payload')
    def commit(self):
        raise AssertionError('commit forbidden')
    def cursor(self):
        return self
    def __enter__(self):
        return self
    def __exit__(self, *exc):
        pass
    def copy(self, query):
        self.events.append('copy')
        return self
    def write(self, row):
        self.events.append('write')
        if self.fail_copy:
            raise RuntimeError('private row payload')


def section(key='public.example', row=b'1\n'):
    value = {'columns': ['id'], 'rows': 1, 'maximum_row_bytes': len(row),
             'row_multiset_sha256_sum': hashlib.sha256(row).hexdigest()}
    data = b'COPY ' + key.encode() + b' (id) FROM stdin;\n' + row + b'\\.\n'
    return {'tables': {key: value}}, data


class RunnerSafetyTests(unittest.TestCase):
    def test_early_failure_always_rolls_back_then_independent_readback(self):
        db = FakeDB()
        def fail():
            db.events.append('mutate')
            raise RuntimeError('sensitive')
        with self.assertRaises(RuntimeError):
            runner.rollback_trial(db, fail, lambda: db.events.append('independent_readback'))
        self.assertEqual(db.events, ['mutate', 'rollback', 'independent_readback'])

    def test_mid_copy_failure_rollback_no_retry(self):
        db = FakeDB(fail_copy=True)
        inventory, data = section()
        with self.assertRaises(RuntimeError):
            runner.rollback_trial(db, lambda: runner.stream_restore(db, io.BytesIO(data), inventory,
                {'public.example'}, lambda *args: None), lambda: db.events.append('readback'))
        self.assertEqual(db.events, ['copy', 'write', 'rollback', 'readback'])

    def test_lost_rollback_connection_still_reads_same_baseline(self):
        db = FakeDB(fail_rollback=True)
        with self.assertRaisesRegex(runner.Stop, 'UNCERTAIN'):
            runner.rollback_trial(db, lambda: None, lambda: db.events.append('readback'))
        self.assertEqual(db.events, ['rollback', 'readback'])

    def test_exact_stream_hash_and_ignored_SQL_never_executed(self):
        db = FakeDB()
        inventory, data = section()
        data = b"SELECT dangerous.private_function();\n" + data
        self.assertEqual(runner.stream_restore(db, io.BytesIO(data), inventory, {'public.example'}, lambda *args: None), {})
        self.assertEqual(db.events, ['copy', 'write'])

    def test_excluded_auth_history_not_written(self):
        db = FakeDB()
        inventory, data = section('auth.schema_migrations')
        runner.stream_restore(db, io.BytesIO(data), inventory, set(), lambda *args: None)
        self.assertEqual(db.events, [])

    def test_duplicate_missing_corrupt_sections_fail(self):
        inventory, data = section()
        for bad in (data + data, b'', data.replace(b'1\n', b'2\n'), data[:-3]):
            with self.subTest(bad=hashlib.sha256(bad).hexdigest()):
                with self.assertRaises(runner.Stop):
                    runner.stream_restore(FakeDB(), io.BytesIO(bad), inventory, {'public.example'}, lambda *args: None)

    def test_setval_metadata_only_rejects_SQL_suffix(self):
        parsed = runner.source_sequences(b"SELECT pg_catalog.setval('public.example_id_seq', 7, false);\n")
        self.assertEqual(parsed, ('public.example_id_seq', (7, False)))
        with self.assertRaises(runner.Stop):
            runner.source_sequences(b"SELECT pg_catalog.setval('public.example_id_seq', 7, false); SELECT private();\n")

    def test_review_booleans_cannot_replace_independent_typed_verifier(self):
        class Plan:
            def metadata(self):
                return {'plan_sha256': 'a' * 64}
        class Args:
            expected_sha = 'b' * 64
        baseline = {'schema_sha256': 'c' * 64, 'closure_sha256': 'd' * 64}
        manifest = dict(archive_sha256=Args.expected_sha, plan_sha256='a' * 64,
            baseline_schema_sha256='c' * 64, closure_sha256='d' * 64,
            executable_expressions_reviewed=True, callback_fences_and_ACLs_reviewed=True,
            live_RPC_dependency_closure_reviewed=True, no_external_effects_reviewed=True,
            evidence_sha256='e' * 64, app_sequence_allowlist=[f'public.seq_{i}' for i in range(4)])
        with self.assertRaisesRegex(runner.Stop, 'typed_during_restore_schema_verifier'):
            runner.review_gate(manifest, Plan(), Args(), baseline)

    def test_wrong_project_ref_rejected_before_credentials(self):
        with patch.object(runner.connection, 'linked_credentials') as credentials:
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                runner._main_locked(['--project-ref', 'different'])
            credentials.assert_not_called()

    def test_missing_budget_no_network_and_payload_suppressed(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / 'archive'
            archive.write_bytes(b'fake')
            inventory = root / 'inventory.json'
            inventory.write_text(json.dumps({'archive_sha256': hashlib.sha256(b'fake').hexdigest()}))
            report = root / 'report.json'
            args = ['--project-ref', runner.TARGET, '--expected-sha', hashlib.sha256(b'fake').hexdigest()]
            for name in ('archive', 'inventory', 'cli-workdir', 'ca', 'pg-restore', 'pg-dump', 'budget', 'report'):
                args += ['--' + name, str({'archive': archive, 'inventory': inventory, 'report': report}.get(name, root / name))]
            with patch.object(runner, 'validate_inventory', return_value=[]), patch.object(runner.connection, 'linked_credentials') as credentials:
                self.assertEqual(runner._main_locked(args), 2)
                credentials.assert_not_called()
            output = report.read_text()
            self.assertNotIn(str(root), output)
            self.assertEqual(json.loads(output)['state'], 'NO_GO')
            self.assertEqual(report.stat().st_mode & 0o777, 0o600)

    def test_capacity_failure_prevents_schema_dump_or_restore(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / 'archive'
            archive.write_bytes(b'fake')
            inventory = root / 'inventory.json'
            archive_sha = hashlib.sha256(b'fake').hexdigest()
            inventory.write_text(json.dumps({'archive_sha256': archive_sha}))
            budget = root / 'budget.json'
            budget.write_text(json.dumps({'reviewed': True, 'reserve_bytes': 1,
                'required_size_bytes': 8_000_000_000, 'projected_extra_bytes': 7_000_000_000}))
            report = root / 'report.json'
            args = ['--project-ref', runner.TARGET, '--expected-sha', archive_sha,
                    '--run-rollback-rehearsal']
            for name in ('archive', 'inventory', 'cli-workdir', 'ca', 'pg-restore', 'pg-dump', 'budget', 'report'):
                args += ['--' + name, str({'archive': archive, 'inventory': inventory,
                    'report': report, 'budget': budget}.get(name, root / name))]
            class Monitor:
                def close(self):
                    pass
            with patch.object(runner, 'validate_inventory', return_value=[]), \
                 patch.object(runner, 'identity', return_value=123), \
                 patch.object(runner.connection, 'linked_credentials', return_value={}), \
                 patch.object(runner.connection, 'connect', return_value=Monitor()), \
                 patch.object(runner.CoordinationLock, 'capture', return_value=MagicMock()), \
                 patch.object(runner.connection, 'ResourceGuard', side_effect=runner.connection.SafetyError('preflight_projected_budget_exceeds_70_percent')), \
                 patch.object(runner.connection, 'native_schema_dump') as dump:
                self.assertEqual(runner._main_locked(args), 2)
                dump.assert_not_called()
            result = json.loads(report.read_text())
            self.assertFalse(result['restore_started'])
            self.assertEqual(result['reason'], 'preflight_projected_budget_exceeds_70_percent')

    def test_APP_restart_precedes_every_setval_and_Auth_is_preserved(self):
        keys = [f'public.seq_{i}' for i in range(4)]
        auth_key = 'auth.refresh_tokens_id_seq'
        metadata = {key: (7, True) for key in keys}
        metadata[auth_key] = (12, True)
        native = {auth_key: [99, True], 'public.rev_native_seq': [3, False]}
        current = dict(native, **{key: [7, True] for key in keys})
        owners = {key: ('public', 'example', 'id') for key in keys}
        owners[auth_key] = ('auth', 'refresh_tokens', 'id')
        db = MagicMock()
        with patch.object(runner, 'sequence_owners', return_value=owners), \
             patch.object(runner, 'fetch', return_value=[(0,)]), \
             patch.object(runner, 'sequences', return_value=current):
            runner.apply_sequences(db, metadata, native, keys)
        calls = db.cursor.return_value.__enter__.return_value.execute.call_args_list
        self.assertEqual(len(calls), 8)
        for index, key in enumerate(sorted(keys)):
            self.assertTrue(calls[2 * index].args[0].as_string().startswith('ALTER SEQUENCE'))
            self.assertEqual(calls[2 * index + 1].args,
                ('SELECT pg_catalog.setval(%s::regclass,%s,%s)', (key, 7, True)))

    def test_Auth_default_cannot_invoke_protected_native_sequence(self):
        with patch.object(runner, 'sequence_owners', return_value={
            'auth.refresh_tokens_id_seq': ('auth', 'refresh_tokens', 'id')}):
            with self.assertRaisesRegex(runner.Stop, 'sequence_default_must_not_be_called'):
                runner.guard_explicit_sequence_columns(None,
                    {'tables': {'auth.refresh_tokens': {'columns': ['token']}}},
                    {'auth.refresh_tokens_id_seq'})

    def test_sticky_failure_blocks_later_execute_and_COPY_write(self):
        failed = [False]
        def pulse(*args):
            if failed[0]:
                raise runner.Stop('sticky_monitor_failure')
        db = MagicMock()
        checked = runner.CheckedDB(db, pulse)
        cur = checked.cursor()
        cur.execute('SELECT 1')
        copy = cur.copy('COPY synthetic FROM STDIN')
        failed[0] = True
        with self.assertRaises(runner.Stop):
            cur.execute('SELECT 2')
        with self.assertRaises(runner.Stop):
            checked.execute('SELECT 3')
        with self.assertRaises(runner.Stop):
            copy.write(b'synthetic\n')
        self.assertEqual(db.cursor.return_value.execute.call_count, 1)
        db.cursor.return_value.copy.return_value.write.assert_not_called()

    def test_bounded_rollback_timeout_still_attempts_independent_readback(self):
        db = FakeDB()
        events = []
        def bounded(action, seconds, failure):
            if seconds == 10:
                raise runner.Stop('UNCERTAIN_rollback_client_deadline')
            return action()
        with patch.object(runner, 'bounded_call', side_effect=bounded), \
             patch.object(runner, 'bounded_close') as close:
            with self.assertRaisesRegex(runner.Stop, 'UNCERTAIN_rollback_transport'):
                runner.rollback_trial(db, lambda: events.append('one_mutation'),
                    lambda: events.append('independent_readback'))
        self.assertEqual(events, ['one_mutation', 'independent_readback'])
        close.assert_called_once_with(db)

    def test_canonical_mutex_prevents_different_report_parallel_attempts(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(runner, 'MUTEX', Path(temp) / 'target.lock'):
            with runner.target_mutex():
                with self.assertRaisesRegex(runner.Stop, 'canonical_target_mutex_busy'):
                    with runner.target_mutex():
                        self.fail('second process scope must not enter')
            with runner.target_mutex():
                pass

    def test_QA_ALWAYS_TRUNCATE_trigger_is_in_guard_scope(self):
        relations = ['public.example', 'copy_preview.qa_users']
        with patch.object(runner, 'fetch', side_effect=[[('O',)] * 6, [(1,)]]) as fetch:
            with self.assertRaisesRegex(runner.Stop, 'always_or_replica_trigger'):
                runner.trigger_guards(None, relations)
            self.assertEqual(fetch.call_args.args[2], (relations,))

    def test_COPY_wrapper_uses_yielded_stream_not_generator_contextmanager(self):
        class Stream:
            def __init__(self):
                self.written = []
            def write(self, data):
                self.written.append(data)
            def __iter__(self):
                return iter([b'2\n'])
        stream = Stream()
        closed = []
        @contextlib.contextmanager
        def copy_context():
            try:
                yield stream
            finally:
                closed.append(True)
        with runner.CheckedCopy(copy_context(), lambda *args: None) as copy:
            copy.write(b'1\n')
            self.assertEqual(list(copy), [b'2\n'])
        self.assertEqual(stream.written, [b'1\n'])
        self.assertEqual(closed, [True])

    def test_durable_canonical_receipt_blocks_new_report_after_crash(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(runner, 'JOURNAL', Path(temp) / 'receipt.json'):
            args = SimpleNamespace(expected_sha='a' * 64, report=Path(temp) / 'first.json')
            journal = runner.DispatchJournal.claim(args, {'safe': True}, 123)
            journal.phase('BEGIN_CONFIRMED', backend_start='synthetic', transaction_start='synthetic')
            saved = json.loads(runner.JOURNAL.read_text())
            self.assertEqual(saved['state'], 'BEGIN_CONFIRMED')
            self.assertFalse(saved['new_dispatch_allowed'])
            self.assertEqual(runner.JOURNAL.stat().st_mode & 0o777, 0o600)
            with self.assertRaisesRegex(runner.Stop, 'readonly_recovery_only'):
                runner.require_unconsumed_dispatch()
            args.report = Path(temp) / 'different.json'
            with self.assertRaises(FileExistsError):
                runner.DispatchJournal.claim(args, {'different': True}, 456)
            self.assertEqual(json.loads(runner.JOURNAL.read_text())['backend_pid'], 123)

    def test_recovery_mode_uses_same_baseline_and_never_opens_archive(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(runner, 'JOURNAL', Path(temp) / 'receipt.json'):
            root = Path(temp)
            original = SimpleNamespace(expected_sha='a' * 64, report=root / 'original.json')
            baseline = {'synthetic_aggregate_only': True}
            runner.exclusive_json(Path(str(original.report) + '.baseline.json'), baseline)
            runner.DispatchJournal.claim(original, baseline, 123)
            report = root / 'recovery.json'
            with patch.object(runner.CoordinationLock, 'capture', return_value=MagicMock()), \
                 patch.object(runner.connection, 'linked_credentials', return_value={}), \
                 patch.object(runner, 'independent_readback', return_value={'full_native_baseline_restored': True}) as readback, \
                 patch.object(runner.connection, 'native_schema_dump') as native_dump, \
                 patch.object(runner, 'archive_process') as archive:
                result = runner._main_locked(['--project-ref', runner.TARGET,
                    '--cli-workdir', str(root), '--ca', str(root / 'ca'),
                    '--report', str(report), '--recover-journal'])
                self.assertEqual(result, 0)
                self.assertEqual(readback.call_args.args[2], baseline)
                self.assertIsNone(readback.call_args.args[3])
                archive.assert_not_called()
                native_dump.assert_not_called()
            self.assertEqual(json.loads(report.read_text())['state'], 'PASS_READONLY_RECOVERY')
            self.assertFalse(json.loads(runner.JOURNAL.read_text())['new_dispatch_allowed'])

    def test_canonical_coordination_lock_missing_or_foreign_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(runner, 'COORDINATION_LOCK', Path(temp) / 'supabase.lock'):
            with self.assertRaisesRegex(runner.Stop, 'missing_or_unreadable'):
                runner.CoordinationLock.capture('local_test')
            good = {'owner': 'codex', 'task': runner.COORDINATION_TASK, 'session': 'local_test'}
            for field, value in (('owner', 'claude'), ('task', 'OTHER_TASK'), ('session', 'local_foreign')):
                fields = dict(good, **{field: value})
                content = ''.join(f'{key}={value}\n' for key, value in fields.items())
                runner.COORDINATION_LOCK.write_text(content)
                with self.assertRaisesRegex(runner.Stop, 'foreign_owner_task_or_session'):
                    runner.CoordinationLock.capture('local_test')
                self.assertEqual(runner.COORDINATION_LOCK.read_text(), content)

    def test_canonical_coordination_lock_pins_inode_and_content(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(runner, 'COORDINATION_LOCK', Path(temp) / 'supabase.lock'):
            content = f'owner=codex\ntask={runner.COORDINATION_TASK}\nsession=local_test\npurpose=synthetic\n'
            runner.COORDINATION_LOCK.write_text(content)
            guard = runner.CoordinationLock.capture('local_test')
            guard.check()
            replacement = Path(temp) / 'replacement'
            replacement.write_text(content)
            replacement.replace(runner.COORDINATION_LOCK)
            with self.assertRaisesRegex(runner.Stop, 'inode_or_content_changed'):
                guard.check()
            guard = runner.CoordinationLock.capture('local_test')
            runner.COORDINATION_LOCK.write_text(content + 'expires=changed\n')
            with self.assertRaisesRegex(runner.Stop, 'inode_or_content_changed'):
                guard.check()

    def test_full_rehearsal_requires_actual_session_before_credentials(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(runner.os.environ, {}, clear=True):
            root = Path(temp)
            report = root / 'report.json'
            with patch.object(runner.connection, 'linked_credentials') as credentials:
                self.assertEqual(runner._main_locked(['--project-ref', runner.TARGET,
                    '--cli-workdir', str(root), '--ca', str(root / 'ca'),
                    '--report', str(report), '--run-rollback-rehearsal']), 2)
                credentials.assert_not_called()
            self.assertEqual(json.loads(report.read_text())['reason'], 'actual_coordination_session_required')

    def test_existing_report_refuses_overwrite(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'baseline'
            runner.exclusive_json(path, {'safe': True})
            with self.assertRaises(FileExistsError):
                runner.exclusive_json(path, {'safe': False})
            self.assertEqual(json.loads(path.read_text()), {'safe': True})


if __name__ == '__main__':
    unittest.main()
