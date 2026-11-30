import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]))
from copy_qa_native import native_magic_link,cleanup_test_consent_sql
class NativeLinkContract(unittest.TestCase):
 def test_direct_rest_flat_response_keeps_same_native_identity(self):
  body={'id':'synthetic-id','email':'qa@example.invalid','hashed_token':'nonfunctional-test-hash','verification_type':'magiclink'}
  user,hashed=native_magic_link(body);self.assertEqual(user['id'],'synthetic-id');self.assertEqual(hashed,'nonfunctional-test-hash')
 def test_sdk_envelope_is_also_supported_without_loosening_owner_checks(self):
  user,hashed=native_magic_link({'user':{'id':'synthetic-id'},'properties':{'hashed_token':'nonfunctional-test-hash','verification_type':'magiclink'}});self.assertEqual(user['id'],'synthetic-id');self.assertEqual(hashed,'nonfunctional-test-hash')
 def test_missing_hash_or_other_link_type_fails_closed(self):
  for body in [{},{'hashed_token':'x','verification_type':'recovery'},{'properties':[]},{'hashed_token':'','verification_type':'magiclink'}]:
   with self.assertRaises(ValueError):native_magic_link(body)

class ConsentFixtureCleanupBounds(unittest.TestCase):
 def test_real_email_and_mismatched_run_are_rejected(self):
  for email,nonce in [('real@example.com','a'*32),('copy-http-qa-'+('b'*32)+'-1@example.invalid','a'*32)]:
   with self.assertRaises(ValueError):cleanup_test_consent_sql('ffffffff-0000-4000-8000-000000000004',email,nonce)
 def test_sql_injection_and_unowned_namespace_are_rejected(self):
  with self.assertRaises(ValueError):cleanup_test_consent_sql("x' OR true--",'copy-http-qa-'+('a'*32)+'-1@example.invalid','a'*32)
  with self.assertRaises(ValueError):cleanup_test_consent_sql('ffffffff-0000-4000-8000-000000000004','copy-http-qa-x-1@example.invalid',"x' OR true--")
