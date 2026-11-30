import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tokenRejectionDiagnostic } from '../../supabase/functions/hosterby-api/token-diagnostic.ts';

test('provider credentials and messages never leave diagnostic boundary', () => {
  const marker = 'do-not-disclose-credential';
  const result = tokenRejectionDiagnostic({
    httpCode: 400,
    codeList: { error: ['invalid_access_key'] },
    messageList: { error: { invalid_access_key: marker } },
    payload: { accessToken: marker, secretKey: marker },
  });
  assert.deepEqual(result, {has_provider_codes: true, has_provider_messages: true, credential_error: true, permission_error: false});
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.ok(Object.values(result).every(value => typeof value === 'boolean'));
});
test('permission rejection and malformed response keep fixed output schema', () => {
  assert.equal(tokenRejectionDiagnostic({codeList:{error:['service_account_disabled']}}).permission_error,true);
  assert.deepEqual(tokenRejectionDiagnostic(null), {has_provider_codes:false,has_provider_messages:false,credential_error:false,permission_error:false});
});
