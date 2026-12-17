import { CreditSettlement } from "../components/CreditSettlement.tsx";
import { printReceipt } from "../lib/receipt-print.ts";
import { isMobileRegister } from "../lib/mobile-receipt.ts";
import { JalaliInput } from "../components/ui/JalaliInput.tsx";
import { ExcelButton } from "../components/ExcelExport.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import { Returns } from "./Returns.tsx";
import { DraftRefundPanel } from "../components/pos/DraftRefundPanel.tsx";
import { ActionKeys } from "../lib/action-key.ts";
import { PosProductPicker } from "../components/PosProductPicker.tsx";
import { api, ApiError } from "../lib/api.ts";
import { useUrlState, navigate } from "../lib/use-url-state.ts";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import { pos, type Branch, type DraftPayment, type Invoice } from "../lib/pos.ts";
import {readPendingScan} from "../lib/pending-scan.ts";
import {readPendingPayment} from "../lib/pending-payment.ts";
import { rememberCart } from "../lib/open-cart.ts";
import { toman } from "../lib/money.ts";
import { ResultState } from "../components/ResultState.tsx";
import { Field, Segmented } from "../components/ui/Controls.tsx";
import { Kpi } from "../components/ui/Kpi.tsx";
import { Money } from "../components/ui/Money.tsx";
import { PageHeader, SectionHeader } from "../components/ui/PageHeader.tsx";
import { StatusBadge, type StatusState } from "../components/ui/Status.tsx";
import { Icon } from "../components/Icon.tsx";
import { channelLabel, formatCount, formatJalali } from "../lib/format.ts";
import { accessOf, routeUrl, type NavAccess } from "../lib/navigation.ts";
import { TabList, TabPanels, useTabsId } from "../components/Tabs.tsx";
import { JalaliDateHint, useJalaliDraft } from "../components/ui/JalaliDate.tsx";
import { parseJalaliDate, readOptionalJalaliPeriod } from "../lib/report-filters.ts";

interface Row {
  id: string; number: string | null; status: string; branchId: string; branchName: string; shiftId: string | null;
  creatorName: string | null; finalizerName: string | null; customerName: string | null;
  checkoutDue?: boolean;
  occurredAt: string; payableAmount: string; receivedAmount: string; paymentMethods: string;
  /** کانال و ماندهٔ هر ردیف از SQL (طرح ۱۰)؛ نبودنشان در پاسخ قدیمی یعنی «—»، نه صفر. */
  channel?: string; remainingAmount?: string;
  /** تراشهٔ طرح ۱۰ از SQL: settled/open/returns برای فاکتور قطعی، وگرنه همان وضعیت. */
  chip?: string;
  pendingExchangeId?: string|null;
  /** موبایل پوشیده (۴ رقم اول و آخر) از SQL؛ شمارهٔ کامل هرگز در فهرست نمی‌آید. */
  customerMobile?: string | null;
  waitingForManager?: boolean; canResume: boolean; needsReview: boolean | null;
}
type StatusKey = "all" | "draft" | "finalized" | "cancelled" | "returned" | "settled" | "open" | "returns" | "exchanged";
/** جمع‌های همین فیلتر، از SQL (GET /invoices). پول رشته است؛ نبودنش یعنی نشان‌ندادن، نه صفر. */
interface Summary { count: number; payableAmount: string; receivedAmount: string; remainingAmount: string }
interface ListResponse { rows: Row[]; total: number; pageSize: number; summary?: Summary; statusCounts?: Partial<Record<StatusKey, number>>;
  /** «امروز» سرور و بازهٔ واقعیِ اعمال‌شده (تصمیم مالک، ۲۰۲۶/۱۱/۰۷). پاسخ قدیمی ندارد. */
  businessDate?: string; range?: { from: string | null; to: string | null } }
/**
 * طرح ۱۰: پیش‌نویس زبانهٔ خودش را دارد؛ تراشه‌ها «تسویه‌شده / مانده‌دار / مرجوعی» به‌علاوهٔ «لغوشده»
 * (تا چیزی پنهان نماند). مانده‌دار و تسویه‌شده از ماندهٔ SQL می‌آیند، نه از وضعیت.
 * «قطعی» و «مرجوع‌شده» کلیدهای پیوندهای قدیمی‌اند و فقط وقتی در نشانی باشند دیده می‌شوند.
 */
const STATUS_KEYS: readonly StatusKey[] = ["all", "settled", "open", "exchanged", "returns", "cancelled"];
const LEGACY_KEYS: readonly StatusKey[] = ["finalized", "returned"];
const statusNames: Record<string, string> = { draft: "پیش‌نویس", finalized: "قطعی", paid: "پرداخت‌شده", cancelled: "لغوشده", returned: "مرجوع‌شده", partially_returned: "مرجوعی جزئی",
  exchanged: "تعویض", settled: "تسویه‌شده", open: "مانده‌دار", returns: "مرجوعی" };
/** نشان وضعیت ردیف (طرح ۱۰): آیکون + برچسب، نه فقط رنگ. وضعیت ناشناخته «نامعلوم» است. */
const statusTone: Record<string, StatusState> = { draft: "draft", finalized: "active", paid: "completed", cancelled: "cancelled", returned: "warning", partially_returned: "warning",
  exchanged: "completed", settled: "completed", open: "active" };
/** برچسب ردیف: فاکتور قطعی با تراشهٔ SQL (تسویه‌شده/مانده‌دار)، مرجوعی و بقیه با وضعیت خودشان. */
const rowState = (row: Row) => row.chip === "settled" || row.chip === "open" || row.chip === "exchanged" ? row.chip : row.status;
const CHANNELS = ["pos", "instagram", "web", "phone"] as const;
const errorMessage = (e: unknown) => e instanceof ApiError ? e.message : "ارتباط با سرور برقرار نشد.";
const date = (value: string) => new Intl.DateTimeFormat("fa-IR", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Tehran" }).format(new Date(value));

/** زبانهٔ پیش‌نویس‌ها تاریخ «امروز» نمی‌گیرد: پیش‌نویس رهاشدهٔ دیروز هم باید دیده شود. */
const tab0 = (status: string): "list" | "drafts" => status === "draft" ? "drafts" : "list";

function MobileReceiptButton({id,compact=false}:{id:string;compact?:boolean}) {
  const active=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>()=>active.current?.abort(),[id]);
  async function print() {
    if(active.current) return;
    const job=new AbortController();
    active.current=job; setBusy(true); setError("");
    try {await printReceipt(id,job.signal);}
    catch(e) {if(!job.signal.aborted) setError(e instanceof Error?e.message:"خطا در چاپ رسید");}
    finally {active.current=null;if(!job.signal.aborted) setBusy(false);}
  }
  return <><button type="button" className={compact?"icon-button invoice-icon":"btn"} disabled={busy}
    aria-label="چاپ مستقیم رسید" onClick={()=>void print()}>{compact?<Icon name="print" size="sm"/>:"چاپ مستقیم رسید"}</button>
    {error && <span role="alert">{error}</span>}</>;
}

export function Invoices({ access }: { access?: NavAccess } = {}) {
  const tabsId = useTabsId();
  const [status, setStatus] = useUrlState("invoices.status", "all");
  const [channel, setChannel] = useUrlState("invoices.channel");
  const [mine,setMine] = useUrlState("invoices.mine","");
  const [search, setSearch] = useUrlState("invoices.search", "", true);
  const [branch, setBranch] = useUrlState("invoices.branch");
  const [from, setFrom] = useUrlState("invoices.from");
  const [to, setTo] = useUrlState("invoices.to");
  // تصمیم مالک (۲۰۲۶/۱۱/۰۷): فهرست با «امروز» باز می‌شود؛ «امروز» را سرور تعیین می‌کند (day=today)، نه ساعت مرورگر.
  // «all» یعنی همهٔ تاریخ‌ها. از/تای صریح و جست‌وجو بر آن مقدم‌اند: جست‌وجوی شمارهٔ فاکتور هفتهٔ پیش نباید خالی برگردد.
  const [day, setDay] = useUrlState("invoices.day");
  const [page, setPage] = useUrlState("invoices.page", "1");
  const [selected, setSelected] = useUrlState("invoices.id");
  const [branches, setBranches] = useState<Branch[]>([]);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  // تاریخ: کاربر جلالی می‌نویسد و می‌بیند؛ نشانی و درخواست همان ISO میلادی می‌مانند (همان
  // قرارداد گزارش‌ها). فیلد خالی یعنی بی‌مرز. نیمه‌تایپ، ناموجود یا بازهٔ معکوس فقط خطای
  // کنار فیلد است و هیچ درخواستی نمی‌سازد.
  const [fromText, setFromText] = useJalaliDraft(from);
  const [toText, setToText] = useJalaliDraft(to);
  const range = readOptionalJalaliPeriod(fromText, toText);
  const issue = range.issue;
  function typeDate(text: string, setText: (t: string) => void, current: string, setIso: (iso: string) => void) {
    setText(text);
    // فقط تاریخ کامل و موجود (یا فیلد خالی) به نشانی می‌رود؛ نیمه‌تایپ محلی می‌ماند.
    let next = "";
    if (text.trim() !== "") {
      const r = parseJalaliDate(text);
      if (r.kind !== "ok") return;
      next = r.iso;
    }
    if (next === current) return;
    setIso(next); setPage("1");
  }
  const fromInput = useRef<HTMLInputElement>(null);
  // پنل فیلتر پس از پاک‌کردن تاریخ‌ها باز می‌ماند و تمرکز به «از تاریخ» می‌رود؛ دکمه‌ای
  // که زیر اشاره‌گر ناپدید شود تمرکز را به body می‌برد.
  const [extraOpen, setExtraOpen] = useState(() => !!(branch || from || to));
  function clearDates() {
    setFromText(""); setToText("");
    fromInput.current?.focus();
    if (from) setFrom("");
    if (to) setTo("");
    // پاک‌کردن بازهٔ دلخواه یعنی «همهٔ تاریخ‌ها»، نه برگشت بی‌صدا به امروز.
    setDay("all");
    if (from || to) setPage("1");
  }
  const datesActive = !!(from || to || fromText.trim() || toText.trim());
  const dayMode: "today" | "all" | "custom" = from || to ? "custom" : day !== "all" && !search.trim() ? "today" : "all";
  function chooseDay(next: "today" | "all") {
    setFromText(""); setToText("");
    if (from) setFrom("");
    if (to) setTo("");
    setDay(next === "all" ? "all" : "");
    setPage("1");
  }
  useEffect(() => { void pos.branches().then(r => setBranches(r.branches)).catch(e => setError(errorMessage(e))); }, []);
  const todayFilter = tab0(status) === "list" && dayMode === "today";
  const key = JSON.stringify([status, search, branch, page, from, to, channel, todayFilter, mine]);
  const load = useCallback((signal: AbortSignal, selectedPage = page) => {
    const q = new URLSearchParams({ status, search, page:selectedPage });
    if (mine === "1") q.set("mine","1");
    if (channel) q.set("channel", channel);
    if (branch) q.set("branchId", branch);
    if (from) q.set("from", from);
    if (to) q.set("to", to);
    if (todayFilter) q.set("day", "today");
    return api.get<ListResponse>(`/invoices?${q}`, { signal });
  }, [status, search, branch, page, from, to, channel, todayFilter, mine]);
  const query = useLatestQuery({ key, version: revision, load, delay: search ? 250 : 0, enabled: !selected && issue === null });
  async function resume(row: Pick<Row,"id"|"branchId">) {
    setError("");
    try {
      const shift = await pos.currentShift(row.branchId);
      if (!shift || shift.status !== "open") throw new ApiError(409, "draft_context", "ابتدا شیفت امروز را باز کنید.", null);
      if (readPendingScan(shift.userId) || readPendingPayment(shift.userId))
        throw new Error("ابتدا عملیات معلق صندوق را تعیین تکلیف کنید.");
      let invoice: Invoice;
      try { invoice = await pos.invoice(row.id); }
      catch (err) {
        if (!(err instanceof ApiError) || err.code !== "draft_shift_closed") throw err;
        invoice = await api.post<Invoice>(`/invoices/${row.id}/resume-shift`, { shiftId: shift.id });
      }
      if (invoice.managerRequestId) throw new Error("این پیش‌نویس منتظر تصمیم مدیر است.");
      if (invoice.shiftId !== shift.id && invoice.createdBy === shift.userId && invoice.status === "draft")
        invoice = await api.post<Invoice>(`/invoices/${row.id}/resume-shift`, { shiftId: shift.id });
      if (invoice.shiftId !== shift.id || invoice.createdBy !== shift.userId || invoice.status !== "draft")
        throw new ApiError(409, "draft_context", "این پیش‌نویس در شیفت فعلی قابل ادامه نیست.", null);
      if (invoice.reviewReason) await api.patch(`/invoices/${invoice.id}/review`, {hold:false,reason:"ادامهٔ پیش‌نویس در صندوق"});
      rememberCart({ invoiceId: invoice.id, shiftId: shift.id });
      navigate(`/?page=pos&pos.branch=${encodeURIComponent(row.branchId)}&pos.warehouse=${encodeURIComponent(invoice.warehouseId)}`);
    } catch (e) { setError(errorMessage(e)); }
  }
  const tab: "list" | "drafts" = status === "draft" ? "drafts" : "list";
  const drafts = query.data?.statusCounts?.draft;
  const tabItems = [
    { key: "list" as const, label: "فهرست فاکتورها", icon: <Icon name="receipt" size="sm" /> },
    { key: "drafts" as const, label: `پیش‌نویس‌ها${drafts === undefined ? "" : ` (${formatCount(drafts)})`}`, icon: <Icon name="clock" size="sm" /> },
  ];
  // آخرین شمارش و جمع رسیده می‌ماند تا هنگام بارگذاری صفحه نپرد؛ با خطا پنهان می‌شود.
  const counts = query.data?.statusCounts;
  const summary = query.error ? undefined : query.data?.summary;
  if (selected) return <InvoiceDetail key={selected} onResume={resume} resumeError={error} id={selected} onBack={() => { setSelected(""); setRevision(value => value + 1); }} />;
  return <section className="stack invoice-center">
    <PageHeader eyebrow="فروش" title="فاکتورها" context="فاکتورهای نهایی و پیش‌نویس‌های ذخیره‌شده در سرور"
      actions={<div className="row"><ExcelButton name="فاکتورها" load={async () => {
        const rows = new Map<string, Row>();
        const signal = new AbortController().signal;
        for (let pageNumber = 1; ; pageNumber++) {
          const result = await load(signal, String(pageNumber));
          for (const row of result.rows) {
            if (rows.has(row.id)) throw new Error("فهرست فاکتورها تغییر کرد. دوباره خروجی بگیرید.");
            rows.set(row.id,row);
          }
          if (rows.size >= result.total) break;
          if (!result.rows.length) throw new Error("دریافت فهرست فاکتورها کامل نشد.");
        }
        return [{title:"فاکتورها",columns:["شماره فاکتور","مشتری","شعبه","وضعیت","قابل پرداخت (ریال)","دریافت (ریال)","مانده (ریال)"],
          rows:[...rows.values()].map(r=>[r.number,r.customerName,r.branchName,statusNames[r.chip ?? r.status] ?? r.status,r.payableAmount,r.receivedAmount,r.remainingAmount ?? null])}];
      }} /><button className="btn" type="button" onClick={() => setRevision(v => v + 1)}>تازه‌سازی</button></div>} />
    <TabList id={tabsId} items={tabItems} value={tab} label="فهرست فاکتورها و پیش‌نویس‌ها"
      onChange={next => { setStatus(next === "drafts" ? "draft" : "all"); setPage("1"); }} />
    <TabPanels id={tabsId} items={tabItems} value={tab} className="stack">
    <div className="invoice-filters">
      <label className="row invoice-search"><span className="sr-only">شماره یا نام مشتری</span><Icon name="search" size="sm" />
        <input type="search" value={search} maxLength={80} placeholder="شمارهٔ فاکتور یا نام مشتری" onChange={e => { setSearch(e.target.value); setPage("1"); }} /></label>
      {/* طرح ۱۰: تراشهٔ وضعیت با شمارش. شمارش از همان فیلتر بی‌وضعیت سرور است؛ تا نیامده عددی نشان داده نمی‌شود. */}
      {tab === "drafts" ? null : <Segmented<StatusKey> label="وضعیت" value={([...STATUS_KEYS, ...LEGACY_KEYS] as readonly string[]).includes(status) ? status as StatusKey : "all"}
        onChange={next => { setStatus(next); setPage("1"); }}
        options={[...STATUS_KEYS, ...LEGACY_KEYS.filter(k => k === status)].map(k => {
          const n = counts?.[k];
          return { key: k, label: `${k === "all" ? "همه" : statusNames[k]}${n === undefined ? "" : ` (${formatCount(n)})`}` };
        })} />}
      {/* طرح ۱۰: کانال کنار تراشه‌ها؛ فیلتر سرور است، پس شمارش و جمع‌ها هم همان کانال‌اند. */}
      <label className="invoice-channel"><span className="sr-only">کانال</span>
        <select value={channel} aria-label="کانال" onChange={e => { setChannel(e.target.value); setPage("1"); }}>
          <option value="">همهٔ کانال‌ها</option>
          {CHANNELS.map(c => <option key={c} value={c}>{channelLabel(c)}</option>)}
        </select></label>
      {tab === "drafts" ? null : <div className="invoice-day" role="group" aria-label="بازهٔ تاریخ">
        <button type="button" className="pick-chip" aria-pressed={dayMode === "today"} disabled={!!search.trim()}
          title={search.trim() ? "جست‌وجو همهٔ تاریخ‌ها را می‌گردد" : undefined} onClick={() => chooseDay("today")}>امروز</button>
        <button type="button" className="pick-chip" aria-pressed={dayMode === "all"} onClick={() => chooseDay("all")}>همهٔ تاریخ‌ها</button>
      </div>}
      <details className="invoice-extra-filters" open={extraOpen || !!(branch || datesActive || issue)} onToggle={e => setExtraOpen(e.currentTarget.open)}>
      <summary><Icon name="filter" size="sm" />فیلتر شعبه و تاریخ{branch || from || to ? " · فعال" : ""}</summary>
      <div className="invoice-filter-fields">
      <label><input type="checkbox" checked={mine==="1"} onChange={e=>{setMine(e.target.checked ? "1" : "");setPage("1");}} /> فاکتورهای من</label>
      <Field label="شعبه"><select value={branch} onChange={e => { setBranch(e.target.value); setPage("1"); }}><option value="">شعبه‌های مجاز</option>{branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
      {/* `inputMode="decimal"`: صفحه‌کلید عددی گوشی «/» ندارد؛ «.» یا هشت رقم پشت‌هم هم پذیرفته است. تقویم بومی میلادی عمداً نیست. */}
      <Field label="از تاریخ" hint={<JalaliDateHint iso={range.from} example="مثلاً ۱۴۰۵/۰۷/۰۱" />} error={issue?.field === "from" ? issue.message : null}>
        <JalaliInput ref={fromInput} className="num" value={fromText} placeholder="۱۴۰۵/۰۷/۰۱"
          onValue={text => typeDate(text, setFromText, from, setFrom)} />
      </Field>
      <Field label="تا تاریخ" hint={<JalaliDateHint iso={range.to} example="مثلاً ۱۴۰۵/۰۷/۳۰" />} error={issue?.field === "to" ? issue.message : null}>
        <JalaliInput className="num" value={toText} placeholder="۱۴۰۵/۰۷/۳۰"
          onValue={text => typeDate(text, setToText, to, setTo)} />
      </Field>
      </div>
      {datesActive ? <button type="button" className="btn invoice-clear-dates" onClick={clearDates}>پاک‌کردن تاریخ‌ها</button> : null}
      </details>
    </div>
    {error && <p role="alert">{error}</p>}
    {summary && !issue ? <section className="kpis invoice-summary" aria-label="جمع فاکتورهای این فیلتر">
      {/* طرح ۱۰: برچسب و عدد؛ توضیح «پیش‌نویس و لغوشده شمرده نمی‌شوند» زیر عنوان فهرست است. */}
      <Kpi variant="card" label={todayFilter ? "فاکتورهای امروز" : "فاکتورهای این فیلتر"} value={<span className="kpi-count">{formatCount(summary.count)} <span className="kpi-unit">فاکتور</span></span>} note={null} />
      <Kpi variant="card" label="جمع قابل پرداخت" value={<Money rial={BigInt(summary.payableAmount)} size="lg" />} note={null} />
      <Kpi variant="card" label="دریافت‌شده بابت همین فاکتورها" value={<Money rial={BigInt(summary.receivedAmount)} size="lg" />} note={null} />
      <Kpi variant="card" label="مانده (نسیه)" value={<span className="invoice-remaining" data-due={summary.remainingAmount !== "0" || undefined}><Money rial={BigInt(summary.remainingAmount)} size="lg" /></span>} note={null} />
    </section> : null}
    <div className="solid pad invoice-list" aria-busy={query.loading}>
      <SectionHeader title={tab === "drafts" ? "پیش‌نویس‌های ذخیره‌شده" : todayFilter ? "فاکتورهای امروز" : "فاکتورهای این فیلتر"}
        description={tab === "drafts" ? "پیش‌نویس فروش نیست و در هیچ جمعی شمرده نمی‌شود."
          : `${todayFilter && query.data?.businessDate ? `${formatJalali(query.data.businessDate)} · ` : ""}پیش‌نویس و لغوشده در هیچ جمعی نیستند · ردیف را برای اقلام و پرداخت‌ها باز کنید`}
        actions={tab === "list" && access && accessOf(["sale.create"], access.verdicts) === "allow"
          ? <a className="btn btn--primary" href={routeUrl("pos")} onClick={e => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); navigate(routeUrl("pos")); }}><Icon name="plus" size="sm" />فروش جدید</a> : undefined} />
      {issue ? <ResultState title="بازهٔ تاریخ کامل نیست." description={issue.message} /> : query.loading ? <ResultState kind="loading" title="در حال دریافت فاکتورها…" /> : query.error ? <ResultState kind="error" title={errorMessage(query.error)} actionLabel="تلاش دوباره" onAction={() => setRevision(v => v + 1)} /> : !query.data?.rows.length ? <ResultState title="فاکتوری با این فیلترها پیدا نشد." /> : <>
        <div className="scroll-x"><table className="grid invoice-table"><caption className="sr-only">فهرست فاکتورها؛ مبلغ‌ها به تومان</caption>
          <thead><tr><th>شمارهٔ فاکتور</th><th>مشتری</th><th>کانال</th><th>روش دریافت</th><th className="num">مبلغ (تومان)</th><th className="num">مانده</th><th>وضعیت</th><th>عملیات</th></tr></thead>
          <tbody>{query.data.rows.map(row => <tr key={row.id}>
            <td data-label="شمارهٔ فاکتور"><span className="num invoice-no">{row.number ?? "بدون شماره"}</span><small>{date(row.occurredAt)} · {row.creatorName ?? "ثبت‌کنندهٔ نامعلوم"}</small>
              {row.pendingExchangeId && <a className="btn" href={`/?page=returns&returns.tab=exchanges&returns.pending=${row.pendingExchangeId}&returns.branch=${row.branchId}`}>ادامهٔ تعویض باز</a>}</td>
            <td data-label="مشتری">{row.customerName ?? "مشتری عمومی"}{row.customerMobile ? <small><bdi dir="ltr" className="num">{row.customerMobile}</bdi></small> : null}</td>
            <td data-label="کانال">{row.channel ? channelLabel(row.channel) : "—"}<small>{row.branchName}</small></td>
            <td data-label="روش دریافت">{row.paymentMethods || "بدون دریافت"}</td>
            <td data-label="مبلغ (تومان)" className="num">{toman(BigInt(row.payableAmount))}</td>
            <td data-label="مانده" className="num">{row.remainingAmount === undefined ? "—" : BigInt(row.remainingAmount) > 0n ? <span className="invoice-due">{toman(BigInt(row.remainingAmount))}</span> : "—"}</td>
            <td data-label="وضعیت"><StatusBadge state={statusTone[rowState(row)] ?? "unknown"} label={statusNames[rowState(row)] ?? "نامعلوم"} />
              {row.checkoutDue ? <StatusBadge state="attention" label="پیگیری رزرو" /> : null}
              {row.waitingForManager ? <StatusBadge state="attention" label="منتظر مدیر" /> : row.needsReview ? <StatusBadge state="attention" label="نیازمند رسیدگی" /> : null}</td>
            <td data-label="عملیات" className="invoice-actions">
              {row.canResume && !row.waitingForManager && <button className="btn" type="button" onClick={() => void resume(row)}>ادامهٔ پیش‌نویس</button>}
              {["finalized", "paid", "partially_returned", "returned"].includes(row.status) && (isMobileRegister() ? <MobileReceiptButton id={row.id} compact/> : <a className="icon-button invoice-icon" href={`/api/invoices/${row.id}/print`} target="_blank" rel="noopener" aria-label="چاپ فاکتور" title="چاپ فاکتور"><Icon name="print" size="sm" /></a>)}
              <button className="icon-button invoice-icon" type="button" aria-label="جزئیات" title="جزئیات" onClick={() => setSelected(row.id)}><Icon name="chevron" size="sm" /></button>
            </td></tr>)}</tbody>
          {/* ردیف جمع (طرح ۱۰): همان جمع‌های SQL کل این فیلتر، نه جمع این صفحه در مرورگر. */}
          {summary && tab === "list" ? <tfoot><tr>
            <th scope="row" colSpan={4}>جمع {formatCount(summary.count)} فاکتور این فیلتر</th>
            <td className="num">{toman(BigInt(summary.payableAmount))}</td>
            <td className="num">{toman(BigInt(summary.remainingAmount))}</td>
            <td colSpan={2} />
          </tr></tfoot> : null}</table></div>
        <nav className="row between" aria-label="صفحه‌بندی فاکتورها"><button type="button" className="btn" disabled={Number(page) <= 1} onClick={() => setPage(String(Number(page)-1))}>قبلی</button>
          <span>صفحه {page} · {query.data.total} فاکتور</span><button type="button" className="btn" disabled={Number(page)*50 >= query.data.total} onClick={() => setPage(String(Number(page)+1))}>بعدی</button></nav>
      </>}
    </div>
    </TabPanels>
  </section>;
}

type InvoiceSms = {
  state:string; provider?:string|null; reason?:string|null; reference:string|null;
  rendered?:string|null; pattern?:number|null;
};

function ReceiptStatus({ receipt }: { receipt: InvoiceSms }) {
  const providers: Record<string,string> = { melipayamak:"ملی‌پیامک", kavenegar:"کاوه‌نگار", smsir:"SMS.ir" };
  const labels: Record<string,string> = {
    pending:"در انتظار ارسال", sending:"در حال ارسال", skipped:"ارسال نشد",
    failed:"ارسال ناموفق بود", submitted:"درخواست ارسال شد و پذیرش تأیید نشده است",
    accepted:"پذیرفته‌شده توسط سرویس", unknown:"نتیجه نامعلوم است. گزارش سرویس را بررسی کنید.",
  };
  return <section className="solid pad stack" aria-label="وضعیت پیامک رسید">
    <strong>پیامک رسید · {labels[receipt.state] ?? "وضعیت مشخص نیست"}</strong>
    {receipt.reason && <span>{receipt.state === "skipped" && "علت در زمان بررسی ارسال · "}{receipt.reason}</span>}
    {receipt.provider && providers[receipt.provider] && <span>{providers[receipt.provider]}</span>}
    {receipt.reference && <span>شمارهٔ پیگیری <bdi dir="ltr">{receipt.reference}</bdi></span>}
    {receipt.state === "accepted" && <small>تحویل به گوشی هنوز تأیید نشده است.</small>}
    {receipt.rendered && <details><summary>متن ثبت‌شدهٔ رسید پیامکی</summary>
      <p style={{whiteSpace:"pre-line",overflowWrap:"anywhere"}}>{receipt.rendered}</p>
      {receipt.pattern && <small>رونوشت پترن {receipt.pattern.toLocaleString("fa-IR")} هنگام ارسال</small>}
    </details>}
  </section>;
}

const reviewActions = {
  "invoice.hold":"تعلیق موقت", "invoice.resume":"رفع تعلیق موقت",
  "invoice.manager_hold":"ارجاع به مدیر", "invoice.manager_resume":"اجازهٔ ادامهٔ فروش",
  "invoice.manager_cancel":"لغو پیش‌نویس", "invoice.manager_refund":"برگشت وجه و لغو پیش‌نویس",
};
type ReviewEvent = {id:string; at:string; actor:string|null; reason:string; action:keyof typeof reviewActions};

function InvoiceDetail({ id, onBack, onResume, resumeError }: { id: string; onBack: () => void; onResume: (row:Pick<Row,"id"|"branchId">)=>Promise<void>; resumeError:string }) {
  const load = useCallback((signal: AbortSignal) => api.get<{ invoice: Invoice; received?:string;pendingExchangeId?:string|null;variants?:{id:string;color:string|null;size:string|null}[];exchangeLines?:{id:string;owner:string;qty:string}[];canSettle?:boolean; linkedReceipts?:Array<{number:string;amount:string;at:string}>; smsReceipt?: InvoiceSms|null; payments: DraftPayment[]; exchanges?: {id:string; number:string; source:boolean; transfer:string}[]; canManage?:boolean; canDecide?:boolean; refundMode?:"original"|"managed"|null; reviewHistory?: ReviewEvent[]; canEditLines?:boolean; canVoidTogether?:boolean; exchangeHistory?: {id:string; at:string; removed:string; added:string; collect:string; refund:string}[]; exchangesOnly?:boolean; remaining?:string }>(`/invoices/${encodeURIComponent(id)}/overview`, { signal }), [id]);
  const [settling,setSettling] = useState(false);
  const [settledNote,setSettledNote] = useState("");
  const [revision,setRevision] = useState(0);
  const [reason,setReason] = useState("");
  const [pending,setPending] = useState(false);
  const [issue,setIssue] = useState("");
  const q = useLatestQuery({ key: id, version:revision, load });
  async function review(hold:boolean) {
    setPending(true); setIssue("");
    try { await api.patch(`/invoices/${id}/review`,{hold,reason:reason.trim(),...managerDecision}); setReason(""); setRevision(n => n+1); }
    catch(err) { setIssue(errorMessage(err)); } finally { setPending(false); }
  }
  const [target,setTarget]=useState<{id:string;owner:string}|null>(null);
  const [documentAction,setDocumentAction] = useState<"edit"|"return"|"void"|null>(null);
  const [editing, setEditing] = useState(false);
  const refundKeys = useRef(new ActionKeys());
  const [refundOpen, setRefundOpen] = useState(false);
  const [archive, setArchive] = useState(false);
  const [archiveReason, setArchiveReason] = useState("");
  const editingLock = useRef(false);
  const pendingPick = useRef<{variationId:string; key:string} | null>(null);
  async function change(fn: () => Promise<unknown>) {
    if (editingLock.current) return;
    editingLock.current = true; setPending(true); setIssue("");
    try { await fn(); setRevision(n => n + 1); }
    catch (err) { setIssue(errorMessage(err)); }
    finally { editingLock.current = false; setPending(false); }
  }
  const inv = q.data?.invoice;
  const waiting = !!inv?.managerRequestId;
  const managerDecision = inv?.managerRequestId ? {requestId:inv.managerRequestId} : {};
  const canAct = !waiting || q.data?.canDecide === true;
  const links = q.data?.exchanges ?? [];
  const sourceExchange = q.data?.exchangesOnly;
  let state = inv?.status ?? "";
  if (sourceExchange && ["returned", "partially_returned"].includes(state)) state = "exchanged";
  else if (["finalized", "paid"].includes(state) && q.data?.remaining !== undefined)
    state = BigInt(q.data.remaining) > 0n ? "open" : "settled";
  const outstanding = q.data?.payments.filter(payment => !["failed","reversed"].includes(payment.status)) ?? [];
  const editable = inv?.status === "draft" && !inv.reviewReason && q.data?.canEditLines;
  async function pick(variationId: string) {
    const prior = pendingPick.current;
    if (prior && prior.variationId !== variationId) { setIssue("ابتدا نتیجه افزودن کالای قبلی را با انتخاب همان کالا بررسی کنید."); return; }
    const op = prior ?? {variationId, key:crypto.randomUUID()};
    await change(async () => {
      pendingPick.current = op;
      try { await pos.scan(id,{variationId},{idempotencyKey:op.key}); }
      catch(err) { if(err instanceof ApiError && err.status < 500) pendingPick.current=null; throw err; }
      pendingPick.current = null;
    });
  }
  return <section className="invoice-detail stack">
    <button className="btn invoice-back" type="button" onClick={onBack}>
      <Icon name="chevron" size="sm" />بازگشت به فاکتورها
    </button>
    {q.loading ? <ResultState kind="loading" title="در حال دریافت جزئیات…" /> : q.error ? <ResultState kind="error" title={errorMessage(q.error)} /> : inv && <>
      <header className="solid pad invoice-detail-head">
        <div className="invoice-detail-heading"><div><h1>فاکتور <bdi>{inv.number ?? "پیش‌نویس"}</bdi></h1>
          <span className="muted">{date(inv.occurredAt)} · {channelLabel(inv.channel)}</span></div>
          <StatusBadge state={statusTone[state] ?? "unknown"} label={statusNames[state] ?? state} /></div>
        <dl className="invoice-detail-totals">
          <div><dt>قابل پرداخت</dt><dd><Money rial={inv.payableAmount} size="lg" /></dd></div>
          {q.data?.received !== undefined && <div><dt>دریافتی</dt><dd><Money rial={q.data.received} size="lg"/></dd></div>}
          {q.data?.remaining !== undefined && inv.status !== "cancelled" && <div><dt>ماندهٔ فاکتور</dt><dd><Money rial={q.data.remaining} size="lg" /></dd></div>}
          <div><dt>فروشنده</dt><dd>{inv.sellerName ?? inv.createdByName ?? "نامشخص"}</dd></div>
        </dl>
        <div className="invoice-next" data-state={state}>
          {q.data?.pendingExchangeId?<a className="btn btn--primary" href={`/?page=returns&returns.tab=exchanges&returns.pending=${q.data.pendingExchangeId}&returns.branch=${inv.branchId}`}>ادامهٔ تعویض باز</a>:
           <strong>{waiting?"منتظر بررسی مدیر":state==="open"?"ماندهٔ فاکتور را بررسی کنید":state==="settled"?"تسویه شده":state==="cancelled"?"فاکتور لغو شده":state==="exchanged"?"سابقهٔ تعویض در این فاکتور ثبت شده":null}</strong>}
      {!waiting && inv.status==="draft" && inv.channel==="pos" && <button type="button" className="btn" disabled={pending} onClick={()=>void onResume(inv)}>ادامه در صندوق برای ویرایش یا لغو</button>}
      {["finalized", "paid", "partially_returned", "returned"].includes(inv.status) && <>{isMobileRegister() && <MobileReceiptButton id={inv.id}/>}<a className="btn" href={`/api/invoices/${inv.id}/print`} target="_blank" rel="noopener">چاپ فاکتور / ذخیره PDF</a></>}
        </div>
        {q.data?.reviewHistory?.length ? <details>
          <summary>سابقهٔ تعلیق و تصمیم‌ها</summary>
          <ol className="stack">{q.data.reviewHistory.map(event => <li key={event.id}>
            <strong>{reviewActions[event.action]}</strong> · {date(event.at)} · <bdi>{event.actor ?? "نامشخص"}</bdi>
            <p dir="auto" style={{overflowWrap:"anywhere"}}>{event.reason}</p>
          </li>)}</ol>
        </details> : null}
        {q.data?.exchangeHistory?.length ? <details><summary>سابقهٔ تعویض همین فاکتور</summary>
          {q.data.exchangeHistory.map(event => <div key={event.id} className="stack">
            <strong>{date(event.at)}</strong><span>کالای برگشتی · {event.removed}</span><span>کالای تحویلی · {event.added}</span>
            {BigInt(event.collect)>0n ? <span>دریافت اختلاف · <Money rial={event.collect} /></span> :
              BigInt(event.refund)>0n ? <span>بازپرداخت اختلاف · <Money rial={event.refund} /></span> : <span>تعویض هم‌قیمت</span>}
          </div>)}</details> : null}
        {links.map(link => <p key={link.id}><a href={`/?page=invoices&invoices.id=${link.id}`}>{link.source ? "فاکتور جایگزین" : "فاکتور اولیه"} {link.number}</a> · انتقال از تعویض <Money rial={link.transfer} /></p>)}
      </header>
      {settledNote && <p role="status">{settledNote}</p>}
      {!!q.data?.linkedReceipts?.length && <section className="solid pad stack"><h2>دریافت‌های خزانه بابت این فاکتور</h2>
        {q.data.linkedReceipts.map(r => <div key={r.number} className="row">
          <span>رسید <bdi>{r.number}</bdi> · {date(r.at)}</span><Money rial={r.amount} />
        </div>)}
      </section>}
      {inv.customerId && !q.data?.pendingExchangeId && !waiting && ["paid","finalized","partially_returned"].includes(inv.status) && q.data?.canSettle && q.data.remaining && BigInt(q.data.remaining)>0n &&
        <section className="solid pad stack">
          <button type="button" className="btn btn--primary" aria-expanded={settling}
            onClick={()=>{setSettling(v=>!v);setSettledNote("");}}>{settling ? "بستن فرم تسویه" : "تسویه فاکتور"}</button>
          {settling && <CreditSettlement branchId={inv.branchId} customerId={inv.customerId} invoiceId={id}
            onDone={text=>{setSettling(false);setSettledNote(text);setRevision(n=>n+1);}} />}
        </section>}
      <section className="solid pad stack"><h2>اقلام فاکتور</h2>
      {editable && <button className="btn" onClick={()=>setEditing(!editing)}>{editing ? "پایان ویرایش" : "ویرایش اقلام"}</button>}
      {editable && editing && <PosProductPicker warehouseId={inv.warehouseId} busy={pending} onPick={pick} />}
      <ul className="invoice-goods">
        {inv.lines.map(l=>{
          const match=q.data?.exchangeLines?.find(x=>x.id===l.id);
          const variant=q.data?.variants?.find(x=>x.id===l.id)??l;
          return <li key={l.id}>
            <div><strong>{l.productName}</strong><small><bdi>{l.sku}</bdi>{(variant.color || variant.size) && <> · {variant.color} <bdi>{variant.size}</bdi></>}</small></div>
            <div><small>تعداد</small><bdi>{l.qty}</bdi></div>
            <div><small>قیمت واحد</small><Money rial={l.listPrice??l.unitPrice}/></div>
            <div><small>مبلغ نهایی</small><Money rial={l.netAmount}/></div>
            {editing && editable && <button className="btn" disabled={pending} onClick={()=>void change(()=>pos.removeLine(id,l.id))}>حذف قلم</button>}
            {match && !q.data?.pendingExchangeId && <button className="btn exchange-line" type="button" aria-label={"تعویض "+l.productName+" "+l.sku}
              aria-pressed={target?.id===l.id} onClick={()=>{
                setTarget(match);setDocumentAction("edit");
                requestAnimationFrame(()=>document.getElementById("invoice-exchange")?.focus());
              }}>تعویض</button>}
          </li>;
        })}
      </ul>
      </section>
      <section className="solid pad stack invoice-operations"><h2>عملیات فاکتور</h2>
      {issue && <p role="alert">{issue}</p>}
      {inv.reviewReason && <p role="status">{waiting ? "منتظر تصمیم مدیر" : "در انتظار بررسی"} · <bdi style={{overflowWrap:"anywhere"}}>{inv.reviewReason}</bdi></p>}
      {waiting && <p className="muted">{canAct
        ? "اجازهٔ ادامه، پیش‌نویس را برای صندوق‌دار باز می‌کند. برای لغو یا برگشت وجه، همان گزینه را مستقیم انتخاب کنید."
        : "تا تصمیم مدیر، امکان تغییر یا ادامهٔ این پیش‌نویس وجود ندارد."}</p>}
      <div className="invoice-tools">
        {!q.data?.pendingExchangeId && !inv.reviewReason && (["finalized","paid","partially_returned"].includes(inv.status) || (q.data?.exchangeHistory?.length && inv.lines.length > 0)) ? <div className="invoice-actions">
          {inv.channel === "web" ? <>
            <button type="button" className="btn" aria-pressed={documentAction==="edit"} onClick={()=>{setTarget(null);setDocumentAction("edit");}}>تعویض اقلام سایت</button>
            <a className="btn" href="/?page=returns&returns.tab=web">رسیدگی به درخواست مرجوعی سایت</a>
          </> : <>
            <button className="btn" aria-pressed={documentAction==="edit"} onClick={()=>{setTarget(null);setDocumentAction("edit");}}>ویرایش اقلام</button>
            <button className="btn" aria-pressed={documentAction==="return"} onClick={()=>{setTarget(null);setDocumentAction("return");}}>مرجوعی و بازپرداخت</button>
            {q.data?.canVoidTogether !== false && <button className="btn btn--danger" aria-pressed={documentAction==="void"} onClick={()=>{setTarget(null);setDocumentAction("void");}}>ابطال کامل و تسویه</button>}
          </>}
        </div> : null}
        {canAct && ["draft","finalized","paid","partially_returned"].includes(inv.status) && <div className="invoice-review">
          <Field label="دلیل عملیات"><input placeholder={waiting ? "علت تصمیم مدیر" : inv.reviewReason ? "علت رفع تعلیق" : "علت بررسی فاکتور"} value={reason} maxLength={200} onChange={e => setReason(e.target.value)} /></Field>
          <button className="btn" disabled={pending || !reason.trim()} onClick={() => void review(!inv.reviewReason)}>{waiting ? "اجازهٔ ادامهٔ فروش" : inv.reviewReason ? "رفع تعلیق" : "تعلیق برای بررسی"}</button>
          {inv.status === "draft" && outstanding.length === 0 && <button className="btn btn--danger" disabled={pending || !reason.trim()} onClick={()=>void change(()=>api.post(`/invoices/${id}/cancel`,{reason:reason.trim(),...managerDecision}))}>لغو پیش‌نویس</button>}
        </div>}
      </div>
      {documentAction && !q.data?.pendingExchangeId && <div id="invoice-exchange" className="stack" tabIndex={-1}>
        <button type="button" className="btn" onClick={()=>{setTarget(null);setDocumentAction(null);}}>بستن فرم</button>
        <Returns key={documentAction+(target?.id??"")} linkedId={target?.owner??id} {...(target?{initialLine:target.id}:{})} action={documentAction} onPosted={()=>{
        setTarget(null); setDocumentAction(null); setRevision(n=>n+1);
      }}/></div>}

      {canAct && inv.status === "draft" && q.data?.refundMode && outstanding.length > 0 &&
        (refundOpen ? <DraftRefundPanel originalOnly={q.data.refundMode==="original"} payments={outstanding} busy={pending} onCancel={()=>setRefundOpen(false)}
          onConfirm={(why,reference,payout)=>void change(async()=>{
            const body = { ...managerDecision, reason:why, paymentIds:outstanding.map(payment=>payment.id),
              ...(reference && {refundReference:reference}), ...(payout && {payoutMethod:payout}) };
            await refundKeys.current.run(JSON.stringify(body),key=>pos.refundDraft(id,body,key));
            setRefundOpen(false);
          })}/> : <button className="btn" onClick={()=>setRefundOpen(true)}>برگشت وجه و لغو پیش‌نویس</button>)}
      {!waiting && (q.data?.canManage || (inv.status === "draft" && editable && outstanding.length === 0)) && !q.data?.exchangeHistory?.length && ["draft","cancelled","returned"].includes(inv.status) && <div className="invoice-archive">
        <button className="btn" aria-expanded={archive} disabled={pending} onClick={()=>{setArchiveReason("");setArchive(!archive);}}>حذف از فهرست</button>
        {archive && <><Field label="دلیل حذف از فهرست"><input maxLength={200} value={archiveReason} onChange={e=>setArchiveReason(e.target.value)} /></Field>
          <button className="btn btn--danger" disabled={pending || !archiveReason.trim()} onClick={()=>void change(async()=>{
            await api.post(`/invoices/${id}/cancel`,{reason:archiveReason.trim(),archive:true}); onBack();
          })}>تأیید حذف از فهرست</button></>}
      </div>}
      </section><section className="solid pad stack">
      {resumeError && <p role="alert">{resumeError}</p>}
      {q.data?.smsReceipt && <ReceiptStatus receipt={q.data.smsReceipt} />}
      <h2>گردش پرداخت</h2>
      <p className="muted">کاربر صادرکننده · {inv.createdByName ?? "نامشخص"}</p>{q.data?.payments.length ? q.data.payments.map(p => <p key={p.id}>{p.name} · {toman(BigInt(p.amount))} تومان · {p.direction === "in" ? "دریافت" : "برگشت"} · {({succeeded:"موفق",settled:"تسویه‌شده",reconciled:"تطبیق‌شده",reversed:"برگشت‌خورده",failed:"ناموفق",pending:"در انتظار",unknown:"نامشخص"} as Record<string,string>)[p.status] ?? p.status}</p>) : q.data?.linkedReceipts?.length ? <p>وصول این فاکتور در بخش دریافت‌های خزانه آمده است.</p> : <p>پرداختی ثبت نشده است.</p>}
</section>
    </>}
  </section>;
}
