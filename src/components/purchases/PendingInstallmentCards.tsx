import {Card,CardContent,CardHeader,CardTitle} from '@/components/ui/card';
export interface PendingInstallmentCard {key:string;product_name:string;amount_cents:number;currency:string}
export function PendingInstallmentCards({items}:{items:PendingInstallmentCard[]}) {
 return <>{items.map(item=><Card key={item.key}><CardHeader><CardTitle className="text-base break-words">{item.product_name}</CardTitle></CardHeader><CardContent className="space-y-2">
  <p className="font-medium">Ожидает оплаты</p>
  <p>{new Intl.NumberFormat('ru-RU',{style:'currency',currency:item.currency}).format(item.amount_cents/100)}</p>
  <p className="text-sm text-muted-foreground">Рассрочка: списания по графику. По вопросам напишите в поддержку</p>
 </CardContent></Card>)}</>;
}
