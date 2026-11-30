import { supabase } from '../integrations/supabase/client';
/** Read old public images through current QA Storage RLS, without signed URLs. */
export function installQaImages(api:string) {
 let active=true;const urls=new Map<string,Promise<string|null>>(),created=new Set<string>();
 const pending=new WeakMap<HTMLImageElement,string>();
 const placeholder='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
 const resolve=(raw:string):Promise<string|null>=>{
  if(urls.has(raw))return urls.get(raw)!;
  const task=(async()=>{
   try{
    const u=new URL(raw,location.origin),prefix='/storage/v1/object/public/';
    if(u.origin!==api || !u.pathname.startsWith(prefix))return null;
    const parts=u.pathname.slice(prefix.length).split('/'),bucket=decodeURIComponent(parts.shift()||'');
    const path=parts.map(decodeURIComponent).join('/');
    if(!bucket || !path || !/\.(?:png|jpe?g|gif|webp|svg|avif)$/i.test(path))return null;
    const {data,error}=await supabase.storage.from(bucket).download(path);
    if(error || !data || !active)return null;
    const blob=URL.createObjectURL(data);created.add(blob);return blob;
   }catch{return null;}
  })();urls.set(raw,task);return task;
 };
 const scan=()=>{
  for(const image of document.querySelectorAll<HTMLImageElement>('img')){
   if(image.src===placeholder || image.src.startsWith('blob:'))continue;
   const raw=image.src.includes('/storage/v1/object/public/')?image.src:image.currentSrc;
   if(!raw.includes('/storage/v1/object/public/'))continue;
   pending.set(image,raw);image.removeAttribute('srcset');image.src=placeholder;
   void resolve(raw).then(blob=>{if(active&&blob&&image.isConnected&&pending.get(image)===raw&&image.src===placeholder){pending.delete(image);image.src=blob;}});
  }
  for(const el of document.querySelectorAll<HTMLElement>('[style*="/storage/v1/object/public/"]')){
   const before=el.style.backgroundImage,match=before.match(/url\(["']?([^"')]+)["']?\)/);
   if(match)void resolve(match[1]).then(blob=>{if(active&&blob&&el.style.backgroundImage===before)el.style.backgroundImage=`url("${blob}")`;});
  }
 };
 const observer=new MutationObserver(scan);observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['src','srcset','style']});scan();
 return()=>{active=false;observer.disconnect();for(const url of created)URL.revokeObjectURL(url);created.clear();urls.clear();};
}
