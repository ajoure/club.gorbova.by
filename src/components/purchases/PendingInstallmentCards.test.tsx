import {render,screen} from '@testing-library/react';
import {it,expect} from 'vitest';
import {PendingInstallmentCards} from './PendingInstallmentCards';
it('shows the product, payment amount and support text without links or any controls',()=>{
 const {container}=render(<PendingInstallmentCards items={[{key:'synthetic-product',product_name:'Синтетический курс',amount_cents:10000,currency:'BYN'}]}/>);
 expect(screen.getByText('Синтетический курс')).toBeInTheDocument();expect(screen.getByText('Ожидает оплаты')).toBeInTheDocument();expect(screen.getByText('Рассрочка: списания по графику. По вопросам напишите в поддержку')).toBeInTheDocument();expect(container.textContent).toContain('100');expect(container.querySelector('a,button,input,form')).toBeNull();
});
