import unittest
from copy_archive_schema_review import statements

class SchemaMetadataTests(unittest.TestCase):
    def test_unicode_preceding_function_does_not_shift_definition(self):
        content="COMMENT ON SCHEMA public IS 'Кириллица'; CREATE FUNCTION public.example() RETURNS text LANGUAGE sql AS $$ SELECT 'https://example.invalid' $$;".encode()
        entries=list(statements(content))
        self.assertEqual([x[0] for x in entries],['CommentStmt','CreateFunctionStmt'])
        self.assertIn('example.invalid',entries[1][1])
        self.assertNotIn('Кириллица',entries[1][1])

    def test_native_psql_control_lines_not_executed_or_parsed_as_SQL(self):
        entries=list(statements(b'\\restrict dummy\nCREATE TABLE public.t(id integer);\n\\unrestrict dummy\n'))
        self.assertEqual(len(entries),1)
        self.assertEqual(entries[0][0],'CreateStmt')

if __name__=='__main__':unittest.main()
