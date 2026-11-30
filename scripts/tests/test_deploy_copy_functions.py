import importlib.util
from pathlib import Path
import subprocess
import unittest
import tempfile

SPEC = importlib.util.spec_from_file_location('deploy_copy', Path(__file__).parents[1] / 'deploy_copy_functions.py')
deploy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(deploy)


class CopyDeployGuards(unittest.TestCase):
    def test_indents_comments_and_explicit_false(self):
        self.assertEqual(deploy.explicit_jwt('''
 [functions.private]
 # JWT required
   verify_jwt = true # gateway
 [functions.public]
 verify_jwt = false
 [functions.missing]
 [auth]
 verify_jwt = true
'''), {'private': True, 'public': False})

    def test_repeated_section_last_value_wins(self):
        self.assertEqual(deploy.explicit_jwt('[functions.a]\nverify_jwt=true\n[functions.a]\nverify_jwt=false'), {'a': False})

    def test_copy_binding_preserves_strict_health_pin(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for name, declaration in [('mcp', f'var projectRef = "{deploy.SOURCE}";'),
                                      ('system-health-full-check', f'const expectedProjectRef = "{deploy.SOURCE}";')]:
                p = root / f'supabase/functions/{name}/index.ts'
                p.parent.mkdir(parents=True)
                p.write_text(declaration)
            deploy.bind_copy_source(root)
            text = (root / 'supabase/functions/system-health-full-check/index.ts').read_text()
            self.assertEqual(text, f'const expectedProjectRef = "{deploy.TARGET}";')
            with self.assertRaisesRegex(RuntimeError, 'unexpected frozen'):
                deploy.bind_copy_source(root)

    def test_runtime_copy_binding_is_strict_and_only_in_export(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);p=root/'supabase/functions/_shared/copy-provider-config.ts'
            p.parent.mkdir(parents=True);p.write_text("export const URL='__GORBOVA_COPY_API_URL__';")
            deploy.bind_copy_runtime_modules(root)
            self.assertIn(deploy.TARGET,p.read_text())
            with self.assertRaisesRegex(RuntimeError,'binding drift'):deploy.bind_copy_runtime_modules(root)

    def test_batches_are_complete_homogeneous_and_import_map_isolated(self):
        items=[{'name':str(i),'verify_jwt':bool(i%2)} for i in range(13)]
        items.append({'name':'training-copy-move','verify_jwt':False})
        batches=deploy.deployment_batches(items,4)
        self.assertEqual(sorted(x['name'] for b in batches for x in b), sorted(x['name'] for x in items))
        for batch in batches:
            self.assertLessEqual(len(batch),4)
            self.assertEqual(len({x['verify_jwt'] for x in batch}),1)
            cmd=deploy.deploy_command(batch)
            self.assertIn(deploy.TARGET,cmd)
            self.assertNotIn(deploy.SOURCE,cmd)
            self.assertEqual('--no-verify-jwt' in cmd,not batch[0]['verify_jwt'])
            if batch[0]['name']=='training-copy-move':
                self.assertEqual(len(batch),1)
                self.assertIn('--import-map',cmd)
            else:self.assertNotIn('--import-map',cmd)

    def test_source_target_is_rejected_before_network(self):
        proc = subprocess.run(['python3', str(Path(deploy.__file__)), '--project-ref', deploy.SOURCE], capture_output=True)
        self.assertEqual(proc.returncode, 2)
        self.assertIn(b'invalid choice', proc.stderr)


if __name__ == '__main__':
    unittest.main()
