import subprocess,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]))
import copy_asset_reference_rebase as copy

class AssetRebaseSafety(unittest.TestCase):
    def test_default_plan_never_mutates(self):
        sql=copy.plan_sql().upper()
        self.assertNotIn('UPDATE ',sql);self.assertNotIn('DELETE ',sql)
        self.assertEqual(sum(x[3] for x in copy.FIELDS),259)
    def test_rehearsal_must_rollback_and_preserves_fences(self):
        sql=copy.mutation_sql()
        self.assertTrue(sql.endswith('ROLLBACK;\n'))
        self.assertIn(copy.FENCE_MD5,sql);self.assertIn('LIMIT 100 FOR UPDATE',sql)
        self.assertIn("SET LOCAL session_replication_role='origin'",sql)
        self.assertNotIn('UPDATE auth.',sql);self.assertNotIn('UPDATE storage.',sql)
        self.assertNotIn('DELETE FROM',sql)
    def test_commit_is_explicit(self):
        self.assertTrue(copy.mutation_sql(True).endswith('COMMIT;\n'))
    def test_source_ref_rejected(self):
        r=subprocess.run(['python3',copy.__file__,'--project-ref',copy.SOURCE],capture_output=True)
        self.assertEqual(r.returncode,2)

if __name__=='__main__':unittest.main()
