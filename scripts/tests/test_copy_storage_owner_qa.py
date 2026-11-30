import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]/'copy-acceptance'))
from storage_owner_acceptance import fixture_key,payload,storage
from deploy_copy_functions import TARGET
class StorageFixtureNamespace(unittest.TestCase):
 def test_only_reserved_exact_keys_can_be_constructed(self):
  uid='ffffffff-0000-4000-8000-000000000004';nonce='a'*32
  self.assertEqual(fixture_key(uid,nonce,1),uid+'/copy-qa-'+nonce+'-1.txt')
  for bad in ['../real','actual-customer','1/other']:
   with self.assertRaises(ValueError):fixture_key(uid,nonce,bad)
  with self.assertRaises(ValueError):fixture_key('not-a-profile',nonce,1)
  with self.assertRaises(ValueError):fixture_key(uid,'another run',1)
 def test_fixture_payload_is_deterministic_and_distinct_from_other_run(self):
  self.assertEqual(payload('a'*32,1),payload('a'*32,1))
  self.assertNotEqual(payload('a'*32,1),payload('b'*32,1))

class StorageTargetGuard(unittest.TestCase):
 def test_wrong_origin_or_neighbor_bucket_never_reaches_network(self):
  for origin,path in [('https://wrong.example','/object/charter-documents'),('https://'+TARGET+'.supabase.co','/object/charter-documents-other/x')]:
   with self.assertRaisesRegex(RuntimeError,'target_guard'):storage(origin,'synthetic','synthetic',path)
