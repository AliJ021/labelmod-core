import { useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import { Money } from "../components/ui/Money.tsx";
import { JalaliInput } from "../components/ui/JalaliInput.tsx";
import { parseJalaliDate } from "../lib/report-filters.ts";
import { formatJalaliDay } from "../lib/format.ts";
import "../styles/crm.css";

type Person={id:string;name:string};
type Place=Person & {manage:boolean};
const outcomes={done:"گفت‌وگو انجام شد",retry:"تماس دوباره",issue:"مشکل باز",declined:"تمایل به ادامه ندارد",wrong:"شماره اشتباه"};
const channels={all:"همهٔ کانال‌ها",pos:"حضوری",instagram:"اینستاگرام",web:"سایت"};
const views={today:"تماس‌های امروز",late:"عقب‌افتاده",all:"همهٔ فاکتورها",finished:"پایان‌یافته"};
type Outcome=keyof typeof outcomes;
type Row={id:string;groupKey?:string;customer:string|null;seller:string;number:string;channel:keyof typeof channels;status:string;sold:string;
  due:string;outcome:Outcome|null;closed:boolean;reachable:boolean};
type Queue={matches:number;invoices?:number;policy:{delay:number;agent:string|null};assigned:boolean;today:string;agents:Person[];rows:Row[];more:boolean};
type Item={rate:boolean;mobile:string|null;branch:string;total:string;
  products:{name:string;sku:string;color:string;size:string;qty:string;returned:string;replacement:boolean;amount:string}[];
  history:{agent:string;at:string;attempt:number;outcome:Outcome;note:string;score:number|null;next:string|null}[]};
type Month={start:string;scores:{name:string;responses:number;average:string;points:number;low:number}[]};
const fa=(s:string|number)=>String(s).replace(/[0-9]/g,d=>"۰۱۲۳۴۵۶۷۸۹"[Number(d)]!);
const stamp=(s:string)=>new Date(s).toLocaleString("fa-IR",{timeZone:"Asia/Tehran",dateStyle:"medium",timeStyle:"short"});
const msg=(e:unknown)=>e instanceof Error?e.message:"ارتباط برقرار نشد.";
function useCrm<T>(body:object) {
  const key=JSON.stringify(body);
  const [result,set]=useState<{key:string;data?:T;error?:string}>();
  const [tick,refresh]=useState(0);
  useEffect(()=>{
    const c=new AbortController();
    void api.post<T>("/crm",JSON.parse(key),{signal:c.signal}).then(data=>{
      if(!c.signal.aborted)set({key,data});
    }).catch((e:unknown)=>{if(!c.signal.aborted)set({key,error:msg(e)});});
    return ()=>c.abort();
  },[key,tick]);
  const active=result?.key===key?result:undefined;
  return {data:active?.data,state:active?.error?<div role="alert">{active.error} <button type="button" className="btn"
    onClick={()=>{set(undefined);refresh(v=>v+1);}}>تلاش دوباره</button></div>:!active?<p role="status">در حال دریافت…</p>:null};
}

export function Crm(){
  const {data,state}=useCrm<{places:Place[]}>({action:"branches"});
  const [id,choose]=useState("");
  const place=data?.places.find(b=>b.id===id)??data?.places[0];
  return <section className="stack crm" dir="rtl">
    {data && data.places.length>1 && <label className="auth-field">شعبه<select value={place?.id} onChange={e=>choose(e.target.value)}>
        {data.places.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
    {state??(place?<Workspace key={place.id} place={place}/>:<p>شعبهٔ مجاز برای پیگیری ندارید.</p>)}
  </section>;
}
function Workspace({place}:{place:Place}){
  const [view,setView]=useState("today"),[channel,setChannel]=useState("all");
  const [search,submit]=useState(""),[text,type]=useState(""),[index,page]=useState(0),[picked,open]=useState("");
  const [version,refresh]=useState(0),[notice,say]=useState("");
  function reset(){page(0);open("");say("");}
  function saved(message:string){reset();refresh(n=>n+1);say(message);}
  return <>
    <div className="crm-tabs" role="group" aria-label="نمای پیگیری">
      {Object.entries({...views,...(place.manage?{month:"عملکرد ماهانه",settings:"تنظیمات"}:{})}).map(([key,title])=>
        <button type="button" className="btn" aria-pressed={key===view} key={key} onClick={()=>{reset();setView(key);}}>{title}</button>)}
    </div>
    {notice && <p role="status">{notice}</p>}
    {view==="month"?<Scores branchId={place.id}/>:<>
      {view!=="settings" && <form className="crm-search" onSubmit={e=>{e.preventDefault();reset();submit(text.trim());}}>
        <input aria-label="جست‌وجوی فاکتور" maxLength={80} placeholder="شماره فاکتور، نام یا موبایل" value={text} onChange={e=>type(e.target.value)}/>
        <select aria-label="کانال فروش" value={channel} onChange={e=>{reset();setChannel(e.target.value);}}>
          {Object.entries(channels).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select>
        <div className="crm-tabs"><button className="btn" type="submit">جست‌وجو</button>
        {search && <button className="btn" type="button" onClick={()=>{reset();submit("");type("");}}>پاک کردن</button>}</div></form>}
      <Results key={version} {...{view,channel,place,search,index,page,picked,open,saved}}/>
    </>}
  </>;
}
function Results({view,channel,place,search,index,page,picked,open,saved}:{view:string;channel:string;place:Place;search:string;
  index:number;page:(n:number)=>void;picked:string;open:(id:string)=>void;saved:(s:string)=>void}){
  const branchId=place.id;
  const {data,state}=useCrm<Queue>({action:"list",branchId,view:view==="settings"?"today":view,channel,search,offset:index*25});
  if(!data)return state;
  if(view==="settings")return <Policy {...{data,branchId,saved}}/>;
  const groups=new Map<string,Row[]>();
  for (const row of data.rows){
    const key=(view==="today"?row.groupKey:null)??row.id;
    groups.set(key,[...(groups.get(key)??[]),row]);
  }
  return <section className="solid crm-list">
    <div className="crm-band"><strong><span className="crm-count">{fa(data.matches??data.rows.length)}</span> {view==="today"?"مشتری · "+fa(data.invoices??data.rows.length)+" فاکتور":"فاکتور"} · {place.name} · {formatJalaliDay(data.today)}</strong>
      <small>تماس نخست {data.policy.delay?fa(data.policy.delay)+" روز پس از خرید":"در روز خرید"}</small></div>
    {!data.assigned && <p>تماس‌های این شعبه به کارشناس دیگری سپرده شده است.</p>}
    {!data.rows.length && <p className="crm-empty">{view==="today"?"برای امروز تماسی در این فهرست نمانده است.":"فاکتوری با این شرایط پیدا نشد."}</p>}
    {[...groups].map(([key,rows])=>{
      const r=rows[0]!;
      const expanded=rows.some(row=>picked===row.id);
      const current=rows.find(row=>picked===row.id);
      return <article key={key}>
      <button className="crm-row" type="button" aria-expanded={expanded} onClick={()=>open(expanded?"":r.id)}>
        <span><strong>{r.customer||"بدون نام"}</strong><small>{rows.length>1?fa(rows.length)+" خرید · ":""}فاکتور <bdi>{fa(r.number)}</bdi> · {channels[r.channel]}{r.status==="returned"?" · برگشت کامل":r.status==="partially_returned"?" · برگشت بخشی":""}</small></span>
        <span>{r.seller}<small>{stamp(r.sold)}</small></span>
        <span className="crm-stage">{!r.reachable?"بدون شماره":r.outcome?outcomes[r.outcome]:"تماس نخست"}
          {!r.closed && r.reachable && <small>{r.due===data.today?"امروز":formatJalaliDay(r.due)}</small>}</span>
        <b aria-hidden="true">{expanded?"−":"+"}</b></button>
      {expanded && rows.length>1 && <div className="crm-tabs" aria-label="خریدهای این مشتری">
        {rows.map(item=><button type="button" className="btn" aria-pressed={picked===item.id} key={item.id} onClick={()=>open(item.id)}>
          فاکتور <bdi>{fa(item.number)}</bdi> · {channels[item.channel]} · {item.seller}</button>)}
      </div>}
      {current && <Detail key={current.id} r={current} {...{branchId,saved}} queue={data}/>}
    </article>;})}
    <div className="crm-band">{index>0 && <button className="btn" onClick={()=>{open("");page(index-1);}}>صفحهٔ قبل</button>}
      {data.more && <button className="btn" onClick={()=>{open("");page(index+1);}}>صفحهٔ بعد</button>}</div>
  </section>;
}
type Action={branchId:string;saved:(s:string)=>void};
function useSave(saved:Action["saved"]){
  const [busy,wait]=useState(false),[error,fail]=useState("");
  async function send(body:object,success:string){
    wait(true);fail("");
    try{await api.post("/crm",body);saved(success);}
    catch(e){fail(msg(e));}finally{wait(false);}
  }
  return {busy,send,error:error?<p role="alert">{error}</p>:null};
}
function Detail({branchId,r,saved,queue}:Action & {r:Row;queue:Queue}){
  const target={branchId,invoiceId:r.id};
  const {data,state}=useCrm<Item>({...target,action:"detail"});
  const {send,error,busy}=useSave(saved);
  const [outcome,set]=useState<Outcome|"">(""),[note,write]=useState(""),[score,rate]=useState<number|null>(null),[date,choose]=useState("");
  const follow=outcome==="retry"||outcome==="issue";
  const parsed=parseJalaliDate(date),next=follow&&parsed.kind==="ok"?parsed.iso:null;
  if(!data)return state;
  const valid=outcome && (!follow || (next && next>queue.today)) && (outcome!=="issue"||note.trim());
  return <div className="crm-detail stack">
    <div className="crm-band">
      {r.reachable && data.mobile && <a className="btn btn--primary" href={"tel:"+data.mobile}>تماس با <bdi dir="ltr">{data.mobile}</bdi></a>}
      <span>مبلغ فاکتور اصلی <Money rial={BigInt(data.total)}/></span>
    </div>
    {data.products.map((p,i)=><div className="crm-product" key={i}>
      <span>{p.replacement?"جایگزین · ":""}{p.name}<small><bdi>{p.sku}</bdi> · {p.color} · <bdi>{p.size}</bdi></small></span>
      <span>{fa(p.qty)} عدد{Number(p.returned)>0?" · "+fa(p.returned)+" برگشتی":""}</span><Money rial={BigInt(p.amount)}/></div>)}
    {data.history.map(h=><section key={h.attempt} className="crm-history"><strong>{outcomes[h.outcome]} {h.score?fa(h.score)+" از ۵":""}</strong>
      <small>{h.agent} · {stamp(h.at)} {h.next?" · پیگیری "+formatJalaliDay(h.next):""}</small><div dir="auto">{h.note}</div></section>)}
    {queue.assigned && r.reachable && !r.closed && <form className="stack" onSubmit={e=>{
      e.preventDefault();if(!valid||busy)return;
      void send({...target,action:"call",version:data.history[0]?.attempt??0,note,outcome,next,score:outcome==="done"?score:null},
        "نتیجهٔ تماس فاکتور "+fa(r.number)+" ثبت شد.");}}>
      <label className="auth-field">نتیجهٔ تماس<select value={outcome} onChange={e=>{set(e.target.value as Outcome);rate(null);}}>
        <option value="">انتخاب کنید</option>{Object.entries(outcomes).map(([key,title])=><option value={key} key={key}>{title}</option>)}</select></label>
      {follow && <div className="crm-follow-date">تاریخ پیگیری بعدی · پس از امروز<JalaliInput aria-label="تاریخ پیگیری بعدی" value={date} onValue={choose}/>
        {date && (!next||next<=queue.today) && <small role="alert">یک روز بعد از امروز انتخاب کنید.</small>}</div>}
      {data.rate && outcome==="done" && <fieldset><legend>امتیاز مشتری به {r.seller} · اختیاری</legend>
        <div className="crm-tabs">{[1,2,3,4,5].map(n=><button type="button" className="btn" key={n} aria-pressed={score===n}
          onClick={()=>rate(n===score?null:n)}>{fa(n)}</button>)}</div><small>۱ ضعیف تا ۵ عالی · برای حذف، دوباره انتخاب کنید.</small></fieldset>}
      <label className="auth-field">نظر مشتری و شرح تماس {outcome==="issue"?"(الزامی)":"(اختیاری)"}
        <textarea value={note} rows={3} maxLength={1500} onChange={e=>write(e.target.value)}/></label>
      {error}<button className="btn btn--primary" disabled={!valid||busy}>ثبت نتیجهٔ تماس</button>
    </form>}
  </div>;
}
function Policy({data,branchId,saved}:Action & {data:Queue}){
  const [days,edit]=useState(String(data.policy.delay)),[agent,select]=useState(data.policy.agent??"");
  const {busy,send,error}=useSave(saved);
  return <form className="solid crm-detail stack" onSubmit={e=>{e.preventDefault();void send({action:"policy",branchId,delay:Number(days),agent:agent||null},"تنظیمات این شعبه ذخیره شد.");}}>
    <label className="auth-field">چند روز پس از خرید تماس بگیریم؟<input required type="number" min={0} max={365} value={days} onChange={e=>edit(e.target.value)}/></label>
    <small>صفر یعنی همان روز خرید. تاریخ تماس‌های بعدی که قبلاً ثبت شده‌اند حفظ می‌شود.</small>
    <label className="auth-field">مسئول تماس‌های شعبه<select value={agent} onChange={e=>select(e.target.value)}>
      <option value="">همهٔ کارشناسان مجاز</option>{data.agents.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
    {error}<button className="btn btn--primary" disabled={busy}>ذخیره تنظیمات</button></form>;
}
function Scores({branchId}:{branchId:string}){
  const [ago,set]=useState(0);
  const {data,state}=useCrm<Month>({action:"month",branchId,ago});
  return <section className="solid stack crm-detail">
    <div className="crm-band"><button className="btn" disabled={ago>=23} onClick={()=>set(ago+1)}>ماه قبل</button>
      {data && <strong>{new Date(data.start).toLocaleDateString("fa-IR",{year:"numeric",month:"long"})}</strong>}
      <button className="btn" disabled={!ago} onClick={()=>set(ago-1)}>ماه بعد</button></div>
    <small>هر فاکتور یک رأی در ماه ثبت تماس دارد. امتیازها برای بررسی پاداش هستند و حقوق را تغییر نمی‌دهند.</small>
    {state}{data?.scores.map((a,i)=><div className="crm-product" key={i}><strong>{a.name}</strong>
      <span>{fa(a.average)} از ۵ · {fa(a.responses)} نظر<small>{fa(a.low)} امتیاز ۱ یا ۲</small></span><b>{fa(a.points)} امتیاز</b></div>)}
    {data && !data.scores.length && <p>هنوز امتیازی برای این ماه ندارید.</p>}</section>;
}
