import hashlib
import io
import json
import unittest
from copy_archive_inventory import inventory, InventoryError


def archive(extra=b'', users=b'u1\tPRIVATE_PASSWORD\n'):
    return io.BytesIO(b'COPY auth.users (id, encrypted_password) FROM stdin;\n'+users+b'\\.\nCOPY auth.identities (id) FROM stdin;\n\\.\n'+extra)


class InventoryTests(unittest.TestCase):
    def test_hash_exact_copy_bytes_and_never_report_values(self):
        data=b'one\tline\\nnext\n'
        result=inventory(archive(b'COPY public.example (id, text) FROM stdin;\n'+data+b'\\.\n'))
        self.assertEqual(result['tables']['public.example']['row_multiset_sha256_sum'],hashlib.sha256(data).hexdigest())
        self.assertEqual(result['total_rows'],2)
        self.assertNotIn('PRIVATE_PASSWORD',json.dumps(result))
        self.assertNotIn('line',json.dumps(result))

    def test_multiset_fingerprint_ignores_order_but_retains_duplicates(self):
        def read(rows):return inventory(archive(b'COPY public.t (id) FROM stdin;\n'+rows+b'\\.\n'))['tables']['public.t']
        self.assertEqual(read(b'a\nb\n')['row_multiset_sha256_sum'],read(b'b\na\n')['row_multiset_sha256_sum'])
        self.assertNotEqual(read(b'a\nb\n')['row_multiset_sha256_sum'],read(b'a\na\n')['row_multiset_sha256_sum'])

    def test_duplicate_section_rejected(self):
        with self.assertRaises(InventoryError):inventory(archive(b'COPY auth.users (id, encrypted_password) FROM stdin;\n\\.\n'))

    def test_missing_auth_rejected(self):
        with self.assertRaises(InventoryError):inventory(io.BytesIO(b'COPY public.t (id) FROM stdin;\n\\.\n'))

    def test_incomplete_section_and_row_rejected(self):
        for suffix in [b'COPY public.t (id) FROM stdin;\n',b'COPY public.t (id) FROM stdin;\npartial']:
            with self.subTest(suffix=suffix),self.assertRaises(InventoryError):inventory(archive(suffix))

    def test_unsupported_header_and_duplicate_column_rejected(self):
        for suffix in [b'COPY "public".t (id) FROM stdin;\n',b'COPY public.t (id, id) FROM stdin;\n']:
            with self.subTest(suffix=suffix),self.assertRaises(InventoryError):inventory(archive(suffix))

    def test_auth_alignment_rejected(self):
        with self.assertRaises(InventoryError):inventory(archive(users=b'onefield\n'))


if __name__=='__main__':unittest.main()
