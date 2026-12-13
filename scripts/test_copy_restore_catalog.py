"""Pure typed-catalog contract tests. No DB/network is opened."""
import copy
import json
from types import SimpleNamespace
import unittest
from copy_restore_plan import compile_plan
from copy_restore_catalog import (_Snapshot, _verify_snapshots, _function_shape,
    CatalogBlocked, CatalogContract, _snapshot, _fetch, RECORD_SQL, DEPEND_SQL,
    ACL_SQL, DEFAULT_ACL_SQL, BUILTIN_ACL_SQL, _logical_column_catalog)
from pglast import parse_sql

NATIVE = 'CREATE FUNCTION public.copy_keep() RETURNS int LANGUAGE sql AS $$select 1$$;'
NEW = 'CREATE FUNCTION public.created() RETURNS int LANGUAGE sql AS $$select 2$$;'
OWNER = 42


def proc(oid, sql, name):
    return {'catalog': {'oid': oid, 'proowner': OWNER, 'pronamespace': 1,
            'proname': name, 'prorettype': 23, 'proargtypes': '', 'prokind': 'f'},
            'schema': 'public', 'name': name, 'owner': OWNER, 'definition': sql}


def base():
    records = {('namespace', '1'): {'catalog': {'oid': 1}, 'schema': 'public', 'owner': OWNER},
               ('namespace', '2'): {'catalog': {'oid': 2}, 'schema': 'private', 'owner': OWNER},
               ('proc', '10'): proc(10, NATIVE, 'copy_keep')}
    builtin = [('f', OWNER, OWNER, 'EXECUTE', True), ('f', 0, OWNER, 'EXECUTE', False),
               ('r', OWNER, OWNER, 'SELECT', True),
               ('T', OWNER, OWNER, 'USAGE', True), ('T', 0, OWNER, 'USAGE', False)]
    acls = {('function', 10, 0, OWNER, OWNER, 'execute'): True,
            ('function', 10, 0, 0, OWNER, 'execute'): False}
    return _Snapshot(records, acls, [], builtin,
                     {'postgres': OWNER, 'anon': 99, 'PUBLIC': 0}, OWNER)


def with_function(before, sql=NEW):
    after = copy.deepcopy(before)
    after.records[('proc', '11')] = proc(11, sql, 'created')
    after.acls[('function', 11, 0, OWNER, OWNER, 'execute')] = True
    after.acls[('function', 11, 0, 0, OWNER, 'execute')] = False
    return after


def with_table(before):
    after = copy.deepcopy(before)
    after.records[('relation', '20')] = {
        'catalog': {'relkind': 'r', 'relpersistence': 'p', 'relispartition': False,
                    'reloptions': None, 'reltablespace': 0, 'reltype': 21,
                    'relrowsecurity': False, 'relforcerowsecurity': False},
        'schema': 'private', 'name': 'created', 'owner': OWNER, 'am': 'heap'}
    after.records[('column', '20:1')] = {
        'catalog': {'attnum': 1, 'attisdropped': False, 'attnotnull': True,
                    'attidentity': '', 'attgenerated': ''},
        'relation': 20, 'name': 'id', 'type_sql': 'integer',
        'default_expr': None, 'collation_sql': None}
    after.records[('type', '21')] = {'catalog': {'typtype': 'c', 'typrelid': 20, 'typarray': 22},
        'schema': 'private', 'name': 'created', 'owner': OWNER}
    after.records[('type', '22')] = {'catalog': {'typtype': 'b', 'typelem': 21},
        'schema': 'private', 'name': '_created', 'owner': OWNER}
    after.acls[('table', 20, 0, OWNER, OWNER, 'select')] = True
    for oid in (21, 22):
        after.acls[('type', oid, 0, OWNER, OWNER, 'usage')] = True
        after.acls[('type', oid, 0, 0, OWNER, 'usage')] = False
    return after


TABLE = 'CREATE TABLE private.created (id int NOT NULL);'


class CatalogTests(unittest.TestCase):
    def blocked(self, before, after, plan, code):
        with self.assertRaises(CatalogBlocked) as caught:
            _verify_snapshots(before, after, plan)
        self.assertEqual(caught.exception.code, code)

    def test_native_overlay_is_not_exempt_from_exact_baseline(self):
        before, plan = base(), compile_plan(NATIVE.encode(), NATIVE.encode())
        after = copy.deepcopy(before)
        after.records[('proc', '10')]['definition'] = NATIVE.replace('select 1', 'select 999')
        self.blocked(before, after, plan, 'unexpected_baseline_catalog_delta')

    def test_new_function_exact_definition_and_defaults(self):
        before = base()
        plan = compile_plan(NEW.encode(), NATIVE.encode())
        after = with_function(before)
        result = _verify_snapshots(before, after, plan)
        self.assertEqual(result['verified_delta']['functions'], 1)
        self.assertNotIn('select', json.dumps(result))
        after.records[('proc', '11')]['definition'] = NEW.replace('select 2', 'select 3')
        self.blocked(before, after, plan, 'source_function_definition_mismatch')

    def test_existing_function_replace_preserves_identity_and_acl(self):
        before = base()
        sql = NATIVE.replace('select 1', 'select 2')
        plan = compile_plan(sql.encode(), NATIVE.encode())
        after = copy.deepcopy(before)
        after.records[('proc', '10')]['definition'] = sql
        self.assertEqual(_verify_snapshots(before, after, plan)['state'], 'verified')
        after.records[('proc', '10')]['catalog']['proowner'] = 999
        self.blocked(before, after, plan, 'existing_function_identity_changed')

    def test_new_function_missing_public_revoke_is_rejected(self):
        before = base()
        sql = NEW + 'REVOKE ALL ON FUNCTION public.created() FROM PUBLIC;'
        plan = compile_plan(sql.encode(), NATIVE.encode())
        after = with_function(before)
        self.blocked(before, after, plan, 'exact_acl_delta_mismatch')
        del after.acls[('function', 11, 0, 0, OWNER, 'execute')]
        self.assertEqual(_verify_snapshots(before, after, plan)['state'], 'verified')

    def test_grant_option_exact(self):
        before = base()
        sql = NEW + 'GRANT EXECUTE ON FUNCTION public.created() TO anon WITH GRANT OPTION;'
        plan = compile_plan(sql.encode(), NATIVE.encode())
        after = with_function(before)
        after.acls[('function', 11, 0, 99, OWNER, 'execute')] = False
        self.blocked(before, after, plan, 'exact_acl_delta_mismatch')
        after.acls[('function', 11, 0, 99, OWNER, 'execute')] = True
        self.assertEqual(_verify_snapshots(before, after, plan)['state'], 'verified')

    def test_default_acl_global_empty_is_not_builtin_default(self):
        before = base()
        before.records[('default_acl', '90')] = {'catalog': {
            'defaclrole': OWNER, 'defaclnamespace': 0, 'defaclobjtype': 'f'}}
        plan = compile_plan(NEW.encode(), NATIVE.encode())
        after = with_function(before)
        self.blocked(before, after, plan, 'exact_acl_delta_mismatch')
        after.acls = {k: v for k, v in after.acls.items() if k[1] != 11}
        self.assertEqual(_verify_snapshots(before, after, plan)['state'], 'verified')

    def test_per_schema_default_acl_is_applied(self):
        before = base()
        before.default_acls = [(OWNER, 1, 'f', 99, OWNER, 'EXECUTE', False)]
        plan = compile_plan(NEW.encode(), NATIVE.encode())
        after = with_function(before)
        self.blocked(before, after, plan, 'exact_acl_delta_mismatch')
        after.acls[('function', 11, 0, 99, OWNER, 'execute')] = False
        self.assertEqual(_verify_snapshots(before, after, plan)['state'], 'verified')

    def test_extra_acl_grant_on_native_overlay_blocks(self):
        before, after = base(), base()
        plan = compile_plan(NATIVE.encode(), NATIVE.encode())
        after.acls[('function', 10, 0, 99, OWNER, 'execute')] = False
        self.blocked(before, after, plan, 'exact_acl_delta_mismatch')

    def test_new_table_columns_and_automatic_type_closure(self):
        before, after = base(), with_table(base())
        plan = compile_plan(TABLE.encode(), NATIVE.encode())
        self.assertEqual(_verify_snapshots(before, after, plan)['verified_delta']['tables'], 1)
        after.records[('column', '20:1')]['type_sql'] = 'bigint'
        self.blocked(before, after, plan, 'new_column_definition_mismatch')

    def test_new_table_nullability_and_default_are_not_ignored(self):
        plan = compile_plan(TABLE.encode(), NATIVE.encode())
        for property_name, value in [('default_expr', '123456'), ('collation_sql', 'pg_catalog."C"')]:
            before, after = base(), with_table(base())
            after.records[('column', '20:1')][property_name] = value
            self.blocked(before, after, plan, 'new_column_definition_mismatch')
        before, after = base(), with_table(base())
        after.records[('column', '20:1')]['catalog']['attnotnull'] = False
        self.blocked(before, after, plan, 'new_column_definition_mismatch')

    def test_new_table_extra_column_is_rejected(self):
        before, after = base(), with_table(base())
        extra = copy.deepcopy(after.records[('column', '20:1')])
        extra['name'] = 'extra'
        extra['catalog']['attnum'] = 2
        after.records[('column', '20:2')] = extra
        self.blocked(before, after, compile_plan(TABLE.encode(), NATIVE.encode()), 'new_table_columns_mismatch')

    def test_new_table_wrong_rowtype_link_rejected(self):
        before, after = base(), with_table(base())
        after.records[('type', '21')]['catalog']['typrelid'] = 999
        self.blocked(before, after, compile_plan(TABLE.encode(), NATIVE.encode()), 'new_table_rowtype_mismatch')

    def test_unexpected_object_addition_rejected(self):
        before, after = base(), with_function(base())
        plan = compile_plan(NATIVE.encode(), NATIVE.encode())
        self.blocked(before, after, plan, 'unexpected_catalog_addition')

    def test_missing_native_object_is_rejected(self):
        before, after = base(), base()
        del after.records[('proc', '10')]
        self.blocked(before, after, compile_plan(NATIVE.encode(), NATIVE.encode()), 'baseline_catalog_record_disappeared')

    def test_existing_enum_metadata_change_is_rejected(self):
        before = base()
        before.records[('enum', '60')] = {'catalog': {'enumlabel': 'before'}}
        after = copy.deepcopy(before)
        after.records[('enum', '60')]['catalog']['enumlabel'] = 'after'
        self.blocked(before, after, compile_plan(NATIVE.encode(), NATIVE.encode()), 'unexpected_baseline_catalog_delta')

    def test_rls_exact_planned_delta(self):
        before, after = base(), with_table(base())
        sql = TABLE + 'ALTER TABLE private.created ENABLE ROW LEVEL SECURITY;'
        plan = compile_plan(sql.encode(), NATIVE.encode())
        self.blocked(before, after, plan, 'rls_expected_flag_mismatch')
        after.records[('relation', '20')]['catalog']['relrowsecurity'] = True
        self.assertEqual(_verify_snapshots(before, after, plan)['state'], 'verified')
        after.records[('relation', '20')]['catalog']['relforcerowsecurity'] = True
        self.blocked(before, after, plan, 'rls_expected_flag_mismatch')

    def test_unchanged_dependencies_are_verified(self):
        before = base()
        before.records[('depend', 'edge')] = {'catalog': {'refobjid': 12}, 'object_kind': 'proc', 'object_oid': 10}
        after = copy.deepcopy(before)
        del after.records[('depend', 'edge')]
        self.blocked(before, after, compile_plan(NATIVE.encode(), NATIVE.encode()), 'baseline_catalog_record_disappeared')

    def test_reserved_physical_attribute_version_only_is_removed(self):
        logical = _logical_column_catalog({'attoptions': ['pg_attver=123', 'n_distinct=4']})
        self.assertEqual(logical['attoptions'], ['n_distinct=4'])
        self.assertEqual(_logical_column_catalog({'attoptions': ['pg_attver=456']})['attoptions'], None)
        with self.assertRaises(CatalogBlocked):
            _logical_column_catalog({'attoptions': ['pg_attver=unexpected']})

    def test_dependency_duplicates_preserve_multigraph_multiplicity(self):
        payload = {'catalog': {'refobjid': 12}, 'object_kind': 'proc', 'object_oid': 10}
        responses = [[(OWNER, '', True, 123, 'tx-start')], [],
                     [('depend', 'edge', payload), ('depend', 'edge', payload)],
                     [], [], [], [('postgres', OWNER)]]
        class Cursor:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def execute(self, *args): pass
            def fetchall(self): return responses.pop(0)
        class DB:
            info = SimpleNamespace(transaction_status=SimpleNamespace(name='INTRANS'))
            def cursor(self): return Cursor()
        snapshot = _snapshot(DB())
        self.assertEqual(snapshot.records[('depend', 'edge')]['multiplicity'], 2)
        self.assertEqual(snapshot.transaction_identity, (123, 'tx-start'))

    def test_dependency_multiplicity_change_on_native_overlay_is_rejected(self):
        before = base()
        before.records[('depend', 'edge')] = {'catalog': {'refobjid': 12},
            'object_kind': 'proc', 'object_oid': 10, 'multiplicity': 2}
        after = copy.deepcopy(before)
        after.records[('depend', 'edge')]['multiplicity'] = 1
        self.blocked(before, after, compile_plan(NATIVE.encode(), NATIVE.encode()),
                     'unexpected_baseline_catalog_delta')

    def test_contract_cannot_cross_transactions(self):
        before, after = base(), base()
        before.transaction_identity = (123, 'before')
        after.transaction_identity = (123, 'after')
        self.blocked(before, after, compile_plan(NATIVE.encode(), NATIVE.encode()),
                     'catalog_contract_transaction_changed')

    def test_error_diagnostics_do_not_include_error_message(self):
        class UnsafeError(Exception):
            sqlstate = '42703'
        class Cursor:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def execute(self, *args): raise UnsafeError('secret_password source SQL body')
        class DB:
            def cursor(self): return Cursor()
        with self.assertRaises(CatalogBlocked) as caught:
            _fetch(DB(), 'SELECT 1')
        output = json.dumps(caught.exception.metadata())
        self.assertIn('42703', output)
        self.assertNotIn('secret_password', output)
        self.assertNotIn('SELECT 1', output)

    def test_contract_metadata_excludes_raw_catalog(self):
        output = json.dumps(CatalogContract(base(), 'plan-hash').metadata())
        self.assertNotIn('copy_keep', output)
        self.assertNotIn('CREATE FUNCTION', output)

    def test_unknown_delta_kind_is_fail_closed(self):
        from copy_restore_plan import Operation
        before, after = base(), base()
        plan = compile_plan(NATIVE.encode(), NATIVE.encode())
        plan.pre_data.append(Operation('unsupported', 'function:x', 'SELECT 1'))
        self.blocked(before, after, plan, 'unsupported_catalog_delta_kind')


if __name__ == '__main__':
    unittest.main()
