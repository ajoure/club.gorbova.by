import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import {describe,it,expect,vi,beforeEach} from 'vitest';
import {ExistingInstallmentRepaymentDialog} from './ExistingInstallmentRepaymentDialog';
const invoke=vi.hoisted(()=>vi.fn());
vi.mock('@/integrations/supabase/client',()=>({supabase:{functions:{invoke}}}));
vi.mock('@/components/payment/PaymentLinkSuccessPanel',()=>({PaymentLinkSuccessPanel:()=> <div>Ссылка готова</div>}));
vi.mock('@/lib/sendPaymentLinkToTelegram',()=>({escapeTelegramHtml:(v:string)=>v,sendPaymentLinkToTelegram:vi.fn()}));
const quote={fingerprint:'test',payment_type:'subscription',remaining_minor:59332,schedule_minor:[29666,29666],interval_days:30,replaces_live_mandate:false,preserves_purchase:true,changes_access:false};
const plan={orderId:'synthetic-order',uiStatus:'active',remainingTotal:593.33,perPayment:296.67,totalCycles:3,paidCycles:1,effectiveTotal:890,paidTotal:296.67,currency:'BYN',productName:'Synthetic',tariffName:'Test'} as any;
beforeEach(()=>invoke.mockReset());
describe('repayment recovery visibility',()=>{
 it.each([true,false])('keeps recovery visible with ready link=%s without calling recovery on open',async ready=>{
  invoke.mockResolvedValue({data:{success:true,active_link:ready?{public_url:'https://synthetic.invalid/pay/test',quote}:null},error:null});
  render(<ExistingInstallmentRepaymentDialog plan={plan}/>);fireEvent.click(screen.getByRole('button',{name:'Создать ссылку на остаток'}));
  await waitFor(()=>expect(invoke).toHaveBeenCalledTimes(1));
  if(ready)await screen.findByText('Ссылка готова');
  expect(screen.getByText('Восстановить незавершённое оформление')).toBeInTheDocument();
  expect(invoke.mock.calls.every(([,args])=>args.body.repayment.action==='get_active')).toBe(true);
 });
 it('ready-link button uses the unchanged protected recovery action',async()=>{
  invoke.mockResolvedValue({data:{success:true,active_link:{public_url:'https://synthetic.invalid/pay/test',quote}},error:null});
  render(<ExistingInstallmentRepaymentDialog plan={plan}/>);fireEvent.click(screen.getByRole('button',{name:'Создать ссылку на остаток'}));await screen.findByText('Ссылка готова');
  fireEvent.click(screen.getByText('Восстановить незавершённое оформление'));fireEvent.click(screen.getByRole('button',{name:'Проверить и восстановить оформление'}));
  await waitFor(()=>expect(invoke).toHaveBeenCalledWith('admin-create-public-link',{body:{repayment:{action:'recover',order_id:'synthetic-order',payment_type:'subscription',evidence_reference:''}}}));
 });
});
