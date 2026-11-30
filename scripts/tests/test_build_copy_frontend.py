import tempfile,subprocess,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parents[1]))
import build_copy_frontend as copy

class CopyFrontendBinding(unittest.TestCase):
    def test_strict_copy_bindings_only_in_scratch(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            for name in ['src/components/layout/DomainRouter.tsx','src/pages/SitePageBySlug.tsx']:
                p=root/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text('hostname === "gorbova.by" ||')
            p=root/'src/utils/buildPublicPaymentUrl.ts';p.parent.mkdir(parents=True);p.write_text('export const CANONICAL_PUBLIC_HOST = "https://gorbova.by";')
            copy.bind_frontend(root)
            self.assertIn(copy.COPY_HOST,(root/'src/components/layout/DomainRouter.tsx').read_text())
            self.assertEqual(p.read_text(),f'export const CANONICAL_PUBLIC_HOST = "{copy.COPY_ORIGIN}";')
            with self.assertRaisesRegex(RuntimeError,'binding_drift'):copy.bind_frontend(root)
    def test_source_target_is_rejected(self):
        r=subprocess.run(['python3',copy.__file__,'--project-ref',copy.SOURCE],capture_output=True)
        self.assertEqual(r.returncode,2)

if __name__=='__main__':unittest.main()

class ClosedCopyBuild(unittest.TestCase):
    def test_closed_build_has_no_application_or_credentials(self):
        with tempfile.TemporaryDirectory() as d:
            out=Path(d)/'dist'
            result=copy.closed_frontend(out,'synthetic-sha')
            html=(out/'index.html').read_text()
            self.assertFalse(result['application_included'])
            self.assertFalse(result['api_keys_included'])
            self.assertNotIn('<script',html)
            self.assertNotIn('supabase',html)
            self.assertIn('Копия закрыта',html)
            self.assertEqual(html,(out/'404.html').read_text())
