import { useCallback, useRef, useState } from "react";
import { SafeAction } from "./ui/SafeAction.tsx";
import { api } from "../lib/api.ts";
import { formatJalaliMoment } from "../lib/format.ts";
import { tomanExact } from "../lib/money.ts";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import { PosProductPicker } from "./PosProductPicker.tsx";

type Pending = {
  id:string; invoiceId:string; version:number; number:string; customer:string; warehouseId:string;
  original:string; credit:string; openedAt:string; note:string|null;
  items:Array<{id:string; label:string; amount:string; at:string}>;
};
const amount = (n:bigint) => <bdi>{tomanExact(n)} تومان</bdi>;

function ExchangeAction({body,onDone,trigger,summary,consequence,confirm,primary=false,disabled=false}:{
  body:object;onDone:(id:string)=>void;trigger:string;summary:string;consequence:string;confirm:string;primary?:boolean;disabled?:boolean;
}) {
  const request=useRef<{payload:string;key:string}|null>(null);
  const result=useRef("");
  async function run(){
    const payload=JSON.stringify(body);
    if(request.current?.payload!==payload) request.current={payload,key:crypto.randomUUID()};
    const response=await api.post<{id:string}>("/open-exchanges",{...body,confirmed:true},{idempotencyKey:request.current.key});
    result.current=response.id;
  }
  async function verify(){
    if(!request.current) return false;
    const response=await api.get<{id:string|null}>(`/open-exchanges/status/${request.current.key}`);
    result.current=response.id??"";
    return Boolean(response.id);
  }
  return <SafeAction trigger={trigger} title={trigger} triggerVariant={primary?"primary":"button"} disabled={disabled}
    summary={summary} consequence={consequence} confirmLabel={confirm} pendingLabel="در حال ثبت…"
    run={run} verify={verify} onDone={()=>onDone(result.current)}/>;
}

export function SuspendExchange({invoiceId,number,lines,reasonCode,reasonNote,warehouseId,onDone}:{
  invoiceId:string;number:string; warehouseId:string; reasonCode:string; reasonNote:string;
  lines:Array<{invoiceLineId:string;qty:string;condition?:string;restock?:boolean}>; onDone:(id:string)=>void;
}) {
  const ready=!!reasonCode && lines.length>0 && lines.every(l=>l.condition==="sellable" && l.restock && /^[1-9]\d*$/.test(l.qty));
  return <details className="solid loan-box">
    <summary>تعویض در چند نوبت · ثبت برگشت امروز</summary>
    <p>کالای سالم همین حالا قابل فروش می‌شود. مبلغ آن تا تسویه برای همین مشتری می‌ماند. امروز پولی پس نمی‌دهید.</p>
    <p>برای سایز دلخواه مشتری، رنگ و سایز را در توضیح بالا بنویسید. تحویل موقت را بعد از ثبت، از «تعویض‌های باز» انجام دهید. سبد تعویض عادی پایین ثبت نمی‌شود.</p>
    {!ready && <p>یک یا چند کالای سالم با تعداد صحیح و علت برگشت را انتخاب کنید.</p>}
    <ExchangeAction trigger="ثبت برگشت و باز نگه داشتن تعویض" disabled={!ready}
      summary={`برگشت ${lines.length} ردیف از فاکتور ${number}`} consequence="کالا فوراً به موجودی برمی‌گردد و فعلاً وجهی پرداخت نمی‌شود."
      confirm="کالا را تحویل گرفتم؛ ثبت برگشت" body={{action:"open",invoiceId,warehouseId,lines,reasonCode,reasonNote}} onDone={onDone}/>
  </details>;
}

export function OpenExchanges({branchId,initialId,refresh}:{branchId:string;initialId:string;refresh:()=>void}) {
  const [version,setVersion]=useState(0);
  const [chosen,select]=useState(initialId);
  const [query,search]=useState("");
  const [message,setMessage]=useState("");
  const load=useCallback((signal:AbortSignal)=>api.get<{cases:Pending[]}>(`/open-exchanges?branchId=${branchId}`,{signal}),[branchId]);
  const {data,error,loading}=useLatestQuery({key:branchId,version,load});
  const filter=query.trim().replace(/[۰-۹]/g,d=>String(d.charCodeAt(0)-1776));
  return <section className="solid loan-box stack" aria-label="تعویض‌های باز">
    <div className="row wrap"><strong>تعویض‌های باز {data && `(${data.cases.length})`}</strong>
      <button className="btn" type="button" disabled={loading} onClick={()=>setVersion(v=>v+1)}>تازه‌سازی</button></div>
    {message && <p role="status">{message}</p>}
    {loading && <span role="status">در حال دریافت…</span>}
    {error ? <p role="alert">فهرست دریافت نشد. دوباره تلاش کنید.</p>:null}
    {data && data.cases.length>0 && <>
      <label className="auth-field">شماره فاکتور یا نام مشتری
        <input type="search" value={query} onChange={e=>search(e.target.value)}/></label>
      {data.cases.filter(c=>`${c.number} ${c.customer}`.includes(filter)).map(c=>
        <div key={c.id} className="loan-card">
          <button type="button" className="btn loan-summary" aria-expanded={chosen===c.id} onClick={()=>select(chosen===c.id?"":c.id)}>
            <strong>فاکتور <bdi>{c.number}</bdi> · {c.customer}</strong>
            <span>{formatJalaliMoment(c.openedAt)}</span>
            <span>{c.items.length ? `${c.items.length} امانت`:"منتظر جایگزین"} · {chosen===c.id?"بستن جزئیات":"ادامه"}</span>
          </button>
          {chosen===c.id && <CasePanel key={c.id+":"+c.version} c={c} done={closed=>{
            setVersion(v=>v+1);
            setMessage(closed?`تعویض فاکتور ${c.number} تسویه شد.`:"موجودی به‌روز شد. تعویض همچنان باز است.");
            if(closed){select("");refresh();}
          }}/>}
        </div>)}
      {!data.cases.some(c=>`${c.number} ${c.customer}`.includes(filter)) && <p>تعویض بازی با این مشخصات پیدا نشد.</p>}
    </>}
  </section>;
}

function CasePanel({c,done}:{c:Pending;done:(closed:boolean)=>void}) {
  const [method,setMethod]=useState("cash");
  const [reference,setReference]=useState("");
  const [picked,setPicked]=useState<{variationId:string;label:string}|null>(null);
  const [picking,setPicking]=useState(false);
  const [pickError,setPickError]=useState("");
  const total=c.items.reduce((sum,i)=>sum+BigInt(i.amount),0n);
  const delta=total-BigInt(c.credit);
  const base={id:c.id,version:c.version,invoiceId:c.invoiceId};
  const label=delta>0n?"دریافت از مشتری":delta<0n?"بازپرداخت به مشتری":"بدون جابه‌جایی پول";
  const absolute=delta<0n?-delta:delta;
  const needsRef=delta!==0n && method!=="cash";
  async function pick(variationId:string) {
    setPicking(true);setPickError("");setPicked(null);
    try {
      const v=await api.get<{name:string;sku:string;color:string|null;size:string|null}>(`/exchanges/variation/${variationId}`);
      setPicked({variationId,label:[v.name,v.color,v.size,v.sku].filter(Boolean).join(" · ")});
    } catch {setPickError("مشخصات کالا دریافت نشد. دوباره انتخاب کنید.");}
    finally {setPicking(false);}
  }
  return <fieldset className="loan-box stack" disabled={picking}>
    <legend>تعویض فاکتور <bdi>{c.number}</bdi></legend>
    <p>برگشت به فروشگاه · {c.original} · {amount(BigInt(c.credit))}</p>
    {c.note && <p>{c.note}</p>}
    <strong>کالاهای امانی نزد مشتری</strong>
    {!c.items.length && <span>هنوز کالایی نزد مشتری نیست.</span>}
    {c.items.map(i=><div key={i.id} className="loan-summary">
      <span>{i.label} · {formatJalaliMoment(i.at)}</span>{amount(BigInt(i.amount))}
      <ExchangeAction trigger="پس گرفتم" summary={i.label} consequence="کالای سالم دوباره قابل فروش می‌شود."
        confirm="تأیید بازگشت از امانت" body={{...base,action:"takeBack",loanId:i.id}} onDone={()=>done(false)}/>
    </div>)}
    <strong>تحویل موقت یک کالا</strong>
    <PosProductPicker warehouseId={c.warehouseId} busy={picking} onPick={pick}/>
    {picked && <div className="loan-summary"><bdi>{picked.label}</bdi>
      <ExchangeAction key={picked.variationId} trigger="تحویل امانی" summary={`یک عدد ${picked.label} برای ${c.customer}`}
        consequence="از موجودی قابل فروش کم می‌شود. هنوز فروشی ثبت نمی‌شود." confirm="تحویل دادم؛ ثبت امانت"
        body={{...base,action:"issue",variationId:picked.variationId}} onDone={()=>done(false)}/>
      <button className="btn" type="button" onClick={()=>setPicked(null)}>لغو انتخاب</button></div>}
    {pickError && <p role="alert">{pickError}</p>}
    <p>جمع امانت‌ها · {amount(total)}</p>
    <strong>{label} {delta!==0n && amount(absolute)}</strong>
    {delta!==0n && <label className="auth-field">{delta<0n?"روش بازپرداخت انجام‌شده":"روش دریافت"}
      <select value={method} onChange={e=>{setMethod(e.target.value);setReference("");}}>
        <option value="cash">نقد</option><option value="card">کارت‌خوان</option><option value="transfer">کارت به کارت</option>
      </select></label>}
    {needsRef && <label className="auth-field">شماره پیگیری<input required dir="ltr" maxLength={100} value={reference} onChange={e=>setReference(e.target.value)}/></label>}
    {picked && <p role="status">ابتدا تحویل امانی را ثبت یا انتخاب را لغو کنید.</p>}
    <ExchangeAction primary trigger={c.items.length?"تسویه و قطعی کردن فروش":"بازپرداخت کامل و بستن تعویض"}
      disabled={!!picked || (needsRef && !reference.trim())}
      summary={`فاکتور ${c.number} · ${c.customer} · ${label} ${tomanExact(absolute)} تومان`}
      consequence={c.items.length?"امانت‌های نزد مشتری فروش قطعی می‌شوند. فقط اختلاف مبلغ را ثبت کنید.":"تمام مبلغ برگشت با روش انتخاب‌شده به مشتری پرداخت می‌شود."}
      confirm={delta<0n?"مبلغ را پس دادم؛ ثبت تسویه":delta>0n?"مبلغ را گرفتم؛ ثبت تسویه":"تأیید تسویه بدون وجه"}
      body={{...base,action:"close",difference:String(delta),method:delta!==0n?method:"cash",...(needsRef && {reference:reference.trim()})}}
      onDone={()=>done(true)}/>
  </fieldset>;
}
