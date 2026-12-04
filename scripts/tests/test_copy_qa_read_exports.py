import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from copy_qa_read_exports import bind_qa_read_handlers, REVIEWED

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).resolve().parent / 'fixtures/copy-qa-read'


class ReviewedReadExports(unittest.TestCase):
    def stage(self, directory):
        root = Path(directory)
        for name in REVIEWED:
            relative = Path('supabase/functions') / name / 'index.ts'
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes((FIXTURES / (name + '.ts.txt')).read_bytes())
        return root

    def test_only_storage_signing_is_removed_and_original_permissions_are_retained(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.stage(directory)
            bind_qa_read_handlers(root)
            role = root / 'supabase/functions/roles-admin/index.ts'
            self.assertEqual(hashlib.sha256(role.read_bytes()).hexdigest(), REVIEWED['roles-admin'])
            original = (FIXTURES / 'external-document-form.ts.txt').read_text()
            changed = (root / 'supabase/functions/external-document-form/index.ts').read_text()
            # Exact unchanged prefix/suffix prove that Native identity, package,
            # own profile/document predicates and all other branches are retained.
            self.assertEqual(original[:original.index('          let signedUrl:')], changed[:changed.index('          // QA metadata projection')])
            self.assertEqual(original[original.index('    if (action === "create_link")'):], changed[changed.index('    if (action === "create_link")'):])
            self.assertNotIn('.createSignedUrl(', changed)
            self.assertIn('copy_qa_metadata_only: true', changed)
            for predicate in ['.eq("owner_profile_id", profile.id)', '.eq("profile_id", profile.id)', 'profile_can_use_document_package', '.limit(50)']:
                self.assertIn(predicate, changed)

    def test_changed_reviewed_handler_is_rejected_before_any_stage_write(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.stage(directory)
            role = root / 'supabase/functions/roles-admin/index.ts'
            role.write_text(role.read_text() + '\n// unreviewed drift\n')
            before = {p: p.read_bytes() for p in root.rglob('*.ts')}
            with self.assertRaisesRegex(RuntimeError, 'review_required'):
                bind_qa_read_handlers(root)
            self.assertEqual(before, {p: p.read_bytes() for p in root.rglob('*.ts')})


if __name__ == '__main__':
    unittest.main()
