#!/usr/bin/env python3
"""Emit a copy-only, rollback-only SQL acceptance transaction. Never logs credentials."""
import argparse,json,re,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from deploy_copy_functions import TARGET
p=argparse.ArgumentParser(description=__doc__);p.add_argument('--project-ref',required=True,choices=[TARGET]);a=p.parse_args()
s=Path(__file__).with_name('auth-rls-rollback.sql').read_text()
if s.count('__COPY_ACCEPTANCE_TARGET__')!=1 or re.search(r'\b(COMMIT|DISABLE|GRANT|ALTER)\b',s,re.I):raise SystemExit('copy_rls_transaction_guard')
if s.count('ROLLBACK;')!=1:raise SystemExit('copy_rls_rollback_guard')
print(json.dumps({'project_ref':TARGET,'mode':'rollback','sql':s.replace('__COPY_ACCEPTANCE_TARGET__',TARGET)}))
