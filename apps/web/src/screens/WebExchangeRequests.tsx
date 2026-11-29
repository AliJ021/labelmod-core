import {useState} from "react";
import {api} from "../lib/api.ts";
import {toman} from "../lib/money.ts";

interface Request {
  id:string;number:string;actor:string;
  lines:{side:string;name:string;sku:string;qty:string;restock:boolean|null;condition:string|null}[];
  quote:{returnedValue:string;replacementValue:string;collectAmount:string;refundAmount:string};
  settlement:{reasonCode:string;reasonNote?:string;collectMethod?:string;collectReference?:string;refundMethod?:string;refundReference?:string;
    splitRefund?:{legs:{method:string;amount:string;reference?:string}[]}};
}
export function WebExchangeRequests({branchId}:{branchId:string}){
  const [rows,setRows]=useState<Request[]>([]),[current,select]=useState<Request|null>(null);
  const [note,setNote]=useState(""),[message,setMessage]=useState(""),[busy,setBusy]=useState(false);
  async function load(){
    setBusy(true);select(null);
    try{const {items}=await api.get<{items:Request[]}>("/web-exchange-requests?"+new URLSearchParams({branchId}));
      setRows(items);setMessage(items.length?"":"درخواست تعویضی در انتظار نیست.");}
    catch(e){setMessage(e instanceof Error?e.message:"خطا در خواندن درخواست‌ها");}finally{setBusy(false);}
  }
  async function decide(decision:"approved"|"rejected"){
    if(!current || note.trim().length<3 || busy)return;
    setBusy(true);
    try{await api.post("/web-exchange-requests/"+current.id+"/decision",{decision,reason:note.trim()});
      setRows(r=>r.filter(x=>x.id!==current.id));select(null);
      setMessage(decision==="approved"?"تعویض روی همان شمارهٔ فاکتور ثبت شد.":"درخواست رد شد.");}
    catch(e){setMessage(e instanceof Error?e.message:"نتیجه را دوباره بررسی کنید.");}finally{setBusy(false);}
  }
  const money=(n:string)=>toman(BigInt(n))+" تومان";
  return <section className="solid pad stack"><h3>درخواست‌های تعویض فروش سایت</h3>
    <button type="button" className="btn" disabled={busy || !branchId} onClick={()=>void load()}>نمایش تعویض‌های منتظر تأیید</button>
    <p role="status">{message}</p>
    {rows.map(r=><button type="button" className="btn" key={r.id} disabled={busy} onClick={()=>{select(r);setNote("");setMessage("");}}>فاکتور {r.number} · {r.actor}</button>)}
    {current && <div className="stack"><h4>فاکتور {current.number}</h4>
      <ul>{current.lines.map((l,i)=><li key={i}>{l.side==="return"?"برگشتی":"جایگزین"} · {l.name} · {l.sku} · {l.qty} عدد
        {l.side==="return" && (l.restock ? l.condition==="defective"?" · معیوب":" · بازگشت به انبار":" · بدون بازگشت به انبار")}</li>)}</ul>
      <p>ارزش برگشتی {money(current.quote.returnedValue)} · ارزش جایگزین {money(current.quote.replacementValue)}</p>
      <p>دریافت اختلاف {money(current.quote.collectAmount)} {BigInt(current.quote.collectAmount)>0n && [current.settlement.collectMethod,current.settlement.collectReference].filter(Boolean).join(" · ")}</p>
      <p>بازپرداخت {money(current.quote.refundAmount)} {BigInt(current.quote.refundAmount)>0n && (current.settlement.splitRefund?.legs.map(l=>[l.method,money(l.amount),l.reference].filter(Boolean).join(" · ")).join("، ") || [current.settlement.refundMethod,current.settlement.refundReference].filter(Boolean).join(" · "))}</p>
      <p>علت درخواست · {current.settlement.reasonNote||current.settlement.reasonCode}</p>
      <p>پس از بررسی تحویل کالا و تسویهٔ واقعی، تعویض را در شیفت باز خود ثبت کنید.</p>
      <label>دلیل تصمیم<input value={note} maxLength={500} disabled={busy} onChange={e=>setNote(e.target.value)}/></label>
      <div className="row"><button type="button" className="btn btn--primary" disabled={busy || note.trim().length<3} onClick={()=>void decide("approved")}>تأیید و ثبت تعویض</button>
      <button type="button" className="btn" disabled={busy || note.trim().length<3} onClick={()=>void decide("rejected")}>رد درخواست</button></div>
    </div>}
  </section>;
}
