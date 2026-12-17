import { useCallback, useRef, useState } from "react";
import { api, ApiError } from "../lib/api.ts";
import { ActionKeys, actionFor } from "../lib/action-key.ts";
import { exactTomanInput, rialFromExactTomanInput, tomanExact } from "../lib/money.ts";
import { people } from "../lib/people.ts";
import type { Branch } from "../lib/pos.ts";
import { treasury } from "../lib/treasury.ts";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import { AmountInput } from "./ui/AmountInput.tsx";

interface Receipt {
  id: string; number: string; occurredAt: string; account: string; refNo: string | null;
  amount: string; available: string;
}
interface Sale { id: string; number: string; due: string; occurredAt: string }
const date = (value:string) => new Date(value).toLocaleDateString("fa-IR", {timeZone:"Asia/Tehran"});
const money = (value:string | bigint) => tomanExact(BigInt(value)) + " تومان";
const message = (err:unknown) => err instanceof ApiError ? err.message : "نتیجه مشخص نیست. پیش از دریافت دوباره، وضعیت رسید را بررسی کنید.";

export function CustomerReceipts({ branches, onDone }: { branches:Branch[]; onDone:(note:string)=>void }) {
  const [branch, setBranch] = useState(branches[0]?.id ?? "");
  const [search, setSearch] = useState("");
  const [customer, setCustomer] = useState<{id:string; name:string} | null>(null);
  const load = useCallback((signal:AbortSignal) => people.customers(search,{signal}),[search]);
  const q = useLatestQuery({key:search, load, enabled:!customer && search.trim().length>=2, delay:250});
  return <section className="stack customer-receipts">
    {branches.length>1 && <label>شعبه<select value={branch} onChange={e=>setBranch(e.target.value)}>
      {branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></label>}
    {customer ? <>
      <div className="row"><strong>{customer.name}</strong>
        <button type="button" className="btn" onClick={()=>{setCustomer(null);setSearch("");}}>تغییر مشتری</button></div>
      <CreditSettlement key={branch+customer.id} branchId={branch} customerId={customer.id}
        onDone={note=>{setCustomer(null);setSearch("");onDone(note);}} />
    </> : <>
      <label>نام یا شماره مشتری<input value={search} onChange={e=>setSearch(e.target.value)} placeholder="حداقل دو حرف یا رقم" /></label>
      {q.loading ? <span role="status">در حال جست‌وجو…</span> : q.error ? <p role="alert">{message(q.error)}</p>
        : q.data?.customers.map(c=><button type="button" className="btn" key={c.id}
          onClick={()=>setCustomer({id:c.id,name:[c.fullName,c.mobile].filter(Boolean).join(" · ")})}>
          {c.fullName} <bdi>{c.mobile}</bdi></button>)}
      {q.data?.customers.length===0 && <p>مشتری پیدا نشد.</p>}
    </>}
  </section>;
}

export function CreditSettlement({ branchId,customerId,invoiceId,onDone }: {
  branchId:string; customerId:string; invoiceId?:string; onDone:(note:string)=>void;
}) {
  const [revision,setRevision] = useState(0);
  const load = useCallback(async (signal:AbortSignal) => {
    const [data, accounts] = await Promise.all([
      api.get<{receipts:Receipt[];invoices:Sale[]}>(`/treasury/customer-receipts?${new URLSearchParams({branchId,customerId})}`,{signal}),
      treasury.accounts(),
    ]);
    return {...data,accounts:accounts.accounts.filter(a=>!a.branchId || a.branchId===branchId)};
  },[branchId,customerId]);
  const q = useLatestQuery({key:branchId+customerId,load,version:revision});
  const [source,setSource] = useState("");
  const [account,setAccount] = useState("");
  const [reference,setReference] = useState("");
  const [note,setNote] = useState("");
  const [amount,setAmount] = useState("");
  const [parts,setParts] = useState<Record<string,string>>({});
  const [confirmed,setConfirmed] = useState(false);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const lock = useRef(false);
  const [keys] = useState(()=>new ActionKeys());
  const reset = (id:string) => {
    setSource(id);setConfirmed(false);setError("");setParts({});setAmount("");setReference("");setAccount("");setNote("");
  };
  const refresh = () => {reset("");setRevision(n=>n+1);};
  if (q.loading) return <p role="status">در حال بررسی دریافت‌های قبلی…</p>;
  if (!q.data) return <p role="alert">{message(q.error)} <button type="button" className="btn" onClick={refresh}>تلاش دوباره</button></p>;
  const {receipts,invoices,accounts} = q.data;
  const sales = invoices.filter(i=>!invoiceId || i.id===invoiceId);
  const existing = receipts.find(r=>r.id===source);
  const fresh = source==="new";
  const total = existing ? BigInt(existing.available) : rialFromExactTomanInput(amount) ?? 0n;
  const allocations = sales.filter(i=>parts[i.id]?.trim()).map(i=>({
    invoiceId:i.id,expectedDue:i.due,amount:(rialFromExactTomanInput(parts[i.id]!) ?? 0n).toString(),
  }));
  const used = allocations.reduce((n,a)=>n+BigInt(a.amount),0n);
  const invalid = sales.some(i=>parts[i.id]?.trim() && ((rialFromExactTomanInput(parts[i.id]!) ?? 0n)<=0n ||
    (rialFromExactTomanInput(parts[i.id]!) ?? 0n)>BigInt(i.due)));
  const ready = total>0n && !invalid && used<=total && (existing ? used>0n :
    fresh && !!account && confirmed && (!invoiceId || used===total));
  async function save() {
    if (!ready || lock.current) return;
    lock.current=true;setBusy(true);setError("");
    const match = {branchId,customerId,available:total.toString(),allocations};
    const receipt = {branchId,partyId:customerId,partyType:"customer",purpose:"customer_receipt" as const,
      amount:total.toString(),toAccountId:account,...(reference.trim()?{refNo:reference.trim()}:{}),
      ...(note.trim()?{note:note.trim()}:{}),...(allocations.length?{allocations}:{})};
    const action = actionFor("credit.match",existing ? {id:existing.id,...match} : receipt);
    const opts = {idempotencyKey:keys.keyFor(action)};
    try {
      if (existing) await api.post(`/treasury/customer-receipts/${existing.id}/allocate`,match,opts);
      else await treasury.createTransaction(receipt,opts);
      keys.clear(action);
      onDone(existing ? "رسید قبلی به فاکتور وصل شد. پول دوباره ثبت نشد." : "دریافت جدید ثبت شد.");
    } catch (err) { setError(message(err)); }
    finally { lock.current=false;setBusy(false); }
  }
  if (invoiceId && !sales.length) return <p role="status">برای این فاکتور مانده‌ای پیدا نشد. صفحه را تازه کنید.</p>;
  return <fieldset className="stack credit-settlement" disabled={busy}>
    <legend>تسویهٔ نسیه</legend>
    {receipts.length>0 ? <p>این مشتری دریافت تخصیص‌نیافته دارد. اگر پول را قبلاً ثبت کرده‌اید همان رسید را انتخاب کنید.</p>
      : <small>برای این مشتری در این شعبه رسید تخصیص‌نیافته‌ای پیدا نشد.</small>}
    <label>منبع تسویه<select value={source} onChange={e=>reset(e.target.value)}>
      <option value="">انتخاب کنید</option>
      {receipts.map(r=><option key={r.id} value={r.id}>رسید {r.number} · {date(r.occurredAt)} · {r.account} · مانده {money(r.available)} {r.refNo && "· "+r.refNo}</option>)}
      <option value="new">دریافت جدید</option>
    </select></label>
    {existing && <p role="status">از رسید {money(existing.amount)}، مبلغ {money(total)} قابل تخصیص است. این کار گردش حساب را تغییر نمی‌دهد.</p>}
    {fresh && <>
      <label>واریز به حساب<select value={account} onChange={e=>setAccount(e.target.value)}>
        <option value="">انتخاب کنید</option>
        {accounts.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
      </select></label>
      <label>مبلغ دریافتی (تومان)<AmountInput inputMode="decimal" value={amount} onChange={e=>{setAmount(e.target.value);if(invoiceId)setParts({[invoiceId]:e.target.value});setConfirmed(false);}}/></label>
      <label>شماره پیگیری (اختیاری)<input value={reference} maxLength={60} onChange={e=>setReference(e.target.value)}/></label>
      <label>یادداشت (اختیاری)<input value={note} maxLength={300} onChange={e=>setNote(e.target.value)}/></label>
    </>}
    {sales.length===0 && <small>فاکتور مانده‌دار وجود ندارد.</small>}
    {sales.map(i=>{
      const current = rialFromExactTomanInput(parts[i.id] ?? "") ?? 0n;
      const available = total-used+current;
      const max = available<BigInt(i.due) ? available : BigInt(i.due);
      return <div key={i.id} className="stack">
        <strong>فاکتور {i.number} · {date(i.occurredAt)} · مانده {money(i.due)}</strong>
        {((fresh && !invoiceId) || existing) && <div className="row">
          <label>سهم فاکتور {i.number} (تومان)<AmountInput value={parts[i.id] ?? ""} inputMode="decimal"
            onChange={e=>setParts({...parts,[i.id]:e.target.value})}/></label>
          <button type="button" className="btn" disabled={max<=0n} onClick={()=>setParts({...parts,[i.id]:exactTomanInput(max.toString())})}>تا سقف مانده</button>
        </div>}
      </div>;
    })}
    {(existing || fresh) && <>
      {invalid || used>total ? <p role="alert">سهم هر فاکتور باید مثبت باشد و از ماندهٔ فاکتور و رسید بیشتر نشود.</p> :
        <p role="status">تخصیص {money(used)} · باقیماندهٔ رسید {money(total-used)}</p>}
      {fresh && <label className="row"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>
        این پول را قبلاً ثبت نکرده‌ام و دریافت جدید در حساب ثبت شود.</label>}
      <button type="button" disabled={!ready || busy} className="btn btn--primary" onClick={()=>void save()}>
        {busy ? "در حال ثبت…" : existing ? "اتصال رسید قبلی بدون دریافت مجدد" : "ثبت دریافت جدید"}</button>
    </>}
    {error && <p role="alert">{error} <button type="button" className="btn" onClick={refresh}>تازه‌سازی مانده‌ها</button></p>}
  </fieldset>;
}
