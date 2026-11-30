import importlib.util,unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('copy_qa',Path(__file__).parents[1]/'copy-acceptance/run_http_qa.py');qa=importlib.util.module_from_spec(spec);spec.loader.exec_module(qa)
class OwnedSyntheticCleanup(unittest.TestCase):
 def test_cleanup_requires_exact_run_and_reserved_synthetic_address(self):
  user={'email':'copy@example.invalid','app_metadata':{'copy_qa_run':'this-run'}}
  self.assertTrue(qa.owned(user,'this-run','copy@example.invalid'))
  for nonce,email in [('other-run','copy@example.invalid'),('this-run','real@example.com'),('this-run','other@example.invalid')]:
   self.assertFalse(qa.owned(user,nonce,email))
 def test_sql_literals_do_not_allow_metadata_injection(self):
  self.assertEqual(qa.literal("a'b"),"'a''b'")

class UncertainNativeActions(unittest.TestCase):
 def test_unchanged_counts_do_not_resolve_a_dispatching_action(self):
  self.assertTrue(qa.unresolved([{'create_dispatching':True}]))
  self.assertTrue(qa.unresolved([{'delete_dispatching':True}]))
  self.assertFalse(qa.unresolved([{'delete_verified':True}]))

class ReferralCleanupGuard(unittest.TestCase):
 def test_real_or_other_run_address_is_rejected(self):
  from cleanup_qa_referrals import cleanup_sql
  nonce='a'*32
  for email in ['real@example.com','copy-http-qa-'+('b'*32)+'-1@example.invalid']:
   with self.assertRaises(ValueError):cleanup_sql('00000000-0000-4000-8000-000000000001',email,nonce,1)
 def test_reserved_identity_is_scoped_and_keeps_business_guards(self):
  from cleanup_qa_referrals import cleanup_sql
  nonce='a'*32
  sql=cleanup_sql('00000000-0000-4000-8000-000000000001','copy-http-qa-'+nonce+'-1@example.invalid',nonce,1)
  self.assertIn('qa_cleanup_business_dependency',sql)
  self.assertIn('qa_cleanup_link_dependency',sql)
  self.assertNotIn('DISABLE',sql)

class SanitizedFailure(unittest.TestCase):
 def test_failure_message_never_enters_journal_summary(self):
  result=qa.failure_summary(RuntimeError('synthetic-sensitive-marker'),'storage_upload_1')
  self.assertEqual(result['test_error_type'],'RuntimeError')
  self.assertEqual(result['test_error_stage'],'storage_upload_1')
  self.assertNotIn('synthetic-sensitive-marker',str(result))
