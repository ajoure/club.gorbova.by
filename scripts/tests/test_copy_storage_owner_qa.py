import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]/'copy-acceptance'))
from storage_owner_acceptance import fixture_key,payload,storage,request_timeout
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

class CleanupFailClosed(unittest.TestCase):
 def fixture(self):
  import storage_owner_acceptance as m
  uid='ffffffff-0000-4000-8000-000000000004';nonce='a'*32
  state={'nonce':nonce,'created_at':1,'users':[{'id':uid}],'storage_files':[{'profile_id':uid,'key':m.fixture_key(uid,nonce,1),'uploader_id':uid,'label':'1'}]}
  return m,uid,state
 def test_changed_owner_never_reaches_object_delete(self):
  from unittest.mock import patch
  m,uid,state=self.fixture()
  with patch.object(m,'metadata',return_value=[{'owner_id':'other','owned_run':True,'fresh':True}]),patch.object(m,'storage') as http:
   with self.assertRaisesRegex(RuntimeError,'owner_guard'):m.cleanup_storage('https://copy.invalid','synthetic',None,state,lambda:None)
   http.assert_not_called()
 def test_changed_payload_prevents_delete(self):
  from unittest.mock import patch
  m,uid,state=self.fixture()
  with patch.object(m,'metadata',return_value=[{'owner_id':uid,'owned_run':True,'fresh':True}]),patch.object(m,'storage',return_value=(200,b'unexpected content')) as http:
   with self.assertRaisesRegex(RuntimeError,'payload_guard'):m.cleanup_storage('https://copy.invalid','synthetic',None,state,lambda:None)
   self.assertEqual(http.call_count,1)
 def test_pending_upload_absence_is_unresolved(self):
  from unittest.mock import patch
  m,uid,state=self.fixture();state['storage_files'][0]['upload_dispatching']=True
  with patch.object(m,'metadata',return_value=[]),patch.object(m,'storage') as http:
   with self.assertRaisesRegex(RuntimeError,'uncertain'):m.cleanup_storage('https://copy.invalid','synthetic',None,state,lambda:None)
   http.assert_not_called()

class StorageDeadlines(unittest.TestCase):
 def test_only_bounded_binary_upload_gets_longer_transport_deadline(self):
  self.assertEqual(request_timeout('POST',b'fixture'),45)
  self.assertEqual(request_timeout('GET',None),15)
  self.assertEqual(request_timeout('DELETE',{'prefixes':[]}),15)
