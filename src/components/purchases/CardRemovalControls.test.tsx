import {render,screen} from '@testing-library/react';
import {describe,it,expect,vi,beforeEach} from 'vitest';
import {CardRemovalControls} from './CardRemovalControls';
const f=vi.hoisted(()=>({kind:undefined as string|undefined,isLoading:false,isFetching:false,isError:false}));
vi.mock('@/contexts/AuthContext',()=>({useAuth:()=>({user:{id:'synthetic-owner'}})}));
vi.mock('@tanstack/react-query',()=>({useQuery:()=>({data:f.kind,isLoading:f.isLoading,isFetching:f.isFetching,isError:f.isError})}));
beforeEach(()=>{f.isLoading=false;f.isFetching=false;f.isError=false;});
describe('card unlink controls',()=>{
 it.each(['installment','unknown',undefined])('hides unlink for %s or loading/error',kind=>{f.kind=kind;render(<CardRemovalControls methodId="synthetic"><button>Отвязать карту</button></CardRemovalControls>);expect(screen.queryByRole('button')).not.toBeInTheDocument();expect(screen.getByText(kind==='installment'?'Рассрочка: списания по графику. По вопросам напишите в поддержку':/поддержку/)).toBeInTheDocument();});
 it.each(['monthly','unlinked'])('preserves %s unlink controls',kind=>{f.kind=kind;render(<CardRemovalControls methodId="synthetic"><button>Отвязать карту</button></CardRemovalControls>);expect(screen.getByRole('button')).toBeInTheDocument();});
 it.each(['isLoading','isFetching','isError'] as const)('hides cached monthly actions during %s',flag=>{f.kind='monthly';f[flag]=true;render(<CardRemovalControls methodId="synthetic"><button>Отвязать карту</button></CardRemovalControls>);expect(screen.queryByRole('button')).not.toBeInTheDocument();});

});
