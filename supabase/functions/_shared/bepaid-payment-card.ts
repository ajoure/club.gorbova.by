/** Only display-safe card fields. Never persist PAN, token or holder. */
export function paymentCard(...cards: unknown[]): {card_last4?: string;card_brand?: string} {
 const out: {card_last4?: string;card_brand?: string}={};
 for(const value of cards) {
  if(!value || typeof value!=='object')continue;
  const c=value as Record<string,unknown>;
  const last=c.last_4??c.card_last4;
  const brand=c.brand??c.card_brand;
  if(!out.card_last4 && typeof last==='string' && /^\d{4}$/.test(last))out.card_last4=last;
  if(!out.card_brand && typeof brand==='string' && /^(visa|mastercard|master card|maestro|belcard|mir|amex|american express|unionpay|discover|jcb)$/i.test(brand.trim()))out.card_brand=brand.trim();
 }
 return out;
}
