import { AmountInput } from "../components/ui/AmountInput.tsx";
import { useEffect, useRef, useState } from "react";
import {normalizeDigits} from "../lib/settings-value.ts";
import { ApiError } from "../lib/api.ts";
import { ActionKeys, actionFor } from "../lib/action-key.ts";
import { rialFromTomanInput } from "../lib/money.ts";
import { purchasing, purchaseOrders, type Order, type Receipt, type ReceiptProductHit, type ReceiptVariation } from "../lib/purchasing.ts";
import { bulkLines, byColor, parseQty, type BulkLine } from "../lib/receipt-bulk.ts";
import { formatCount } from "../lib/format.ts";
import { Ltr } from "../components/ui/Bidi.tsx";

function message(err: unknown): string {
  return err instanceof ApiError ? err.message : "ارتباط با سرور برقرار نشد.";
}

type Save<T> = (send:()=>Promise<T>,count:number)=>Promise<boolean>;
type Props = {disabled:boolean} & (
  {receipt:Receipt;runBulk:Save<Receipt>;setScanning:(pending:boolean)=>void} |
  {order:Order;runOrder:Save<Order>}
);

export function ReceiptBulkAdd(props:Props) {
  const receipt="receipt" in props ? props.receipt:null;
  const receiptId="order" in props ? props.order.id:props.receipt.id;
  const source=receipt?"receipts":"purchase-orders";
  const {disabled}=props;
  const queue=useRef<Promise<void>>(Promise.resolve());
  const pending=useRef(0);
  const mounted = useRef(true);
  const [unconfirmed, setUnconfirmed] = useState<{ barcode: string; resume: () => void } | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [issues,setIssues]=useState<string[]>([]);
  const [prices,setPrices]=useState(new Map<string,string>());
  const [rates,setRates]=useState(new Map<string,string>());
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<ReceiptProductHit[] | null>(null);
  const [product, setProduct] = useState<ReceiptProductHit | null>(null);
  const [variations, setVariations] = useState<ReceiptVariation[]>([]);
  /** شناسهٔ تنوع → متن تعداد. Map یعنی هر تنوع حداکثر یک بار. */
  const [selection, setSelection] = useState<Map<string, string>>(new Map());
  const price=product ? prices.get(product.id)??"": "";
  const setPrice=(value:string)=>{if(product)setPrices(prev=>new Map(prev).set(product.id,value));};
  const link=(variation:string)=>receipt?.linkedOrder?.lines.find(l=>l.variationId===variation);
  const activeSelection=new Map([...selection].filter(([id])=>variations.some(v=>v.id===id)));
  const override=(id:string)=>rates.get(id)?.trim();
  async function save(lines:BulkLine[],scanId?:string) {
    const linked=lines.map(l=>{
      const match=link(l.variationId);
      return match?{...l,orderLineId:match.id}:l;
    });
    const action=scanId??actionFor(`bulk:${receiptId}`,linked);
    if("order" in props) return props.runOrder(
      ()=>keys.run(action,key=>purchaseOrders.addLines(receiptId,linked,{idempotencyKey:key})),lines.length);
    return props.runBulk(()=>keys.run(action,key=>purchasing.addLines(receiptId,linked,{idempotencyKey:key})),lines.length);
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keys] = useState(() => new ActionKeys());

  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await fn(); } catch (err) { setError(message(err)); } finally { setBusy(false); }
  }

  async function choose(p: ReceiptProductHit, preselect: string | null = null) {
    const r = await purchasing.productVariations(receiptId, p.id,undefined,source);
    setProduct(p);
    setVariations(r.variations);
    if (preselect && r.variations.some(v=>v.id===preselect)) toggle([preselect],true);
  }

  async function search(term:string,scan?:string) {
    if (term.length < 2) {setError("دست‌کم دو نویسه از نام، کد یا بارکد بنویسید.");return;}
    const r = await purchasing.searchProducts(receiptId, term,undefined,source);
    const exact = r.products.find(p => p.id === r.exactProductId);
    const only = exact ?? (r.products.length === 1 ? r.products[0] : undefined);
    const id=r.exactVariationId;
    if(scan && receipt && id && exact){
      const agreed=link(id);
      const known=new Set(receipt.lines.filter(l=>l.variationId===id && (l.orderLineId??null)===(agreed?.id??null)).map(l=>l.unitPrice));
      const manual=override(id)||prices.get(exact.id);
      const unitPrice=manual ? rialFromTomanInput(manual)?.toString() :
        known.size===1?[...known][0]:known.size?undefined:agreed?.unitPrice;
      if(unitPrice && BigInt(unitPrice)>0n) {
        const line={variationId:id,qty:"1",unitPrice};
        // A missing response does not tell us whether the server wrote the line.
        // Keep later scans behind this one so a replay cannot replace a newer snapshot.
        let retried = false;
        while (mounted.current) {
          try {
            if (await save([line], scan)) return;
            throw new Error("Receipt changed");
          } catch (err) {
            if (err instanceof ApiError && err.status > 0 && err.status < 500 && err.status !== 408) throw err;
            if (retried && mounted.current) {
              await new Promise<void>(resolve => setUnconfirmed({ barcode: term, resume: resolve }));
            }
            retried = true;
          }
        }
        return;
      }
      setIssues(prev=>[...prev,term+" · قیمت مشخص نیست. قیمت را وارد و قلم را اضافه کنید."]);
    }
    setHits(r.products);
    if (only) await choose(only, id);
    else setProduct(null);
    if(scan && !id) setIssues(prev=>[...prev,term+" · بارکد قطعی پیدا نشد. کالا را بررسی کنید."]);
  }

  function enqueue(term:string){
    if (!("receipt" in props) || !term || (disabled && pending.current===0) || busy) return;
    setQ("");
    const scanId=crypto.randomUUID();
    pending.current++;
    props.setScanning(true);
    queue.current=queue.current.then(async()=>{
      try{if (mounted.current) await search(normalizeDigits(term),scanId);}
      catch(err){setIssues(prev=>[...prev,term+" · "+message(err)]);}
      finally{if(--pending.current===0)props.setScanning(false);}
    });
  }

  const toggle = (ids: readonly string[], on: boolean) => setSelection(prev => {
    const next = new Map(prev);
    for (const id of ids) { if (on) { if (!next.has(id)) next.set(id, "1"); } else next.delete(id); }
    return next;
  });

  const add = () => run(async () => {
    const overrides=new Map<string,bigint|null>();
    for(const id of activeSelection.keys()) {
      const rate=override(id);
      const agreed=link(id);
      if(rate)overrides.set(id,rialFromTomanInput(rate));
      else if(!price && agreed)overrides.set(id,BigInt(agreed.unitPrice));
    }
    const built = bulkLines(activeSelection, rialFromTomanInput(price),overrides);
    if (!built.ok) {
      setError(built.reason === "empty" ? "دست‌کم یک رنگ/سایز را انتخاب کنید."
        : built.reason === "price" ? "قیمت خرید معتبر نیست."
        : `تعداد ${formatCount(built.invalid.length)} قلم معتبر نیست (عدد بزرگ‌تر از صفر، حداکثر سه رقم اعشار).`);
      return;
    }
    if(await save(built.lines)) toggle([...activeSelection.keys()],false);
  });

  const all = variations.map(v => v.id);
  const count = activeSelection.size;
  return <section className="rcpt-bulk stack" aria-labelledby={`${receiptId}-bulk`}>
    <h4 id={`${receiptId}-bulk`} className="rcpt-bulk-title">افزودن چند رنگ و سایز</h4>
    <form className="rcpt-add" role="search" onSubmit={e => { e.preventDefault(); void run(()=>search(q.trim())); }}>
      <input onKeyDown={e=>{
        if(receipt && !e.nativeEvent.isComposing && (e.key==="Enter" || (e.key==="Tab" && !e.shiftKey && /^\d{6,}$/.test(normalizeDigits(q.trim())))) && q.trim()){
          e.preventDefault();enqueue(q.trim());
        }
      }} value={q} onChange={e => setQ(e.target.value)} placeholder="نام، کد یا بارکد کالا" aria-label="جست‌وجوی کالا با نام، کد یا بارکد" autoComplete="off" />
      <button type="submit" className="btn" disabled={busy || disabled}>جست‌وجو</button>
    </form>
    <small className="muted">{receipt?"اسکن با قیمت مشخص، یک عدد به پیش‌نویس اضافه می‌کند. برای انتخاب دستی، جست‌وجو را بزنید.":"در سفارش، مقدار تازه جایگزین تعداد قبلی همان تنوع می‌شود."}</small>
    {unconfirmed && <div role="alert" className="scan-issues">
      پاسخ اسکن <bdi>{unconfirmed.barcode}</bdi> نرسید. دوباره اسکن نکنید. اسکن‌های بعدی در صف می‌مانند.
      <button type="button" className="btn" onClick={() => {
        setUnconfirmed(null);
        unconfirmed.resume();
      }}>پیگیری همین اسکن</button>
    </div>}
    {issues.length>0&&<div role="alert" className="scan-issues">{issues.map((m,i)=><div key={i}><bdi>{m}</bdi>
      <button type="button" className="btn btn--quiet" onClick={()=>setIssues(prev=>prev.filter((_,k)=>k!==i))}>متوجه شدم</button></div>)}</div>}
    {error ? <p className="field-error" role="alert">{error}</p> : null}
    {hits !== null && hits.length === 0 ? <p className="muted small" role="status">کالای فعالی با این نام، کد یا بارکد پیدا نشد.</p> : null}
    {hits !== null && hits.length > 1 && !product ? <ul className="rcpt-bulk-hits" aria-label="کالاهای پیدا‌شده">
      {hits.map(h => <li key={h.id}><button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void run(() => choose(h))}>
        {h.name} · <Ltr>{h.code}</Ltr> · {formatCount(h.variationCount)} تنوع
      </button></li>)}
    </ul> : null}
    {product ? <fieldset className="rcpt-bulk-pick" disabled={busy || disabled}>
      <legend>{product.name} · <Ltr>{product.code}</Ltr></legend>
      <div className="rcpt-bulk-tools">
        <button type="button" className="btn btn--quiet" onClick={() => toggle(all, true)}>انتخاب همه</button>
        <button type="button" className="btn btn--quiet" onClick={() => toggle(all, false)}>هیچ‌کدام</button>
        {hits && hits.length > 1 ? <button type="button" className="btn btn--quiet" onClick={() => { setProduct(null); }}>کالای دیگر</button> : null}
      </div>
      {byColor(variations).map(g => {
        const ids = g.items.map(v => v.id);
        const allOn = ids.every(id => selection.has(id));
        return <div key={g.color} className="rcpt-bulk-color">
          <label className="rcpt-bulk-colorname">
            <input type="checkbox" checked={allOn} onChange={e => toggle(ids, e.target.checked)} />
            <span>{g.color} — همهٔ سایزها</span>
          </label>
          <ul className="rcpt-bulk-sizes">
            {g.items.map(v => {
              const on = selection.has(v.id);
              const raw = selection.get(v.id) ?? "";
              const bad = on && parseQty(raw) === null;
              const toggleQty=(delta:number)=>setSelection(prev=>new Map(prev).set(v.id,String((Math.round(Number(parseQty(raw))*1000)+delta*1000)/1000)));
              return <li key={v.id} className={on ? "is-on" : undefined}>
                <label>
                  <input type="checkbox" checked={on} onChange={e => toggle([v.id], e.target.checked)} />
                  <span>{v.size ?? "تک‌سایز"}</span>
                </label>
                <div className="quantity-pad">
                  <button type="button" disabled={!on||bad||Number(parseQty(raw))<=1} aria-label={`کم کردن ${g.color} ${v.size??""}`}
                    onClick={()=>toggleQty(-1)}>−</button>
                  <input className="rcpt-bulk-qty" inputMode="decimal" value={on ? raw : ""} disabled={!on}
                    aria-label={`تعداد ${g.color} ${v.size ?? "تک‌سایز"}`} aria-invalid={bad || undefined}
                    onChange={e => { const val = e.target.value; setSelection(prev => new Map(prev).set(v.id, val)); }} />
                  <button type="button" disabled={bad} aria-label={`افزایش ${g.color} ${v.size??""}`} onClick={()=>toggleQty(1)}>+</button>
                </div>
                {bad&&<small className="field-error">عدد مثبت وارد کنید</small>}
                {on&&<label className="variant-rate">
                  <span>{rates.get(v.id)?.trim() ? "قیمت جداگانه" : price ? "از قیمت مدل" : link(v.id) ? "از سفارش" : "قیمت جداگانه (اختیاری)"}</span>
                  <AmountInput aria-label={`قیمت جداگانه ${g.color} ${v.size??""}`}
                  value={rates.get(v.id)??""} onChange={e=>{const val=e.target.value;setRates(prev=>new Map(prev).set(v.id,val));}}
                  placeholder={price||"نرخ مشترک"} inputMode="numeric"/></label>}
              </li>;
            })}
          </ul>
        </div>;
      })}
      <div className="rcpt-add">
        <label className="model-rate">قیمت هر عدد برای کل مدل (تومان)
          <AmountInput value={price} onChange={e => setPrice(e.target.value)} inputMode="numeric" placeholder="قیمت خرید (تومان)" aria-label="قیمت خرید هر عدد به تومان، برای همهٔ انتخاب‌شده‌ها" />
        </label>
        <button type="button" className="btn btn--primary" onClick={() => void add()} disabled={count === 0}>
          {!receipt? "ذخیره تعداد و قیمت سفارش":count === 0 ? "افزودن" : `افزودن ${formatCount(count)} قلم`}
        </button>
      </div>
      <p className="muted small">برای هر مدل یک قیمت بنویسید. قیمت جداگانه فقط برای همان رنگ و سایز است. مبلغ‌ها به تومان هستند.</p>
    </fieldset> : null}
  </section>;
}
