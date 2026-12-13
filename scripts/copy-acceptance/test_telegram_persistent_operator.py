"""Offline safety contracts: no real provider requests or credentials."""
import importlib.util,tempfile,unittest,json
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('persistent',Path(__file__).with_name('telegram_persistent_operator.py'));w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
class Contracts(unittest.TestCase):
 def test_timeout_keeps_permanent_webhook_and_never_sends_or_restores(self):
  with tempfile.TemporaryDirectory() as t:
   root=Path(t);run=root/'run';run.mkdir();w.save(run/'manifest.json',{'nonce':'a'*32,'sha':'fixture'});w.save(run/'PRIVATE_sergey_chat_confirmation.json',{'chat_id':12345})
   calls=[]
   def provider(method,data=None):calls.append(method);return {'url':w.URL,'pending_update_count':0}
   with patch.object(w.time,'monotonic',side_effect=[0,3601]),patch.object(w,'sql',return_value=[]),patch.object(w,'tg',provider),patch.object(w,'PROFILE_STATE',root/'STATE.md'),patch.object(w.subprocess,'Popen'),patch.object(w.subprocess,'run') as command:
    command.return_value.returncode=0;command.return_value.stdout='fixture'
    w.observe(run)
   self.assertEqual(calls,['getWebhookInfo']);receipt=json.loads((root/'COPY_TELEGRAM_PERSISTENT_ACCEPTANCE_20261207.json').read_text());self.assertTrue(receipt['permanent_binding']);self.assertFalse(receipt['auto_restore']);self.assertEqual(receipt['test_outgoing_count'],0)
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
