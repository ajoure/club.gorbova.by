"""Bind only reviewed frozen read branches in a private copy deployment stage."""
import hashlib

REVIEWED = {
    'roles-admin': 'f281211a1ff0413f1ed167187a1f98651fe053cc7a7662c20120c734076c7ef4',
    'external-document-form': '854d03290c619b8c6d81e51eda97a3a95bd243c3e605a084b456b004b4532627',
}


def bind_qa_read_handlers(stage):
    paths = {name: stage / 'supabase/functions' / name / 'index.ts' for name in REVIEWED}
    for name, path in paths.items():
        if hashlib.sha256(path.read_bytes()).hexdigest() != REVIEWED[name]:
            raise RuntimeError('copy_qa_read_handler_review_required_' + name)
    path = paths['external-document-form']
    text = path.read_text()
    signing = '''          let signedUrl: string | null = null;
          if (document.file_path) {
            const { data: signed } = await admin.storage
              .from(document.storage_bucket || "documents")
              .createSignedUrl(document.file_path, 3600);
            signedUrl = signed?.signedUrl ?? null;
          }'''
    response = '      return json({ submissions: (submissions ?? []).map((submission: any) => ({'
    if text.count(signing) != 1 or text.count(response) != 1:
        raise RuntimeError('copy_qa_document_metadata_drift')
    text = text.replace(signing, '          // QA metadata projection never issues a Storage capability.\n          const signedUrl: string | null = null;')
    text = text.replace(response, '      return json({ copy_qa_metadata_only: true, submissions: (submissions ?? []).map((submission: any) => ({')
    path.write_text(text)
