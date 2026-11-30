import { useCallback, useEffect, useRef, useState, type ReactNode, type MouseEvent } from 'react';
import { supabase } from '../integrations/supabase/client';
import { authMutations } from '../lib/appAuthMutations';
import { installQaImages } from './copyQaImages';
const COPY_ORIGIN = 'https://new.gorbova.by';
const COPY_API = '__GORBOVA_COPY_API_URL__';
const BROKER = 'http://127.0.0.1:8772';
const qaButton={padding:'10px 14px',border:'1px solid #b8c6df',borderRadius:8,background:'#fff',font:'inherit',cursor:'pointer',marginRight:8,marginTop:8};
const box = {fontFamily:'system-ui',padding:24,maxWidth:560,margin:'12vh auto',color:'#172033'};
export function CopyQaApplicationGate({children}:{children:ReactNode}) {
  const [ready,setReady]=useState(false),[checking,setChecking]=useState(true),[message,setMessage]=useState('');
  const [path,setPath]=useState(location.pathname);
  const popup=useRef<Window|null>(null),alive=useRef(true);
  const verify=useCallback(async()=>{
    try {
      if(location.origin!==COPY_ORIGIN || import.meta.env.VITE_SUPABASE_URL!==COPY_API) throw Error('target');
      const {data,error}=await supabase.auth.getUser();
      const u=data.user;
      if(error || !u || !u.email?.endsWith('@example.invalid') || typeof u.app_metadata?.copy_qa_run!=='string') throw Error('identity');
      const check=await (supabase.rpc as any)('copy_preview_is_qa_user',{uid:u.id});
      if(check.error || check.data!==true) throw Error('lease');
      if(alive.current) setReady(true);
    } catch { if(alive.current) setReady(false); }
    finally { if(alive.current) setChecking(false); }
  },[]);
  useEffect(()=>{if(ready)return installQaImages(COPY_API);},[ready]);
  useEffect(()=>{
    alive.current=true;void verify();
    const notification=typeof Notification==='undefined'?null:Notification;
    const previousPermission=notification?.requestPermission;
    if(notification) notification.requestPermission=()=>Promise.resolve('denied');
    const pushPrototype=typeof PushManager==='undefined'?null:PushManager.prototype;
    const previousSubscribe=pushPrototype?.subscribe;
    if(pushPrototype) pushPrototype.subscribe=()=>Promise.reject(new Error('copy_qa_push_disabled'));
    const previousPush=history.pushState.bind(history),previousReplace=history.replaceState.bind(history);
    const pathChanged=()=>setPath(location.pathname);
    history.pushState=(...args:Parameters<History['pushState']>)=>{previousPush(...args);pathChanged();};
    history.replaceState=(...args:Parameters<History['replaceState']>)=>{previousReplace(...args);pathChanged();};
    window.addEventListener('popstate',pathChanged);
    const previousOpen=window.open.bind(window);
    window.open=((url?:string|URL,target?:string,features?:string)=>{
      try {const origin=new URL(String(url||''),COPY_ORIGIN).origin;
        if(origin!==COPY_ORIGIN && origin!==BROKER){setMessage('Внешние переходы отключены на время QA.');return null;}
      }catch{return null;}
      return previousOpen(url,target,features);
    }) as typeof window.open;
    const timer=setInterval(()=>void verify(),15000);
    const {data:{subscription}}=supabase.auth.onAuthStateChange(()=>{setTimeout(()=>void verify(),0);});
    const receive=async(event:MessageEvent)=>{
      if(event.origin!==BROKER || !popup.current || event.source!==popup.current || event.data?.type!=='gorbova-copy-qa-verify')return;
      const s=event.data.verification;
      if(typeof s?.token_hash!=='string' || !s.token_hash || s.token_hash.length>16384 || typeof s?.user_id!=='string' || !/^[0-9a-f-]{36}$/.test(s.user_id))return;
      popup.current=null;
      try {
        // The existing facade owns the Web Lock through actual settle and
        // preserves return/recovery fences. No raw SDK session mutation.
        const {data,error}=await authMutations.verifyOtp({token_hash:s.token_hash,type:'magiclink'});
        if(error || data.user?.id!==s.user_id)throw Error('qa_native_identity_mismatch');
        setMessage('');await verify();
      } catch {setMessage('QA-сеанс не принят. Завершите восстановление входа или подготовьте новый сеанс у оператора.');}
    };
    window.addEventListener('message',receive);
    return()=>{alive.current=false;clearInterval(timer);subscription.unsubscribe();window.removeEventListener('message',receive);window.open=previousOpen;history.pushState=previousPush;history.replaceState=previousReplace;window.removeEventListener('popstate',pathChanged);if(notification&&previousPermission)notification.requestPermission=previousPermission;if(pushPrototype&&previousSubscribe)pushPrototype.subscribe=previousSubscribe;};
  },[verify]);
  const signOut=async()=>{setReady(false);try{await authMutations.signOut({scope:'local'});}catch{setMessage('Завершите восстановление входа перед выходом.');}};
  const open=(kind:'student'|'admin')=>{
    setMessage('Если сеанс не подготовлен, обратитесь к оператору QA.');
    popup.current=window.open(`${BROKER}/${kind}`,'gorbova-copy-qa-login','width=480,height=360');
    if(!popup.current)setMessage('Разрешите всплывающее окно для служебного QA-входа.');
  };
  if(!ready)return <main style={box}><h1>Проверка копии</h1><p>Доступ разрешён только временным QA-аккаунтам. Клиентский вход и регистрация отключены.</p>{checking?<p>Проверяем QA-сеанс…</p>:<><button style={qaButton} onClick={()=>open('student')}>QA: личный кабинет</button>{' '}<button style={qaButton} onClick={()=>open('admin')}>QA: просмотр админки</button><p role="status">{message}</p></>}</main>;
  if(/^\/(?:pay(?:\/|$)|order-payment|payment\/result)/.test(path))return <main style={box}><h1>Оплата отключена в QA</h1><p>Для проверки разделов вернитесь в приложение.</p><a href="/">На главную</a></main>;
  const block=(e:MouseEvent)=>{
    const t=e.target as HTMLElement,a=t.closest('a'),b=t.closest('button,input[type=submit]');
    const label=b?.textContent?.trim()||'';
    let outbound=false;
    if(a){try{outbound=new URL(a.getAttribute('href')||'',COPY_ORIGIN).origin!==COPY_ORIGIN;}catch{outbound=true;}}
    if(outbound || /^(?:оплатить|купить|отправить(?:\s|$)|запустить\s+рассылку|вернуть\s+деньги|списать)/iu.test(label)){
      e.preventDefault();e.stopPropagation();setMessage('Операция отключена в QA.');
    }
  };
  return <><aside style={{height:44,boxSizing:'border-box',padding:'8px 12px',background:'#e7f0ff',font:'13px system-ui',display:'flex',gap:8,alignItems:'center'}}><strong>QA · просмотр</strong><span role="status" aria-live="polite" style={{flex:1}}>{message||'Платежи/отправки выкл.'}</span><button onClick={()=>void signOut()}>Выход</button></aside><div onClickCapture={block} onSubmitCapture={e=>{e.preventDefault();e.stopPropagation();setMessage('Операция отключена в QA.');}} style={{height:'calc(100dvh - 44px)',overflow:'auto',transform:'translateZ(0)'}}>{children}</div></>;
}
