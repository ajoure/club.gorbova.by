/** Only display-safe card fields. Never persist PAN, token or holder. */
const brandAliases: Record<string,string> = {
 master:'mastercard', mc:'mastercard', 'master card':'mastercard', mastercard:'mastercard',
 belkart:'belkart', belcard:'belkart', 'белкарт':'belkart',
};
/** Unknown short alphabetic scheme names remain visible; reject digits and token separators. */
function cardBrand(value: unknown): string | undefined {
 if(typeof value!=='string') return undefined;
 const name=value.trim().toLowerCase().replace(/ +/g,' ');
 if(name.length>32 || !/^[\p{L}]{1,20}(?: [\p{L}]{1,20}){0,2}$/u.test(name)) return undefined;
 return brandAliases[name]??name;
}
export function paymentCard(...cards: unknown[]): {card_last4?: string;card_brand?: string} {
 const out: {card_last4?: string;card_brand?: string}={};
 for(const value of cards) {
  if(!value || typeof value!=='object')continue;
  const c=value as Record<string,unknown>;
  const last=c.last_4??c.card_last4;
  const brand=c.brand??c.card_brand;
  if(!out.card_last4 && typeof last==='string' && /^\d{4}$/.test(last))out.card_last4=last;
  if(!out.card_brand) { const normalized=cardBrand(brand); if(normalized)out.card_brand=normalized; }
 }
 return out;
}
