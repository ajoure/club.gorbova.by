"""Offline safety regression tests; never opens a database or reads real rows."""
import contextlib
import hashlib
import io
import ipaddress
import os
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from pglast import parse_sql
import copy_populated_restore as runner


class ConfigurationCollectionContracts(unittest.TestCase):
    def test_collection_order_does_not_change_fingerprint(self):
        for path, key in [('/functions', 'slug'), ('/secrets', 'name')]:
            rows = [{key: 'b', 'version': 2}, {key: 'a', 'version': 1}]
            self.assertEqual(runner.digest(runner.configuration_value(path, rows)),
                             runner.digest(runner.configuration_value(path, rows[::-1])))
            self.assertEqual(rows[0][key], 'b')  # No mutation of the API response.

    def test_every_field_remains_part_of_fingerprint(self):
        for path, key in [('/functions', 'slug'), ('/secrets', 'name')]:
            before = [{key: 'a', 'verify_jwt': True, 'nested': {'version': 1}}]
            for changed in [[{key: 'a', 'verify_jwt': False, 'nested': {'version': 1}}],
                            [{key: 'a', 'verify_jwt': True, 'nested': {'version': 2}}],
                            [], [{key: 'b', 'verify_jwt': True, 'nested': {'version': 1}}]]:
                self.assertNotEqual(runner.digest(runner.configuration_value(path, before)),
                                    runner.digest(runner.configuration_value(path, changed)))

    def test_ambiguous_or_malformed_collections_fail_closed(self):
        for value in [None, {}, [None], [{}], [{'slug': ''}], [{'slug': 1}],
                      [{'slug': 'a'}, {'slug': 'a', 'version': 2}]]:
            with self.assertRaises(runner.Stop):
                runner.configuration_value('/functions', value)

    def test_auth_order_is_preserved(self):
        value = {'ordered_setting': ['b', 'a']}
        self.assertIs(runner.configuration_value('/config/auth', value), value)

    def test_configuration_uses_canonical_collections(self):
        def response(path):
            return [{'slug': 'b'}, {'slug': 'a'}] if path == '/functions' else []
        with patch.object(runner.connection, 'management_get', side_effect=response):
            self.assertEqual(runner.configuration()['/functions'],
                             runner.digest([{'slug': 'a'}, {'slug': 'b'}]))


class LockPathContracts(unittest.TestCase):
    def test_persistent_flock_is_distinct_from_coordination_owner_file(self):
        self.assertEqual(runner.MUTEX.suffix, '.flock')
        self.assertEqual(runner.COORDINATION_LOCK.suffix, '.lock')
        self.assertNotEqual(runner.MUTEX,runner.COORDINATION_LOCK)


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


def synthetic_bindings():
    review = {'archive_sha256': 'b' * 64, 'scope': '418_APP_tables_only',
        'source_SQL_or_rows_persisted': False, 'functions': [
          {'identity': identity, 'classification': 'reachable_CHECK_pure_syntax_binding_pending',
           'unparsed': 0, 'security_definer': False, 'volatility': 'immutable',
           'return_type': 'boolean', 'language': 'sql', 'body_sha256': 'a' * 64,
           'arg_types': ['jsonb'], 'calls': []}
          for identity in ('public.crm_pipeline_automation_conditions_valid', 'public.sms_funnel_needs_telegram')],
        'expression_calls': {key: [] for key in ('CONSTR_CHECK', 'CONSTR_GENERATED', 'INDEX')},
        'default_columns_missing_from_explicit_COPY': [], 'executable_operator_names': []}
    enums = {f'public.enum_{i}': ('first', 'second') for i in range(14)}
    return runner.make_manifest(json.dumps(review).encode(), enums, 'b' * 64)


class RunnerSafetyTests(unittest.TestCase):
    def setUp(self):
        # Offline tests must never inspect or overwrite a live operator journal.
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        patcher = patch.object(runner, 'JOURNAL', Path(directory.name) / 'journal.json')
        patcher.start()
        self.addCleanup(patcher.stop)

    def recovered_fixture(self, root):
        baseline = {'tables': {'synthetic': 'rowhash'}, 'configuration_sha256': 'cfg',
                    'ledger_identity_row_digests': {'old': 'same'}}
        previous_path = root / 'previous.json'
        previous = {'state': 'STOP_ROLLBACK_REHEARSAL', 'restore_started': True,
                    'binding_proofs': {'preflight_existing': {}}}
        runner.exclusive_json(previous_path, previous)
        runner.exclusive_json(Path(str(previous_path)+'.baseline.json'), baseline)
        recovery_path = root / 'recovery.json'
        recovery = {'state': 'PASS_READONLY_RECOVERY', 'target': runner.TARGET,
            'restore_started': False, 'attempt_id': 'same-workflow', 'new_dispatch_allowed': False,
            'readback': {k: True for k in ('original_transaction_ended',
                'full_native_baseline_restored', 'ledger_preexisting_rows_preserved')}}
        runner.exclusive_json(recovery_path, recovery)
        launch_path = root / 'launch.json'
        runner.exclusive_json(launch_path, {'code_sha': 'ed1d1ebfa547c6ff21bc4966c43f9c53643d9250',
            'report_sha256': hashlib.sha256(previous_path.read_bytes()).hexdigest()})
        journal = {'target': runner.TARGET, 'state': 'RECOVERY_READBACK_PASS',
            'archive_sha256': 'a'*64, 'attempt_id': 'same-workflow',
            'rehearsal_authorization_consumed': True, 'new_dispatch_allowed': False,
            'recovery_readback_passed': True, 'report_file': str(previous_path),
            'baseline_file': str(previous_path)+'.baseline.json', 'baseline_sha256': runner.digest(baseline),
            'recovery_report_file': str(recovery_path),
            'recovery_report_sha256': hashlib.sha256(recovery_path.read_bytes()).hexdigest()}
        runner.JOURNAL.write_text(json.dumps(journal))
        manifest = root / 'review.json'
        runner.exclusive_json(manifest, {'prior_launch_file': str(launch_path),
            'continued_attempt_id': 'same-workflow', 'recovered_predata_reviewed': True,
            'prior_recovery_sha256': journal['recovery_report_sha256']})
        return SimpleNamespace(expected_sha='a'*64, review_manifest=manifest,
                               report=root/'continued.json'), journal, baseline

    def test_recovered_predata_continues_same_identity_and_preserves_history(self):
        with tempfile.TemporaryDirectory() as temp:
            args, previous, baseline = self.recovered_fixture(Path(temp))
            recovered = runner.recovered_predata_source(args)
            runner.recovered_predata_baseline_gate(recovered, baseline)
            journal = runner.DispatchJournal.claim(args, baseline, 456, {}, recovered)
            self.assertEqual(journal.value['attempt_id'], previous['attempt_id'])
            self.assertEqual(journal.value['run_number'], 2)
            self.assertFalse(journal.value['new_dispatch_allowed'])
            self.assertFalse(journal.value['data_load_dispatched'])
            self.assertEqual(json.loads(Path(journal.value['prior_journal_file']).read_text()), previous)
            with self.assertRaises(runner.Stop):runner.require_unconsumed_dispatch()
            with self.assertRaises(runner.Stop):runner.recovered_predata_source(args)

    def test_uncertain_success_or_any_data_dispatch_cannot_continue(self):
        for change in ({'state':'UNCERTAIN'}, {'state':'PASS_ROLLBACK_REHEARSAL'},
                       {'data_load_dispatched':True}, {'data_load_dispatched':'true'},
                       {'recovery_readback_passed':False}, {'target':'foreign'}):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as temp:
                args, journal, _ = self.recovered_fixture(Path(temp))
                runner.JOURNAL.write_text(json.dumps(journal|change))
                with self.assertRaises(runner.Stop):runner.recovered_predata_source(args)

    def test_proof_of_reaching_data_gate_rejects_even_with_successful_recovery(self):
        for key in ('explicit_COPY_full','before_copy','after_post_data'):
            with tempfile.TemporaryDirectory() as temp:
                args, journal, _ = self.recovered_fixture(Path(temp))
                path=Path(journal['report_file']);d=json.loads(path.read_text())
                d['binding_proofs'][key]={};path.write_text(json.dumps(d))
                with self.assertRaisesRegex(runner.Stop,'data_stage_may_have_started'):
                    runner.recovered_predata_source(args)

    def test_modified_recovery_or_baseline_blocks_predata_continuation(self):
        for target in ('recovery_report_file','baseline_file'):
            with tempfile.TemporaryDirectory() as temp:
                args,journal,_=self.recovered_fixture(Path(temp))
                Path(journal[target]).write_text('{}')
                with self.assertRaises(runner.Stop):runner.recovered_predata_source(args)

    def test_changed_live_baseline_or_ledger_rejects_continuation(self):
        with tempfile.TemporaryDirectory() as temp:
            args,_,baseline=self.recovered_fixture(Path(temp));old=runner.recovered_predata_source(args)
            runner.recovered_predata_baseline_gate(old,baseline|{'ledger_identity_row_digests':{'old':'same','new':'genuine_append'}})
            for change in ({'tables':{}},{'configuration_sha256':'changed'},
                           {'ledger_identity_row_digests':{'old':'changed'}}):
                with self.assertRaises(runner.Stop):runner.recovered_predata_baseline_gate(old,baseline|change)

    def test_readback_failure_does_not_hide_primary_failure_or_leak_payload(self):
        diagnostics={}
        def fail():raise runner.Stop('resource_monitor_stale_two_seconds')
        def readback():raise RuntimeError('private auth secret payload')
        with self.assertRaises(RuntimeError):
            runner.rollback_trial(FakeDB(),fail,readback,diagnostics=diagnostics)
        self.assertEqual(diagnostics['primary_failure']['reason'],'resource_monitor_stale_two_seconds')
        self.assertNotIn('private',json.dumps(diagnostics))

    def test_independent_readback_obtains_new_official_context_before_connecting(self):
        args=SimpleNamespace(cli_workdir=Path('synthetic-workdir'),ca=Path('synthetic-ca'))
        with patch.object(runner.connection,'linked_credentials',return_value={'fresh':'context'}) as credentials, \
             patch.object(runner.connection,'connect',side_effect=RuntimeError('synthetic-stop')) as connect:
            with self.assertRaises(RuntimeError):
                runner.independent_readback({'expired':'context'},args,{},None,123,MagicMock())
            credentials.assert_called_once_with(args.cli_workdir)
            self.assertEqual(connect.call_args.args[0],{'fresh':'context'})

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
        bindings = synthetic_bindings()
        manifest['binding_manifest_sha256'] = runner.digest(bindings.metadata())
        with self.assertRaisesRegex(runner.Stop, 'typed_during_restore_schema_verifier'):
            runner.review_gate(manifest, Plan(), Args(), baseline, binding_manifest=bindings)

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
            for name in ('archive', 'inventory', 'cli-workdir', 'ca', 'pg-restore', 'pg-dump', 'budget', 'binding-review', 'auth-enum-review', 'report'):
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
            for name in ('archive', 'inventory', 'cli-workdir', 'ca', 'pg-restore', 'pg-dump', 'budget', 'binding-review', 'auth-enum-review', 'report'):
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

    def test_exact_standalone_sequences_map_without_adding_ownership(self):
        keys=set(runner.STANDALONE_SEQUENCE_COLUMNS)
        with patch.object(runner,'fetch',side_effect=[[],[(1,)],[(1,)]]) as fetch:
            self.assertEqual(runner.sequence_owners(None,keys),runner.STANDALONE_SEQUENCE_COLUMNS)
            self.assertTrue(all('SELECT' in str(call.args[1]) for call in fetch.call_args_list))
        for rows in ([],[(0,)]):
            with patch.object(runner,'fetch',side_effect=[[],rows]):
                with self.assertRaisesRegex(runner.Stop,'standalone_sequence_role'):
                    runner.sequence_owners(None,{next(iter(keys))})
        with patch.object(runner,'fetch',return_value=[]):
            with self.assertRaisesRegex(runner.Stop,'missing_reviewed_sequence_owner'):
                runner.sequence_owners(None,{'public.unknown_standalone'})

    def test_standalone_text_public_id_maximum_is_numeric_and_rejects_bad_format(self):
        key='public.document_package_field_public_id_seq';owner=runner.STANDALONE_SEQUENCE_COLUMNS[key]
        with patch.object(runner,'fetch',return_value=[(0,123)]) as fetch:
            self.assertEqual(runner.sequence_column_maximum(None,key,owner),123)
            self.assertIn('substring',fetch.call_args.args[1].as_string())
            self.assertEqual(fetch.call_args.args[2],('^pf-[0-9]{6}$',)*2)
        with patch.object(runner,'fetch',return_value=[(1,123)]):
            with self.assertRaisesRegex(runner.Stop,'public_id_format'):
                runner.sequence_column_maximum(None,key,owner)

    def test_numeric_public_id_collision_blocks_all_sequence_updates(self):
        keys=list(runner.STANDALONE_SEQUENCE_COLUMNS)+['public.numeric_a','public.numeric_b']
        metadata={key:(7,False) for key in keys};metadata['auth.refresh_tokens_id_seq']=(10,True)
        owners={key:('public','synthetic','id') for key in metadata}
        db=MagicMock()
        with patch.object(runner,'sequence_owners',return_value=owners),patch.object(runner,'sequence_column_maximum',return_value=7):
            with self.assertRaisesRegex(runner.Stop,'would_collide'):
                runner.apply_sequences(db,metadata,{'auth.refresh_tokens_id_seq':[1,False]},keys)
        db.cursor.assert_not_called()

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

    def test_missing_binding_reviews_block_before_credentials(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            report = root / 'report.json'
            args = ['--project-ref', runner.TARGET, '--cli-workdir', str(root),
                    '--ca', str(root / 'ca'), '--report', str(report)]
            with patch.object(runner.connection, 'linked_credentials') as credentials:
                self.assertEqual(runner._main_locked(args), 2)
                credentials.assert_not_called()
            self.assertEqual(json.loads(report.read_text())['reason'],
                'preflight_archive_inventory_tools_budget_binding_reviews_required')

    def test_source_enums_derive_directly_from_private_AST(self):
        node = parse_sql("CREATE TYPE public.synthetic_enum AS ENUM ('second', 'first')")[0].stmt
        plan = SimpleNamespace(catalog_source={'enum:public.synthetic_enum':
            SimpleNamespace(kind='enum', node=node)})
        self.assertEqual(runner.source_enum_manifest(plan), {'public.synthetic_enum': ('second', 'first')})

    def test_synthetic_binding_manifest_digest_mismatch_blocks_review(self):
        class Plan:
            def metadata(self):
                return {'plan_sha256': 'a' * 64}
        args = SimpleNamespace(expected_sha='b' * 64)
        baseline = {'schema_sha256': 'c' * 64, 'closure_sha256': 'd' * 64}
        manifest = {'archive_sha256': 'b' * 64, 'plan_sha256': 'a' * 64,
            'baseline_schema_sha256': 'c' * 64, 'closure_sha256': 'd' * 64,
            'executable_expressions_reviewed': True, 'callback_fences_and_ACLs_reviewed': True,
            'live_RPC_dependency_closure_reviewed': True, 'no_external_effects_reviewed': True,
            'binding_manifest_sha256': '0' * 64}
        with self.assertRaisesRegex(runner.Stop, 'external_review_manifest_missing_or_not_bound'):
            runner.review_gate(manifest, Plan(), args, baseline,
                catalog_verifier=lambda *args: None, binding_manifest=synthetic_bindings())

    def test_exact_binding_scope_is_445_tuple_pairs_without_live_ledger(self):
        allowed = [f'public.table_{i}' for i in range(418)] + [f'auth.table_{i}' for i in range(26)]
        pairs = runner.relation_pairs(allowed)
        self.assertEqual(len(pairs), 445)
        self.assertTrue(all(isinstance(pair, tuple) and len(pair) == 2 for pair in pairs))
        self.assertIn(('copy_preview', 'qa_users'), pairs)
        self.assertNotIn(('copy_preview', 'telegram_ingress_updates'), pairs)

    def test_native_missing_or_extra_nongenerated_column_blocks_COPY(self):
        inventory = {'tables': {'auth.synthetic': {'columns': ['id', 'value']}}}
        for rows in ([('auth', 'synthetic', 'id', '')],
                     [('auth', 'synthetic', 'id', ''), ('auth', 'synthetic', 'value', ''), ('auth', 'synthetic', 'extra', '')],
                     [('auth', 'synthetic', 'id', ''), ('auth', 'synthetic', 'value', 's')]):
            with patch.object(runner, 'fetch', return_value=rows):
                with self.assertRaisesRegex(runner.Stop, 'all_native_nongenerated_columns'):
                    runner.guard_column_coverage(None, inventory, ['auth.synthetic'])
        with patch.object(runner, 'fetch', return_value=[('auth', 'synthetic', 'value', ''), ('auth', 'synthetic', 'id', ''), ('auth', 'synthetic', 'computed', 's')]):
            result = runner.guard_column_coverage(None, inventory, ['auth.synthetic'])
            self.assertTrue(result['all_nongenerated_columns_explicit'])

    def test_unknown_binding_blocks_actual_restore_flow_before_TRUNCATE_or_COPY(self):
        allowed = [f'public.table_{i}' for i in range(418)] + [f'auth.table_{i}' for i in range(26)]
        native = {key: ['id'] for key in allowed[:415] + allowed[418:]}
        native['copy_preview.qa_users'] = ['id']
        baseline = {'closure_sha256': 'c' * 64}
        db = MagicMock()
        plan = SimpleNamespace(pre_data=[], post_data=[])
        watchdog = MagicMock()
        watchdog.__enter__.return_value = watchdog
        def rows(db, query, params=()):
            return [('synthetic', 'synthetic')] if 'backend_start' in str(query) else [(0,)]
        with contextlib.ExitStack() as stack:
            for name, value in {'begin': None, 'trigger_guards': None,
                'table_columns': native, 'closure_hash': 'c' * 64, 'snapshot': baseline,
                'capture_catalog_contract': object(), 'guard_explicit_sequence_columns': None,
                'guard_column_coverage': {'all_nongenerated_columns_explicit': True}}.items():
                stack.enter_context(patch.object(runner, name, return_value=value))
            stack.enter_context(patch.object(runner, 'fetch', side_effect=rows))
            stack.enter_context(patch.object(runner, 'Watchdog', return_value=watchdog))
            bindings = stack.enter_context(patch.object(runner, 'verify_bindings',
                side_effect=runner.BindingBlocked('unknown_native_routine')))
            archive = stack.enter_context(patch.object(runner, 'archive_process'))
            with self.assertRaises(runner.BindingBlocked):
                runner.perform_restore(db, SimpleNamespace(), {}, allowed, plan, baseline,
                    MagicMock(), MagicMock(), {'app_sequence_allowlist': []}, lambda *args: None,
                    coordination=MagicMock(), binding_manifest=synthetic_bindings())
            archive.assert_not_called()
            self.assertEqual(bindings.call_args.args[1], runner.relation_pairs(allowed))
            for call in db.cursor.return_value.__enter__.return_value.execute.call_args_list:
                self.assertNotIn('TRUNCATE', str(call.args[0]))

    def test_existing_report_refuses_overwrite(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'baseline'
            runner.exclusive_json(path, {'safe': True})
            with self.assertRaises(FileExistsError):
                runner.exclusive_json(path, {'safe': False})
            self.assertEqual(json.loads(path.read_text()), {'safe': True})


@unittest.skipUnless(os.environ.get('COPY_RESTORE_LOCAL_PG_TEST') == '1',
                     'explicit localhost PostgreSQL integration opt-in required')
class LocalPostgresColumnCoverageTest(unittest.TestCase):
    def test_real_native_column_coverage_with_defaults_and_generated_then_rollback(self):
        import psycopg
        password = os.environ.get('PGPASSWORD')
        if not password:
            self.fail('PGPASSWORD required for explicitly enabled local fixture')
        port = os.environ.get('COPY_RESTORE_LOCAL_PG_PORT', '5432')
        if not port.isdecimal() or not 1 <= int(port) <= 65535:
            self.fail('invalid localhost fixture port')
        db = psycopg.connect(host='127.0.0.1', port=int(port), dbname='postgres',
                             user='postgres', password=password, autocommit=False,
                             connect_timeout=5)
        key = 'public._copy_runner_columns_ci'
        try:
            with db.cursor() as cur:
                cur.execute("SELECT current_user,current_database(),pg_catalog.host(pg_catalog.inet_server_addr()),current_setting('server_version_num')::integer")
                user, database, address, version = cur.fetchone()
                expected_address = os.environ.get('COPY_RESTORE_LOCAL_PG_SERVER_ADDRESS', '127.0.0.1')
                if expected_address != '127.0.0.1':
                    # CI supplies the exact job.services.postgres.id address
                    # from docker inspect; the connection remains loopback-only.
                    self.assertEqual(os.environ.get('GITHUB_ACTIONS'), 'true')
                    self.assertTrue(ipaddress.ip_address(expected_address).is_private)
                self.assertEqual((user, database, address), ('postgres', 'postgres', expected_address))
                self.assertTrue(170000 <= version < 180000, 'PostgreSQL 17 required')
                cur.execute("SET LOCAL search_path='' ")
                cur.execute('SELECT pg_catalog.to_regclass(%s)', (key,))
                self.assertIsNone(cur.fetchone()[0], 'owned local fixture collision')
                cur.execute("""CREATE TABLE public._copy_runner_columns_ci (
                  id integer DEFAULT 7,
                  label text DEFAULT 'synthetic',
                  computed integer GENERATED ALWAYS AS (id + 1) STORED)""")
            good = {'tables': {key: {'columns': ['label', 'id']}}}
            result = runner.guard_column_coverage(db, good, [key])
            self.assertEqual(result, {'relations': 1, 'all_nongenerated_columns_explicit': True,
                                      'generated_columns_excluded': 1})
            with db.cursor() as cur:
                for seq,owner in runner.STANDALONE_SEQUENCE_COLUMNS.items():
                    for relation in (seq,owner[0]+'.'+owner[1]):
                        cur.execute('SELECT pg_catalog.to_regclass(%s)',(relation,))
                        self.assertIsNone(cur.fetchone()[0],'owned local fixture collision')
                    cur.execute('CREATE SEQUENCE '+seq)
                    cur.execute('CREATE TABLE '+owner[0]+'.'+owner[1]+' (public_id text NOT NULL)')
                    prefix='pf-' if 'field' in seq else 'ln-'
                    cur.execute('INSERT INTO '+owner[0]+'.'+owner[1]+' VALUES(%s)',(prefix+'000123',))
            mapped=runner.sequence_owners(db,set(runner.STANDALONE_SEQUENCE_COLUMNS))
            self.assertEqual(mapped,runner.STANDALONE_SEQUENCE_COLUMNS)
            for seq,owner in mapped.items():
                self.assertEqual(runner.sequence_column_maximum(db,seq,owner),123)
                runner.guard_explicit_sequence_columns(db,{'tables':{
                    owner[0]+'.'+owner[1]:{'columns':['public_id']}}},{seq})
            for columns in (['id'], ['id', 'label', 'extra'], ['id', 'label', 'computed']):
                with self.subTest(columns=columns):
                    with self.assertRaisesRegex(runner.Stop, 'all_native_nongenerated_columns'):
                        runner.guard_column_coverage(db, {'tables': {key: {'columns': columns}}}, [key])
        finally:
            db.rollback()
            db.close()


if __name__ == '__main__':
    unittest.main()
