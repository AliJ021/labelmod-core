import { AmountInput } from "../components/ui/AmountInput.tsx";
/**
 * مرجوعی/تعویض با جست‌وجوی دقیق، انتخاب جزئی، تأیید دوم و بازیابی پایدار.
 * اثر مالی از endpoint اتمیک می‌آید؛ نتیجه نامعلوم فقط بررسی می‌شود.
 */
import { useCallback, useEffect, useState } from "react";
import { Solid } from "../components/Glass.tsx";
import { TabList, TabPanels, useTabsId } from "../components/Tabs.tsx";
import { Icon } from "../components/Icon.tsx";
import { SectionHeader } from "../components/ui/PageHeader.tsx";
import { useUrlTab } from "../lib/use-url-state.ts";
import { FullReturnApprovals } from "./FullReturnApprovals.tsx";
import { WebRefundRequests } from "./WebRefundRequests.tsx";
import { api, ApiError } from "../lib/api.ts";
import { SafeAction } from "../components/ui/SafeAction.tsx";
import { Money } from "../components/ui/Money.tsx";
import { DataTable } from "../components/ui/DataTable.tsx";
import { Note } from "../components/ui/Note.tsx";
import { StatusBadge } from "../components/ui/Status.tsx";
import { Ltr } from "../components/ui/Bidi.tsx";
import { formatJalaliMoment, formatQty } from "../lib/format.ts";
import { OpenExchanges, SuspendExchange } from "../components/OpenExchanges.tsx";
import { ExchangePanel } from "../components/ExchangePanel.tsx";
import { useRefundSplit, type RefundPlan } from "../components/RefundSplit.tsx";
import { TodayReturns } from "../components/TodayReturns.tsx";
import { ReturnRecovery, useReturnOperation } from "../components/ReturnRecovery.tsx";
import { parseRial, rialFromTomanInput, toman } from "../lib/money.ts";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import {
  pos,
  type Branch,
  type Invoice,
  type PaymentMethod,
  type Returnable as ReturnableView,
  type ReturnableLine,
  type ReturnReason,
  type Warehouse,
  type SaleReturn,
} from "../lib/pos.ts";
import {
  clampQty,
  hasSelection,
  maxReturnable,
  selectionToLines,
  type Selection,
} from "../lib/returns.ts";

/** پاسخ `POST /invoices/:id/return-account` — همه رشتهٔ ریالی از SQL. */
interface ReturnAccount {
  splitPlan?: RefundPlan | null;
  returnedValue: string; outstanding: string; funds: string; maxRefund: string; suggestedRefund: string;
  refundAmount: string; debtApplied: string; customerCredit: string; problem: string | null;
}

function message(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return "ارتباط با سرور برقرار نشد.";
}

const RETURN_TABS = [
  { key: "returns", label: "مرجوعی" },
  { key: "exchanges", label: "تعویض" },
  { key: "web", label: "درخواست‌های تأیید" },
] as const;
const RETURN_TAB_ITEMS = RETURN_TABS.map(t => ({ ...t, icon: <Icon name={t.key === "returns" ? "return" : t.key === "exchanges" ? "swap" : "external"} size="sm" /> }));

type LinkedAction = "edit" | "return" | "void";
export function Returns({ linkedId, action, onPosted,initialLine }: { initialLine?:string;linkedId?:string; action?:LinkedAction; onPosted?:()=>void } = {}) {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchId, setBranchId] = useState("");
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [reasons, setReasons] = useState<ReturnReason[]>([]);

  const [number, setNumber] = useState("");
  const [lookupKind, setLookupKind] = useState<"number" | "phone">("number");
  // طرح ۱۰: سه زبانه؛ «مرجوعی» و «تعویض» همان فرم فاکتور را با دو حالت دارند و «درخواست‌های تأیید» درخواست‌های سایت و ابطال فروشگاه را نشان می‌دهد.
  // تا عملیاتی در راه است زبانه عوض نمی‌شود (همان قفل دکمه‌های پیشین).
  const [urlTab, setTabRaw] = useUrlTab("returns.tab", RETURN_TABS, "returns");
  const tab = linkedId ? (action === "edit" ? "exchanges" : "returns") : urlTab;
  const mode: "returns" | "exchanges" = tab === "exchanges" ? "exchanges" : "returns";
  const tabsId = useTabsId();
  const [matches, setMatches] = useState<Array<{ id: string; number: string; payableAmount: string }>>([]);
  const [nextPage, setNextPage] = useState<string | null>(null);
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [view, setView] = useState<ReturnableView | null>(null);
  const [selection, setSelection] = useState<Selection>(new Map());
  const [quality, setQuality] = useState<Record<string, { restock: boolean; condition: "sellable" | "defective" }>>({});

  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [refund, setRefund] = useState("");
  const [method, setMethod] = useState("");
  const [fullCancellation,setFullCancellation] = useState(false);
  const [receivedMethods,setReceivedMethods] = useState<string[]>([]);
  const [refundReference, setRefundReference] = useState("");
  const [refundPaymentId, setRefundPaymentId] = useState("");
  const [refundSources, setRefundSources] = useState<Array<{ id: string; methodCode?: string; reference: string; remaining: string }>>([]);
  const [drawers, setDrawers] = useState<Array<{ id: string; userName: string; openedAt: string }>>([]);
  const [drawerId, setDrawerId] = useState("");

  const [draft, setDraft] = useState<SaleReturn | null>(null);
  /** مقصد کالای سالم. `""` یعنی همان انبار فاکتور. */
  const [destWh, setDestWh] = useState("");
  const [outlets, setOutlets] = useState<Warehouse[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const [activeCase,setActiveCase]=useState("");
  const [todayVersion, setTodayVersion] = useState(0);
  const operation = useReturnOperation((postedNumber) => {
    onPosted?.();
    setDone(`عملیات ${postedNumber} ثبت شد.`);
    setTodayVersion((v) => v + 1);
    setInvoice(null); setView(null); setSelection(new Map()); setRefund("");
  });

  const loadInvoice = useCallback(async (initial: Invoice, full = false,focusLine?:string) => {
      let inv = initial;
      let returnable = await pos.returnable(initial.id);
      const selected=focusLine && returnable.lines.find(l=>l.invoiceLineId===focusLine && Number(l.remainingQty)>0);
      if(focusLine&&!selected) {setError("این قلم دیگر قابل تعویض نیست. فاکتور را دوباره بررسی کنید.");return;}
      const sourcesWithGoods = returnable.receiptSources ?? [];
      if (sourcesWithGoods.length && !sourcesWithGoods.some(source => source.id === initial.id)) {
        const activeId = sourcesWithGoods[0]!.id;
        [inv, returnable] = await Promise.all([pos.invoice(activeId),pos.returnable(activeId)]);
      }
      const open = await pos.openShifts(inv.branchId);
      setDrawers(open);
      setDrawerId(open.length === 1 ? open[0]?.id ?? "" : "");
      const sources = await api.get<{ receivedMethods?: string[]; payments: Array<{ id: string; methodCode?: string; reference: string; remaining: string }> }>(`/invoices/${inv.id}/refund-sources`);
      setRefundSources(sources.payments);
      setRefundPaymentId(sources.payments.length === 1 ? sources.payments[0]!.id : "");
      const original = sources.receivedMethods ?? [];
      setReceivedMethods(original); setFullCancellation(full);
      setRefundReference(""); setMethod(original.length === 1 ? original[0]! : "");
      setMethods(current => [...current.filter(m => m.code !== "snappay" && m.code !== "digipay"), ...[...new Set(sources.payments.map(p => p.methodCode ?? "snappay"))].map(code => ({code, name: `${code === "digipay" ? "دیجی‌پی" : "اسنپ‌پی"} — برگشت تأییدشده`, kind: "gateway", requiresRef: true}))]);
      setInvoice(inv);
      setView(returnable);
      setSelection(selected?new Map([[selected.invoiceLineId,Math.min(1,Number(selected.remainingQty))]]):full ? new Map(returnable.lines.filter(l => Number(l.remainingQty)>0).map(l => [l.invoiceLineId,Number(l.remainingQty)])) : new Map());
      setQuality({});
      setRefund("");
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const [b, m, r] = await Promise.all([
          pos.branches(),
          pos.paymentMethods(),
          pos.returnReasons(),
        ]);
        setBranches(b.branches);
        setMethods(m.methods.filter((x) => ["cash", "card_reader", "gateway", "transfer"].includes(x.kind)));
        setReasons(r.reasons);
        // انبارهای آوتلت همه شعبه‌ها. فهرست شعبه `warehouses` را با
        // `kind` می‌دهد، پس فیلتر اینجا یک تصمیم نمایشی است نه یک
        // دروازه — دروازه سمت سرور است.
        setOutlets(
          b.branches.flatMap((x) => x.warehouses.filter((w) => w.kind === "outlet")),
        );
        const params = new URLSearchParams(window.location.search);
        const linked = linkedId ?? params.get("returns.invoice");
        const selectedBranch=b.branches.find(branch=>branch.id===params.get("returns.branch"));
        if (!linked && selectedBranch && params.has("returns.pending")) {
          setBranchId(selectedBranch.id);setActiveCase(params.get("returns.pending")??"");
        } else if (linked) {
          const inv = await pos.invoice(linked);
          setNumber(inv.number ?? ""); setBranchId(inv.branchId);
          await loadInvoice(inv, linkedId ? action === "void" : params.get("returns.full") === "1",initialLine);
        } else if (b.branches.length === 1) setBranchId(b.branches[0]?.id ?? "");
      } catch (err) {
        setError(message(err));
      }
    })();
  }, [linkedId,action,loadInvoice,initialLine]);

  async function guarded(fn: () => Promise<void>) {
    if (busy) return;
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

  const lookup = (before?: string) => guarded(async () => {
    if (operation.pending) throw new Error("ابتدا نتیجه عملیات قبلی را بررسی کنید");
    setDone(null); setDraft(null); setInvoice(null); setView(null);
    if (lookupKind === "phone") {
      const found = await api.get<{ invoices: typeof matches; next: string | null }>(
        `/invoices/by-phone?phone=${encodeURIComponent(number.trim())}&branchId=${branchId}${before ? `&before=${before}` : ""}`);
      setMatches(found.invoices); setNextPage(found.next);
      if (!found.invoices.length) setDone("فاکتوری برای این شماره پیدا نشد.");
    } else {
      setMatches([]); setNextPage(null);
      await loadInvoice(await pos.invoiceByNumber(number.trim(), branchId));
    }
  });

  function setQty(invoiceLineId: string, qty: number) {
    const row = view?.lines.find((l) => l.invoiceLineId === invoiceLineId);
    if (!row) return;
    const next = new Map(selection);
    next.set(invoiceLineId, clampQty(row, qty));
    setSelection(next);
    // مبلغ پیشنهادی با هر تغییر انتخاب به‌روز می‌شود، مگر اینکه
    // صندوق‌دار خودش عددی نوشته باشد — آن‌وقت دست‌نخورده می‌ماند.
    if (refund === "") setDone(null);
  }

  // «حساب مرجوعی» از سرور (مهاجرت ۱۱۶) — همان عبارت‌های `post_return`؛ مرورگر هیچ مبلغی حساب نمی‌کند.
  // بازپرداخت خالی یعنی پیشنهاد سرور: اول بدهی همین فاکتور، بعد پول تا سقف دریافت‌شده.
  const typedText = refund.trim();
  const typedRial = typedText === "" ? null : rialFromTomanInput(typedText);
  const accountLines = selectionToLines(selection).map(l => `${l.invoiceLineId}:${l.qty}`).join(",");
  const accountKey = invoice && accountLines ? `${invoice.id}|${accountLines}|${typedText === "" ? "" : typedRial ?? "bad"}|${fullCancellation ? "full" : ""}` : "";
  const loadAccount = useCallback((signal: AbortSignal) => {
    const [invoiceId = "", lines = "", typed = "", full = ""] = accountKey.split("|");
    return api.post<ReturnAccount>(`/invoices/${encodeURIComponent(invoiceId)}/return-account`, {
      lines: lines.split(",").map(p => { const [invoiceLineId = "", qty = "0"] = p.split(":"); return { invoiceLineId, qty }; }),
      ...(full === "full" && {fullCancellation:true}),
      ...(typed === "" ? {} : { refundAmount: typed }),
    }, { signal });
  }, [accountKey]);
  const account = useLatestQuery({ key: accountKey, load: loadAccount, delay: 200, enabled: accountKey !== "" && (typedText === "" || typedRial !== null) });
  const suggestion = account.data ? parseRial(account.data.suggestedRefund) : null;
  const typedRefund = typedText === "" ? suggestion : typedRial;
  const selectedLines = selectionToLines(selection).map(l => ({ ...l, ...(quality[l.invoiceLineId] ?? { restock: true, condition: "sellable" as const }) }));

  const split=useRefundSplit(account.data?.splitPlan,typedRefund,methods,note,busy || !!draft || !!operation.pending);

  async function submit() {
    if (!invoice || typedRefund === null) throw new Error("اقلام مرجوعی کامل نیست");
    const body = {
      invoiceId: invoice.id, reasonCode: reason, refundAmount: typedRefund.toString(),
      lines: selectedLines, confirmed: true, ...(fullCancellation && {fullCancellation:true}),
      ...(note.trim() ? { reasonNote: note.trim() } : {}),
      ...(typedRefund>0n && (split ? {splitRefund:split.payload} : method ? { refundMethod: method } : {})),
      ...(typedRefund>0n && !split && chosen?.requiresRef && refundReference.trim() && {refundReference:refundReference.trim()}),
      ...(typedRefund>0n && !split && (method === "snappay" || method === "digipay") && refundReference.trim() && refundPaymentId ? { refundPaymentId } : {}),
      ...(typedRefund>0n && (split ? split.hasCash : chosen?.kind === "cash" || method === "") && drawerId ? { shiftId: drawerId } : {}),
      ...(destWh ? { warehouseId: destWh } : {}),
    };
    await operation.run("returns", body);
  }

  /** نام کالا از خودِ فاکتور می‌آید — `returnable` فقط شناسه می‌دهد. */
  function nameOf(invoiceLineId: string) {
    const l = invoice?.lines.find((x) => x.id === invoiceLineId);
    return l ? { name: l.productName, sku: l.sku, color: l.color ?? null, size: l.size ?? null } : { name: "—", sku: "", color: null, size: null };
  }

  const chosen = methods.find((m) => m.code === method) ?? null;
  const incompleteRefund=typedRefund!==null && typedRefund>0n && (split ? !split.ready :
    (receivedMethods.length>0 && (!method || (!receivedMethods.includes(method) && !note.trim()))) ||
    (method && !chosen) || (chosen?.requiresRef && !refundReference.trim()) ||
    ((method==="snappay" || method==="digipay") && (!refundPaymentId || !refundReference.trim())));
  const ready = invoice !== null && hasSelection(selection) && reason !== "";

  return (
    <div className="stack" style={{ gap: "var(--s-4)" }}>
      {!linkedId && <TabList id={tabsId} items={RETURN_TAB_ITEMS} value={tab} onChange={k => { if (!operation.pending) setTabRaw(k); }} label="مرجوعی و تعویض" />}
      <TabPanels id={tabsId} items={RETURN_TAB_ITEMS} value={tab} className="stack returns-panel">
      {tab === "web" ? <div className="stack" key={branchId}>
        {branches.length > 1 && <label className="auth-field">شعبهٔ درخواست‌ها
          <select value={branchId} onChange={e => {
            setBranchId(e.target.value); setInvoice(null); setView(null); setMatches([]);
          }}>
            <option value="">انتخاب شعبه</option>
            {branches.map(branch => <option value={branch.id} key={branch.id}>{branch.name}</option>)}
          </select>
        </label>}
        <FullReturnApprovals branchId={branchId}/><WebRefundRequests branchId={branchId} /></div> : <>
      {mode==="exchanges" && branchId && !linkedId && <OpenExchanges key={branchId+activeCase} branchId={branchId} initialId={activeCase}
        refresh={()=>{setTodayVersion(v=>v+1);setInvoice(null);setView(null);setSelection(new Map());}}/>}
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
      {/* طرح ۱۰: دو ستون — «۱. فاکتور و اقلام» و «۲. حساب مرجوعی»؛ روی عرض کم زیر هم. */}
      <div className={`returns-grid${view && invoice ? " returns-grid--loaded" : ""}`}>
      <Solid as="section" className="list-card returns-invoice" aria-labelledby="ret-find">
        <SectionHeader id="ret-find" title={mode === "exchanges" ? "۱. فاکتور تعویض" : "۱. فاکتور و اقلام برگشتی"}
          description={invoice && view ? <>فاکتور <Ltr>{invoice.number}</Ltr>{typeof invoice.occurredAt === "string" ? ` · ${formatJalaliMoment(invoice.occurredAt)}` : ""}{invoice.createdByName ? ` · ${invoice.createdByName}` : ""}</>
            : "شماره دقیق فاکتور یا شماره همراه ثبت‌شده مشتری را وارد کنید."} />
        <div className="list-card-body stack">
        <ReturnRecovery operation={operation} />

        {!linkedId && branches.length > 1 ? (
          <div className="stack" style={{ gap: "var(--s-2)", marginBottom: "var(--s-3)" }}>
            {branches.map((b) => (
              <button
                key={b.id}
                type="button"
                className={b.id === branchId ? "btn btn--primary" : "btn"}
                onClick={() => { setBranchId(b.id); setInvoice(null); setView(null); setMatches([]); }}
                disabled={!!operation.pending}
              >
                {b.name}
              </button>
            ))}
          </div>
        ) : null}

        {!linkedId && <form
          className="stack returns-lookup"
          style={{ gap: "var(--s-3)" }}
          onSubmit={(e) => {
            e.preventDefault();
            void lookup();
          }}
        >
          <div className="auth-field returns-lookup-kind">
            <label htmlFor="ret-lookup-kind">جست‌وجو با</label>
            <select id="ret-lookup-kind" value={lookupKind} disabled={!!operation.pending} onChange={e => { setLookupKind(e.target.value as "number" | "phone"); setNumber(""); setMatches([]); setNextPage(null); }}>
              <option value="number">شماره فاکتور</option><option value="phone">شماره همراه مشتری</option>
            </select>
          </div>
          <div className="auth-field returns-lookup-no">
            <label htmlFor="ret-no">{lookupKind === "number" ? "شماره فاکتور" : "شماره همراه"}</label>
            <input
              id="ret-no"
              value={number}
              onChange={(e) => setNumber(e.target.value)}
              placeholder={lookupKind === "number" ? "123456" : "۰۹۱۲…"}
              disabled={!!operation.pending}
              autoComplete="off"
            />
          </div>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy || !!operation.pending || !operation.ready || number.trim() === "" || branchId === ""}
          >
            {busy ? "…" : "پیدا کن"}
          </button>
        </form>}
        <div className="stack">{matches.map(row => <button className="btn" type="button" key={row.id} disabled={busy || !!operation.pending}
          onClick={() => void guarded(async () => loadInvoice(await api.get<Invoice>(`/invoices/${row.id}`)))}>
          {row.number} · <Money rial={row.payableAmount} />
        </button>)}</div>
        {nextPage ? <button className="btn" disabled={busy || !!operation.pending} onClick={() => void lookup(nextPage)}>صفحه بعد</button> : null}
        {view && invoice ? (
          <fieldset className="stack returns-steps" disabled={!!operation.pending} style={{ border: 0, padding: 0, minWidth: 0 }}>
            {/* مهلت از همان تنظیمی که «دیرهنگام» را تعیین می‌کند (`windowHours` پاسخ سرور)؛ پاسخ قدیمی‌تر فقط ساعت گذشته را می‌گوید. */}
            {/* ساعتِ نیامده (پاسخ قدیمی‌تر) هیچ نشانی نمی‌سازد؛ «۰ ساعت» حدس است. */}
            {typeof view.hoursSinceSale === "number" ? <p className="returns-window">{view.late
              ? <StatusBadge state="failed" label={`خارج از مهلت: ${formatQty(String(view.hoursSinceSale))} ساعت از فروش گذشته${view.windowHours ? ` (مهلت ${formatQty(String(view.windowHours))} ساعت)` : ""}`} />
              : <StatusBadge state="active" label={view.windowHours ? `در مهلت: ${formatQty(String(view.hoursSinceSale))} ساعت از ${formatQty(String(view.windowHours))} ساعت گذشته` : `${formatQty(String(view.hoursSinceSale))} ساعت از فروش گذشته`} />}</p> : null}
            {view.late ? (
              <p className="solid pos-alert" role="status">
                <span className="dot dot--warn" aria-hidden="true">●</span> این فروش{" "}
                {view.hoursSinceSale} ساعت پیش بوده و از مهلت مرجوعی گذشته — ثبتش تأیید
                مدیر می‌خواهد.
              </p>
            ) : null}
            {(view.receiptSources?.length ?? 0) > 1 && <label className="auth-field">
              اقلام خرید یا تعویض برای این عملیات
              <select value={invoice.id} disabled={busy || !!draft || !!operation.pending} onChange={e => {
                const source = e.target.value;
                void guarded(async () => loadInvoice(await pos.invoice(source)));
              }}>{view.receiptSources!.map(source => <option key={source.id} value={source.id}>{source.items}</option>)}</select>
            </label>}
            <DataTable caption={`اقلام فاکتور ${invoice.number ?? ""}؛ مبلغ‌ها به تومان`} stack density="compact"
              rowKey={(l: ReturnableLine) => l.invoiceLineId} rows={view.receiptSources?.length ? view.lines.filter(l => Number(l.remainingQty)>0) : view.lines} columns={[
                { key: "item", header: "کالا", cell: (l: ReturnableLine) => { const info = nameOf(l.invoiceLineId); return <span className="cell-stack">
                  <strong>{info.name}</strong>
                  <span className="muted small"><Ltr>{info.sku}</Ltr>{info.color ? ` · ${info.color}` : ""}{info.size ? ` · ${info.size}` : ""}
                    {Number(l.returnedQty) > 0 ? ` · قبلاً برگشته ${formatQty(l.returnedQty)}` : ""}</span></span>; } },
                { key: "sold", header: "فروخته", numeric: true, cell: (l: ReturnableLine) => <span className="num">{typeof l.soldQty === "string" ? formatQty(l.soldQty) : "—"}</span> },
                { key: "price", header: "بهای همان فروش", numeric: true, cell: (l: ReturnableLine) => <Money rial={typeof l.unitPrice === "string" ? l.unitPrice : null} unit={false} /> },
                { key: "qty", header: "برگشتی", cell: (l: ReturnableLine) => {
                  const max = maxReturnable(l); const picked = selection.get(l.invoiceLineId) ?? 0; const info = nameOf(l.invoiceLineId);
                  return <span className="cell-inline returns-qty"><span className="qty">
                    <button type="button" onClick={() => setQty(l.invoiceLineId, picked - 1)} disabled={busy || fullCancellation || picked <= 0} aria-label={`کم کردن ${info.name}`}>−</button>
                    <span className="num" aria-live="polite">{picked}</span>
                    <button type="button" onClick={() => setQty(l.invoiceLineId, picked + 1)} disabled={busy || fullCancellation || picked >= max} aria-label={`اضافه کردن ${info.name}`}>+</button>
                  </span><span className="muted small">{max === 0 ? "کاملاً برگشته" : `حداکثر ${max}`}</span></span>; } },
                { key: "condition", header: "وضعیت کالا", cell: (l: ReturnableLine) => {
                  const picked = selection.get(l.invoiceLineId) ?? 0; const info = nameOf(l.invoiceLineId);
                  if (!picked) return <span className="muted" aria-label="انتخاب نشده">—</span>;
                  const current = quality[l.invoiceLineId];
                  const condition = current?.restock === false ? "no_restock" : current?.condition ?? "sellable";
                  const description = `return-condition-${l.invoiceLineId}`;
                  return <span className="returns-disposition">
                    <select className="returns-condition" aria-label={`وضعیت برگشتی ${info.name}`}
                      aria-describedby={description} value={condition}
                      onChange={e => {
                        const value = e.currentTarget.value;
                        setQuality(previous => ({ ...previous, [l.invoiceLineId]: {
                          restock: value !== "no_restock", condition: value === "defective" ? "defective" : "sellable",
                        } }));
                      }}>
                      <option value="sellable">سالم</option>
                      <option value="defective">معیوب</option>
                      <option value="no_restock">بدون ورود</option>
                    </select>
                    <small id={description}>{condition === "sellable" ? "بازگشت به انبار انتخاب‌شده"
                      : condition === "defective" ? "ورود به انبار معیوب" : "موجودی تغییر نمی‌کند"}</small>
                  </span>; } },
              ]} />
            <Note>بهای برگشتی همان قیمت و بهای تمام‌شدهٔ همان فروش است، نه میانگین جاری انبار. فاکتور بیرون از مهلت مجوز «مرجوعی خارج از مهلت» می‌خواهد.</Note>
          </fieldset>
        ) : null}
        </div>
      </Solid>

      {view && invoice ? (
        <fieldset className="stack returns-account-col" disabled={!!operation.pending} style={{ border: 0, padding: 0, minWidth: 0 }}>
          <Solid as="section" className="list-card returns-account" aria-labelledby="ret-account">
            <SectionHeader id="ret-account" title={mode === "exchanges" ? "۲. علت تعویض" : "۲. حساب مرجوعی"} description="پیش از تأیید، هیچ اثری ثبت نمی‌شود." />
            <div className="list-card-body stack" style={{ gap: "var(--s-3)" }}>
            {/* طرح ۱۰: «حساب مرجوعی» — فقط اعداد معلوم، بی محاسبهٔ پولی در مرورگر. اثر واقعی
                (صفرکردن بدهی همین فاکتور و مازاد به اعتبار مشتری) را `post_return` در تراکنش ثبت تعیین می‌کند. */}
            {/* طرح ۱۰: هر ردیف از `return_account_preview` سرور (همان عبارت‌های ثبت)؛ تا انتخاب نشده، «—». */}
            <dl className="return-account">
              <div><dt>ارزش کالای برگشتی (بهای همان فروش)</dt><dd>{account.data ? <Money rial={account.data.returnedValue} /> : "—"}</dd></div>
              {mode === "returns" ? <>
                <div><dt>بدهی همین فاکتور</dt><dd>{account.data ? <Money rial={account.data.outstanding} /> : "—"}</dd></div>
                <div><dt>اول صرف بدهی</dt><dd>{account.data ? <Money rial={account.data.debtApplied} /> : "—"}</dd></div>
                <div><dt>سقف بازپرداخت (دریافت‌شده)</dt><dd>{account.data ? <Money rial={account.data.maxRefund} /> : "—"}</dd></div>
                <div><dt>بازپرداخت</dt><dd>{account.data ? <Money rial={account.data.refundAmount} /> : "—"}</dd></div>
                {account.data && account.data.customerCredit !== "0" ? <div><dt>مازاد به اعتبار مشتری</dt><dd><Money rial={account.data.customerCredit} /></dd></div> : null}
              </> : null}
            </dl>
            {accountKey === "" ? null : account.loading ? <p className="muted small" role="status">در حال محاسبهٔ حساب مرجوعی…</p>
              : account.error ? <p role="alert">حساب مرجوعی خوانده نشد: {message(account.error)} تا روشن نشود، ثبت ممکن نیست.</p>
              : mode === "returns" && account.data?.problem ? <p role="alert">{account.data.problem}</p> : null}
            {typedText !== "" && typedRial === null ? <p role="alert">مبلغ بازپرداخت نامعتبر است.</p> : null}
            <p className="muted small return-account-rule">بازپرداخت از دریافت‌شده بیشتر نمی‌شود؛ مازادِ ارزش کالا اول بدهی همین فاکتور را صفر می‌کند و بعد اعتبار مشتری می‌شود. پیش از ثبت، هیچ اثری ثبت نمی‌شود.</p>

            <label className="auth-field">
              <span>علت مرجوعی</span>
              {/* فهرست از `platform.setting` می‌آید، نه از کد. */}
              <select value={reason} onChange={(e) => setReason(e.target.value)}>
                <option value="">— انتخاب کنید —</option>
                {reasons.map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="auth-field">
              <span>{split?.changed || receivedMethods.length && method && !receivedMethods.includes(method) ? "دلیل تغییر روش بازپرداخت" : "توضیح (اختیاری)"}</span>
              <input value={note} onChange={(e) => setNote(e.target.value)} />
            </label>

            {mode === "returns" ? <><label className="auth-field">
              <span>
                مبلغ بازپرداخت (تومان) — خالی یعنی پیشنهاد سرور:{" "}
                <span className="num">{suggestion === null ? "—" : toman(suggestion)}</span>
              </span>
              <AmountInput
                type="text"
                inputMode="numeric"
                value={refund} disabled={fullCancellation}
                onChange={(e) => setRefund(e.target.value)}
                placeholder={suggestion === null ? "" : toman(suggestion)}
              />
            </label>

            {typedRefund!==null && typedRefund>0n && (split ? split.editor : <><div className="stack" style={{ gap: "var(--s-2)" }}>
              <span className="muted small">روش بازپرداخت</span>
              {receivedMethods.length > 0 && <span className="small">روش دریافت اولیه‌ · {receivedMethods.map(code => methods.find(m=>m.code===code)?.name ?? code).join("، ")}</span>}
              {methods.map((m) => (
                <button
                  key={m.code}
                  type="button"
                  className={m.code === method ? "btn btn--primary" : "btn"}
                  onClick={() => { setMethod(m.code); setRefundPaymentId(""); setRefundReference(""); }}
                  aria-pressed={m.code === method}
                  disabled={busy || (accountKey !== "" && !account.data)}
                >
                  {m.name}
                </button>
              ))}
            </div>
            {(method === "snappay" || method === "digipay") && <div className="stack solid pad">
              <p>ابتدا برگشت را در پنل {method === "digipay" ? "دیجی‌پی" : "اسنپ‌پی"} تأیید کنید؛ این فرم پولی جابه‌جا نمی‌کند.</p>
              <label>پرداخت اصلی {method === "digipay" ? "دیجی‌پی" : "اسنپ‌پی"}<select aria-label={`پرداخت اصلی ${method === "digipay" ? "دیجی‌پی" : "اسنپ‌پی"}`} value={refundPaymentId} disabled={busy || !!draft} onChange={e => setRefundPaymentId(e.target.value)}>
                <option value="">انتخاب پرداخت</option>{refundSources.filter(p => (p.methodCode ?? "snappay") === method).map(p => <option key={p.id} value={p.id}>{p.reference} · باقی‌مانده {toman(parseRial(p.remaining))} تومان</option>)}
              </select></label>
              <label>شماره پیگیری برگشت تأییدشده<input value={refundReference} maxLength={200} disabled={busy || !!draft} onChange={e => setRefundReference(e.target.value)} /></label>
            </div>}
            {chosen?.requiresRef && !["digipay","snappay"].includes(method) && <label className="auth-field">پیگیری بازپرداخت بانکی
              <input value={refundReference} maxLength={200} onChange={e=>setRefundReference(e.target.value)} /></label>}
            </>)}
            {typedRefund!==null && typedRefund>0n && (split ? split.hasCash : chosen?.kind === "cash" || method === "") && drawers.length > 1 ? (
              <label className="auth-field">
                <span>صندوق بازپرداخت</span>
                <select value={drawerId} onChange={(e) => setDrawerId(e.target.value)} disabled={busy || draft !== null}>
                  <option value="">صندوق را انتخاب کنید</option>
                  {drawers.map((d) => <option key={d.id} value={d.id}>{d.userName} — {new Date(d.openedAt).toLocaleString("fa-IR")}</option>)}
                </select>
              </label>
            ) : null}
            {chosen?.kind === "cash" ? (
              <p className="muted small" style={{ margin: 0 }}>
                بازپرداخت نقدی شیفت باز می‌خواهد — وگرنه پول از کشو می‌رود ولی در شمارش
                نمی‌آید.
              </p>
            ) : null}

            </> : null}
            {/*
              مقصد کالای سالم — قفسه یا آوتلت.

              ⚠️ فقط وقتی نشان داده می‌شود که آوتلتی تعریف شده باشد.
              یک انتخاب‌گر تک‌گزینه‌ای فقط جای صفحه را می‌گیرد و
              صندوق‌دار را به فکر می‌اندازد که چیزی را جا انداخته.

              کالای **معیوب** اینجا نمی‌آید: آن فارغ از این انتخاب به
              انبار معیوب می‌رود و صندوق‌دار تصمیمی درباره‌اش ندارد.
            */}
            {outlets.length > 0 ? (
              <label className="auth-field">
                <span>کالای سالم کجا برگردد؟</span>
                <select
                  className="set-input"
                  value={destWh}
                  disabled={busy}
                  onChange={(e) => setDestWh(e.target.value)}
                >
                  <option value="">همان‌جا که فروخته شد</option>
                  {outlets.map((w) => (
                    <option key={w.id} value={w.id}>{w.name}</option>
                  ))}
                </select>
              </label>
            ) : null}

            {mode === "returns" ? <SafeAction trigger={fullCancellation ? "بررسی ابطال کامل" : "۱. بررسی مرجوعی"} title={fullCancellation ? "تأیید ابطال و تسویهٔ کامل فاکتور" : "۲. تأیید نهایی مرجوعی"} triggerVariant="primary"
              summary={account.data ? <dl className="settings-facts">
                <div><dt>بازپرداخت</dt><dd><Money rial={account.data.refundAmount} />{split?.summary}</dd></div>
                <div><dt>صرف بدهی همین فاکتور</dt><dd><Money rial={account.data.debtApplied} /></dd></div>
                {account.data.customerCredit !== "0" ? <div><dt>به اعتبار مشتری</dt><dd><Money rial={account.data.customerCredit} /></dd></div> : null}
              </dl> : <p>بازپرداخت: <Money rial={typedRefund} /></p>}
              consequence="فقط اقلام و تعداد انتخاب‌شده به انبار برمی‌گردند و تسویه مالی هم‌زمان ثبت می‌شود."
              confirmLabel={fullCancellation ? "ابطال و تسویهٔ همهٔ اقلام باقی‌مانده" : "اقلام و مبلغ را تأیید می‌کنم؛ ثبت مرجوعی"} pendingLabel="در حال ثبت مرجوعی…"
              disabled={busy || !!operation.pending || !operation.ready || !ready || !!incompleteRefund || typedRefund === null || !account.data || !!account.data.problem || (typedRefund > 0n && (split ? split.hasCash : chosen?.kind === "cash" || method === "") && drawers.length > 1 && drawerId === "")}
              run={submit} verify={operation.verify} onDone={() => undefined} /> : null}
            </div>
          </Solid>
        </fieldset>
      ) : null}
      </div>
      {view && invoice && mode === "exchanges" ? (
        <fieldset className="stack" disabled={!!operation.pending} style={{ border: 0, padding: 0, minWidth: 0 }}>
          {!busy && <SuspendExchange key={invoice.id} invoiceId={invoice.id} number={invoice.number??""}
            lines={selectedLines} warehouseId={destWh || invoice.warehouseId} reasonCode={reason} reasonNote={note}
            onDone={id=>{if(linkedId){onPosted?.();return;}setActiveCase(id);setInvoice(null);setView(null);setSelection(new Map());setRefund("");
              setTodayVersion(v=>v+1);setDone("برگشت ثبت شد. ادامه از تعویض‌های باز بالای صفحه.");}}/>}
          <ExchangePanel key={invoice.id} invoice={invoice} lines={selectedLines} reasonCode={reason} reasonNote={note}
            returnWarehouseId={destWh || invoice.warehouseId} warehouses={branches.find(b => b.id === invoice.branchId)?.warehouses ?? []}
            methods={methods} locked={busy || !!operation.pending || !operation.ready}
            run={body => operation.run("exchanges", body)} verify={operation.verify} />
        </fieldset>
      ) : null}
      {/* طرح ۱۰: فهرست برگ‌های ثبت‌شدهٔ امروز، زیر هر دو زبانهٔ مرجوعی و تعویض. */}
      {!linkedId && <TodayReturns version={todayVersion} />}
      </>}
      </TabPanels>
    </div>
  );
}
