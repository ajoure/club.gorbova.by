import sys,unittest,tempfile,shutil,hashlib
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]))
from copy_app_urls import bind_copy_app_urls,APP_URL
ROOT=Path(__file__).parents[2]
FILES=['_shared/public-app-host.ts','bepaid-create-token/index.ts','live-event-notifications-cron/index.ts','telegram-admin-chat/index.ts','telegram-ai-support/index.ts','telegram-kick-violators/index.ts','telegram-mass-broadcast/index.ts','telegram-webhook/index.ts']
class CopyPublicURLs(unittest.TestCase):
 def fixture(self,root):
  for relative in FILES:
   target=root/'supabase/functions'/relative;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(ROOT/'supabase/functions'/relative,target)
 def test_real_source_is_unchanged_while_export_has_own_public_fallbacks(self):
  before={p:hashlib.sha256((ROOT/'supabase/functions'/p).read_bytes()).hexdigest() for p in FILES}
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);self.fixture(root);report=bind_copy_app_urls(root)
   self.assertEqual((report['files_changed'],report['substitutions']),(8,9))
   for relative in FILES:
    body=(root/'supabase/functions'/relative).read_text();self.assertIn(APP_URL,body);self.assertNotIn('https://gorbova.lovable.app',body);self.assertNotIn("'https://lovable.app'",body)
   public=(root/'supabase/functions/_shared/public-app-host.ts').read_text()
   self.assertIn("'lovable.app'",public) # forbidden-host guard retained
   self.assertIn('connection_success_url',public) # no payment configuration rewrite
  self.assertEqual(before,{p:hashlib.sha256((ROOT/'supabase/functions'/p).read_bytes()).hexdigest() for p in FILES})
 def test_unreviewed_drift_stops_before_any_export_write(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);self.fixture(root);target=root/'supabase/functions/telegram-webhook/index.ts';target.write_text(target.read_text().replace('gorbova.lovable.app','changed.example.invalid'))
   before={p:(root/'supabase/functions'/p).read_bytes() for p in FILES}
   with self.assertRaisesRegex(RuntimeError,'binding drift'):bind_copy_app_urls(root)
   self.assertEqual(before,{p:(root/'supabase/functions'/p).read_bytes() for p in FILES})
