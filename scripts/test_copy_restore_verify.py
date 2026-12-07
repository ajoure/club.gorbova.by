import hashlib
import unittest
from dataclasses import replace
from unittest.mock import patch
from copy_restore_verify import (ForeignKey, VerificationError, fingerprint_chunks,
    fk_violation_query, copy_fingerprint, verify_archive_tables, LedgerBaseline,
    verify_ledger_baseline, require_bypassrls, configure_copy_text, collect_foreign_keys,
    verify_foreign_keys)


def fk(match='s'):
    column = dict(child_column='a', parent_column='a', child_type=23, parent_type=23,
        child_typmod=-1, parent_typmod=-1, child_collation=0, parent_collation=0,
        type_schema='pg_catalog', type_name='int4', operator_schema='pg_catalog',
        operator_name='=', operator_left=23, operator_right=23, operator_result=16,
        procedure_schema='pg_catalog', procedure_language=12, procedure_binary=None,
        operator_oid=96, procedure_oid=65)
    return ForeignKey(1, 'child', 'table', 'parent', 'table', 'r', 'r', False,
                      False, match, True, True, True, (column, dict(column, child_column='b', parent_column='b')))


class VerificationTests(unittest.TestCase):
    def test_stream_chunk_boundaries_and_newline(self):
        rows = [b'hello\\nworld\t\\N\n', b'other\n', b'other\n']
        expected = sum(int.from_bytes(hashlib.sha256(r).digest(), 'big') for r in rows) % (1 << 256)
        blob = b''.join(rows)
        actual = fingerprint_chunks([blob[:3], memoryview(blob[3:8]), blob[8:]])
        self.assertEqual(actual, {'rows': 3, 'row_multiset_sha256_sum': format(expected, '064x')})
        self.assertEqual(actual, fingerprint_chunks(reversed(rows)))
        self.assertNotEqual(actual, fingerprint_chunks(rows[:-1]))
        self.assertNotEqual(actual, fingerprint_chunks(rows + [rows[-1]]))
        with self.assertRaises(VerificationError):
            fingerprint_chunks([b'no newline'])
        self.assertEqual(fingerprint_chunks([])['rows'], 0)

    def test_composite_simple_skips_any_null(self):
        query = fk_violation_query(fk()).as_string()
        self.assertIn('"ch"."a" IS NOT NULL AND "ch"."b" IS NOT NULL', query)
        self.assertNotIn('IS NULL', query)
        self.assertIn('"p"."a" OPERATOR(pg_catalog.=) "ch"."a"', query)
        self.assertIn('NOT EXISTS', query)

    def test_full_rejects_partial_null(self):
        query = fk_violation_query(fk('f')).as_string()
        self.assertIn('"ch"."a" IS NULL OR "ch"."b" IS NULL', query)
        self.assertIn('"ch"."a" IS NOT NULL OR "ch"."b" IS NOT NULL', query)
        self.assertIn('NOT EXISTS', query)

    def test_reject_unknown_shapes(self):
        for changed in [dict(match='p'), dict(child_partition=True), dict(parent_partition=True),
                        dict(child_kind='p'), dict(parent_kind='f'), dict(columns=())]:
            with self.subTest(changed=changed), self.assertRaises(VerificationError):
                fk_violation_query(replace(fk(), **changed))

    def test_reject_unsupported_equality(self):
        for key, value in [('operator_schema', 'evil'), ('operator_name', '<>'),
                           ('child_collation', 99), ('parent_type', 20),
                           ('child_typmod', 7), ('type_schema', 'custom'),
                           ('operator_left', 20), ('operator_oid', 20000),
                           ('procedure_oid', 20000), ('operator_result', 23),
                           ('procedure_language', 13), ('procedure_binary', 'module')]:
            constraint = fk()
            columns = (dict(constraint.columns[0], **{key: value}),)
            with self.subTest(key=key), self.assertRaises(VerificationError):
                fk_violation_query(replace(constraint, columns=columns))

    def test_identifier_quoting(self):
        malicious = 'a"; SELECT danger(); --'
        constraint = replace(fk(), child_schema=malicious, child_table=malicious,
            columns=(dict(fk().columns[0], child_column=malicious),))
        rendered = fk_violation_query(constraint).as_string()
        self.assertIn('"a""; SELECT danger(); --"', rendered)
        class Stream:
            def __enter__(self): return iter([b'row\n'])
            def __exit__(self, *args): pass
        class Cursor:
            def copy(self, query):
                self.query = query.as_string()
                return Stream()
        cur = Cursor()
        copy_fingerprint(cur, malicious, malicious, [malicious])
        self.assertIn('SELECT "a""; SELECT danger(); --"', cur.query)

    @patch('copy_restore_verify.configure_copy_text')
    @patch('copy_restore_verify.require_bypassrls')
    @patch('copy_restore_verify.copy_fingerprint')
    def test_exact_fingerprint_coverage(self, fingerprint, *_):
        actual = fingerprint_chunks([b'value\n'])
        inventory = {'tables': {'auth.x': dict(actual, columns=['id']), 'public.y': dict(actual, columns=['id'])}}
        fingerprint.return_value = actual
        self.assertEqual(len(verify_archive_tables(None, inventory, ['auth.x', 'public.y'], expected_auth=1, expected_app=1)), 2)
        for allowed in [['auth.x'], ['auth.x', 'public.y', 'public.y']]:
            with self.assertRaises(VerificationError):
                verify_archive_tables(None, inventory, allowed, expected_auth=1, expected_app=1)
        for rows in [[], [b'value\n', b'value\n']]:
            fingerprint.return_value = fingerprint_chunks(rows)
            with self.assertRaises(VerificationError):
                verify_archive_tables(None, inventory, ['auth.x', 'public.y'], expected_auth=1, expected_app=1)

    def test_role_and_scope_fail_closed(self):
        class Cursor:
            description = [('permitted',)]
            def copy(self, query): pass
            def execute(self, query, params=None): pass
            def fetchall(self): return [(False,)]
        with self.assertRaisesRegex(VerificationError, 'bypassrls'):
            require_bypassrls(Cursor())
        class Missing(Cursor):
            description = [('relation',)]
            def fetchall(self): return []
        with self.assertRaisesRegex(VerificationError, 'missing_fk_scope'):
            collect_foreign_keys(Missing(), ['public.missing'])
        with self.assertRaisesRegex(VerificationError, 'invalid_fk_scope'):
            collect_foreign_keys(None, ['public.x', 'public.x'])

    @patch('copy_restore_verify.require_bypassrls')
    def test_all_shapes_compiled_before_query(self, _):
        class MustNotExecute:
            def copy(self, query): pass
            def execute(self, *args): raise AssertionError('must compile entire scope first')
        with self.assertRaisesRegex(VerificationError, 'unsupported_fk_shape'):
            verify_foreign_keys(MustNotExecute(), [fk(), replace(fk(), match='p')])

    @patch('copy_restore_verify.capture_ledger_baseline')
    def test_ledger_append_only(self, capture):
        baseline = LedgerBaseline('s', 't', ('id', 'hash'), ('id',), ('hash',), {(1,): (('h',), b'd')})
        self.assertNotIn('rows=', repr(baseline))
        capture.return_value = replace(baseline, rows={**baseline.rows, (2,): (('new',), b'e')})
        self.assertEqual(verify_ledger_baseline(None, baseline)['additional_rows'], 1)
        for rows in [{}, {(1,): (('h',), b'changed')}, {(2,): (('h',), b'd')}]:
            capture.return_value = replace(baseline, rows=rows)
            with self.assertRaises(VerificationError):
                verify_ledger_baseline(None, baseline)


if __name__ == '__main__':
    unittest.main()
