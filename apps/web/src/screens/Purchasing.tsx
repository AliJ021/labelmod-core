import {parseQty} from "../lib/receipt-bulk.ts";
import { useWarehousePages } from "./WarehousePages.tsx";
import { HelpHint } from "../components/ui/HelpHint.tsx";
import { ExcelButton } from "../components/ExcelExport.tsx";
import { ReceiptLabels } from "../components/ReceiptLabels.tsx";
import { AmountInput } from "../components/ui/AmountInput.tsx";
/**
 * انبار و خرید — رسید خرید.
 *
 * ناحیه «متوسط» ADR-002: کارت‌ها شیشه‌ای، ولی هر سطر و هر عددی که
 * خوانده می‌شود مات. کار انبار طولانی است و خستگی چشم مهم؛ ولی مثل
 * صندوق زیر فشار صف نیست.
 *
 * ── جریان ─────────────────────────────────────────────────────────
 *
 *   تأمین‌کننده و انبار → پیش‌نویس → اسکن اقلام با قیمت →
 *   هزینه جانبی → ثبت
 *
 * ── سه چیزی که این صفحه عمداً انجام **نمی‌دهد** ────────────────────
 *
 * **جمع نمی‌زند.** هر تماسی که رسید را عوض می‌کند کل رسید را
 * برمی‌گرداند و جمع‌ها از همان‌جا خوانده می‌شوند. دو تعریف از یک جمع
 * دیر یا زود از هم جدا می‌افتند.
 *
 * **بهای تمام‌شده را پیش‌بینی نمی‌کند.** `landedUnitCost` تا لحظه ثبت
 * صفر است و همین نشان داده می‌شود. یک «پیش‌نمای» محاسبه‌شده در
 * مرورگر، دومین پیاده‌سازی الگوریتم تخصیص می‌شد — و آن نسخه‌ای که
 * دیده می‌شود با آنچه ثبت می‌شود فرق می‌کرد.
 *
 * **مجوز را حدس نمی‌زند.** اگر کاربر `stock.receive` نداشته باشد،
 * سرور ۴۰۳ با پیام فارسی می‌دهد و همان نشان داده می‌شود.
 *
 * ── قاعده‌ای که اینجا وارونه است ──────────────────────────────────
 *
 * صندوق قیمت نمی‌فرستد. **این صفحه می‌فرستد** — قیمت خرید تصمیم
 * تأمین‌کننده است. توضیح کامل در `lib/purchasing.ts`.
 */
import { useEffect, useRef, useState } from "react";
import { Solid } from "../components/Glass.tsx";
import { Icon } from "../components/Icon.tsx";
import { SectionHeader } from "../components/ui/PageHeader.tsx";
import { StatusBadge } from "../components/ui/Status.tsx";
import { ApiError } from "../lib/api.ts";
import { ActionKeys, actionFor } from "../lib/action-key.ts";
import { parseRial, rialFromTomanInput, toman } from "../lib/money.ts";
import { pos, type Branch } from "../lib/pos.ts";
import { ReceiptBulkAdd } from "./ReceiptBulkAdd.tsx";
import { useInlineDetail } from "../components/ui/useInlineDetail.tsx";
import { DataTable, type Column } from "../components/ui/DataTable.tsx";
import { Money } from "../components/ui/Money.tsx";
import { formatQty } from "../lib/format.ts";
import {
  ALLOCATION_LABEL,
  RECEIPT_STATUS,
  chargeSummary,
  purchasing,
  type ExpenseAccount,
  type PayAccount,
  type Receipt,
  type ReceiptSummary,
  type Supplier,
} from "../lib/purchasing.ts";

function message(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return "ارتباط با سرور برقرار نشد.";
}

/** تاریخ برای خواندن، نه برای محاسبه — تقویم فارسی از خود مرورگر. */
function shortDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat("fa-IR", { dateStyle: "short" }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

/**
 * طرح ۱۰: ستون‌های فهرست رسید. جمع تعداد و هزینهٔ جانبی از SQL سرور است؛ پاسخ قدیمی‌تر بی آن‌ها
 * «قلم» و «نامعلوم» می‌گیرد، نه صفر.
 */
const RECEIPT_COLUMNS: readonly Column<ReceiptSummary>[] = [
  { key: "number", header: "رسید", cell: (r) => <span className="cell-stack"><span className="num">{r.number ?? "پس از ثبت"}</span><small className="muted">{r.warehouseName}</small></span> },
  { key: "date", header: "تاریخ", cell: (r) => shortDate(r.occurredAt) },
  { key: "supplier", header: "تأمین‌کننده", cell: (r) => <span className="cell-stack"><span>{r.supplierName}</span>{r.supplierInvoiceNo ? <small className="muted">فاکتور {r.supplierInvoiceNo}{r.status === "draft" ? " (پیش‌نویس)" : ""}</small> : null}</span> },
  { key: "qty", header: "اقلام", cell: (r) => typeof r.totalQty === "string" ? `${formatQty(r.totalQty)} عدد` : `${r.lineCount} قلم` },
  { key: "goods", header: "کالا", numeric: true, cell: (r) => <Money rial={r.goodsAmount} unit={false} /> },
  { key: "charges", header: "هزینهٔ جانبی", cell: (r) => typeof r.chargesAmount !== "string" ? <Money rial={null} />
    : r.chargesAmount === "0" ? <span className="muted">—</span>
    : <span className="cell-stack"><Money rial={r.chargesAmount} unit={false} />{r.charges?.length ? <small className="muted">{chargeSummary(r.charges)}</small> : null}</span> },
  { key: "status", header: "وضعیت", cell: (r) => <StatusBadge state={r.status === "posted" ? "completed" : r.status === "draft" ? "draft" : "cancelled"} label={RECEIPT_STATUS[r.status] ?? r.status} /> },
];

export function Purchasing() {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchId, setBranchId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [payAccounts, setPayAccounts] = useState<PayAccount[]>([]);
  const [expenseAccounts, setExpenseAccounts] = useState<ExpenseAccount[]>([]);

  const pages = useWarehousePages<ReceiptSummary>("receipts");
  const {list,refresh:refreshList} = pages;
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const inline = useInlineDetail(receipt?.id);

  const [supplierId, setSupplierId] = useState("");
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [supplierCode, setSupplierCode] = useState("");
  const [supplierName, setSupplierName] = useState("");
  const [invoiceNo, setInvoiceNo] = useState("");

  // فرم قلم


  // فرم هزینه
  const [chargeOpen, setChargeOpen] = useState(false);
  const [chargeType, setChargeType] = useState("حمل");
  const [chargeAmount, setChargeAmount] = useState("");
  const [allocation, setAllocation] = useState("by_value");
  const [paidFrom, setPaidFrom] = useState("payable");
  const [payeeType, setPayeeType] = useState("supplier");
  const [payAccountId, setPayAccountId] = useState("");
  const [expenseCode, setExpenseCode] = useState("");

  const [busy, setBusy] = useState(false);
  /** طرح ۱۰: فرم رسید تازه زیر سرعنوان فهرست و با دکمهٔ «رسید تازه» باز می‌شود. */
  const [formOpen, setFormOpen] = useState(false);
  /**
   * افزودن گروهی در راه. مشترک با والد: تا پاسخ نیامده، تعویض رسید، ثبت قطعی،
   * ابطال و ویرایش سطر/هزینه بسته‌اند — وگرنه پاسخ دیررس رسیدِ کهنه را برمی‌گرداند.
   * ref برای `guarded` (بی closure کهنه)، state برای رندر دکمه‌ها.
   */
  const [bulkPending, setBulkPending] = useState(false);
  const bulkPendingRef = useRef(false);
  const [scanning,setScanning] = useState(false);
  const [edits,setEdits]=useState(new Map<string,string>());
  const [unverified,setUnverified]=useState(false);
  const dirty=edits.size>0;
  const busyAll = busy || bulkPending || scanning || unverified;
  const clearEdit=(id:string)=>setEdits(prev=>{const next=new Map(prev);next.delete(id);return next;});
  /**
   * نسخهٔ رسید نمایش‌داده‌شده: هر تغییر رسید (باز کردن، ثبت، ابطال، ویرایش) از
   * `showReceipt` می‌گذرد و نسخه را جلو می‌برد. پاسخ گروهی فقط وقتی نشانده می‌شود که
   * هم شناسه و هم نسخه همان لحظهٔ ارسال باشد.
   */
  const receiptGen = useRef(0);
  const receiptIdRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [keys] = useState(() => new ActionKeys());

  const branch = branches.find((b) => b.id === branchId) ?? null;
  const editable = receipt !== null && receipt.status === "draft";

  useEffect(() => {
    void (async () => {
      try {
        const b = await pos.branches();
        setBranches(b.branches);
        const first = b.branches[0];
        if (first) {
          setBranchId(first.id);
          setWarehouseId(first.warehouses[0]?.id ?? "");
        }
        const [s, p, e] = await Promise.all([
          purchasing.suppliers(),
          purchasing.payAccounts(),
          purchasing.expenseAccounts(),
        ]);
        setSuppliers(s);
        setPayAccounts(p);
        setExpenseAccounts(e);
      } catch (err) {
        setError(message(err));
      }
    })();
  }, []);

  function showReceipt(next: Receipt | null) {
    if(next?.id!==receiptIdRef.current || next?.status!=="draft")setEdits(new Map());
    receiptGen.current += 1;
    receiptIdRef.current = next?.id ?? null;
    setReceipt(next);
  }

  /**
   * اجرای افزودن گروهی با قفل مشترک. `true` یعنی پاسخ روی همان رسید نشست؛
   * `false` یعنی رسید در این فاصله عوض شده و پاسخ کهنه کنار گذاشته شد.
   */
  async function runBulk(send: () => Promise<Receipt>, count: number): Promise<boolean> {
    if (busy || bulkPendingRef.current) return false;
    const gen = receiptGen.current;
    const id = receiptIdRef.current;
    bulkPendingRef.current = true;
    setBulkPending(true);
    try {
      const next = await send();
      if (gen !== receiptGen.current || id !== next.id || receiptIdRef.current !== next.id) return false;
      showReceipt(next);
      setDone(`${count.toLocaleString("fa-IR")} قلم به رسید اضافه شد.`);
      return true;
    } finally {
      bulkPendingRef.current = false;
      setBulkPending(false);
    }
  }

  async function guarded(fn: () => Promise<void>) {
    if (busy || bulkPendingRef.current) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }


  const addSupplier = () => guarded(async () => {
    const body = { code: supplierCode.trim(), name: supplierName.trim() };
    const created = await keys.run(actionFor("supplier:create", body), (key) =>
      purchasing.createSupplier(body, { idempotencyKey: key }));
    setSuppliers(await purchasing.suppliers());
    setSupplierId(created.id);
    setSupplierOpen(false);
    setSupplierCode("");
    setSupplierName("");
  });

  const startDraft = () =>
    guarded(async () => {
      setDone(null);
      const body = {
        branchId,
        warehouseId,
        supplierId,
        ...(invoiceNo.trim() === "" ? {} : { supplierInvoiceNo: invoiceNo.trim() }),
      };
      // نام عمل از **بدنه** ساخته می‌شود: Retry با همان فرم همان کلید
      // را می‌برد (Replay)، ولی اگر کاربر پس از یک شکست تأمین‌کننده را
      // عوض کند کلید تازه می‌گیرد. با کلید ثابت، آن اصلاح ۴۰۹
      // می‌گرفت و صفحه تا Reload گیر می‌کرد.
      const draft = await keys.run(actionFor("receipt", body), (key) =>
        purchasing.createReceipt(body, { idempotencyKey: key }),
      );
      showReceipt(draft);
      setInvoiceNo("");
      setFormOpen(false);
      refreshList();
    });

  const open = (id: string) =>
    guarded(async () => {
      setDone(null);
      showReceipt(await purchasing.receipt(id));
    });

  const setLineQty = (lineId: string, nextQty: string) =>
    guarded(async () => {
      if (!receipt) return;
      showReceipt(await purchasing.setLine(receipt.id, lineId, { qty: nextQty }));
      clearEdit(lineId);
    });

  const removeLine = (lineId: string) =>
    guarded(async () => {
      if (!receipt) return;
      showReceipt(await purchasing.removeLine(receipt.id, lineId));
      clearEdit(lineId);
    });

  const addCharge = () =>
    guarded(async () => {
      if (!receipt) return;
      const rial = rialFromTomanInput(chargeAmount);
      if (rial === null) throw new ApiError(400, "bad_amount", "مبلغ هزینه معتبر نیست.", null);

      const body = {
        chargeType: chargeType.trim(),
        amount: rial.toString(),
        allocation,
        paidFrom,
        payeeType,
        ...(paidFrom === "treasury" && payAccountId !== ""
          ? { paidAccountId: payAccountId }
          : {}),
        ...(allocation === "none" && expenseCode !== ""
          ? { expenseAccountCode: expenseCode }
          : {}),
      };
      const next = await keys.run(actionFor(`charge:${receipt.id}`, body), (key) =>
        purchasing.addCharge(receipt.id, body, { idempotencyKey: key }),
      );
      showReceipt(next);
      setChargeAmount("");
      setChargeOpen(false);
    });

  const removeCharge = (chargeId: string) =>
    guarded(async () => {
      if (!receipt) return;
      showReceipt(await purchasing.removeCharge(receipt.id, chargeId));
    });

  const post = () =>
    guarded(async () => {
      if (!receipt) return;
      if(dirty||unverified||scanning)return;
      const expected=receipt.linkedOrder?.lines.map(l=>({id:l.id,qty:l.remainingQty}));
      const posted = await keys.run(actionFor(`receipt-post:${receipt.id}`,expected??[]), (key) =>
        purchasing.post(receipt.id, { idempotencyKey: key },expected),
      ).catch(async err=>{
        if(!(err instanceof ApiError)||err.status===0||err.status>=500)setUnverified(true);
        if(err instanceof ApiError && err.code==="order_changed") showReceipt(await purchasing.receipt(receipt.id));
        throw err;
      });
      showReceipt(posted);
      setDone(`رسید ${posted.number ?? ""} ثبت شد — کالا وارد انبار و سند به دفتر رفت.`);
      refreshList();
    });

  const cancel = () =>
    guarded(async () => {
      if (!receipt) return;
      showReceipt(await purchasing.cancel(receipt.id));
      refreshList();
    });

  const goods = receipt ? parseRial(receipt.goodsAmount) : 0n;
  const charges = receipt ? parseRial(receipt.chargesAmount) : 0n;

  return (
    <div className="stack" style={{ gap: "var(--s-4)" }}>
      {/* ── رسیدهای خرید (طرح ۱۰: فهرست اول، رسید تازه با دکمهٔ سرعنوان) ── */}
      <Solid as="section" className="list-card" aria-labelledby="receipts-title">
        <SectionHeader id="receipts-title" title="رسیدهای خرید"
          titleAccessory={<HelpHint label="رسید خرید">مثلاً از ۱۰ جکت سفارشی، ۸ عدد به مغازه رسیده است. همان ۸ عدد را ثبت کنید. موجودی با ثبت نهایی رسید زیاد می‌شود.</HelpHint>}
          actions={<button type="button" className="btn btn--primary" aria-expanded={formOpen} aria-controls="receipt-new-form" onClick={() => setFormOpen(v => !v)}>
            <Icon name={formOpen ? "close" : "plus"} size="sm" />{formOpen ? "بستن فرم" : "رسید تازه"}</button>} />
        {formOpen ? <div id="receipt-new-form" className="list-card-body stack list-card-form" role="group" aria-label="رسید تازه" style={{ gap: "var(--s-3)" }}>

          {branches.length > 1 ? (
            <label className="auth-field">
              <span>شعبه</span>
              <select
                value={branchId}
                onChange={(e) => {
                  setBranchId(e.target.value);
                  const b = branches.find((x) => x.id === e.target.value);
                  setWarehouseId(b?.warehouses[0]?.id ?? "");
                }}
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <label className="auth-field">
            <span>انبار مقصد</span>
            <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
              {(branch?.warehouses ?? []).map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>

          <div className="stack" style={{ gap: "var(--s-2)" }}>
            <button type="button" className="btn" disabled={busyAll} onClick={() => setSupplierOpen(!supplierOpen)}>تأمین‌کننده جدید</button>
            {supplierOpen ? <>
              <label className="auth-field"><span>کد تأمین‌کننده</span><input value={supplierCode} onChange={(e) => setSupplierCode(e.target.value)} maxLength={40} /></label>
              <label className="auth-field"><span>نام تأمین‌کننده</span><input value={supplierName} onChange={(e) => setSupplierName(e.target.value)} maxLength={120} /></label>
              <button type="button" className="btn" disabled={busyAll || !supplierCode.trim() || !supplierName.trim()} onClick={() => void addSupplier()}>ذخیره تأمین‌کننده</button>
            </> : null}
          </div>
          <label className="auth-field">
            <span>تأمین‌کننده</span>
            <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">— انتخاب کنید —</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.code})
                </option>
              ))}
            </select>
          </label>

          <label className="auth-field">
            <span>شماره فاکتور تأمین‌کننده (اختیاری)</span>
            <input
              value={invoiceNo}
              onChange={(e) => setInvoiceNo(e.target.value)}
              autoComplete="off"
            />
          </label>

          <button
            type="button"
            className="btn btn--primary"
            disabled={busyAll || supplierId === "" || warehouseId === ""}
            onClick={() => void startDraft()}
          >
            {busy ? "…" : "رسید خرید تازه"}
          </button>
        </div> : null}
        {pages.controls(busyAll||dirty,()=>showReceipt(null))}
        {!pages.ready || (!pages.showEmpty && !list.length) ? null : list.length === 0 ? (
          <p className="empty">هنوز رسیدی ثبت نشده.</p>
        ) : (
          <DataTable<ReceiptSummary> expandedRow={inline.expandedRow} caption="رسیدهای خرید؛ مبلغ‌ها به تومان" stack rows={list} rowKey={(r) => r.id} columns={RECEIPT_COLUMNS}
            rowActions={(r) => (
              <button type="button" className="icon-button invoice-icon" aria-label={`باز کن ${r.number ?? "پیش‌نویس"}`} title="باز کن"
                aria-expanded={receipt?.id === r.id} onClick={() => receipt?.id === r.id ? showReceipt(null) : void open(r.id)} disabled={busyAll||dirty}>
                <Icon name="chevron" size="sm" />
              </button>
            )} />
        )}
      </Solid>

      {error ? (
        <p className="solid pos-alert" role="alert">
          <span className="dot dot--crit" aria-hidden="true">●</span> {error}
        </p>
      ) : null}
      {done ? (
        <p className="solid pos-alert" role="status">
          <span className="dot dot--good" aria-hidden="true">●</span> {done}
        </p>
      ) : null}

      {/* ── رسید باز ──────────────────────────────────────────────── */}
      {inline.render(receipt ? (
        <Solid as="section" className="pad stack" style={{ gap: "var(--s-3)" }}>
          <div className="row" style={{ display: "flex", gap: "var(--s-2)", flexWrap: "wrap" }}>
            <h3 style={{ margin: 0, flex: "1 1 auto" }}>
              {receipt.number ?? "پیش‌نویس بی‌شماره"} — {receipt.supplierName}
            </h3>
            <span className="chip">{RECEIPT_STATUS[receipt.status] ?? receipt.status}</span>
          </div>
          <p className="muted small" style={{ margin: 0 }}>
            انبار {receipt.warehouseName} · {shortDate(receipt.occurredAt)}
            {receipt.supplierInvoiceNo ? ` · فاکتور ${receipt.supplierInvoiceNo}` : ""}
          </p>

          {receipt.lines.length > 0 && <ExcelButton name={receipt.number ?? "رسید خرید"} label="اکسل رسید خرید" load={() => [{
            title:"اقلام رسید خرید", columns:["کد تنوع","بارکد","نام کالا","رنگ","سایز","تعداد","قیمت واحد (ریال)","مبلغ سطر (ریال)","هزینه جانبی تخصیص یافته (ریال)"],
            rows:receipt.lines.map(l=>[l.sku,l.barcode,l.productName,l.color,l.size,l.qty,l.unitPrice,l.lineAmount,l.chargeAlloc]),
          }]} />}
          {receipt.status !== "cancelled" && receipt.lines.length > 0 && <ReceiptLabels key={JSON.stringify([receipt.id, receipt.lines.map(l => [l.id,l.qty])])} receipt={receipt} />}
          {unverified&&<div role="alert">نتیجهٔ ثبت مشخص نیست. وضعیت رسید را دوباره بخوانید.
            <button type="button" className="btn" disabled={busy} onClick={()=>void guarded(async()=>{
              const updated=await purchasing.receipt(receipt.id);
              showReceipt(updated);setUnverified(false);refreshList();
              setDone(updated.status==="posted"?"این رسید قبلاً ثبت شده است.":"وضعیت فعلی رسید به‌روز شد.");
            })}>بررسی نتیجهٔ ثبت</button></div>}
          {dirty&&<p role="status">ابتدا تعداد اصلاح‌شده را ذخیره یا لغو کنید.</p>}
          {editable && receipt.linkedOrder && <section className="delivery-card stack">
            <h4>محصولات سفارش <bdi>{receipt.linkedOrder.number}</bdi></h4>
            {receipt.linkedOrder.lines.map(l=>{
              const actual = receipt.lines.filter(r=>r.orderLineId===l.id).reduce((sum,r)=>sum+Math.round(Number(r.qty)*1000),0)/1000;
              const extra = actual-Number(l.remainingQty);
              return <div key={l.id} className="delivery-line"><strong>{l.productName} · {l.color} <bdi>{l.size}</bdi></strong>
                <span>مانده {formatQty(l.remainingQty)} · در این رسید {formatQty(String(actual))}</span>
                {extra>0 && <strong role="status" className="over-delivery">{formatQty(extra.toFixed(3))} عدد اضافه بر سفارش</strong>}
              </div>;
            })}
            <button type="button" className="btn" disabled={busyAll||dirty} onClick={()=>void guarded(async()=>{
              showReceipt(await keys.run(`fill:${receipt.id}`,key=>purchasing.fillOrder(receipt.id,{idempotencyKey:key})));
            })}>دریافت همهٔ اقلام</button>
            <small>فقط کسری تا ماندهٔ فعلی اضافه می‌شود. تعداد بیشتر و قیمت اصلاح‌شده حفظ می‌شود.</small>
          </section>}
          {editable ? (
            <ReceiptBulkAdd
              // کلید رسید: انتخاب رنگ/سایز و نرخ مال همین رسید است و با رسید دیگر از نو ساخته می‌شود.
              key={receipt.id}
              receipt={receipt}
              setScanning={setScanning}
              disabled={busyAll||dirty}
              runBulk={runBulk}
            />
          ) : null}

          {receipt.lines.length === 0 ? (
            <p className="empty">هنوز قلمی اضافه نشده.</p>
          ) : (
            <ul className="lines">
              {receipt.lines.map((l) => (
                <li key={l.id}>
                  <div className="line-name">
                    <strong>{l.productName}</strong>
                    <span className="muted small">
                      {l.sku}
                      {l.color ? ` · ${l.color}` : ""}
                      {l.size ? ` · ${l.size}` : ""} · {toman(parseRial(l.unitPrice))} تومان
                      {receipt.status === "posted"
                        ? ` · بهای تمام‌شده ${toman(parseRial(l.landedUnitCost))}`
                        : ""}
                    </span>
                  </div>
                  {editable ? (
                    <div className="qty">
                      <button
                        type="button"
                        onClick={() => void setLineQty(l.id, String(Number(l.qty) - 1))}
                        disabled={busyAll || edits.has(l.id) || Number(l.qty) <= 1}
                        aria-label={`کم کردن ${l.productName}`}
                      >
                        −
                      </button>
                      <DraftQuantity key={l.id+l.qty} label={l.productName+" "+(l.color??"")+" "+(l.size??"")} qty={l.qty}
                        raw={edits.get(l.id)??String(Number(l.qty))}
                        setRaw={value=>{if(parseQty(value)&&Number(parseQty(value))===Number(l.qty))clearEdit(l.id);
                          else setEdits(prev=>new Map(prev).set(l.id,value));}}
                        disabled={busyAll} save={value=>void setLineQty(l.id,value)}/>
                      <button
                        type="button"
                        onClick={() => void setLineQty(l.id, String(Number(l.qty) + 1))}
                        disabled={busyAll||edits.has(l.id)}
                        aria-label={`اضافه کردن ${l.productName}`}
                      >
                        +
                      </button>
                    </div>
                  ) : (
                    <span className="num">{Number(l.qty)}</span>
                  )}
                  <span className="num line-total">{toman(parseRial(l.lineAmount))}</span>
                  {editable ? (
                    <button
                      type="button"
                      className="line-drop"
                      onClick={() => void removeLine(l.id)}
                      disabled={busyAll}
                      aria-label={`حذف ${l.productName}`}
                    >
                      ×
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}

          {/* ── هزینه جانبی ─────────────────────────────────────── */}
          <div className="stack" style={{ gap: "var(--s-2)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "var(--s-2)" }}>
              <span className="muted small" style={{ flex: "1 1 auto" }}>
                هزینه جانبی (حمل، ترخیص، بسته‌بندی)
              </span>
              {editable ? (
                <button
                  type="button"
                  className="btn btn--quiet"
                  onClick={() => setChargeOpen(!chargeOpen)}
                  aria-expanded={chargeOpen}
                >
                  {chargeOpen ? "بستن" : "افزودن هزینه"}
                </button>
              ) : null}
            </div>

            {receipt.charges.length > 0 ? (
              <ul className="lines">
                {receipt.charges.map((c) => (
                  <li key={c.id}>
                    <div className="line-name">
                      <strong>{c.chargeType}</strong>
                      <span className="muted small">
                        {ALLOCATION_LABEL[c.allocation] ?? c.allocation}
                        {c.allocation === "none"
                          ? ` → ${c.expenseAccountName ?? "هزینه حمل و ارسال"}`
                          : ""}
                        {c.paidFrom === "treasury"
                          ? ` · پرداخت‌شده از ${c.paidAccountName ?? "خزانه"}`
                          : c.payeeType === "other"
                            ? " · بدهی به شخص ثالث"
                            : " · بدهی به تأمین‌کننده"}
                      </span>
                    </div>
                    <span className="num line-total">{toman(parseRial(c.amount))}</span>
                    {editable ? (
                      <button
                        type="button"
                        className="line-drop"
                        onClick={() => void removeCharge(c.id)}
                        disabled={busyAll}
                        aria-label={`حذف ${c.chargeType}`}
                      >
                        ×
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            {chargeOpen && editable ? (
              <div className="stack" style={{ gap: "var(--s-2)" }}>
                <label className="auth-field">
                  <span>عنوان هزینه</span>
                  <input value={chargeType} onChange={(e) => setChargeType(e.target.value)} />
                </label>
                <label className="auth-field">
                  <span>مبلغ (تومان)</span>
                  <AmountInput
                    value={chargeAmount}
                    onChange={(e) => setChargeAmount(e.target.value)}
                    inputMode="numeric"
                  />
                </label>
                <label className="auth-field">
                  <span>چطور روی بهای کالا بنشیند</span>
                  <select value={allocation} onChange={(e) => setAllocation(e.target.value)}>
                    <option value="by_value">به نسبت مبلغ هر قلم</option>
                    <option value="by_qty">به نسبت تعداد هر قلم</option>
                    <option value="none">اصلاً ننشیند — هزینه دوره است</option>
                  </select>
                </label>
                {allocation === "none" ? (
                  <label className="auth-field">
                    <span>سرفصل هزینه</span>
                    <select value={expenseCode} onChange={(e) => setExpenseCode(e.target.value)}>
                      <option value="">— پیش‌فرض: هزینه حمل و ارسال —</option>
                      {expenseAccounts.map((a) => (
                        <option key={a.code} value={a.code}>
                          {a.code} — {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label className="auth-field">
                  <span>پول از کجا رفته</span>
                  <select value={paidFrom} onChange={(e) => setPaidFrom(e.target.value)}>
                    <option value="payable">هنوز نرفته — بدهی است</option>
                    <option value="treasury">از حساب پرداخت شده</option>
                  </select>
                </label>
                {paidFrom === "treasury" ? (
                  <label className="auth-field">
                    <span>از کدام حساب</span>
                    <select
                      value={payAccountId}
                      onChange={(e) => setPayAccountId(e.target.value)}
                    >
                      <option value="">— انتخاب کنید —</option>
                      {payAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label className="auth-field">
                    <span>بدهی به چه کسی</span>
                    <select value={payeeType} onChange={(e) => setPayeeType(e.target.value)}>
                      <option value="supplier">همان تأمین‌کننده</option>
                      <option value="other">شخص ثالث (باربری…)</option>
                    </select>
                  </label>
                )}
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={
                    busy ||
                    chargeAmount.trim() === "" ||
                    (paidFrom === "treasury" && payAccountId === "")
                  }
                  onClick={() => void addCharge()}
                >
                  ثبت هزینه
                </button>
                <p className="muted small" style={{ margin: 0 }}>
                  صندوق فروشگاه در فهرست حساب‌ها نیست: پول کشو فقط از فروش و بازپرداخت
                  حرکت می‌کند، وگرنه شمارش صندوق مغایرت کاذب می‌دهد.
                </p>
              </div>
            ) : null}
          </div>

          {/* ── جمع‌ها ─────────────────────────────────────────── */}
          <div className="total">
            <span>بهای کالا</span>
            <span className="num total-value">{toman(goods)}</span>
          </div>
          {charges > 0n ? (
            <div className="total">
              <span>هزینه جانبی</span>
              <span className="num total-value">{toman(charges)}</span>
            </div>
          ) : null}
          <div className="total">
            <span>بدهی به تأمین‌کننده</span>
            <span className="num total-value">{toman(parseRial(receipt.supplierPayable))}</span>
          </div>
          {parseRial(receipt.thirdPartyPayable) > 0n ? (
            <div className="total">
              <span>بدهی به شخص ثالث</span>
              <span className="num total-value">
                {toman(parseRial(receipt.thirdPartyPayable))}
              </span>
            </div>
          ) : null}

          {editable ? (
            <div style={{ display: "flex", gap: "var(--s-2)", flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busyAll || dirty || receipt.lines.length === 0}
                onClick={() => void post()}
              >
                {busy ? "…" : "ثبت رسید"}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busyAll}
                onClick={() => void cancel()}
              >
                ابطال پیش‌نویس
              </button>
            </div>
          ) : null}

          {receipt.status === "posted" ? (
            <p className="muted small" style={{ margin: 0 }}>
              رسید ثبت‌شده تغییر نمی‌کند. اصلاح فقط با یک سند معکوس.
            </p>
          ) : null}
        </Solid>
      ) : null)}

    </div>
  );
}

function DraftQuantity({qty,label,save,disabled,raw,setRaw}:{raw:string;setRaw:(s:string)=>void;qty:string;label:string;save:(v:string)=>void;disabled:boolean}) {
  const parsed=parseQty(raw);
  return <div className="draft-quantity">
    <input aria-label={"شمارش "+label} value={raw} inputMode="decimal" disabled={disabled}
      onChange={e=>setRaw(e.target.value)} aria-invalid={!parsed} onKeyDown={e=>{
        if(e.key==="Enter"){e.preventDefault();if(parsed)save(parsed);}
        if(e.key==="Escape")setRaw(String(Number(qty)));
      }}/>
    {(!parsed||Number(parsed)!==Number(qty))&&<button type="button" disabled={disabled} onClick={()=>setRaw(String(Number(qty)))}>لغو</button>}
    {!parsed?<small role="alert">تعداد معتبر وارد کنید</small>:Number(parsed)!==Number(qty)?
      <button type="button" className="btn" disabled={disabled} onClick={()=>save(parsed)}>ذخیره تعداد</button>:null}
  </div>;
}
