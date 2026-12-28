import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Evaluate the checked-in GitHub job expression against event contexts. This
// does not execute workflow steps or contact GitHub/production endpoints.
const source = readFileSync('.github/workflows/verify-webhook-runtime.yml', 'utf8');
const job = source.split('  runtime-smoke:')[1];
const expression = job?.match(/^    if: (.+)$/m)?.[1];
assert.ok(expression, 'production runtime job requires an event guard');
const enabled = new Function('github', `return (${expression});`);
test('branch pushes cannot execute production runtime probes', () => {
  assert.equal(enabled({ event_name: 'push', ref: 'refs/heads/codex/auth-code-rate-limit' }), false);
  assert.equal(enabled({ event_name: 'push', ref: 'refs/heads/review/example' }), false);
  assert.equal(enabled({ event_name: 'push', ref: 'refs/tags/example' }), false);
});
test('established main, scheduled, release and manual runs retain their behavior', () => {
  assert.equal(enabled({ event_name: 'push', ref: 'refs/heads/main' }), true);
  for (const event_name of ['schedule', 'workflow_dispatch', 'workflow_run']) {
    assert.equal(enabled({ event_name, ref: 'refs/heads/main' }), true);
  }
});
