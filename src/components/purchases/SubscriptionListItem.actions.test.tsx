import {render,screen,fireEvent} from '@testing-library/react';
import {it,expect,vi} from 'vitest';
import {SubscriptionListItem} from './SubscriptionListItem';
vi.mock('./EffectiveProductAccessNote',()=>({EffectiveProductAccessNote:()=>null}));
it('the purchase list opens details without offering a cancellation action',()=>{
 const open=vi.fn();render(<SubscriptionListItem onClick={open} subscription={{id:'synthetic',status:'active',is_trial:false,auto_renew:false,access_start_at:'2026-01-01',access_end_at:null,trial_end_at:null,cancel_at:null,canceled_at:null,next_charge_at:null,created_at:'2026-01-01',products_v2:{id:'synthetic-product',name:'Курс',code:'synthetic'},tariffs:null,payment_methods:null}}/>);
 expect(screen.queryByRole('button',{name:/отменить/i})).not.toBeInTheDocument();expect(screen.getAllByRole('button')).toHaveLength(1);fireEvent.click(screen.getByRole('button'));expect(open).toHaveBeenCalledOnce();
});
