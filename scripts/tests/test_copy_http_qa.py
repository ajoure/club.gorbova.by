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
