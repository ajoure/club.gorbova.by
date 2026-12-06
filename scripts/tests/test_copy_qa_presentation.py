import importlib.util
import socket
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
sys.path.insert(0, str(SCRIPTS / 'copy-acceptance'))
from copy_qa_presentation import bind_qa_presentation

spec = importlib.util.spec_from_file_location('ui_qa_session', SCRIPTS / 'copy-acceptance/ui_qa_session.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

FILES = [
    'src/components/ai-documents/packages/ClientPackageUsage.tsx',
    'src/components/onboarding/WelcomeOnboardingModal.tsx',
    'src/pages/admin/AdminSiteBuilder.tsx',
    'src/pages/admin/AdminSupport.tsx',
    'src/components/admin/roles/RoleAccessEditor.tsx',
]


class FrozenPresentationExport(unittest.TestCase):
    def stage(self, directory):
        root = Path(directory)
        for name in FILES:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes((SCRIPTS.parent / name).read_bytes())
        return root

    def test_frozen_application_is_supported_and_source_checkout_untouched(self):
        before = {name: (SCRIPTS.parent / name).read_bytes() for name in FILES}
        with tempfile.TemporaryDirectory() as directory:
            root = self.stage(directory)
            bind_qa_presentation(root)
            self.assertTrue(all((root / name).read_bytes() != before[name] for name in FILES))
            with self.assertRaisesRegex(RuntimeError, 'presentation_drift'):
                bind_qa_presentation(root)
        self.assertEqual(before, {name: (SCRIPTS.parent / name).read_bytes() for name in FILES})

    def test_last_component_drift_cannot_leave_earlier_components_partially_patched(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.stage(directory)
            path = root / FILES[-1]
            path.write_text(path.read_text().replace('md:grid-cols-[260px_1fr]', 'different-layout'))
            before = {name: (root / name).read_bytes() for name in FILES}
            with self.assertRaisesRegex(RuntimeError, 'presentation_drift'):
                bind_qa_presentation(root)
            self.assertEqual(before, {name: (root / name).read_bytes() for name in FILES})


class IdleHandoffCleanup(unittest.TestCase):
    def test_idle_browser_preconnect_cannot_hold_worker_in_request_forever(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_): pass
        server = worker.QaHandoffServer(('127.0.0.1', 0), Handler)
        server.request_timeout = .1
        server.timeout = 1
        connection = socket.create_connection(server.server_address)
        thread = threading.Thread(target=server.handle_request, daemon=True)
        try:
            thread.start()
            thread.join(2)
            self.assertFalse(thread.is_alive(), 'idle socket blocked the stop/expiry loop')
        finally:
            connection.close()
            server.server_close()


if __name__ == '__main__':
    unittest.main()
