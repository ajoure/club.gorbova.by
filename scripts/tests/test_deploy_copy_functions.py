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

    def test_source_target_is_rejected_before_network(self):
        proc = subprocess.run(['python3', str(Path(deploy.__file__)), '--project-ref', deploy.SOURCE], capture_output=True)
        self.assertEqual(proc.returncode, 2)
        self.assertIn(b'invalid choice', proc.stderr)


if __name__ == '__main__':
    unittest.main()
