"""Offline provider fault tests. No network, Keychain or real webhook changes."""
import importlib.util,json,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('window',Path(__file__).with_name('telegram_window_operator.py'))
w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
class TimerTests(unittest.TestCase):
 def run_restore(self,uncertain=False,already=False,foreign=False):
  tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup);run=Path(tmp.name)
  w.save(run/'window.json',{'deadline':1,'nonce':'a'*32})
  previous={'url':'https://prx.amocrm.com/fixture','allowed_updates':['message','callback_query'],'max_connections':40}
  w.save(run/'PRIVATE_previous_webhook.json',previous)
  calls=[];reads=0
  def telegram(method,data=None):
   nonlocal reads
   calls.append(method)
   if method=='getWebhookInfo':
    reads+=1
    if foreign:return dict(previous,url='https://foreign.invalid/webhook')
    return previous if already or reads>1 else dict(previous,url=w.URL)
   if uncertain:raise TimeoutError()
   self.assertEqual(data,dict(previous,drop_pending_updates=False));return True
  def management(path,method='GET',data=None):
   if path=='/functions':return [{'slug':w.NAME,'verify_jwt':True}]
   if path=='/secrets' and method=='GET':return []
   return None
  with patch.object(w,'tg',telegram),patch.object(w,'mgmt',management),patch.object(w,'sql',side_effect=[[{'payload':{'message':{'text':'private fixture'}}}],[{'n':1}]]):w.restore(run)
  self.assertEqual(json.loads((run/'closure.json').read_text())['state'],'PASS')
  self.assertEqual((run/'PRIVATE_updates.json').stat().st_mode&0o777,0o600)
  self.assertEqual(json.loads((run/'export.json').read_text())['count'],1)
  return calls,json.loads((run/'timer.json').read_text())['state']
 def test_return_preserves_settings_and_exports_private_payload(self):
  calls,state=self.run_restore();self.assertEqual(calls,['getWebhookInfo','setWebhook','getWebhookInfo']);self.assertEqual(state,'PASS')
 def test_uncertain_post_is_read_back_without_repeat(self):
  calls,state=self.run_restore(uncertain=True);self.assertEqual(calls.count('setWebhook'),1);self.assertEqual(state,'PASS')
 def test_already_restored_still_exports_and_closes(self):
  calls,state=self.run_restore(already=True);self.assertNotIn('setWebhook',calls);self.assertEqual(state,'PASS_already_restored')
 def test_foreign_owner_is_not_overwritten(self):
  calls,state=self.run_restore(foreign=True);self.assertNotIn('setWebhook',calls);self.assertEqual(state,'STOP_foreign_webhook')
 def test_receipt_intent_cannot_be_replayed(self):
  with tempfile.TemporaryDirectory() as t:
   w.intent(Path(t),'send',{});
   with self.assertRaises(FileExistsError):w.intent(Path(t),'send',{})
if __name__=='__main__':unittest.main()
