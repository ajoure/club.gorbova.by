/** Only boolean classifications may leave this boundary. Never return provider text. */
export function tokenRejectionDiagnostic(data: unknown) {
  const value = data && typeof data === 'object' ? data as Record<string, unknown> : {};
  // Provider code keys can contain secrets too. Classify internally without logging them.
  const codes = JSON.stringify(value.codeList ?? {});
  return {
    has_provider_codes: Boolean(value.codeList && typeof value.codeList === 'object'),
    has_provider_messages: Boolean(value.messageList && typeof value.messageList === 'object'),
    credential_error: /(?:access|secret)[_-]?key|invalid[_-]?credential/i.test(codes),
    permission_error: /permission|scope|forbidden|disabled|inactive/i.test(codes),
  };
}
