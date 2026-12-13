"""Synthetic offline safety tests; no database or archive credentials required."""
import json
import unittest
from copy_restore_plan import PlanBlocked, compile_plan, table_compatibility_diagnostics, _catalog


class CompilerTests(unittest.TestCase):
    def plan(self, source, native=''):
        return compile_plan(source.encode(), native.encode())

    def blocked(self, source, native='', code=None):
        with self.assertRaises(PlanBlocked) as caught:
            self.plan(source, native)
        if code:
            self.assertIn(code, json.dumps(caught.exception.metadata()))
        return caught.exception

    def test_new_private_table_and_native_extra(self):
        p = self.plan('CREATE TABLE private.new_table (id bigint NOT NULL);',
                      'CREATE TABLE public.copy_keep (id int);')
        self.assertEqual(len(p.pre_data), 1)
        self.assertIn('private.new_table', p.pre_data[0].sql)
        self.assertTrue(any(x['reason'] == 'native_only' for x in p.preserved))
        self.assertNotIn('CREATE TABLE', json.dumps(p.metadata()))
        self.assertNotIn('CREATE TABLE', repr(p.pre_data[0]))

    def test_dump_transport_comments_and_restrict_do_not_change_binding(self):
        sql = 'CREATE TABLE public.t (a int);'
        first = '-- Dumped by client one\n\\restrict token_one\n' + sql + '\n\\unrestrict token_one\n'
        second = '-- Dumped at another time\n\\restrict token_two\n' + sql + '\n\\unrestrict token_two\n'
        a, b = self.plan(first, first), self.plan(second, second)
        self.assertEqual(a.input_fingerprints, b.input_fingerprints)
        self.assertEqual(a.metadata()['plan_sha256'], b.metadata()['plan_sha256'])
        changed = self.plan(sql + "COMMENT ON TABLE public.t IS 'catalog comment';", sql)
        self.assertNotEqual(a.input_fingerprints['source_catalog_sha256'],
                            changed.input_fingerprints['source_catalog_sha256'])

    def test_column_ordinals_are_ignored(self):
        p = self.plan('CREATE TABLE public.t (a int, b text NOT NULL);',
                      'CREATE TABLE public.t (b text NOT NULL, a int);')
        self.assertEqual(p.pre_data, [])

    def test_inline_check_preserved_and_drift_blocked(self):
        a = 'CREATE TABLE public.t (a int, b int, CONSTRAINT positive CHECK (a > 0));'
        self.assertEqual(self.plan(a, a).pre_data, [])
        self.assertEqual(self.plan(a, a.replace('a int, b int', 'b int, a int')).pre_data, [])
        self.blocked(a.replace('a > 0', 'a > 1'), a, 'existing_columns_drift')

    def test_native_default_absent_in_source_is_drift(self):
        table = 'CREATE TABLE public.t (a int);'
        self.blocked(table, table + 'ALTER TABLE public.t ALTER COLUMN a SET DEFAULT 1;',
                     'native_only_column_semantics_drift')

    def test_default_and_nullability_clause_order_is_not_drift(self):
        source = 'CREATE TABLE public.t (id uuid DEFAULT gen_random_uuid() NOT NULL);'
        native = 'CREATE TABLE public.t (id uuid NOT NULL DEFAULT gen_random_uuid());'
        p = self.plan(source, native)
        self.assertEqual(p.pre_data + p.post_data, [])
        self.blocked(source.replace('gen_random_uuid()', "'00000000-0000-0000-0000-000000000000'::uuid"),
                     native, 'existing_columns_drift')
        self.blocked(source.replace(' NOT NULL', ''), native, 'existing_columns_drift')
        self.blocked('CREATE TABLE public.t (id int DEFAULT 1 DEFAULT 2);',
                     code='duplicate_column_property')
        self.blocked('CREATE TABLE public.t (id int NULL NOT NULL);',
                     code='conflicting_column_nullability')

    def test_generation_clause_order_preserves_expression(self):
        source = 'CREATE TABLE public.t (id int GENERATED ALWAYS AS (1 + 2) STORED NOT NULL);'
        native = 'CREATE TABLE public.t (id int NOT NULL GENERATED ALWAYS AS (1 + 2) STORED);'
        self.assertEqual(self.plan(source, native).pre_data, [])
        self.blocked(source.replace('1 + 2', '2 + 1'), native, 'existing_columns_drift')

    def test_array_check_parser_positions_are_not_semantic(self):
        source = "CREATE TABLE public.t (a text, CONSTRAINT allowed CHECK (a = ANY (ARRAY['one'::text, 'two'::text])));"
        # A leading SQL comment moves A_ArrayExpr.list_start/list_end offsets.
        native = '-- Different pg_dump header size\n' + source
        self.assertEqual(self.plan(source, native).pre_data, [])
        self.blocked(source.replace("'two'", "'three'"), native, 'existing_columns_drift')
        self.blocked(source.replace("'one'::text, 'two'::text", "'two'::text, 'one'::text"),
                     native, 'existing_columns_drift')

    def test_check_diagnostic_reports_paths_without_values(self):
        sql = 'CREATE TABLE public.t (a int, CONSTRAINT private_name CHECK (a > 123456));'
        source, _ = _catalog(sql.encode(), 'source')
        native, _ = _catalog(sql.replace('123456', '654321').encode(), 'native')
        report = table_compatibility_diagnostics(source['table:public.t'].compatibility,
                                                 native['table:public.t'].compatibility)
        self.assertEqual(report['column_diffs'], [])
        self.assertEqual(report['source_check_count'], 1)
        self.assertTrue(report['check_diffs'][0]['paths'])
        rendered = json.dumps(report)
        for value in ['private_name', '123456', '654321', 'CHECK']:
            self.assertNotIn(value, rendered)

    def test_column_drift(self):
        for col in ['a bigint', 'a int NOT NULL', 'a int DEFAULT 3',
                    'a int GENERATED ALWAYS AS (3) STORED']:
            with self.subTest(col=col):
                self.blocked(f'CREATE TABLE public.t ({col});',
                             'CREATE TABLE public.t (a int);', 'existing_columns_drift')

    def test_enum_drift(self):
        self.blocked("CREATE TYPE public.e AS ENUM ('a', 'b');",
                     "CREATE TYPE public.e AS ENUM ('b', 'a');", 'existing_object_drift')

    def test_unsafe_statements_and_sanitized_errors(self):
        for sql in ['DROP TABLE public.x CASCADE;', 'COMMIT;',
                    'SELECT secret_password FROM public.x;',
                    'SET ROLE postgres;', 'COPY public.x FROM STDIN;',
                    'ALTER TABLE public.x DROP COLUMN y;',
                    'ALTER SEQUENCE public.x RESTART WITH 10;',
                    'CREATE UNLOGGED TABLE public.x (a int);',
                    '\\! echo secret_password', 'this secret_password is broken']:
            with self.subTest(sql=sql):
                exc = self.blocked(sql)
                self.assertNotIn('secret_password', json.dumps(exc.metadata()))
                self.assertNotIn(sql, str(exc))

    def test_protected_identity_not_body_match(self):
        native = 'CREATE FUNCTION public.trigger_card_verification() RETURNS int LANGUAGE sql AS $$select 1$$;'
        source = native.replace('select 1', 'select 99')
        p = self.plan(source, native)
        self.assertEqual(p.pre_data, [])
        other = 'CREATE FUNCTION public.other() RETURNS int LANGUAGE sql AS $$select \'trigger_card_verification\'::int$$;'
        p = self.plan(other)
        self.assertEqual(len(p.pre_data), 1)
        self.blocked(source, '', 'protected_native_function_missing')

    def test_deep_sql_standard_function_body_roundtrip(self):
        expression = '+'.join(['1'] * 180)
        sql = f'CREATE FUNCTION public.deep() RETURNS int LANGUAGE sql RETURN {expression};'
        self.assertEqual(self.plan(sql, sql).pre_data, [])
        self.assertEqual(len(self.plan(sql).pre_data), 1)

    def test_function_replacement_compatibility(self):
        native = 'CREATE FUNCTION public.f(a int) RETURNS int LANGUAGE sql AS $$select a$$;'
        p = self.plan(native.replace('select a', 'select a+1'), native)
        self.assertEqual(p.pre_data[0].kind, 'replace_function')
        self.assertIn('CREATE OR REPLACE', p.pre_data[0].sql)
        self.blocked(native.replace('RETURNS int', 'RETURNS text'), native, 'existing_object_drift')

    def test_new_fk_not_valid_then_validate(self):
        sql = 'ALTER TABLE ONLY public.a ADD CONSTRAINT fk FOREIGN KEY (x) REFERENCES public.b(id);'
        p = self.plan(sql)
        self.assertIn('NOT VALID', p.pre_data[0].sql)
        self.assertIn('VALIDATE CONSTRAINT fk', p.post_data[0].sql)
        self.assertEqual(self.plan(sql, sql).pre_data, [])
        self.blocked(sql.replace('(x)', '(y)'), sql, 'existing_object_drift')

    def test_replica_identity_metadata(self):
        sql = 'ALTER TABLE ONLY public.a REPLICA IDENTITY FULL;'
        self.assertEqual(self.plan(sql, sql).pre_data, [])
        self.assertEqual(self.plan(sql).pre_data[0].kind, 'add_replica_identity')
        self.blocked(sql, sql.replace('FULL', 'DEFAULT'), 'existing_object_drift')

    def test_named_trigger_state_only(self):
        sql = 'ALTER TABLE ONLY public.a DISABLE TRIGGER named_trigger;'
        self.assertEqual(self.plan(sql, sql).pre_data, [])
        self.assertEqual(self.plan(sql).post_data[0].kind, 'add_trigger_state')
        self.blocked('ALTER TABLE public.a DISABLE TRIGGER ALL;', code='alter_table_unsupported')
        self.blocked(sql, sql.replace('DISABLE', 'ENABLE'), 'existing_object_drift')

    def test_existing_default_drift(self):
        sql = 'ALTER TABLE public.a ALTER COLUMN x SET DEFAULT 1;'
        self.blocked(sql.replace('DEFAULT 1', 'DEFAULT 2'), sql, 'existing_object_drift')

    def test_grants_filter_exact_platform_recipients(self):
        p = self.plan('GRANT SELECT ON TABLE public.a TO anon, sandbox_exec, sandbox_exec_hdjgkjceownmmnrqqtuz;')
        self.assertEqual(len(p.post_data), 1)
        self.assertNotIn('sandbox', p.post_data[0].sql)
        self.assertEqual(len(p.excluded), 2)
        self.blocked('GRANT SELECT ON TABLE public.a TO sandbox_exec_other;', code='grant_unknown_recipient')

    def test_column_grant_is_preserved_or_explicitly_planned(self):
        sql = 'GRANT SELECT (column_a) ON TABLE public.a TO authenticated;'
        self.assertEqual(self.plan(sql, sql).post_data, [])
        self.assertEqual(self.plan(sql).post_data[0].kind, 'add_acl')
        self.assertIn('SELECT (column_a)', self.plan(sql).post_data[0].sql)

    def test_default_acl_requires_native_equal_subset(self):
        sql = 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO anon;'
        self.assertEqual(self.plan(sql, sql).pre_data, [])
        self.blocked(sql, '', 'native_default_acl_subset_mismatch')

    def test_dump_metadata_exclusions(self):
        p = self.plan("SET check_function_bodies = false; SELECT pg_catalog.set_config('search_path', '', false); COMMENT ON TABLE public.t IS 'sensitive text'; ALTER PUBLICATION supabase_realtime ADD TABLE public.t;")
        self.assertEqual(p.pre_data + p.post_data, [])
        self.assertNotIn('sensitive text', json.dumps(p.metadata()))


if __name__ == '__main__':
    unittest.main()
