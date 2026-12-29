import {render,screen} from '@testing-library/react';
import {describe,it,expect,vi} from 'vitest';
import {SubscriptionSelfServiceControls} from './SubscriptionSelfServiceControls';
const state=vi.hoisted(()=>({kind:'unknown'}));
vi.mock('@/contexts/AuthContext',()=>({useAuth:()=>({user:{id:'synthetic-owner'}})}));
vi.mock('@tanstack/react-query',()=>({useQuery:()=>({data:state.kind,isLoading:false})}));
describe('subscription self-service controls',()=>{
 it('keeps monthly controls available',()=>{state.kind='monthly';render(<SubscriptionSelfServiceControls subscriptionId="synthetic"><button>Отменить</button></SubscriptionSelfServiceControls>);expect(screen.getByRole('button',{name:'Отменить'})).toBeInTheDocument();});
 it('replaces installment cancellation and card change with support notice',()=>{state.kind='installment';render(<SubscriptionSelfServiceControls subscriptionId="synthetic"><button>Отменить</button><button>Изменить карту</button></SubscriptionSelfServiceControls>);expect(screen.queryByRole('button')).not.toBeInTheDocument();expect(screen.getByText('Рассрочка: списания по графику. По вопросам напишите в поддержку')).toBeInTheDocument();});
 it('unknown type cannot expose destructive actions',()=>{state.kind='unknown';render(<SubscriptionSelfServiceControls subscriptionId="synthetic"><button>Отменить</button></SubscriptionSelfServiceControls>);expect(screen.queryByRole('button')).not.toBeInTheDocument();expect(screen.getByText(/Тип подписки не определён/)).toBeInTheDocument();});
 it('secondary controls do not repeat the installment notice',()=>{state.kind='installment';const {container}=render(<SubscriptionSelfServiceControls subscriptionId="synthetic" notice={false}><button>Отменить</button></SubscriptionSelfServiceControls>);expect(container).toBeEmptyDOMElement();});

});
