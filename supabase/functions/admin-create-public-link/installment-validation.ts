import { ZG27_PRODUCT_ID, ZG27_TIERS } from '../_shared/zg27-policy.ts';

/** Creation-only guard. Existing repayment links use their separate owned-debt resolver. */
export function adminInstallmentLinkError(input: {
  productId: string; tariffId: string; installment: boolean;
  totalMinor: number; offerTotalMinor: number; cycles: number;
}): string | null {
  if (!input.installment) return null;
  if (input.productId === ZG27_PRODUCT_ID || Object.values(ZG27_TIERS).some(t => t.tariffId === input.tariffId)) {
    // Current ZG27 offer policy authorizes N2/N3 only; fail before creating a dead link.
    if (Number.isInteger(input.cycles) && (input.cycles < 2 || input.cycles > 3)) return 'Для ЗГ27 доступны 2 или 3 платежа.';
    return null;
  }
  const { totalMinor, offerTotalMinor, cycles } = input;
  // Leave malformed values to the existing amount/count validators.
  if (!Number.isSafeInteger(totalMinor) || totalMinor <= 0 || !Number.isInteger(cycles) || cycles < 2 || cycles > 12) return null;
  // Preserve existing canonical offer rounding; only an administrator-chosen total is restricted.
  if (totalMinor === offerTotalMinor || totalMinor % (cycles * 100) === 0) return null;
  const unit = cycles * 100;
  const next = Math.ceil(totalMinor / unit) * unit / 100;
  return `Ручная сумма не делится на ${cycles} целых платежа без округления. Допустимая сумма: ${next.toFixed(2)} BYN (${cycles} × ${(next / cycles).toFixed(2)} BYN).`;
}
