import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]))
from isolate_copy_preview import auth_plan,AUTH_PATCH
class PreviewIsolation(unittest.TestCase):
 def test_only_expected_native_changes_no_keys(self):
  config={'disable_signup':False,'external_email_enabled':True,'external_google_enabled':False,'hook_custom_access_token_enabled':False}
  self.assertEqual(auth_plan(config)['external_email_enabled'],True)
  self.assertEqual(set(AUTH_PATCH),{'disable_signup','external_email_enabled','hook_custom_access_token_enabled','hook_custom_access_token_uri'})
 def test_existing_provider_or_hook_is_not_overwritten(self):
  for config in [{'external_google_enabled':True},{'hook_custom_access_token_enabled':True},{'hook_custom_access_token_uri':'existing'}]:
   with self.assertRaises(RuntimeError):auth_plan(config)
