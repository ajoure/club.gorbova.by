/** The copy deploy tool replaces this inert source placeholder with its sole allowed URL. */
export const COPY_API_URL = '__GORBOVA_COPY_API_URL__';
export function isCopyRuntime(): boolean {
  return (globalThis as { Deno?: { env: { get(name: string): string | undefined } } }).Deno?.env.get('SUPABASE_URL') === COPY_API_URL;
}
export function providerUnavailable(required: string[], headers: HeadersInit = {}): Response {
  return Response.json({
    error: 'provider_not_configured',
    message: 'Сервис копии не настроен. Администратору нужно настроить указанный провайдер.',
    required_configuration: required,
  }, { status: 503, headers });
}
export function copyMailUnavailable(headers: HeadersInit = {}): Response | null {
  if (!isCopyRuntime()) return null;
  // A key alone must never enable mail to copied real recipients.
  return providerUnavailable(['RESEND_API_KEY', 'verified_sender', 'approved_test_recipients'], headers);
}
