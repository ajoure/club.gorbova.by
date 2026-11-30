import importlib.util
from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest
sys.path.insert(0, str(Path(__file__).parents[1]))
import copy_storage_delta as copy

class StorageDeltaSafety(unittest.TestCase):
    def test_source_project_is_refused_before_network(self):
        result=subprocess.run(['python3',copy.__file__,'--project-ref',copy.SOURCE],capture_output=True)
        self.assertEqual(result.returncode,2)
        self.assertIn(b'invalid choice',result.stderr)
    def test_uncertain_is_never_replayed(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'journal.jsonl';p.write_text(json.dumps({'key':'opaque','status':'uncertain'})+'\n')
            with self.assertRaisesRegex(RuntimeError,'unresolved_dispatch'):
                copy.journal_state(p)
    def test_digest_readback_and_size(self):
        item={'s':10,'e':'"'+'a'*32+'"'}
        self.assertTrue(copy.verified(item,(10,'"'+'a'*32+'"')))
        self.assertFalse(copy.verified(item,(9,'"'+'a'*32+'"')))
        self.assertFalse(copy.verified(item,(10,'"'+'b'*32+'"')))
    def test_manifest_rejects_arbitrary_batch(self):
        with self.assertRaisesRegex(RuntimeError,'manifest_count_drift'):
            copy.validate([{'b':'avatars','n':'../private','s':1}],105)
    def test_journal_does_not_store_names(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'journal.jsonl';copy.record(p,{'b':'avatars','n':'private-personal-name','s':1},'dispatching')
            text=p.read_text();self.assertNotIn('private-personal-name',text);self.assertNotIn('avatars',text)

if __name__=='__main__':unittest.main()
