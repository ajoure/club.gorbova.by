import subprocess,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]))
import copy_auth_session_fence as copy
from deploy_copy_functions import SOURCE

class InheritedSessionFence(unittest.TestCase):
    def test_plan_is_readonly(self):
        self.assertNotIn('UPDATE ',copy.plan_sql());self.assertNotIn('DELETE ',copy.plan_sql())
    def test_only_expiry_flags_are_mutated(self):
        sql=copy.mutation_sql()
        self.assertTrue(sql.endswith('ROLLBACK;\n'))
        self.assertIn('UPDATE auth.sessions s SET not_after=',sql)
        self.assertIn('UPDATE auth.refresh_tokens r SET revoked=true',sql)
        self.assertNotIn('DELETE ',sql);self.assertNotIn('UPDATE auth.users',sql)
        self.assertNotIn('UPDATE public.user_roles',sql);self.assertNotIn('SELECT token',sql)
    def test_bound_to_snapshot_without_new_copy_sessions(self):
        sql=copy.mutation_sql(True)
        self.assertIn(copy.FENCE_MD5,sql);self.assertIn(copy.COPY_CREATED_AT,sql)
        self.assertIn('LIMIT 100 FOR UPDATE',sql);self.assertIn('active_refresh<>1521',sql)
        self.assertIn('users_before IS DISTINCT FROM',sql);self.assertIn('roles_before IS DISTINCT FROM',sql)
        self.assertTrue(sql.endswith('COMMIT;\n'))
    def test_source_ref_refused(self):
        r=subprocess.run(['python3',copy.__file__,'--project-ref',SOURCE],capture_output=True)
        self.assertEqual(r.returncode,2)

if __name__=='__main__':unittest.main()
