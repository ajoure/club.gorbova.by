import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from copy_api_keys import select_copy_api_keys
class Keys(unittest.TestCase):
 def setUp(self):
  self.legacy=[dict(name='anon',api_key='legacy-public'),dict(name='service_role',api_key='legacy-service')]
  self.new=[dict(type='publishable',name='default',api_key='sb_publishable_synthetic'),dict(type='secret',name='default',api_key='sb_secret_synthetic')]
 def test_new_and_coexistence(self):
  self.assertEqual(select_copy_api_keys(self.legacy),('legacy-public','legacy-service'))
  self.assertEqual(select_copy_api_keys(self.legacy+self.new,require_new=True),('sb_publishable_synthetic','sb_secret_synthetic'))
 def test_missing_duplicates_wrong_kind_fail_closed(self):
  for keys in [[],self.legacy,self.new[:1],self.new+self.new,[dict(type='publishable',name='default',api_key='sb_publishable_synthetic'),dict(type='secret',name='default',api_key='sb_secret_...masked')],self.legacy+[dict(type='secret',name='default',api_key='sb_publishable_wrong')]]:
   with self.assertRaises(ValueError):select_copy_api_keys(keys,require_new=True)
