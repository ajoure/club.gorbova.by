import {testTransaction} from './copy-bepaid-test-contract.ts';
const valid={transaction:{test:true,amount:100,currency:'BYN',type:'payment',tracking_id:'copy-bepaid-qa-'+'a'.repeat(32),uid:'synthetic-provider-uid',status:'successful'}};
Deno.test('accepts only exact owned test payment shape',()=>{const p=testTransaction(valid);if(p.run!=='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'||p.test!==true)throw Error('shape');});
for(const [field,value] of [['test',false],['test','true'],['test',null],['amount',101],['amount','100'],['currency','USD'],['type','authorization'],['tracking_id','source-order'],['uid',''],['status','unknown']]){
 Deno.test(`rejects unsafe ${field}=${value}`,()=>{let rejected=false;try{testTransaction({transaction:{...valid.transaction,[field as string]:value}});}catch{rejected=true;}if(!rejected)throw Error('unsafe payment accepted');});
}
