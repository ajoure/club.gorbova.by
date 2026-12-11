/** Diagnostic values are deliberately closed sets, never arbitrary provider/DB text. */
export type CheckoutDiagnosticStage =
  | 'request_setup' | 'request_body' | 'checkout_validation' | 'product_lookup'
  | 'tariff_lookup' | 'trial_eligibility' | 'profile_update' | 'trial_access' | 'one_time_tariff' | 'composable_quote' | 'create_checkout'
  | 'materialize_order' | 'credentials' | 'payment_settings' | 'create_order'
  | 'persist_result';

export interface CheckoutDiagnosticContext {
  productId: string | null;
  offerId: string | null;
  tariffCode: string | null;
  isOneTime: boolean | null;
  isTrial: boolean | null;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tariffCodes = new Set(['chat', 'full', 'business']);
const sqlCodes = new Set(['23502', '23503', '23505', '23514', '42501', '40001', '40P01', '57014', 'PGRST116', 'PGRST301', '42P01', '42703', '42883', '22P02', '22003', 'PGRST204', 'PGRST205']);
const errorNames = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'AbortError', 'PostgrestError']);
const signatures = new Set(['checkout_metadata_persist_failed', 'checkout_subscription_read_failed', 'checkout_subscription_persist_failed']);
export const composableDiagnosticCodes = new Set([
  'parent_offer_lookup_failed', 'parent_offer_unavailable', 'addon_configuration_unavailable',
  'addon_delivery_configuration_unavailable', 'required_addon_delivery_unconfigured',
  'duplicate_addon_offer', 'addon_delivery_unconfigured', 'addon_not_allowed',
  'addon_access_delivery_mode_missing', 'addon_access_opening_date_missing',
  'mixed_currency_not_supported', 'invalid_list_amount', 'invalid_final_amount',
  'primary_item_required', 'duplicate_offer', 'invalid_adjustment', 'invalid_payable_total',
  'adjustment_reason_required', 'quote_failed',
]);

// Read own data properties only: do not invoke getters, toString, toJSON, or traverse causes/details.
function dataProperty(value: unknown, key: string): unknown {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
}

// Error.name normally lives on the prototype. Walk only a bounded descriptor
// chain, never evaluate accessors (including a shadowing untrusted getter).
function safeErrorName(error: unknown): string {
  try {
    let current = error;
    for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth++) {
      const descriptor = Object.getOwnPropertyDescriptor(current, 'name');
      if (descriptor) return typeof descriptor.value === 'string' && errorNames.has(descriptor.value)
        ? descriptor.value : 'Error';
      current = Object.getPrototypeOf(current);
    }
  } catch { /* Hostile proxies and unusual thrown values have no trusted name. */ }
  return 'Error';
}

export function checkoutDiagnosticContext(input?: unknown): CheckoutDiagnosticContext {
  const productId = dataProperty(input, 'productId');
  const offerId = dataProperty(input, 'offerId');
  const tariffCode = dataProperty(input, 'tariffCode');
  const isOneTime = dataProperty(input, 'isOneTime');
  const isTrial = dataProperty(input, 'isTrial');
  return {
    productId: typeof productId === 'string' && uuid.test(productId) ? productId : null,
    offerId: typeof offerId === 'string' && uuid.test(offerId) ? offerId : null,
    tariffCode: typeof tariffCode === 'string' && tariffCodes.has(tariffCode) ? tariffCode : null,
    isOneTime: typeof isOneTime === 'boolean' ? isOneTime : null,
    isTrial: typeof isTrial === 'boolean' ? isTrial : null,
  };
}

export function safeCheckoutError(error: unknown) {
  const code = dataProperty(error, 'code');
  const message = dataProperty(error, 'message');
  return {
    name: safeErrorName(error),
    code: typeof code === 'string' && (sqlCodes.has(code) || composableDiagnosticCodes.has(code)) ? code : null,
    message: typeof message === 'string' && (signatures.has(message) || composableDiagnosticCodes.has(message))
      ? message : '[redacted]',
    details: '[redacted]',
  };
}

export function logCheckoutFailure(
  context: CheckoutDiagnosticContext,
  stage: CheckoutDiagnosticStage,
  errorCode: string,
  error: unknown,
) {
  try {
    console.error('[bepaid-create-token] checkout_failure', {
      flow: context.isOneTime === true ? 'one_time_checkout_early' : 'bepaid_checkout',
      stage,
      ...checkoutDiagnosticContext(context),
      error_code: errorCode,
      error: safeCheckoutError(error),
    });
  } catch { /* Diagnostics must never replace the legacy payment response. */ }
}
