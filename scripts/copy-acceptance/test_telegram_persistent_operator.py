"""Offline safety contracts: no real provider requests or credentials."""
import importlib.util,tempfile,unittest,json
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('persistent',Path(__file__).with_name('telegram_persistent_operator.py'));w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
class Contracts(unittest.TestCase):
 def test_no_hidden_timer_or_auto_reply_provider_methods(self):
  source=Path(w.__file__).read_text();self.assertNotIn("tg('deleteWebhook'",source);self.assertEqual(source.count("tg('setWebhook'"),1);self.assertEqual(source.count("tg('sendMessage'"),1)
 def test_dispatch_intent_is_one_shot(self):
  with tempfile.TemporaryDirectory() as t:
   r=Path(t);w.intent(r,'send',{'decision':'q382fae'})
   with self.assertRaises(FileExistsError):w.intent(r,'send',{})
   self.assertEqual((r/'send.json').stat().st_mode&0o777,0o600)
 def test_schema_rehearsal_is_rollback_only_and_checks_independent_absence(self):
  calls=[]
  def query(q):
   calls.append(q);return [{'absent':True}] if 'to_regclass' in q else []
  overlay=(Path(w.ROOT)/'scripts/copy_telegram_persistent.sql').read_text()
  with patch.object(w,'sql',query):w.schema_contract(overlay)
  self.assertNotIn('COMMIT;',calls[0]);self.assertIn('ROLLBACK;',calls[0]);self.assertIn('to_regclass',calls[1])
 def test_complete_subscription_includes_types_excluded_from_empty_default(self):
  self.assertTrue({'message','message_reaction','message_reaction_count','chat_member','widget_query','managed_bot'}.issubset(w.UPDATES));self.assertEqual(len(w.UPDATES),len(set(w.UPDATES)))
if __name__=='__main__':unittest.main()
