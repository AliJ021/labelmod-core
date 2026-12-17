import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api.ts";
import { pos } from "../lib/pos.ts";
import { session } from "../lib/session.ts";
import { rialFromTomanInput } from "../lib/money.ts";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import { HelpHint } from "../components/ui/HelpHint.tsx";
import { Field, Button } from "../components/ui/Controls.tsx";
import { AmountInput } from "../components/ui/AmountInput.tsx";

type Choice = {code:string; name:string; enabled:boolean};
type Entry = {id:string; number:string; description:string; reversed:boolean};
type Line = {key:string; code:string; side:"debit"|"credit"; amount:string};
const newLine = (side:Line["side"]):Line => ({key:crypto.randomUUID(),code:"",side,amount:""});
const initialLines = () => [newLine("debit"),newLine("credit")];
const failure = (e:unknown) => e instanceof ApiError ? e.message : "ارتباط برقرار نشد. دوباره تلاش کنید.";

export function ManualJournal({currentUserId}: {currentUserId: string}) {
  const [allowed,setAllowed]=useState(false);
  const [opened,setOpened]=useState(false);
  useEffect(()=>{
    const abort=new AbortController();
    void session.can("journal.manual",{signal:abort.signal}).then(r=>{if(!abort.signal.aborted)setAllowed(r.verdict==="allow");}).catch(()=>{});
    return ()=>abort.abort();
  },[]);
  return allowed ? <details className="solid pad journal-editor" onToggle={e=>{if(e.currentTarget.open)setOpened(true);}}><summary>سند دستی حسابداری</summary>{opened && <JournalForm key={currentUserId} currentUserId={currentUserId} />}</details> : null;
}

function JournalForm({currentUserId}: {currentUserId: string}) {
  const [branch,setBranch]=useState("");
  const [version,refresh]=useState(0);
  const [pages,setPages]=useState<string[]>([]);
  const before=pages.at(-1) ?? "";
  const [lines,setLines]=useState<Line[]>(initialLines);
  const [reason,setReason]=useState("");
  const [reverse,setReverse]=useState("");
  const [note,setNote]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const retry=useRef({payload:"",id:""});
  const options=useLatestQuery({key:"manual-options",load:useCallback(async(signal:AbortSignal)=>{
    const [scope,permission]=await Promise.all([pos.branches({signal}),session.can("journal.manual.configure",{signal})]);
    return {branches:scope.branches,configure:permission.verdict==="allow"};
  },[])});
  const branchId=branch || options.data?.branches[0]?.id || "";
  const journals=useLatestQuery({key:`${branchId}/${before}`,version,load:useCallback(async(signal:AbortSignal)=>
    branchId ? api.get<{choices:Choice[];entries:Entry[];next?:string|null}>(`/manual-journals?branchId=${encodeURIComponent(branchId)}${before ? `&before=${encodeURIComponent(before)}` : ""}`,{signal})
    : {choices:[],entries:[],next:null},[branchId,before])});
  const choices=journals.data?.choices ?? [];
  const active=choices.filter(c=>c.enabled);
  const ready=!!branchId && !!journals.data && !journals.loading && !journals.error;
  const legs=lines.map(l=>({code:l.code,side:l.side,amount:rialFromTomanInput(l.amount)?.toString() ?? "0"}));
  const balance=legs.reduce((n,l)=>n+(l.side==="debit"?1n:-1n)*BigInt(l.amount),0n);
  const valid=reason.trim().length>=3 && (!!reverse || (legs.every(l=>active.some(c=>c.code===l.code)&&BigInt(l.amount)>0n)
    && new Set(legs.map(l=>l.code)).size>=2 && balance===0n));
  function edit(key:string,patch:Partial<Line>){setLines(rows=>rows.map(l=>l.key===key?{...l,...patch}:l));}
  async function submit(){
    if(lock.current || !ready || !valid)return;
    const body={branchId,reason:reason.trim(),...(reverse?{reverseId:reverse}:{legs})};
    const payload=JSON.stringify(body);
    lock.current=true;setBusy(true);setError("");setNote("");
    try{
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)));
      const fingerprint = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
      const storageKey = "labelmod.manual-journal." + currentUserId + "." + fingerprint;
      if (retry.current.payload !== payload) retry.current = {payload, id: crypto.randomUUID()};
      try {
        retry.current.id = sessionStorage.getItem(storageKey) || retry.current.id;
        sessionStorage.setItem(storageKey, retry.current.id);
      } catch { /* Still keep the same key in memory if storage is unavailable. */ }
      await api.post("/manual-journals",{...body,requestId:retry.current.id});
      setNote(reverse?"سند برگشت ثبت شد.":"سند ثبت شد.");setReverse("");setReason("");setLines(initialLines());
      try { sessionStorage.removeItem(storageKey); } catch { /* Storage is optional. */ }
      retry.current={payload:"",id:""};if(!reverse)setPages([]);refresh(v=>v+1);
    }catch(e){setError(failure(e));}finally{lock.current=false;setBusy(false);}
  }
  async function toggle(c:Choice){
    if(lock.current)return;
    lock.current=true;setBusy(true);setError("");setNote("");
    try{await api.post("/manual-journals/accounts",{code:c.code,enabled:!c.enabled});refresh(v=>v+1);}
    catch(e){setError(failure(e));}finally{lock.current=false;setBusy(false);}
  }
  return <div className="stack">
    <Field label="شعبه"><select disabled={busy} value={branchId} onChange={e=>{setBranch(e.target.value);setPages([]);setReverse("");setReason("");setLines(initialLines());}}>
      {options.data?.branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
    {(options.error || journals.error || error) && <p role="alert">{error || failure(options.error || journals.error)}</p>}
    {note && <p role="status">{note}</p>}
    {ready && options.data?.configure && <details className="journal-options"><summary>انتخاب حساب‌های مجاز فروشگاه</summary>
      {choices.map(c=><label key={c.code}><input type="checkbox" checked={c.enabled} disabled={busy || journals.loading} onChange={()=>void toggle(c)} /> {c.code} · {c.name}</label>)}</details>}
    {ready && !active.length && <p>برای شروع، حسابدار باید حساب‌های مجاز را انتخاب کند.</p>}
    <form className="stack" onSubmit={e=>{e.preventDefault();void submit();}}>
      <fieldset disabled={busy || !ready}><legend>{reverse?"برگشت سند دستی":"ثبت سند امروز"} <HelpHint label="سند دستی">مثلاً هزینهٔ پیک در حساب تبلیغات ثبت شده است. حساب درست را بدهکار و حساب قبلی را به همان مبلغ بستانکار کنید. دلیل را بنویسید.</HelpHint></legend>
      {!reverse && lines.map((l,i)=><div className="journal-line" key={l.key}>
        <Field label={`حساب سطر ${i+1}`}><select value={l.code} onChange={e=>edit(l.key,{code:e.target.value})}><option value="">انتخاب حساب</option>{active.map(c=><option key={c.code} value={c.code}>{c.name} · {c.code}</option>)}</select></Field>
        <Field label={`طرف سطر ${i+1}`}><select value={l.side} onChange={e=>edit(l.key,{side:e.target.value as Line["side"]})}><option value="debit">بدهکار</option><option value="credit">بستانکار</option></select></Field>
        <Field label={`مبلغ سطر ${i+1} (تومان)`}><AmountInput value={l.amount} onChange={e=>edit(l.key,{amount:e.target.value})} /></Field>
        {lines.length>2 && <Button type="button" onClick={()=>setLines(rows=>rows.filter(r=>r.key!==l.key))}>حذف سطر {i+1}</Button>}</div>)}
      {!reverse && lines.length<50 && <Button type="button" onClick={()=>setLines(rows=>[...rows,newLine("debit")])}>افزودن سطر</Button>}
      {reverse && <p>برگشت سند {journals.data?.entries.find(e=>e.id===reverse)?.number} با سطرهای معکوس ثبت می‌شود. <Button type="button" onClick={()=>setReverse("")}>انصراف</Button></p>}
      <Field label="دلیل اصلاح"><input value={reason} maxLength={500} onChange={e=>setReason(e.target.value)} /></Field>
      {!reverse && balance!==0n && <p role="status">جمع بدهکار و بستانکار باید برابر باشد.</p>}
      <Button type="submit" disabled={!valid}>{reverse?"ثبت برگشت":"ثبت سند"}</Button></fieldset>
    </form>
    {journals.data?.entries.map(e=><p key={e.id}>{e.number} · {e.description} {e.reversed?"· برگشت خورده":<Button type="button" disabled={busy} onClick={()=>{setReverse(e.id);setReason("");setNote("");}}>برگشت سند {e.number}</Button>}</p>)}
    {(pages.length > 0 || journals.data?.next) && <nav aria-label="صفحات اسناد دستی">
      {pages.length > 0 && <Button type="button" disabled={busy || !!reverse} onClick={()=>setPages(p=>p.slice(0,-1))}>اسناد جدیدتر</Button>}
      {journals.data?.next && <Button type="button" disabled={!ready || busy || !!reverse} onClick={()=>{
        const cursor=journals.data?.next;
        if(cursor)setPages(p=>[...p,cursor]);
      }}>اسناد قدیمی‌تر</Button>}
    </nav>}
  </div>;
}
