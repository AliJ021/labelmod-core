import { exactTomanInput, rialFromExactTomanInput } from "../lib/money.ts";
import { useEffect, useState } from "react";
import { api, ApiError } from "../lib/api.ts";
import { pos, type Invoice, type PaymentMethod, type Warehouse } from "../lib/pos.ts";
import { PosProductPicker } from "./PosProductPicker.tsx";
import { AmountInput } from "./ui/AmountInput.tsx";
import { Money } from "./ui/Money.tsx";
import { SafeAction } from "./ui/SafeAction.tsx";
import { saleQuantity } from "../lib/sale-quantity.ts";
import { onSettingSaved } from "../lib/settings-events.ts";

import { useRefundSplit, type RefundPlan } from "./RefundSplit.tsx";

function needsAdjustmentReason(item: { price: string; discount: string }): boolean {
  return item.price.trim() !== "" || (rialFromExactTomanInput(item.discount) ?? 0n) > 0n;
}

interface Quote { requiresReview?:boolean; splitPlan?:RefundPlan | null; token: string; returnedValue: string; replacementValue: string; debt: string; funds: string;
  debtApplied: string; transferAmount: string; fundedTransfer: string; collectAmount: string; refundAmount: string; policy: string }
export function ExchangePanel({ invoice, lines, reasonCode, reasonNote, returnWarehouseId, warehouses, methods, locked, run, verify }: {
  invoice: Invoice; lines: Array<{ invoiceLineId: string; qty: string; restock?: boolean; condition?: "sellable" | "defective" }>;
  reasonCode: string; reasonNote: string; returnWarehouseId: string; warehouses: Warehouse[]; methods: PaymentMethod[]; locked: boolean;
  run: (body: unknown) => Promise<void>; verify: () => Promise<boolean>;
}) {
  const [warehouseId, setWarehouseId] = useState(invoice.warehouseId);
  const [items, setItems] = useState<Array<{ id: string; name: string; sku: string; qty: string; price:string; discount:string; adjustmentReason: string; retainLineId?:string }>>([]);
  const [quote, setQuote] = useState<{ value: Quote; body: string } | null>(null);
  const [collectMethod, setCollectMethod] = useState("cash");
  const [collectReference, setCollectReference] = useState("");
  const [refundMethod, setRefundMethod] = useState("");
  const [originalMethods,setOriginalMethods] = useState<string[]>([]);
  const [refundReference, setRefundReference] = useState("");
  const [refundPaymentId, setRefundPaymentId] = useState("");
  const [sources, setSources] = useState<Array<{ id: string; methodCode?: string; reference: string }>>([]);
  const [review,setReview]=useState<{key:string;body:string;sent:boolean}|null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [fractional, setFractional] = useState(false);
  const [collectionMethods, setCollectionMethods] = useState<PaymentMethod[]>([]);
  useEffect(() => {
    let active = true;
    const refreshPolicy = () => {
      void pos.policy(invoice.branchId).then(p => { if (active) setFractional(p.allowFractionalQty === true); })
        .catch(() => { if (active) { setFractional(false); setError("سیاست تعداد خوانده نشد؛ تعداد صحیح وارد کنید و دوباره بررسی کنید."); } });
    };
    refreshPolicy(); window.addEventListener("focus", refreshPolicy);
    const unsubscribe = onSettingSaved(key => { if (key === "sales.allow_fractional_qty") refreshPolicy(); });
    void pos.paymentMethods(invoice.branchId).then(r => {
      if (active) setCollectionMethods(r.methods.filter(m => ["cash", "card_reader", "gateway", "transfer"].includes(m.kind)));
    }).catch(() => { if (active) setError("روش‌های دریافت این شعبه خوانده نشد"); });
    return () => { active = false; window.removeEventListener("focus", refreshPolicy); unsubscribe(); };
  }, [invoice.branchId]);
  const body = { invoiceId: invoice.id, warehouseId, returnWarehouseId, lines,
    replacements: items.map(i => ({ variationId: i.id, qty: saleQuantity(i.qty, fractional) ?? i.qty,
      ...(needsAdjustmentReason(i) && { adjustmentReason: i.adjustmentReason.trim() }),
      ...(i.retainLineId && {retainLineId:i.retainLineId}),
      ...(i.price.trim() && {unitPrice:rialFromExactTomanInput(i.price)?.toString() ?? ""}),
      ...(i.discount.trim() && {discountAmount:rialFromExactTomanInput(i.discount)?.toString() ?? ""}) })), reasonCode,
    ...(reasonNote.trim() ? { reasonNote: reasonNote.trim() } : {}) };
  const currentQuote = quote?.body === JSON.stringify(body) ? quote.value : null;
  const split=useRefundSplit(currentQuote?.splitPlan,currentQuote ? BigInt(currentQuote.refundAmount) : null,methods,reasonNote,locked || busy);
  async function pick(id: string) {
    const item = await api.get<{ id: string; name: string; sku: string }>(`/exchanges/variation/${id}`);
    setItems(current => [...current, { ...item, qty: "1", price:"", discount:"", adjustmentReason:"" }]);
  }
  async function preview() {
    setBusy(true); setError("");
    try {
      const [value, refundSources] = await Promise.all([
        api.post<Quote>("/exchanges/quote", body),
        api.get<{ receivedMethods?:string[]; payments: Array<{ id: string; methodCode?: string; reference: string }> }>(`/invoices/${invoice.id}/refund-sources`),
      ]);
      const received = refundSources.receivedMethods ?? [];
      setOriginalMethods(received);
      setRefundMethod(received.length===1 ? received[0]! : received.length ? "" : "cash");
      setRefundPaymentId(refundSources.payments.length===1 ? refundSources.payments[0]!.id : "");
      setRefundReference("");
      setQuote({ value, body: JSON.stringify(body) }); setSources(refundSources.payments);
    } catch (e) { setError(e instanceof ApiError ? e.message : "پیش‌نمایش خوانده نشد"); }
    finally { setBusy(false); }
  }
  const submission = currentQuote ? { ...body, token: currentQuote.token, confirmed: true, collectMethod, ...(split ? {splitRefund:split.payload} : refundMethod && {refundMethod}),
          ...(collectReference.trim() ? { collectReference: collectReference.trim() } : {}),
          ...(!split && refundReference.trim() && {refundReference:refundReference.trim()}),
          ...(!split && (refundMethod === "snappay" || refundMethod === "digipay") ? { refundReference: refundReference.trim(), refundPaymentId } : {}) } : null;
  const missingCollectRef = currentQuote && BigInt(currentQuote.collectAmount)>0n &&
    methods.some(method=>method.code===collectMethod && method.requiresRef) && !collectReference.trim();
  const signature=JSON.stringify(submission);
  async function requestReview(){
    if(!submission || busy) return;
    const key=review?.body===signature ? review.key : crypto.randomUUID();
    setBusy(true);setError("");setReview({key,body:signature,sent:false});
    try{
      await api.post("/web-exchange-requests",submission,{idempotencyKey:key});
      setReview({key,body:signature,sent:true});
    }catch(e){setError(e instanceof Error?e.message:"نتیجه مشخص نیست؛ همین درخواست را دوباره بررسی کنید.");}
    finally{setBusy(false);}
  }
  return <section className="solid pad stack" aria-label="تعویض">
    <h3>تعویض — کالای جایگزین</h3>
    <label className="auth-field">انبار کالای جایگزین<select value={warehouseId} disabled={locked || busy} onChange={e => setWarehouseId(e.target.value)}>
      {warehouses.filter(w => !["defective", "in_transit"].includes(w.kind)).map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
    </select></label>
    <PosProductPicker warehouseId={warehouseId} busy={locked || busy} onPick={pick} />
    <div className="row" style={{ flexWrap: "wrap" }}>{invoice.lines.map(line => {
      const source = lines.find(x => x.invoiceLineId === line.id && x.restock !== false && x.condition !== "defective");
      if (!source || returnWarehouseId !== warehouseId) return null;
      const scaledQty = (q: string) => {
        const [whole, fraction = ""] = q.split(".");
        return BigInt(whole!) * 1000n + BigInt(fraction.padEnd(3,"0"));
      };
      return <button type="button" className="btn" key={line.id}
        disabled={locked || busy || items.some(i => i.retainLineId === line.id)} onClick={() => {
          const totalQty = scaledQty(line.qty), selectedQty = scaledQty(source.qty);
          const discount = (BigInt(line.discountAmount) * selectedQty + totalQty/2n) / totalQty;
          setItems(old => [...old, {id:line.variationId, name:line.productName, sku:line.sku, qty:source.qty,
            price:exactTomanInput(line.unitPrice), discount:exactTomanInput(discount.toString()), retainLineId:line.id, adjustmentReason:""}]);
        }}>اصلاح همان کالا نزد مشتری · {line.productName} · {line.sku}</button>;
    })}</div>
    {items.map((item, index) => <div className="row" style={{ flexWrap: "wrap" }} key={`${item.id}-${index}`}>
      <span>{item.name} · {item.sku}</span>
      <label>تعداد<input aria-label={`تعداد جایگزین ${index + 1}`} inputMode={fractional ? "decimal" : "numeric"} value={item.qty} disabled={locked || busy}
        onChange={e => setItems(current => current.map((v, i) => i === index ? { ...v, qty: e.target.value } : v))} /></label>
      <label>قیمت اصلاحی واحد (تومان)<AmountInput inputMode="decimal" placeholder="قیمت فهرست" value={item.price} disabled={locked || busy}
        onChange={e => setItems(rows => rows.map((r,i) => i === index ? {...r,price:e.target.value} : r))} /></label>
      <label>تخفیف کل سطر (تومان)<AmountInput inputMode="decimal" value={item.discount} disabled={locked || busy}
        onChange={e => setItems(rows => rows.map((r,i) => i === index ? {...r,discount:e.target.value} : r))} /></label>
      {needsAdjustmentReason(item) && <label className="auth-field">دلیل تخفیف یا تغییر قیمت (الزامی)
        <input aria-label={`دلیل تخفیف یا تغییر قیمت قلم ${index + 1}`} required maxLength={200}
          value={item.adjustmentReason} disabled={locked || busy}
          onChange={e => setItems(rows => rows.map((r, i) => i === index ? { ...r, adjustmentReason: e.target.value } : r))} />
      </label>}
      <button className="btn" type="button" disabled={locked || busy} onClick={() => setItems(current => current.filter((_, i) => i !== index))}>حذف</button>
    </div>)}
    {items.some(i => saleQuantity(i.qty, fractional) === null) ? <p role="alert">{fractional ? "تعداد مثبت با حداکثر سه رقم اعشار وارد کنید." : "تعداد کالای جایگزین باید عدد صحیح باشد؛ فروش اعشاری غیرفعال است."}</p> : null}
    <button className="btn" type="button" disabled={locked || busy || !lines.length || !items.length || !reasonCode || items.some(i => saleQuantity(i.qty, fractional) === null || (needsAdjustmentReason(i) && !i.adjustmentReason.trim()))} onClick={() => void preview()}>۱. محاسبه و بررسی تسویه</button>
    {error ? <p role="alert">{error}</p> : null}
    {currentQuote ? <>
      <dl>
        <dt>ارزش برگشتی</dt><dd><Money rial={currentQuote.returnedValue} /></dd>
        <dt>ارزش جایگزین</dt><dd><Money rial={currentQuote.replacementValue} /></dd>
        <dt>بدهی قبلی</dt><dd><Money rial={currentQuote.debt} /></dd>
        <dt>کاهش بدهی قبلی</dt><dd><Money rial={currentQuote.debtApplied} /></dd>
        <dt>انتقال ارزش به جایگزین</dt><dd><Money rial={currentQuote.transferAmount} /></dd>
        <dt>دریافت اختلاف</dt><dd><Money rial={currentQuote.collectAmount} /></dd>
        <dt>بازپرداخت اختلاف</dt><dd><Money rial={currentQuote.refundAmount} /></dd>
      </dl>
      <p>{currentQuote.policy === "debt_first" ? "سیاست مدیر: ابتدا کاهش بدهی قبلی، سپس تسویه جایگزین." : "سیاست مدیر: بدهی قبلی حفظ می‌شود؛ فقط اختلاف قیمت تسویه می‌شود."}</p>
      {BigInt(currentQuote.collectAmount)>0n ? <>
        <label className="auth-field">روش دریافت اختلاف<select value={collectMethod} disabled={locked} onChange={e => setCollectMethod(e.target.value)}>
          {collectionMethods.map(m => <option key={m.code} value={m.code}>{m.name}</option>)}
        </select></label>
        <label className="auth-field">پیگیری دریافت تأییدشده<input value={collectReference} disabled={locked} onChange={e => setCollectReference(e.target.value)} /></label>
      </> : null}
      {BigInt(currentQuote.refundAmount)>0n ? split ? split.editor : <>
        <label className="auth-field">روش بازپرداخت اختلاف<select value={refundMethod} disabled={locked} onChange={e => { setRefundMethod(e.target.value); setRefundPaymentId(""); setRefundReference(""); }}>
          <option value="">انتخاب روش بازپرداخت</option>
          {methods.filter(m => m.code !== "snappay" && m.code !== "digipay").map(m => <option key={m.code} value={m.code}>{m.name}</option>)}
          {[...new Set(sources.map(s => s.methodCode ?? "snappay"))].map(code => <option key={code} value={code}>{code === "digipay" ? "دیجی‌پی" : "اسنپ‌پی"} — برگشت تأییدشده</option>)}
        </select></label>
        {originalMethods.length>0 && <p className="small">دریافت اولیه · {originalMethods.map(code=>methods.find(m=>m.code===code)?.name ?? code).join("، ")}</p>}
        {methods.some(m=>m.code===refundMethod && m.requiresRef) && !["snappay","digipay"].includes(refundMethod) && <label className="auth-field">پیگیری برگشت بانکی<input value={refundReference} disabled={locked} onChange={e=>setRefundReference(e.target.value)} /></label>}
        {(refundMethod === "snappay" || refundMethod === "digipay") ? <>
          <label className="auth-field">پرداخت اصلی<select value={refundPaymentId} disabled={locked} onChange={e => setRefundPaymentId(e.target.value)}>
            <option value="">انتخاب کنید</option>{sources.filter(s => (s.methodCode ?? "snappay") === refundMethod).map(s => <option key={s.id} value={s.id}>{s.reference}</option>)}
          </select></label>
          <label className="auth-field">پیگیری برگشت تأییدشده<input value={refundReference} disabled={locked} onChange={e => setRefundReference(e.target.value)} /></label>
        </> : null}
      </> : null}
      {currentQuote.requiresReview ? <div className="stack">
        <p>تعویض فروش سایت پس از تأیید یک مسئول دیگر در «درخواست‌های تأیید» روی همین شماره ثبت می‌شود. دریافت یا برگشت اختلاف در شیفت تأییدکننده ثبت خواهد شد.</p>
        {review?.body===signature && review.sent ? <p role="status">درخواست تعویض ارسال شد. مسئول دوم از بخش «مرجوعی و تعویض ← درخواست‌های تأیید» آن را بررسی کند.</p> :
          <button type="button" className="btn btn--primary" disabled={busy || locked || !!missingCollectRef || (BigInt(currentQuote.refundAmount)>0n &&
        (split ? !split.ready : !refundMethod || (originalMethods.length>0 && !originalMethods.includes(refundMethod) && !reasonNote.trim()) ||
        (methods.some(m=>m.code===refundMethod && m.requiresRef) && !refundReference.trim())))} onClick={()=>void requestReview()}>ارسال تعویض برای تأیید مستقل</button>}
      </div> : <SafeAction trigger="۲. بررسی نهایی تعویض" title="تأیید نهایی تعویض" triggerVariant="primary" disabled={locked || !!missingCollectRef || (BigInt(currentQuote.refundAmount)>0n &&
        (split ? !split.ready : !refundMethod || (originalMethods.length>0 && !originalMethods.includes(refundMethod) && !reasonNote.trim()) ||
        (methods.some(m=>m.code===refundMethod && m.requiresRef) && !refundReference.trim())))}
        summary={<><p>دریافت: <Money rial={currentQuote.collectAmount} /></p><p>بازپرداخت: <Money rial={currentQuote.refundAmount} /></p>{split?.summary}</>}
        consequence="برای کالایی که نزد مشتری می‌ماند فقط تغییر تعداد در انبار ثبت می‌شود. وجه اختلاف را طبق پیش‌نمایش تأیید کنید."
        confirmLabel="اقلام و تسویه را تأیید می‌کنم؛ ثبت تعویض" pendingLabel="در حال ثبت تعویض…"
        run={() => run(submission)}
        verify={verify} onDone={() => undefined} />}
    </> : null}
  </section>;
}
