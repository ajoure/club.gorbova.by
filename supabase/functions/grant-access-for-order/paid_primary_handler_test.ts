import {assertEquals} from 'https://deno.land/std@0.224.0/assert/mod.ts';

Deno.test('actual service handler: custom dates cannot bypass missing paid receipt',async()=>{
  const originalServe=Deno.serve, originalGet=Deno.env.get;
  // Synthetic values only; no real environment secret is read or overwritten.
  (Deno as any).serve=()=>({});
  Deno.env.get=(key:string)=>key==='SUPABASE_SERVICE_ROLE_KEY'?'synthetic-service':
    key==='SUPABASE_URL'?'https://synthetic.invalid':undefined;
  try{
    const {handleGrantAccessForOrder}=await import('./index.ts');
    let rpcCalls=0,primaryWrites=0,allWrites=0;
    const order={id:'00000000-0000-4000-8000-000000000001',user_id:'user',profile_id:'profile',
      product_id:'product',tariff_id:'tariff',status:'paid',final_price:250,paid_amount:250,
      meta:{},product:{id:'product',code:'course',entitlement_mode:'order_based_only'},
      tariff:{id:'tariff',access_days:180,meta:{}}};
    const db={rpc:()=>{rpcCalls++;throw new Error('RPC must not run');},from:(table:string)=>{
      const builder:any={select:()=>builder,eq:()=>builder,order:()=>builder,limit:()=>builder,
        maybeSingle:async()=>({data:table==='orders_v2'?order:null,error:null}),
        single:async()=>({data:table==='orders_v2'?order:null,error:null}),
        insert:()=>{allWrites++;if(table!=='audit_logs')primaryWrites++;throw new Error('no write');},
        update:()=>{allWrites++;if(table!=='audit_logs')primaryWrites++;throw new Error('no write');}};
      return builder;
    }};
    const response=await handleGrantAccessForOrder(new Request('https://synthetic.invalid',{method:'POST',
      headers:{'Content-Type':'application/json','Authorization':'Bearer synthetic-service'},
      body:JSON.stringify({orderId:order.id,context:'historical_payment_recovery',
        customAccessStartAt:'2026-12-01T00:00:00Z',customAccessEndAt:'2027-06-01T00:00:00Z'})}),
      (()=>db) as any);
    assertEquals(response.status,409);assertEquals((await response.json()).error,'paid_primary_receipt_required');
    assertEquals(rpcCalls,0);assertEquals(primaryWrites,0);assertEquals(allWrites,0);
  }finally{(Deno as any).serve=originalServe;Deno.env.get=originalGet;}
});

Deno.test('actual order-only service handler: ten paid callbacks use atomic path, zero legacy primary writes',async()=>{
  const originalServe=Deno.serve,originalGet=Deno.env.get;
  (Deno as any).serve=()=>({});Deno.env.get=(key:string)=>key==='SUPABASE_SERVICE_ROLE_KEY'?'synthetic-service':key==='SUPABASE_URL'?'https://synthetic.invalid':undefined;
  try{
    const {handleGrantAccessForOrder}=await import('./index.ts');
    const uid='00000000-0000-4000-8000-000000000001';
    const receiptId='00000000-0000-4000-8000-000000000002';
    const operation='00000000-0000-4000-8000-000000000003';
    const order:any={id:uid,user_id:'user',profile_id:'profile',product_id:'product',tariff_id:'tariff',status:'paid',final_price:250,paid_amount:250,
      meta:{payment_flow:'one_time'},product:{id:'product',code:'course',entitlement_mode:'order_based_only'},
      tariff:{id:'tariff',access_days:180,meta:{}}};
    const receipt={id:receiptId,order_id:uid,user_id:'user',provider:'bepaid',provider_payment_id:'synthetic-payment',status:'succeeded',amount:250,paid_at:'2026-12-01T00:00:00.000Z'};
    const tables:Record<string,any[]>={orders_v2:[order],payments_v2:[receipt],products_v2:[order.product],tariffs:[order.tariff],profiles:[{id:'profile',user_id:'user',email:'synthetic@example.invalid'}]};
    let legacyWrites=0,commits=0;let persisted:any=null;let reviewReason:string|null=null;let intentReads=0;
    const db:any={from:(table:string)=>{
      if(table==='paid_fulfillment_intents')intentReads++;
      const filters:Array<(row:any)=>boolean>=[];const b:any={select:()=>b,order:()=>b,limit:()=>b,
        eq:(k:string,v:any)=>{filters.push(r=>r[k]===v);return b;},
        neq:(k:string,v:any)=>{filters.push(r=>r[k]!==v);return b;},
        is:(k:string,v:any)=>{filters.push(r=>(r[k]??null)===v);return b;},
        in:(k:string,vs:any[])=>{filters.push(r=>vs.includes(r[k]));return b;},
        not:()=>b,like:()=>b,or:()=>b,gt:()=>b,gte:()=>b,lte:()=>b,lt:()=>b,contains:()=>b,match:()=>b,
        single:async()=>({data:(tables[table]||[]).filter(r=>filters.every(f=>f(r)))[0]||null,error:null}),
        maybeSingle:async()=>({data:(tables[table]||[]).filter(r=>filters.every(f=>f(r)))[0]||null,error:null}),
        then:(resolve:any)=>resolve({data:(tables[table]||[]).filter(r=>filters.every(f=>f(r))),error:null}),
        insert:()=>{if(table!=='audit_logs')legacyWrites++;return Promise.resolve({error:null});},
        update:()=>{legacyWrites++;throw new Error('legacy primary update forbidden');}};return b;
    },rpc:async(name:string,args:any)=>{
      assertEquals(name,'commit_paid_primary_fulfillment');commits++;
      if(reviewReason)return {data:{kind:'manual_review',operation_id:operation,entitlement_id:null,subscription_id:null,access_end_at:null,intents:[],reason:reviewReason},error:null};
      if(!persisted){
        assertEquals(args.p_plan.subscription.mode,'none');
        assertEquals(args.p_plan.window.start,receipt.paid_at);
        assertEquals(args.p_plan.window.end,'2027-05-30T00:00:00.000Z');
        persisted={kind:'committed',operation_id:operation,entitlement_id:'ent',subscription_id:null,
          access_start_at:args.p_plan.window.start,access_end_at:args.p_plan.window.end,intents:[]};
        tables.entitlements=[{id:'ent',user_id:'user',product_id:'product',product_code:'course',order_id:uid,status:'active',expires_at:persisted.access_end_at,meta:{}}];
      }else persisted={...persisted,kind:'replay'};
      return {data:persisted,error:null};
    }};
    for(let i=0;i<10;i++){
      const response=await handleGrantAccessForOrder(new Request('https://synthetic.invalid',{method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer synthetic-service'},
        body:JSON.stringify({orderId:uid,paymentId:receiptId})}),(()=>db) as any);
      if(response.status!==200)throw new Error(await response.text());
      assertEquals(response.status,200);const body=await response.json();assertEquals(body.success,true);
      assertEquals(body.results.paid_primary.kind,i===0?'committed':'replay');
      assertEquals(body.paid_fulfillment,{owner:'paid_primary',operation_id:operation,kind:i===0?'committed':'replay',subscription_id:null});
    }
    assertEquals(commits,10);assertEquals(legacyWrites,0);assertEquals(tables.entitlements.length,1);
    order.is_deleted=true;
    const deleted=await handleGrantAccessForOrder(new Request('https://synthetic.invalid',{method:'POST',
      headers:{'Content-Type':'application/json','Authorization':'Bearer synthetic-service'},
      body:JSON.stringify({orderId:uid,paymentId:receiptId})}),(()=>db) as any);
    assertEquals(deleted.status,409);assertEquals((await deleted.json()).error,'paid_primary_order_deleted');
    assertEquals(commits,10);assertEquals(legacyWrites,0);
    order.is_deleted=false;
    const intentReadsBeforeHolds=intentReads;
    for(const reason of ['legacy_window_unproven','missing_projection']){
      reviewReason=reason;
      for(let repeat=0;repeat<2;repeat++){
        const held=await handleGrantAccessForOrder(new Request('https://synthetic.invalid',{method:'POST',
          headers:{'Content-Type':'application/json','Authorization':'Bearer synthetic-service'},
          body:JSON.stringify({orderId:uid,paymentId:receiptId})}),(()=>db) as any);
        assertEquals(held.status,200);const body=await held.json();
        assertEquals(body.manual_review,true);assertEquals(body.accepted,true);assertEquals(body.reason,reason);
        assertEquals(body.success,undefined);assertEquals(body.already_fulfilled,undefined);
      }
    }
    assertEquals(intentReads,intentReadsBeforeHolds);
    assertEquals(commits,14);assertEquals(legacyWrites,0);assertEquals(tables.entitlements.length,1);

  }finally{(Deno as any).serve=originalServe;Deno.env.get=originalGet;}
});

Deno.test('actual paid CB20 addon: bound partially-refunded group receipt stays on atomic path',async()=>{
  const originalServe=Deno.serve,originalGet=Deno.env.get;
  (Deno as any).serve=()=>({});Deno.env.get=(key:string)=>key==='SUPABASE_SERVICE_ROLE_KEY'?'synthetic-service':key==='SUPABASE_URL'?'https://synthetic.invalid':undefined;
  try{
    const {handleGrantAccessForOrder}=await import('./index.ts');
    const uid='00000000-0000-4000-8000-000000000001';
    const receiptId='00000000-0000-4000-8000-000000000002';
    const operation='00000000-0000-4000-8000-000000000003';
    const order:any={id:uid,user_id:'user',profile_id:'profile',product_id:'product',tariff_id:'tariff',status:'paid',final_price:250,paid_amount:250,
      meta:{payment_flow:'one_time',group_child_order:true,group_payment_id:receiptId,group_primary_order_id:'00000000-0000-4000-8000-000000000004',order_group_id:'00000000-0000-4000-8000-000000000005'},product:{id:'product',code:'cb_module_test',entitlement_mode:'order_based_only'},
      tariff:{id:'tariff',access_days:180,meta:{}}};
    const receipt={id:receiptId,order_id:'00000000-0000-4000-8000-000000000004',user_id:'user',provider:'bepaid',provider_payment_id:'synthetic-payment',status:'partially_refunded',amount:250,refunded_amount:25,paid_at:'2026-12-01T00:00:00.000Z'};
    const tables:Record<string,any[]>={orders_v2:[order],payments_v2:[receipt],products_v2:[order.product],tariffs:[order.tariff],profiles:[{id:'profile',user_id:'user',email:'synthetic@example.invalid'}]};
    const parent={id:'00000000-0000-4000-8000-000000000004',user_id:'user',product_id:'3e43fb28-8322-41bc-bfee-714731bdc630',status:'partial_refund',is_deleted:false};
    tables.orders_v2.push(parent);
    tables.order_groups=[{id:'00000000-0000-4000-8000-000000000005',primary_order_id:parent.id,user_id:'user',status:'partial_refund'}];
    tables.order_group_items=[{id:'item',order_id:uid,order_group_id:tables.order_groups[0].id,product_id:'product',role:'addon'}];
    tables.entitlements=[{id:'base',order_id:parent.id,user_id:'user',product_id:parent.product_id,status:'active',expires_at:'2030-01-01T00:00:00.000Z'}];
    let legacyWrites=0,commits=0;let persisted:any=null;
    const db:any={from:(table:string)=>{
      const filters:Array<(row:any)=>boolean>=[];const b:any={select:()=>b,order:()=>b,limit:()=>b,
        eq:(k:string,v:any)=>{filters.push(r=>r[k]===v);return b;},
        neq:(k:string,v:any)=>{filters.push(r=>r[k]!==v);return b;},
        is:(k:string,v:any)=>{filters.push(r=>(r[k]??null)===v);return b;},
        in:(k:string,vs:any[])=>{filters.push(r=>vs.includes(r[k]));return b;},
        not:()=>b,like:()=>b,or:()=>b,gt:()=>b,gte:()=>b,lte:()=>b,lt:()=>b,contains:()=>b,match:()=>b,
        single:async()=>({data:(tables[table]||[]).filter(r=>filters.every(f=>f(r)))[0]||null,error:null}),
        maybeSingle:async()=>({data:(tables[table]||[]).filter(r=>filters.every(f=>f(r)))[0]||null,error:null}),
        then:(resolve:any)=>resolve({data:(tables[table]||[]).filter(r=>filters.every(f=>f(r))),error:null}),
        insert:()=>{if(table!=='audit_logs')legacyWrites++;return Promise.resolve({error:null});},
        update:()=>{legacyWrites++;throw new Error('legacy primary update forbidden');}};return b;
    },rpc:async(name:string,args:any)=>{
      assertEquals(name,'commit_paid_primary_fulfillment');commits++;
      if(!persisted){
        assertEquals(args.p_plan.subscription.mode,'none');
        assertEquals(args.p_plan.window.start,receipt.paid_at);
        assertEquals(args.p_plan.window.end,'2030-01-01T00:00:00.000Z');
        persisted={kind:'committed',operation_id:operation,entitlement_id:'ent',subscription_id:null,
          access_start_at:args.p_plan.window.start,access_end_at:args.p_plan.window.end,intents:[]};
        tables.entitlements=[tables.entitlements[0],{id:'ent',user_id:'user',product_id:'product',product_code:'cb_module_test',order_id:uid,status:'active',expires_at:persisted.access_end_at,meta:{}}];
      }else persisted={...persisted,kind:'replay'};
      return {data:persisted,error:null};
    }};
    for(let i=0;i<10;i++){
      const response=await handleGrantAccessForOrder(new Request('https://synthetic.invalid',{method:'POST',
        headers:{'Content-Type':'application/json','Authorization':'Bearer synthetic-service'},
        body:JSON.stringify({orderId:uid,paymentId:receiptId})}),(()=>db) as any);
      if(response.status!==200)throw new Error(await response.text());
      assertEquals(response.status,200);const body=await response.json();assertEquals(body.success,true);
      assertEquals(body.results.paid_primary.kind,i===0?'committed':'replay');
      assertEquals(body.paid_fulfillment,{owner:'paid_primary',operation_id:operation,kind:i===0?'committed':'replay',subscription_id:null});
    }
    assertEquals(commits,10);assertEquals(legacyWrites,0);assertEquals(tables.entitlements.length,2);
    order.is_deleted=true;
    const deleted=await handleGrantAccessForOrder(new Request('https://synthetic.invalid',{method:'POST',
      headers:{'Content-Type':'application/json','Authorization':'Bearer synthetic-service'},
      body:JSON.stringify({orderId:uid,paymentId:receiptId})}),(()=>db) as any);
    assertEquals(deleted.status,409);assertEquals((await deleted.json()).error,'paid_primary_order_deleted');
    assertEquals(commits,10);assertEquals(legacyWrites,0);

  }finally{(Deno as any).serve=originalServe;Deno.env.get=originalGet;}
});

Deno.test('actual service handler: receipt read error cannot fall back to primary writes',async()=>{
  const originalServe=Deno.serve, originalGet=Deno.env.get;
  // Synthetic values only; no real environment secret is read or overwritten.
  (Deno as any).serve=()=>({});
  Deno.env.get=(key:string)=>key==='SUPABASE_SERVICE_ROLE_KEY'?'synthetic-service':
    key==='SUPABASE_URL'?'https://synthetic.invalid':undefined;
  try{
    const {handleGrantAccessForOrder}=await import('./index.ts');
    let rpcCalls=0,primaryWrites=0,allWrites=0;
    const order={id:'00000000-0000-4000-8000-000000000001',user_id:'user',profile_id:'profile',
      product_id:'product',tariff_id:'tariff',status:'paid',final_price:250,paid_amount:250,
      meta:{},product:{id:'product',code:'course',entitlement_mode:'order_based_only'},
      tariff:{id:'tariff',access_days:180,meta:{}}};
    const db={rpc:()=>{rpcCalls++;throw new Error('RPC must not run');},from:(table:string)=>{
      const builder:any={select:()=>builder,eq:()=>builder,order:()=>builder,limit:()=>builder,
        maybeSingle:async()=>({data:table==='orders_v2'?order:null,error:table==='payments_v2'?{code:'READ_ERROR'}:null}),
        single:async()=>({data:table==='orders_v2'?order:null,error:table==='payments_v2'?{code:'READ_ERROR'}:null}),
        insert:()=>{allWrites++;if(table!=='audit_logs')primaryWrites++;throw new Error('no write');},
        update:()=>{allWrites++;if(table!=='audit_logs')primaryWrites++;throw new Error('no write');}};
      return builder;
    }};
    const response=await handleGrantAccessForOrder(new Request('https://synthetic.invalid',{method:'POST',
      headers:{'Content-Type':'application/json','Authorization':'Bearer synthetic-service'},
      body:JSON.stringify({orderId:order.id,context:'historical_payment_recovery',
        customAccessStartAt:'2026-12-01T00:00:00Z',customAccessEndAt:'2027-06-01T00:00:00Z'})}),
      (()=>db) as any);
    assertEquals(response.status,500);assertEquals((await response.json()).error,'Internal error');
    assertEquals(rpcCalls,0);assertEquals(primaryWrites,0);assertEquals(allWrites,0);
  }finally{(Deno as any).serve=originalServe;Deno.env.get=originalGet;}
});
