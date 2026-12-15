import { useCallback, useRef, useState } from "react";
import { api, ApiError } from "../lib/api.ts";
import { pos } from "../lib/pos.ts";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import { ActionKeys, actionFor } from "../lib/action-key.ts";
import { exactTomanInput, rialFromExactTomanInput, tomanExact } from "../lib/money.ts";
import { formatJalali, formatCount } from "../lib/format.ts";
import { jalaliInputOf, parseJalaliDate } from "../lib/report-filters.ts";
import { AmountInput } from "./ui/AmountInput.tsx";
import { JalaliInput } from "./ui/JalaliInput.tsx";

interface Batch {
  id:string; number:string|null; status:"posted"|"draft"; matchedWorkflow:boolean;
  terminal:string; bank:string; from:string; to:string;
  gross:string; fee:string; expected:string; received:string|null; remaining:string;
  deposits:Array<{on:string;amount:string;ref:string}>;
}
const money = (value:string|bigint) => tomanExact(BigInt(value))+" تومان";
const message = (err:unknown) => err instanceof ApiError ? err.message :
  "ارتباط برقرار نشد. پیش از تلاش دوباره، فهرست واریزها را تازه کنید.";

export function BankDeposits() {
  const load = useCallback((signal:AbortSignal)=>pos.branches({signal}),[]);
  const [revision,setRevision] = useState(0);
  const q = useLatestQuery({key:"deposit-branches",version:revision,load});
  const [selected,setSelected] = useState("");
  const branches = q.data?.branches ?? [];
  const branch = branches.find(b=>b.id===selected) ?? branches[0];
  if(q.loading) return <p role="status">در حال دریافت شعبه‌ها…</p>;
  if(!branch) return <p role="alert">{q.error ? message(q.error) : "شعبه‌ای در دسترس نیست."}
    <button type="button" className="btn" onClick={()=>setRevision(n=>n+1)}>تلاش دوباره</button></p>;
  return <section className="stack bank-match">
    <div className="solid pad stack">
      <h2>تطبیق واریزی بانک</h2>
      <p>مبلغ و تاریخ را از گردش بانک بخوانید. محاسبهٔ سررسیدها فقط فهرست را آماده می‌کند و ماندهٔ بانک را تغییر نمی‌دهد. اگر واریز را قبلاً دستی وارد کرده‌اید، دوباره ثبت نکنید.</p>
      {branches.length>1 ? <label>شعبه<select value={branch.id} onChange={e=>setSelected(e.target.value)}>
        {branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></label> : <strong>{branch.name}</strong>}
    </div>
    <DepositList key={branch.id} branchId={branch.id}/>
  </section>;
}

function DepositList({branchId}:{branchId:string}) {
  const [revision,setRevision]=useState(0);
  const [note,setNote]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [selected,setSelected]=useState("");
  const load=useCallback((signal:AbortSignal)=>api.get<{today:string;rows:Batch[]}>(
    "/treasury/deposits?"+new URLSearchParams({branchId}),{signal}),[branchId]);
  const q=useLatestQuery({key:branchId,version:revision,load});
  const refresh=(text="")=>{setSelected("");setError("");setNote(text);setRevision(n=>n+1);};
  async function prepare(){
    setBusy(true);setNote("");setError("");
    try {
      const result=await api.post<{prepared:number;skipped:{account:string;skipped:string}[]}>(
        "/treasury/deposits/prepare",{branchId},{idempotencyKey:crypto.randomUUID()});
      refresh([result.prepared ? formatCount(result.prepared)+" دوره آماده شد." : "دورهٔ تازه‌ای آماده نشد.",
        ...result.skipped.map(r=>r.account+" · "+r.skipped)].join(" "));
    } catch(err){setError(message(err));} finally {setBusy(false);}
  }
  const pending=q.data?.rows.filter(r=>r.status==="draft") ?? [];
  const history=q.data?.rows.filter(r=>r.status==="posted") ?? [];
  return <>
    <div className="row">
      <button className="btn btn--primary" type="button" disabled={!q.data || busy || !!selected}
        onClick={()=>void prepare()}>{busy ? "در حال محاسبه…" : "محاسبهٔ سررسیدها"}</button>
      <button className="btn" type="button" disabled={busy || q.loading || !!selected} onClick={()=>refresh()}>تازه‌سازی</button>
    </div>
    {note && <p role="status">{note}</p>}
    {(error || q.error) && <p role="alert">{error || message(q.error)}</p>}
    {q.loading && <p role="status">در حال بررسی واریزها…</p>}
    {q.data && <>
      <h3>در انتظار تطبیق · {formatCount(pending.length)}</h3>
      {pending.length===0 ? <p>دورهٔ بازی در فهرست نیست. برای بررسی پرداخت‌های جدید «محاسبهٔ سررسیدها» را بزنید.</p> :
        <p>ماندهٔ مورد انتظار · {money(pending.reduce((n,r)=>n+BigInt(r.remaining),0n))}</p>}
      {pending.map(row=><article key={row.id} className="solid pad stack">
        <h3>{row.terminal} ← {row.bank}</h3>
        <span>{formatJalali(row.from)} تا {formatJalali(row.to)}</span>
        <dl className="deposit-values">
          <div><dt>پس از کسر مرجوعی</dt><dd>{money(row.gross)}</dd></div>
          <div><dt>کارمزد قرارداد</dt><dd>{money(row.fee)}</dd></div>
          <div><dt>واریز مورد انتظار</dt><dd>{money(row.expected)}</dd></div>
          <div><dt>تأییدشده</dt><dd>{money(row.received ?? "0")}</dd></div>
        </dl>
        <strong>{row.deposits.length ? "کسری قابل پیگیری" : "ماندهٔ واریز"} · {money(row.remaining)}</strong>
        <History row={row}/>
        {selected===row.id ?
          <ConfirmDeposit row={row} branchId={branchId} today={q.data!.today} refresh={refresh} cancel={()=>setSelected("")}/> :
          <button type="button" className="btn" disabled={busy || !!selected} onClick={()=>{setSelected(row.id);setNote("");}}>
            {row.deposits.length ? "ثبت واریز بعدی" : "بررسی و ثبت واریز"}</button>}
      </article>)}
      <details className="solid pad"><summary>تسویه‌های بسته‌شده · ۳۰ مورد اخیر</summary>
        {history.length===0 && <p>تسویه‌ای ثبت نشده است.</p>}
        {history.map(row=><article key={row.id} className="stack pad">
          <strong>{row.number} · {row.terminal} ← {row.bank}</strong>
          <p>{formatJalali(row.from)} تا {formatJalali(row.to)} · {money(row.expected)}</p>
          {row.matchedWorkflow ? <History row={row}/> : <small>ثبت قبلی دفتر · فقط خواندنی</small>}
        </article>)}
      </details>
    </>}
  </>;
}

function History({row}:{row:Batch}){
  return <>{row.deposits.map(d=><p key={d.ref}>{formatJalali(d.on)} · {money(d.amount)} · پیگیری <bdi>{d.ref}</bdi></p>)}</>;
}

function ConfirmDeposit({row,branchId,today,refresh,cancel}:{
  row:Batch;branchId:string;today:string;refresh:(text?:string)=>void;cancel:()=>void;
}){
  const [raw,setRaw]=useState("");
  const [date,setDate]=useState(jalaliInputOf(today));
  const [ref,setRef]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [checked,setChecked]=useState(false);
  const [keys]=useState(()=>new ActionKeys());
  const lock=useRef(false);
  const on=parseJalaliDate(date);
  const amount=rialFromExactTomanInput(raw);
  const validDate=on.kind==="ok" && on.iso>=row.from && on.iso<=today;
  const validRef=/^[0-9۰-۹٠-٩a-zA-Z -]+$/.test(ref) && !!ref.replace(/[ -]/g,"");
  const validAmount=amount!==null && amount>0n && amount<=BigInt(row.remaining);
  const ready=validDate && validRef && validAmount && checked;
  async function confirm(){
    if(!ready || lock.current || on.kind!=="ok" || amount===null) return;
    lock.current=true;setBusy(true);setError("");
    const body={branchId,remaining:row.remaining,amount:amount.toString(),reference:ref.trim(),on:on.iso};
    const action=actionFor("bank.deposit",{id:row.id,...body});
    try {
      await api.post("/treasury/deposits/"+row.id+"/confirm",body,{idempotencyKey:keys.keyFor(action)});
      refresh("واریز "+money(amount)+" به "+row.bank+" ثبت شد.");
    } catch(err){setError(message(err));} finally {lock.current=false;setBusy(false);}
  }
  return <fieldset disabled={busy} className="stack deposit-form">
    <legend>واریز واقعی به {row.bank}</legend>
    <label>مبلغ این واریز (تومان)<AmountInput inputMode="decimal" value={raw}
      onChange={e=>{setRaw(e.target.value);setChecked(false);}}/></label>
    <button className="btn" type="button" onClick={()=>{setRaw(exactTomanInput(row.remaining));setChecked(false);}}>کل مانده واریز شده</button>
    {raw && !validAmount && <p role="alert">مبلغ باید مثبت و حداکثر برابر مانده باشد.</p>}
    <label>شماره پیگیری بانک<input dir="ltr" value={ref} maxLength={60}
      onChange={e=>{setRef(e.target.value);setChecked(false);}}/></label>
    {ref && !validRef && <p role="alert">شماره پیگیری را با رقم یا حروف انگلیسی وارد کنید.</p>}
    <div>تاریخ واریز<JalaliInput aria-label="تاریخ واریز" value={date} onValue={v=>{setDate(v);setChecked(false);}}/></div>
    {!validDate && <p role="alert">تاریخ معتبر از شروع دوره تا امروز انتخاب کنید.</p>}
    {validAmount && <strong>مانده پس از ثبت · {money(BigInt(row.remaining)-amount)}</strong>}
    <label className="row"><input type="checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/>
      با گردش بانک تطبیق دادم و این واریز قبلاً ثبت نشده است.</label>
    {error && <p role="alert">{error} <button type="button" className="btn" onClick={()=>refresh()}>بازخوانی واریزها</button></p>}
    <div className="row">
      <button type="button" className="btn btn--primary" disabled={!ready || busy} onClick={()=>void confirm()}>
        {busy ? "در حال ثبت…" : "تأیید و ثبت در بانک"}</button>
      <button type="button" className="btn" onClick={cancel}>انصراف</button>
    </div>
  </fieldset>;
}
