"""Native Storage owner probes using only exact reserved run fixtures."""
import uuid,re,json,urllib.request,urllib.error,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from deploy_copy_functions import TARGET
BUCKET='charter-documents'
def request_timeout(method,data):return 45 if method=='POST' and isinstance(data,bytes) else 15
class NoRedirects(urllib.request.HTTPRedirectHandler):
 def redirect_request(self,req,fp,code,msg,headers,newurl):return None

def fixture_key(profile_id,nonce,label):
 p=str(uuid.UUID(profile_id))
 if not re.fullmatch('[0-9a-f]{32}',nonce) or str(label) not in ('1','2','foreign'):
  raise ValueError('reserved_storage_fixture_required')
 return p+'/copy-qa-'+nonce+'-'+str(label)+'.txt'

def payload(nonce,label):return ('Synthetic Storage RLS fixture; no personal data. '+nonce+' '+str(label)+'\n').encode()
def lit(s):return "'"+str(s).replace("'","''")+"'"
def storage(origin,apikey,token,path,method='GET',data=None):
 if origin!='https://'+TARGET+'.supabase.co' or not (path=='/object/'+BUCKET or path.startswith(('/object/'+BUCKET+'/', '/object/authenticated/'+BUCKET+'/'))):raise RuntimeError('storage_target_guard')
 headers={'apikey':apikey,'Authorization':'Bearer '+token,'Content-Type':'text/plain' if isinstance(data,bytes) else 'application/json','x-upsert':'false'}
 req=urllib.request.Request(origin+'/storage/v1'+path,method=method,headers=headers,data=data if isinstance(data,bytes) or data is None else json.dumps(data).encode())
 try:
  with urllib.request.build_opener(NoRedirects()).open(req,timeout=request_timeout(method,data)) as r:return r.status,r.read()
 except urllib.error.HTTPError as e:return e.code,e.read()

def metadata(sql,key,nonce,started):
 return sql("SELECT owner_id,created_at>=to_timestamp("+str(float(started)-5)+") fresh,EXISTS(SELECT 1 FROM auth.users u WHERE u.id::text=owner_id AND u.raw_app_meta_data->>'copy_qa_run'="+lit(nonce)+" AND u.email LIKE "+lit('copy-http-qa-'+nonce+'-%@example.invalid')+") owned_run FROM storage.objects WHERE bucket_id="+lit(BUCKET)+" AND name="+lit(key))

def check_owner_storage(origin,anon,users,tokens,rest,sql,result,save):
 if sql("SELECT public,allowed_mime_types FROM storage.buckets WHERE id="+lit(BUCKET))!=[{'public':False,'allowed_mime_types':None}]:raise RuntimeError('storage_fixture_bucket_drift')
 result.setdefault('storage_files',[]);checks=result['checks'];nonce=result['nonce'];profile_ids=[]
 for user in users:
  status,rows=rest('profiles','?select=id&user_id=eq.'+user['id'],tokens[user['id']])
  if status!=200 or len(rows)!=1:raise RuntimeError('storage_qa_profile_lookup')
  profile_ids.append(str(uuid.UUID(rows[0]['id'])))
 def upload(profile_id,uploader,index):
  key=fixture_key(profile_id,nonce,index)
  if metadata(sql,key,nonce,result['created_at']):raise RuntimeError('storage_qa_name_collision')
  item={'key':key,'profile_id':profile_id,'uploader_id':uploader['id'],'label':str(index),'upload_dispatching':True};result['storage_files'].append(item);save()
  result['current_stage']='storage_upload_'+str(index);save()
  status,_=storage(origin,anon,tokens[uploader['id']],'/object/'+BUCKET+'/'+key,'POST',payload(nonce,index))
  if 200<=status<300 or 400<=status<500:item.pop('upload_dispatching',None);item['upload_status']=status;save()
  return item,status
 own=[]
 for i,user in enumerate(users):
  item,status=upload(profile_ids[i],user,i+1);own.append(item);checks['storage_own_upload_'+str(i+1)]=status in (200,201)
  result['current_stage']='storage_own_read_'+str(i+1);save()
  status,body=storage(origin,anon,tokens[user['id']],'/object/authenticated/'+BUCKET+'/'+item['key']);checks['storage_own_read_'+str(i+1)]=status==200 and body==payload(nonce,i+1);save()
  if not checks['storage_own_upload_'+str(i+1)] or not checks['storage_own_read_'+str(i+1)]:raise RuntimeError('storage_owner_positive_failed')
 first,second=users
 result['current_stage']='storage_foreign_read';save()
 status,_=storage(origin,anon,tokens[second['id']],'/object/authenticated/'+BUCKET+'/'+own[0]['key']);checks['storage_foreign_read_denied']=status in (400,401,403,404)
 bad,status=upload(profile_ids[0],second,'foreign');checks['storage_foreign_upload_denied']=status in (400,401,403) and not metadata(sql,bad['key'],nonce,result['created_at'])
 result['current_stage']='storage_foreign_delete';save()
 status,_=storage(origin,anon,tokens[second['id']],'/object/'+BUCKET,'DELETE',{'prefixes':[own[0]['key']]})
 after,body=storage(origin,anon,tokens[first['id']],'/object/authenticated/'+BUCKET+'/'+own[0]['key']);checks['storage_foreign_delete_zero']=status in (200,204,400,401,403,404) and after==200 and body==payload(nonce,1);save()
 for i,user in enumerate(users):
  result['current_stage']='storage_own_delete_'+str(i+1)
  item=own[i];item['delete_dispatching']=True;save();status,_=storage(origin,anon,tokens[user['id']],'/object/'+BUCKET,'DELETE',{'prefixes':[item['key']]})
  absent=not metadata(sql,item['key'],nonce,result['created_at']);checks['storage_own_delete_'+str(i+1)]=status in (200,204) and absent
  if absent:item.pop('delete_dispatching',None);item['owner_deleted_verified']=True;save()
 if not all(v for k,v in checks.items() if k.startswith('storage_')):raise RuntimeError('storage_owner_rls_assertion_failed')

def cleanup_storage(origin,service,sql,result,save):
 for item in result.get('storage_files',[]):
  expected=fixture_key(item['profile_id'],result['nonce'],item['label'])
  if expected!=item['key'] or item['uploader_id'] not in {u.get('id') for u in result['users']}:raise RuntimeError('storage_cleanup_namespace_guard')
  rows=metadata(sql,expected,result['nonce'],result['created_at'])
  if rows:
   if len(rows)!=1 or rows[0].get('owner_id')!=item['uploader_id'] or not rows[0].get('owned_run') or not rows[0].get('fresh'):raise RuntimeError('storage_cleanup_owner_guard')
   status,body=storage(origin,service,service,'/object/authenticated/'+BUCKET+'/'+expected)
   if status!=200 or body!=payload(result['nonce'],item['label']):raise RuntimeError('storage_cleanup_payload_guard')
   item['delete_dispatching']=True;save();status,_=storage(origin,service,service,'/object/'+BUCKET,'DELETE',{'prefixes':[expected]})
   if status not in (200,204) or metadata(sql,expected,result['nonce'],result['created_at']):raise RuntimeError('storage_delete_requires_same_object_readback')
   item.pop('delete_dispatching',None);item.pop('upload_dispatching',None)
  elif item.get('upload_dispatching'):raise RuntimeError('storage_upload_uncertain_no_absence_assumption')
  else:item.pop('delete_dispatching',None)
  item['cleanup_verified']=True;save()
