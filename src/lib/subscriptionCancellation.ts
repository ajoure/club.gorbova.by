/** Only cancellation visibility; this never grants access or starts replacement. */
export function canShowBepaidCancellation(input: {
  status: string; isExpired: boolean; isCanceled: boolean; isStripe: boolean | null;
}): boolean {
  if (input.isStripe !== false || input.isCanceled) return false;
  // An overdue provider may still retry even after the paid access window ended.
  if (['past_due', 'failed_attempt'].includes(input.status)) return true;
  return !input.isExpired && ['active', 'trial'].includes(input.status);
}
