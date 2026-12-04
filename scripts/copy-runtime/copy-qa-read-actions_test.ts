const api = 'https://copy-read-test.supabase.co';
const uid = 'ffffffff-0000-4000-8000-000000000001';
const roleId = 'ffffffff-0000-4000-8000-000000000002';
const profileId = 'ffffffff-0000-4000-8000-000000000003';
const packageId = 'ffffffff-0000-4000-8000-000000000004';
const token = btoa('{}') + '.' + btoa(JSON.stringify({role:'authenticated',sub:uid,iss:api+'/auth/v1'})) + '.synthetic';
const guardText = await Deno.readTextFile(new URL('./copy-preview-access.ts', import.meta.url));
const {guardCopyHandler} = await import('data:application/typescript,' + encodeURIComponent(guardText.replace("'__GORBOVA_COPY_API_URL__'", JSON.stringify(api))));
const assert = (ok: unknown, reason: string) => { if (!ok) throw Error(reason); };
const request = (name: string, body: unknown, extra: RequestInit = {}, query = '') => new Request(api+'/functions/v1/'+name+query, {
  method:'POST', headers:{authorization:'Bearer '+token,'content-type':'application/json'},
  body:typeof body === 'string' ? body : JSON.stringify(body), ...extra,
});

Deno.test('mixed handlers admit only four bounded unambiguous QA reads and retain Native auth/lease', async()=>{
  Deno.env.set('SUPABASE_URL',api);Deno.env.set('SUPABASE_ANON_KEY','synthetic-publishable');
  const prior=fetch;let lease=true,userOk=true,native=0,handled=0;
  globalThis.fetch=async input=>{native++;if(String(input)===api+'/auth/v1/user')return Response.json({id:uid},{status:userOk?200:401});if(String(input)===api+'/rest/v1/rpc/copy_preview_is_qa_user')return Response.json(lease);throw Error('unexpected_native');};
  try {
    for (const [name,body] of [
      ['roles-admin',{action:'list_catalog'}],['roles-admin',{roleId,action:'get_role_access'}],
      ['external-document-form',{action:'owner_forms',package_template_id:packageId}],
      ['external-document-form',{package_template_id:packageId,action:'owner_history'}],
    ] as const) {
      const h=guardCopyHandler(async(req:Request)=>{handled++;assert(JSON.stringify(await req.json())===JSON.stringify(body),'body_changed');return Response.json({ok:true});},name);
      assert((await h(request(name,body))).status===200,'reviewed_read_denied');
      const before=handled;lease=false;assert((await h(request(name,body))).status===403&&handled===before,'expired_lease_reached_handler');lease=true;
      userOk=false;assert((await h(request(name,body))).status===403&&handled===before,'Native_rejection_ignored');userOk=true;
      const server=btoa('{}')+'.'+btoa(JSON.stringify({role:'service_role',ref:'copy-read-test'}))+'.synthetic';
      assert((await h(request(name,body,{headers:{authorization:'Bearer '+server,'content-type':'application/json'}}))).status===403&&handled===before,'service_key_opened_mixed_handler');
    }
    for(const name of ['roles-admin','external-document-form']) {
      const h=guardCopyHandler(()=>{throw Error('unsafe_action_reached_handler');},name);
      const valid=name==='roles-admin'?{action:'list_catalog'}:{action:'owner_forms',package_template_id:packageId};
      for(const body of [
        {action:'set_section_access',roleId},{action:'sync_menu_registry'}, {action:'create_link'}, {action:'submit'},
        {...valid,user_id:uid}, {...valid,profile_id:profileId}, {...valid,unexpected:true},
        {action:'get_role_access',roleId:'invalid'}, {action:'owner_forms',package_template_id:'invalid'},
        '{"action":"list_catalog","action":"set_section_access"}',
        '{"action":"list_catalog","action":"list_catalog"}',
        '{"act\\u0069on":"list_catalog"}',JSON.stringify(valid)+' trailing',JSON.stringify(valid)+' '.repeat(1025),
      ]) {const before=native;assert((await h(request(name,body))).status===403&&native===before,'unsafe_body_reached_native');}
      for(const method of ['GET','PUT','PATCH','DELETE']) {const before=native;assert((await h(new Request(api,{method,headers:{authorization:'Bearer '+token}}))).status===403&&native===before,'unsafe_method');}
      assert((await h(request(name,valid,{},'?action=submit'))).status===403,'query_body_smuggling');
      assert((await h(request(name,valid,{headers:{authorization:'Bearer '+token,'content-type':'text/plain'}}))).status===403,'wrong_content_type');
    }
    const stalled = new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new TextEncoder().encode('{"action":"list_catalog"}'));}});
    const h=guardCopyHandler(()=>{throw Error('unfinished_body_reached_handler');},'roles-admin');
    const before=native;
    assert((await h(request('roles-admin','',{body:stalled}))).status===403&&native===before,'body_deadline_accepted_unfinished_prefix');
  } finally {globalThis.fetch=prior;Deno.env.delete('SUPABASE_URL');Deno.env.delete('SUPABASE_ANON_KEY');}
});

// Run the actual reviewed Source read branches. Only SDK/serve imports are
// replaced; production permission and ownership control flow is exercised.
async function originalHandler(name:string) {
  let text=await Deno.readTextFile(new URL('../tests/fixtures/copy-qa-read/'+name+'.ts.txt',import.meta.url));
  text=text.replace(/^import .*;\n/gm,'');
  text=text.replace(name==='roles-admin'?/^serve\(/m:/^Deno\.serve\(/m,'export default (');
  const prefix=`const createClient=(..._args:any[])=>(globalThis as any).__copyReadClient;
const getCallerUserId=async()=>(globalThis as any).__copyReadCaller;
const isSubmissionRequestId=()=>{throw Error('mutation_helper_reached')};
const legacySubmissionRequestId=isSubmissionRequestId,submissionFingerprint=isSubmissionRequestId,submissionReplay=isSubmissionRequestId,recordExternalGeneration=isSubmissionRequestId;
`;
  return (await import('data:application/typescript,'+encodeURIComponent(prefix+text))).default;
}
const rolesHandler=await originalHandler('roles-admin');
const documentsHandler=await originalHandler('external-document-form');

Deno.test('original roles reads retain roles.manage/superadmin check and no mutation helpers',async()=>{
  Deno.env.set('SUPABASE_URL',api);Deno.env.set('SUPABASE_SERVICE_ROLE_KEY','synthetic');
  let permitted=false,reads=0;
  (globalThis as any).__copyReadClient={auth:{getUser:()=>({data:{user:{id:uid}},error:null})},
    rpc:(name:string,args:any)=>{assert(args._user_id===uid,'wrong_permission_actor');assert(['has_permission','is_super_admin'].includes(name),'unexpected_rpc');if(name==='has_permission')assert(args._permission_code==='roles.manage','wrong_permission');return {data:name==='has_permission'&&permitted,error:null};},
    from:(name:string)=>{reads++;assert(['admin_section','admin_resource','roles','role_admin_section_access','role_admin_resource_access'].includes(name),'private_or_mutating_table');const q:any={select:()=>q,eq:(key:string,value:string)=>{if(key==='role_id')assert(value===roleId,'role_id_lost');return q;},order:()=>q,then:(resolve:any)=>resolve({data:[],error:null})};return q;}};
  try {
    assert((await rolesHandler(request('roles-admin',{action:'list_catalog'}))).status===403&&reads===0,'student_read_catalog');
    permitted=true;
    for(const body of [{action:'list_catalog'},{action:'get_role_access',roleId}])assert((await rolesHandler(request('roles-admin',body))).status===200,'admin_read_failed');
    assert(reads===5,'unexpected_role_read_count');
  } finally {delete (globalThis as any).__copyReadClient;Deno.env.delete('SUPABASE_URL');Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');}
});

Deno.test('original document reads require own Native actor, own profile and package permission',async()=>{
  Deno.env.set('SUPABASE_URL',api);Deno.env.set('SUPABASE_SERVICE_ROLE_KEY','synthetic');
  let allowed=false,historyReads=0;
  (globalThis as any).__copyReadCaller=uid;
  (globalThis as any).__copyReadClient={
    rpc:(name:string,args:any)=>{assert(name==='profile_can_use_document_package'&&args.p_profile_id===profileId&&args.p_package_template_id===packageId,'package_permission_lost');return {data:allowed};},
    from:(name:string)=>{const filters:Record<string,unknown>={};const q:any={select:()=>q,eq:(k:string,v:unknown)=>{filters[k]=v;return q;},in:(k:string,v:unknown)=>{filters[k]=v;return q;},order:()=>q,limit:(n:number)=>{assert(n===50,'history_unbounded');return q;},maybeSingle:()=>{assert(name==='profiles'&&filters.user_id===uid,'profile_actor_lost');return {data:{id:profileId}};},then:(resolve:any)=>{
      let data:any[]=[];
      if(name==='document_package_template_items'){assert(filters.package_template_id===packageId,'foreign_package');data=[{id:'item'}];}
      else if(name==='document_package_external_forms'){assert(JSON.stringify(filters.package_template_item_id)==='["item"]','foreign_form');data=[{id:'form'}];}
      else if(name==='document_package_external_submissions'){assert(filters.owner_profile_id===profileId&&JSON.stringify(filters.external_form_id)==='["form"]','foreign_history');historyReads++;}
      else throw Error('unexpected_table');
      return resolve({data,error:null});}};return q;},
    storage:new Proxy({}, {get(){throw Error('storage_capability_issued');}}),
  };
  try {
    for(const action of ['owner_forms','owner_history'])assert((await documentsHandler(request('external-document-form',{action,package_template_id:packageId}))).status===403,'unentitled_package_read');
    allowed=true;
    for(const action of ['owner_forms','owner_history'])assert((await documentsHandler(request('external-document-form',{action,package_template_id:packageId}))).status===200,'own_document_read_failed');
    assert(historyReads===1,'unexpected_history_reads');
    (globalThis as any).__copyReadCaller=null;
    assert((await documentsHandler(request('external-document-form',{action:'owner_forms',package_template_id:packageId}))).status===401,'missing_Native_actor_allowed');
  } finally {delete (globalThis as any).__copyReadClient;delete (globalThis as any).__copyReadCaller;Deno.env.delete('SUPABASE_URL');Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');}
});
