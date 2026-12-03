import importlib.util,unittest,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'copy-acceptance'))
spec=importlib.util.spec_from_file_location('rotation',Path(__file__).resolve().parents[1]/'copy-acceptance/signing_rotation_probe.py')
rotation=importlib.util.module_from_spec(spec);spec.loader.exec_module(rotation)
class SigningProof(unittest.TestCase):
 def setUp(self):
  self.proof=dict(signing_metadata_revoked=True,legacy_api_disabled=True,old_hs_native_http=401,old_auth_http=401,old_token_not_expired=True,old_legacy_api_http=401,fresh_auth_http=200,fresh_kid='new',fresh_profile_http=200,fresh_profile_rows=1)
 def test_valid_native_rotation(self):self.assertTrue(rotation.rotation_proof_passes(self.proof,'new',True))
 def test_expiry_is_not_revocation_evidence(self):
  self.proof['old_token_not_expired']=False
  self.assertFalse(rotation.rotation_proof_passes(self.proof,'new',True))
 def test_old_credential_or_wrong_fresh_identity_key_or_rows_are_not_acceptance(self):
  for k,v in [('old_auth_http',200),('old_legacy_api_http',200),('fresh_auth_http',401),('fresh_kid','old'),('fresh_profile_rows',0),('fresh_profile_rows',2)]:
   with self.subTest(k=k,v=v):self.assertFalse(rotation.rotation_proof_passes({**self.proof,k:v},'new',True))
  self.assertFalse(rotation.rotation_proof_passes(self.proof,'new',False))

 def test_legacy_api_disable_is_not_hs_signature_revocation(self):
  p={**self.proof,'old_hs_native_http':200}
  self.assertTrue(rotation.rotation_proof_passes(p,'new',True))
  self.assertFalse(rotation.complete_rotation_proof_passes(p,'new',True))
  self.assertTrue(rotation.complete_rotation_proof_passes(self.proof,'new',True))

 def test_native_bad_jwt_403_is_denial_but_other_forbidden_conditions_are_not_signature_proof(self):
  p={**self.proof,'old_auth_http':403,'old_auth_error_code':'bad_jwt'}
  self.assertTrue(rotation.complete_rotation_proof_passes(p,'new',True))
  for code in [None,'user_banned','session_not_found','provider_disabled']:
   self.assertFalse(rotation.rotation_proof_passes({**p,'old_auth_error_code':code},'new',True))
 def test_complete_proof_requires_management_revocation_and_legacy_api_disable(self):
  for field in ['signing_metadata_revoked','legacy_api_disabled']:
   self.assertFalse(rotation.complete_rotation_proof_passes({**self.proof,field:False},'new',True))
