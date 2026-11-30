import subprocess,sys,unittest,json,base64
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
    def test_anon_rebinding_refuses_privileged_or_foreign_keys(self):
        def key(role,ref):
            p=base64.urlsafe_b64encode(json.dumps({'role':role,'ref':ref}).encode()).decode().rstrip('=')
            return 'eyJ0eXAiOiJKV1QifQ.'+p+'.test'
        copy.validate_anon(key('anon',copy.TARGET))
        for role,ref in [('service_role',copy.TARGET),('authenticated',copy.TARGET),('anon',copy.SOURCE)]:
            with self.assertRaisesRegex(RuntimeError,'scope_rejected'):copy.validate_anon(key(role,ref))
        sql=copy.mutation_sql(False,key('anon',copy.TARGET))
        self.assertIn('copy_asset_nonanon_binding_rejected',sql)
        self.assertIn('regexp_replace',sql)

    def test_sql_anon_validation_is_null_safe_and_postchecked(self):
        sql=copy.mutation_sql()
        self.assertIn("p->>'role' IS DISTINCT FROM 'anon'",sql)
        self.assertIn('copy_asset_anon_postcondition',sql)
        self.assertIn('copy_asset_anon_count_postcondition',sql)
        self.assertIn('(/sign/|[?&](token|access_token|signature|sig|authorization|key)=)',sql)
        self.assertNotIn("p->>'role'<>'anon'",sql)

    def test_source_ref_rejected(self):
        r=subprocess.run(['python3',copy.__file__,'--project-ref',copy.SOURCE],capture_output=True)
        self.assertEqual(r.returncode,2)

if __name__=='__main__':unittest.main()
