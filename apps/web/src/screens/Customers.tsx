import { statusNames } from "../lib/invoice-status.ts";
import { JalaliInput } from "../components/ui/JalaliInput.tsx";
import { ExcelButton } from "../components/ExcelExport.tsx";
import { Field } from "../components/ui/Controls.tsx";
import { jalaliInputOf, parseJalaliDate } from "../lib/report-filters.ts";
import { StatusBadge } from "../components/ui/Status.tsx";
import { channelLabel, formatCount, formatJalaliDay } from "../lib/format.ts";
import { useInlineDetail } from "../components/ui/useInlineDetail.tsx";
import { DataTable, type Column } from "../components/ui/DataTable.tsx";
import { Money } from "../components/ui/Money.tsx";
import { Note } from "../components/ui/Note.tsx";
import { CustomersSummaryRow } from "../components/CustomersSummaryRow.tsx";
import { AmountInput } from "../components/ui/AmountInput.tsx";
import { useUrlState } from "../lib/use-url-state.ts";
/**
 * پرونده مشتری.
 *
 * ── سه چیزی که این صفحه نگه می‌دارد ────────────────────────────────
 *
 * **شماره کلید تطبیق است.** ثبت شماره‌ای که از قبل هست، مشتری دوم
 * نمی‌سازد — همان را باز می‌کند. صفحه هم همین را می‌گوید، وگرنه
 * کاربر فکر می‌کند کارش انجام نشده.
 *
 * **مانده از دفتر می‌آید، نه از یک ستون.** عددی که اینجا دیده می‌شود
 * همان است که در گزارش «دریافتنی و پرداختنی» است، چون هر دو از
 * `ledger.party_tafsili` می‌آیند.
 *
 * **رضایت پیامک و تبلیغات دو چیزند.** مشتری‌ای که فاکتورش را با
 * پیامک می‌خواهد، لزوماً تبلیغات نمی‌خواهد. یکی‌کردنشان یک تخلف
 * است، نه یک ساده‌سازی.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Solid } from "../components/Glass.tsx";
import { SearchField } from "../components/SearchField.tsx";
import { Icon } from "../components/Icon.tsx";
import { SectionHeader } from "../components/ui/PageHeader.tsx";
import { Ltr } from "../components/ui/Bidi.tsx";
import { ResultState } from "../components/ResultState.tsx";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import { api, ApiError } from "../lib/api.ts";
import { parseRial, rialFromTomanInput, toman } from "../lib/money.ts";
import { normalizeDigits } from "../lib/settings-value.ts";
import {
  CUSTOMER_STATUS,
  MEASURE_GROUP,
  people,
  type Customer,
  type CustomerInvoice,
  type FittingVariation,
  type MeasureKey,
} from "../lib/people.ts";

function message(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return "ارتباط با سرور برقرار نشد.";
}

function shortDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat("fa-IR", { dateStyle: "short" }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}


/** «۰۹۱۲ *** ۴۸۲۱» — فهرست شماره را کامل نشان نمی‌دهد (طرح ۱۰)؛ پرونده نشانش می‌دهد. */
export function maskMobile(mobile: string): string {
  return mobile.length >= 8 ? `${mobile.slice(0, 4)} *** ${mobile.slice(-4)}` : mobile;
}

const unknown = <span className="muted" title="نامعلوم">—<span className="sr-only">نامعلوم</span></span>;
/** مبلغ دفتر: صفر «—» است چون یکی از دو ستون همیشه صفر است؛ پاسخ بی‌ستون «نامعلوم». */
const ledgerCell = (value: string | undefined, tone: "due" | "credit") => {
  if (value === undefined) return unknown;
  const v = BigInt(value);
  return v === 0n ? <span className="muted">—</span> : <span className={tone === "due" ? "invoice-due" : "customer-credit"}><Money rial={v} /></span>;
};

/** ستون‌های V10: مشتری (موبایل پوشیده)، از، ماندهٔ دفتر (طلب)، اعتبار نزد ما، ثبت‌نشده (موقت)، پیامک بازاریابی. */
const CUSTOMER_COLUMNS: readonly Column<Customer>[] = [
  { key: "name", header: "مشتری", cell: (c) => <span className="cell-stack">
    {c.fullName ? <strong className="cell-title">{c.fullName}</strong> : <span className="muted">بی‌نام</span>}
    <small className="cell-sub"><Ltr>{maskMobile(c.mobile)}</Ltr></small>
    {c.status === "active" ? null : <StatusBadge state={c.status === "blocked" ? "attention" : "archived"} label={CUSTOMER_STATUS[c.status] ?? c.status} />}
  </span> },
  { key: "since", header: "از", cell: (c) => <span className="num">{c.createdAt ? formatJalaliDay(c.createdAt) : "—"}</span> },
  { key: "owed", header: "ماندهٔ دفتر (طلب)", numeric: true, cell: (c) => ledgerCell(c.ledgerOwed, "due") },
  { key: "credit", header: "اعتبار نزد ما", numeric: true, cell: (c) => ledgerCell(c.ledgerCredit, "credit") },
  { key: "unposted", header: "ثبت‌نشده (موقت)", numeric: true, cell: (c) => {
    if (c.ledgerUnposted === undefined) return unknown;
    const v = BigInt(c.ledgerUnposted);
    // علامت صریح: «+» یعنی بستن دوره به طلب اضافه می‌کند، «−» کم.
    return v === 0n ? <span className="muted">—</span> : <span className="customer-unposted" title="پس از بستن دوره به طلب می‌رود">
      {v > 0n ? <span aria-hidden="true">+</span> : null}<Money rial={v} /></span>;
  } },
  { key: "consent", header: "پیامک بازاریابی", cell: (c) => c.consentMarketing ? <StatusBadge state="completed" label="روشن" quiet /> : <StatusBadge state="cancelled" label="خاموش" quiet /> },
];

export function Customers() {
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useUrlState("customers.search");
  useEffect(()=>setQ(submitted),[submitted]);
  const [revision, setRevision] = useState(0);
  const [open, setOpen] = useState<{ customer: Customer; invoices: CustomerInvoice[] } | null>(
    null,
  );
  const inline = useInlineDetail(open?.customer.id);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [mobile, setMobile] = useState("");
  const [fullName, setFullName] = useState("");

  const [audience, setAudience] = useState("all");
  const [smsFailure, setSmsFailure] = useState<{
    id: string; input: Pick<Parameters<typeof people.updateCustomer>[1], "consentSms" | "consentMarketing">; text: string;
  } | null>(null);
  const [title, setTitle] = useState("all");
  const filters = JSON.stringify([submitted, title, audience]);
  const [position, setPosition] = useState({ filters, page: 1 });
  const page = position.filters === filters ? position.page : 1;
  const start = useRef<HTMLDivElement>(null);
  const load = useCallback((signal: AbortSignal) => people.customers(submitted, { signal }, title, audience, page), [submitted, title, audience, page]);
  const query = useLatestQuery({ key: JSON.stringify([filters, page]), version: revision, load });
  function goTo(next: number) {
    setOpen(null);
    setPosition({ filters, page: next });
    start.current?.focus({ preventScroll: true });
    start.current?.scrollIntoView({ block: "start" });
  }
  function pager(where: string) {
    if (page === 1 && !query.data?.hasMore) return null;
    return <nav className="customer-pager" aria-label={`صفحه‌بندی مشتریان ${where}`}>
      <button className="btn" type="button" disabled={busy || page === 1} onClick={() => goTo(page - 1)}>صفحهٔ قبل</button>
      <span role="status">صفحهٔ {formatCount(page)}</span>
      <button className="btn" type="button" disabled={busy || !query.data?.hasMore} onClick={() => goTo(page + 1)}>صفحهٔ بعد</button>
    </nav>;
  }
  const rows = query.data?.customers ?? [];
  const totals = query.data?.totals ?? null;
  /*
   * تصمیم مالک (۲۰۲۶/۱۱/۰۹): فروشگاه نسیه نمی‌فروشد، پس ستون «ثبت‌نشده (موقت)» فقط وقتی پنهان می‌شود که
   * سرور صفربودن را تأیید کرده باشد: جمع **و** تک‌تک ردیف‌ها صفر (مثبت و منفی ممکن است جمع را صفر کنند).
   * ردیف بی‌مقدار (پاسخ قدیمی‌تر) ستون را نگه می‌دارد تا «نامعلوم» دیده شود، نه صفر.
   */
  const hideUnposted = totals?.unposted === "0" && rows.every((c) => c.ledgerUnposted === "0");
  function reload(term: string) { setSubmitted(term); setRevision(v => v + 1); }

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

  function resetList() {
    setPosition({ filters, page: 1 });
    setOpen(null);
  }
  const search = () => { resetList(); setError(null); reload(q); };

  const create = () =>
    guarded(async () => {
      setNote(null);
      const out = await people.upsertCustomer({
        mobile: normalizeDigits(mobile),
        ...(fullName.trim() === "" ? {} : { fullName: fullName.trim() }),
      });
      // شماره تکراری مشتری دوم نمی‌سازد — و کاربر باید بداند کدام شد.
      setNote(
        out.created
          ? `مشتری تازه ثبت شد: ${out.mobile}`
          : `این شماره از قبل ثبت شده بود؛ پرونده‌اش باز شد.`,
      );
      setCreating(false);
      setMobile("");
      setFullName("");
      resetList();
      reload(q);
      setOpen(await people.customer(out.id));
    });

  const openFile = (id: string) =>
    guarded(async () => {
      setNote(null);
      setSmsFailure(null);
      setOpen(await people.customer(id));
    });

  const patch = (id: string, input: Parameters<typeof people.updateCustomer>[1]) =>
    guarded(async () => {
      const isSms = input.consentSms !== undefined || input.consentMarketing !== undefined;
      if (isSms) setSmsFailure(null);
      try {
        const updated = await people.updateCustomer(id, input);
        setOpen(current => current?.customer.id === id ? { ...current, customer: updated } : current);
        reload(submitted);
      } catch (err) {
        if (!isSms) throw err;
        setSmsFailure({ id, input, text: message(err) });
      }
    });

  return (
    <div className="stack" style={{ gap: "var(--s-3)" }}>
      <CustomersSummaryRow />
      {error ? (
        <p className="solid pos-alert" role="alert">
          <span className="dot dot--crit" aria-hidden="true">●</span> {error}
        </p>
      ) : null}
      {note ? (
        <p className="solid pos-alert" role="status">
          <span className="dot dot--good" aria-hidden="true">●</span> {note}
        </p>
      ) : null}

      <form
        className="customer-search"
        role="search"
        aria-label="جست‌وجوی مشتری"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
          <label>دریافت پیامک<select value={audience} onChange={e => { resetList(); setAudience(e.target.value); }}>
            <option value="all">همهٔ مشتریان</option><option value="receipt">رسید خرید روشن</option>
            <option value="marketing">پیشنهادها روشن</option><option value="no_marketing">پیشنهادها خاموش</option>
          </select></label>
        <ExcelButton name="مشتریان" load={async () => {
          const { customers } = await api.get<{customers: Customer[]}>(`/customers/export?${new URLSearchParams({q:submitted,title,audience})}`);
          return [{title:"مشتریان",columns:["نام","موبایل","تعداد فاکتور","مانده بدهکار (ریال)","مانده بستانکار (ریال)","دریافت رسید","دریافت پیشنهادها"],
            rows: customers.map(c=>[c.fullName,c.mobile,c.invoiceCount,c.ledgerOwed ?? null,c.ledgerCredit ?? null,c.consentSms ? "دارد":"ندارد",c.consentMarketing ? "دارد":"ندارد"])}];
        }} />
        <label>عنوان مشتری<select aria-label="عنوان مشتری" value={title} onChange={e => { resetList(); setTitle(e.target.value); }}>
          <option value="all">همه</option>{Object.entries({mr:"آقا",ms:"خانم",unknown:"نامشخص"}).map(([v,label]) =>
            <option key={v} value={v}>{label}{query.data?.titleCounts ? ` (${query.data.titleCounts[v]})` : ""}</option>)}
        </select></label>
        <SearchField label="جست‌وجوی شماره یا نام مشتری" value={q} onChange={setQ} onClear={() => { resetList(); reload(""); }} />
        <button type="submit" className="btn" disabled={busy}>
          جست‌وجو
        </button>
        <p className="muted small">شماره در دیتابیس نرمال می‌شود؛ شمارهٔ تکراری مشتری دوم نمی‌سازد.</p>
      </form>

      {creating ? (
        <Solid as="section" className="pad" aria-label="مشتری تازه">
          <form
            className="filters"
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <label className="auth-field">
              <span>موبایل</span>
              <input
                type="text"
                inputMode="numeric"
                value={mobile}
                onChange={(e) => setMobile(e.target.value)}
                autoFocus
              />
            </label>
            <label className="auth-field">
              <span>نام (اختیاری)</span>
              <input value={fullName} onChange={(e) => setFullName(e.target.value)} />
            </label>
            <button
              type="submit"
              className="btn btn--primary"
              disabled={busy || mobile.trim().length < 8}
            >
              ثبت
            </button>
          </form>
          <p className="muted small" style={{ margin: 0 }}>
            اگر این شماره از قبل باشد، مشتری دومی ساخته نمی‌شود — همان پرونده باز می‌شود.
          </p>
        </Solid>
      ) : null}

      <div aria-busy={query.loading}>
      <Solid as="section" className="list-card" aria-labelledby="customers-title">
        <SectionHeader id="customers-title" title="مشتریان" description="موبایل یکتاست و در فهرست پوشیده است؛ طلب و اعتبار از سند ثبت‌شدهٔ همین مشتری می‌آیند و با هم جمع نمی‌شوند."
          actions={<button type="button" className={creating ? "btn" : "btn btn--primary"} onClick={() => setCreating((v) => !v)}>
            <Icon name={creating ? "close" : "plus"} size="sm" />{creating ? "انصراف" : "مشتری تازه"}</button>} />
        <div ref={start} tabIndex={-1} className="customer-start">{pager("بالای فهرست")}</div>
        {query.loading ? <ResultState kind="loading" title="در حال بارگذاری مشتریان…" /> : query.error ? <ResultState kind="error" title={message(query.error)} actionLabel="تلاش دوباره" onAction={() => reload(submitted)} /> : rows.length === 0 ? (
          page > 1 ? <ResultState title="این صفحه خالی است." actionLabel="بازگشت به صفحهٔ اول" onAction={() => goTo(1)} /> :
          audience !== "all" || title !== "all" ? (
            <ResultState title="مشتری‌ای با این فیلترها پیدا نشد." actionLabel="پاک کردن فیلترها"
              onAction={() => { setAudience("all"); setTitle("all"); }} />
          ) : <ResultState title={submitted ? "برای این جست‌وجو مشتری‌ای پیدا نشد." : "فهرست مشتریان خالی است."}
            actionLabel={submitted ? "پاک‌کردن جست‌وجو" : "افزودن مشتری"}
            onAction={() => { if (submitted) { setQ(""); reload(""); } else setCreating(true); }} />
        ) : (
          <div className="customer-table"><DataTable<Customer> expandedRow={inline.expandedRow}
            caption="فهرست مشتریان؛ مبلغ‌ها به تومان"
            stack
            rows={rows}
            rowKey={(c) => c.id}
            columns={hideUnposted ? CUSTOMER_COLUMNS.filter((c) => c.key !== "unposted") : CUSTOMER_COLUMNS}
            rowActions={(c) => <button type="button" className="icon-button invoice-icon" aria-label="پرونده" title="پرونده"
              aria-expanded={open?.customer.id === c.id} onClick={() => open?.customer.id === c.id ? setOpen(null) : void openFile(c.id)} disabled={busy}><Icon name="chevron" size="sm" /></button>}
            {...(totals ? { foot: { label: "جمع این صفحه", cells: {
              owed: <Money rial={BigInt(totals.owed)} />,
              credit: <Money rial={BigInt(totals.credit)} />,
              ...(totals.unposted === undefined || hideUnposted ? {} : { unposted: <Money rial={BigInt(totals.unposted)} /> }),
            } } } : {})}
          /></div>
        )}
        {rows.length > 0 && pager("پایین فهرست")}
      </Solid>
      </div>
      <Note>دریافت از مشتری بابت نسیهٔ قبلی (از خزانه) همان لحظه از «طلب» کم می‌شود و در «وجه دریافتی» داشبورد نیست؛ آن کارت فقط پرداخت‌های روی فاکتور و بازپرداخت مرجوعی را می‌شمارد.</Note>

      {inline.render(open ? (
        <CustomerFile
          data={open}
          smsFailure={smsFailure?.id === open.customer.id ? smsFailure : null}
          busy={busy}
          onPatch={(input) => patch(open.customer.id, input)}
          onClose={() => setOpen(null)}
        />
      ) : null)}
    </div>
  );
}

/**
 * اندازه‌های بدن مشتری.
 *
 * ── این کامپوننت هیچ اندازه‌ای را نمی‌شناسد ─────────────────────────
 *
 * برچسب، واحد، بازه مجاز و گروه همه از `GET /measure-keys` می‌آیند —
 * همان الگوی صفحه تنظیمات. «دور مچ» که فردا در Seed اضافه شود، بدون
 * یک خط تغییر اینجا دیده می‌شود. اگر لازم شد فهرست کلیدها را اینجا
 * بنویسیم، یعنی یک ستون در `sales.measure_key` کم است.
 *
 * ── بازه فقط برای بازخورد فوری است ────────────────────────────────
 *
 * سنجش واقعی در دیتابیس انجام می‌شود. اگر اینجا هم قاعده می‌داشتیم،
 * دو نسخه از یک قاعده داشتیم — و آن که در psql دور زده می‌شود همان
 * است که اهمیت دارد. همان تفکیکی که `lib/settings-value.ts` دارد.
 */
function Measures({ customerId }: { customerId: string }) {
  const [keys, setKeys] = useState<MeasureKey[] | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<
    { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "error"; message: string }
  >({ kind: "idle" });

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [k, m] = await Promise.all([
          people.measureKeys(),
          people.measures(customerId),
        ]);
        if (!alive) return;
        setKeys(k.keys);
        setValues(Object.fromEntries(m.measures.map((x) => [x.key, x.valueCm])));
      } catch (err) {
        if (alive) setStatus({ kind: "error", message: message(err) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [customerId]);

  async function save() {
    setStatus({ kind: "saving" });
    try {
      // خالی یعنی «نداریم» و از بدنه بیرون می‌ماند — چون ارسال کامل
      // است نه افزایشی، نبودنش یعنی پاک شود.
      const out: Record<string, number> = {};
      for (const [k, raw] of Object.entries(values)) {
        const t = normalizeDigits(raw).trim();
        if (t === "") continue;
        const n = Number(t);
        if (!Number.isFinite(n)) {
          setStatus({ kind: "error", message: `مقدار «${k}» عدد نیست` });
          return;
        }
        out[k] = n;
      }
      const r = await people.setMeasures(customerId, out);
      setValues(Object.fromEntries(r.measures.map((x) => [x.key, x.valueCm])));
      setStatus({ kind: "saved" });
    } catch (err) {
      // پیام نگهبان دیتابیس فارسی و برای کاربر است؛ همان را نشان
      // می‌دهیم، نه یک «خطا» عمومی.
      setStatus({ kind: "error", message: message(err) });
    }
  }

  if (keys === null) {
    return <p className="muted small" style={{ margin: 0 }}>در حال بارگذاری اندازه‌ها…</p>;
  }

  const groups = [...new Set(keys.map((k) => k.groupKey))];

  return (
    <div className="stack" style={{ gap: "var(--s-3)" }}>
      <div className="row between">
        <strong style={{ fontSize: ".95rem" }}>اندازه‌های بدن</strong>
        <span className="muted small">اختیاری — خالی گذاشتن یعنی پاک شدن</span>
      </div>

      {groups.map((g) => (
        <div key={g} className="stack" style={{ gap: "var(--s-2)" }}>
          <span className="muted small">{MEASURE_GROUP[g] ?? g}</span>
          <div className="filters">
            {keys
              .filter((k) => k.groupKey === g)
              .map((k) => (
                <label key={k.key} className="auth-field">
                  <span>
                    {k.label} <span className="muted small">({k.unit})</span>
                  </span>
                  <input
                    // عمداً `type="text"`: صفحه‌کلید فارسی «۱۷۸»
                    // می‌فرستد و ورودی عددی مرورگر آن را دور می‌اندازد.
                    type="text"
                    inputMode="decimal"
                    className="num"
                    value={values[k.key] ?? ""}
                    placeholder={`${k.minValue}–${k.maxValue}`}
                    onChange={(e) => {
                      setValues((v) => ({ ...v, [k.key]: e.target.value }));
                      setStatus({ kind: "idle" });
                    }}
                  />
                </label>
              ))}
          </div>
        </div>
      ))}

      <div className="row" style={{ gap: "var(--s-2)" }}>
        <button
          type="button"
          className="btn btn--primary"
          disabled={status.kind === "saving"}
          onClick={() => void save()}
        >
          {status.kind === "saving" ? "در حال ذخیره…" : "ذخیره اندازه‌ها"}
        </button>
        {status.kind === "error" ? (
          <span className="set-msg set-msg--crit" role="alert">
            <span aria-hidden="true">⚠</span> {status.message}
          </span>
        ) : null}
        {status.kind === "saved" ? (
          <span className="set-msg set-msg--good">
            <span aria-hidden="true">✓</span> ذخیره شد
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * کالاهای مناسب این مشتری.
 *
 * ── این «AI» نیست و ادعایش را هم نمی‌کند ──────────────────────────
 *
 * حساب فاصله است: هر اندازه بدن با اندازه همان کلید روی کالا مقایسه
 * می‌شود، تقسیم بر تحملِ همان کلید. صفحه هم همین را می‌نویسد، چون
 * فروشنده‌ای که فکر کند سیستم «می‌داند»، پیشنهاد را بی‌چون‌وچرا به
 * مشتری می‌گوید.
 *
 * ⚠️ کالای بدون اندازه «—» می‌گیرد، نه صفر. صفر یعنی «نمی‌خورد» و
 * آن یک ادعاست؛ «—» یعنی «اندازه‌اش ثبت نشده».
 */
function Fitting({ customerId }: { customerId: string }) {
  const [rows, setRows] = useState<FittingVariation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void (async () => {
      try {
        const r = await people.fitting(customerId, { limit: 30 });
        if (alive) setRows(r.variations);
      } catch (err) {
        if (alive) setError(message(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, customerId]);

  if (!open) {
    return (
      <button type="button" className="btn btn--quiet" onClick={() => setOpen(true)}>
        کالاهای مناسب این مشتری
      </button>
    );
  }

  return (
    <div className="stack" style={{ gap: "var(--s-2)" }}>
      <div className="row between">
        <strong style={{ fontSize: ".95rem" }}>کالاهای مناسب</strong>
        <button type="button" className="btn btn--quiet" onClick={() => setOpen(false)}>
          بستن
        </button>
      </div>
      <p className="muted small" style={{ margin: 0 }}>
        بر اساس فاصله اندازه‌ها حساب می‌شود، نه پیش‌بینی. «—» یعنی اندازه آن کالا
        هنوز ثبت نشده.
      </p>

      {error !== null ? (
        <p className="muted" style={{ margin: 0 }} role="alert">
          <span className="dot dot--crit" aria-hidden="true">●</span> {error}
        </p>
      ) : rows === null ? (
        <p className="muted small" style={{ margin: 0 }}>در حال محاسبه…</p>
      ) : rows.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          هیچ کالای موجودی نیست.
        </p>
      ) : (
        <div className="tw">
          <table>
            <thead>
              <tr>
                <th>کالا</th>
                <th>رنگ</th>
                <th>سایز</th>
                <th className="num">موجودی</th>
                <th className="num">تناسب</th>
                <th className="num">بر پایه</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.variationId}>
                  <td>{r.productName}</td>
                  <td>{r.color}</td>
                  <td>{r.size}</td>
                  <td className="num">{r.onHand}</td>
                  <td className="num">
                    {r.matchScore === null
                      ? "—"
                      : `${Math.round(r.matchScore * 100).toLocaleString("fa-IR")}٪`}
                  </td>
                  <td className="num">
                    {r.matchScore === null
                      ? "—"
                      : `${r.matchedKeys.toLocaleString("fa-IR")} اندازه`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function CustomerCredit({customer}:{customer:Awaited<ReturnType<typeof people.customer>>["customer"]}){
  const [data,setData]=useState<Awaited<ReturnType<typeof people.webCredit>>|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [branch,setBranch]=useState("");
  const [order,setOrder]=useState("");
  const [amount,setAmount]=useState("");
  const [total,setTotal]=useState("");
  const [ref,setRef]=useState("");
  const [verified,verify]=useState(false);
  const credit=rialFromTomanInput(amount);
  const due=rialFromTomanInput(total);
  async function send(input:Parameters<typeof people.webCredit>[1]){
    setBusy(true);setError("");
    try{
      const result=await people.webCredit(customer.id,input);
      setData(result);
      if(result.branches.length===1) setBranch(result.branches[0]!.id);
      setOrder("");setTotal("");setAmount("");setRef("");verify(false);
    }catch(e){setError(message(e));}
    finally{setBusy(false);}
  }
  return <section className="stack">
    <strong>اعتبار قابل خرج · {toman(parseRial(data?.available??customer.spendableCredit??"0"))} تومان</strong>
    {customer.canReserve && <button className="btn" type="button" disabled={busy} onClick={()=>void send({action:"list"})}>
      {data?"تازه‌سازی اعتبار":"پیگیری رزروهای دستی قبلی"}</button>}
    {error && <p role="alert">{error}</p>}
    {data && <div className="stack" onChange={()=>verify(false)}>
      {data.holds.map(h=><div key={h.id}>رزرو سفارش {h.externalId} · {toman(parseRial(h.amount))} تومان
        <button className="btn" type="button" disabled={busy} onClick={()=>void send({action:"cancel",reservationId:h.id,branchId:h.branchId})}>آزاد کردن رزرو</button></div>)}
      <p>سفارش‌های جدید در سایت خودکار تسویه می‌شوند. فقط برای سفارش‌های دستی قدیمی در وضعیت «در انتظار بررسی» اقدام کنید. بعد از رزرو، در پیشخوان ووکامرس از بخش اعمال سفارش، «تسویه با اعتبار لیبل مد» را اجرا کنید.</p>
      <label className="auth-field">شعبه<select value={branch} onChange={e=>setBranch(e.target.value)}>
        <option value="">انتخاب شعبه</option>{data.branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
      <label className="auth-field">شناسه سفارش ووکامرس<input inputMode="numeric" value={order}
        onChange={e=>setOrder(e.target.value.replace(/[۰-۹٠-٩]/g,d=>String(d.charCodeAt(0)%16)))}/></label>
      <label className="auth-field">جمع کل سفارش با ارسال (تومان)<AmountInput type="text" inputMode="numeric" value={total} onChange={e=>setTotal(e.target.value)}/></label>
      <label className="auth-field">استفاده از اعتبار (تومان)<AmountInput type="text" inputMode="numeric" value={amount} onChange={e=>setAmount(e.target.value)}/></label>
      {due!==null && credit!==null && due>credit && <label className="auth-field">پیگیری کارت‌به‌کارت باقی وجه · {toman(due-credit)} تومان<input value={ref} maxLength={100} onChange={e=>setRef(e.target.value)}/></label>}
      </div>}
    {data && <>
      <label><input type="checkbox" checked={verified} onChange={e=>verify(e.target.checked)}/>هویت خریدار، اجازهٔ مصرف اعتبار و دریافت باقی وجه را بررسی کردم</label>
      <button type="button" className="btn btn--primary" disabled={busy||!verified||!branch||!/^[1-9][0-9]{0,18}$/.test(order)||
        !due||!credit||credit>due||credit>parseRial(data.available)||(credit<due&&!ref.trim())}
        onClick={()=>void send({action:"reserve",externalId:order,branchId:branch,total:String(due),amount:String(credit),transferRef:ref})}>رزرو برای همین سفارش</button>
    </>}
  </section>;
}

function CustomerFile({
  data,
  smsFailure,
  busy,
  onPatch,
  onClose,
}: {
  data: { customer: Customer; invoices: CustomerInvoice[] };
  smsFailure: { text:string; input:Parameters<typeof people.updateCustomer>[1] } | null;
  busy: boolean;
  onPatch: (input: Parameters<typeof people.updateCustomer>[1]) => void;
  onClose: () => void;
}) {
  const c = data.customer;
  const smsAlert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (smsFailure) smsAlert.current?.scrollIntoView({ block:"center", behavior:"instant" });
  }, [smsFailure]);
  const [limit, setLimit] = useState(
    c.creditLimit === "0" ? "" : toman(parseRial(c.creditLimit)).replace(/٬/g, ""),
  );
  const [name, setName] = useState(c.fullName ?? "");
  const [customerTitle,setCustomerTitle] = useState(c.salutation ?? "");
  const [birth,setBirth] = useState(c.birthDate ? jalaliInputOf(c.birthDate) : "");
  const parsedBirth = birth.trim() ? parseJalaliDate(birth) : null;
  const [addr, setAddr] = useState(c.address ?? "");
  const [postal, setPostal] = useState(c.postalCode ?? "");
  const [city, setCity] = useState(c.city ?? "");
  const [province, setProvince] = useState(c.province ?? "");

  const rial = limit.trim() === "" ? 0n : rialFromTomanInput(limit);

  return (
    <div className="stack" style={{ gap: "var(--s-3)" }}>
      <Solid className="pad">
        <div className="row between">
          <div>
            <h2 style={{ margin: 0, fontSize: "1rem" }}>
              {c.fullName ?? "بی‌نام"} · <span className="num" dir="ltr">{c.mobile}</span>
            </h2>
            <p className="muted small" style={{ margin: 0 }}>
              {c.invoiceCount} فاکتور · جمع خرید {toman(parseRial(c.totalPurchased))} ·
              مانده {toman(parseRial(c.balance))}
            </p>
            {c.guide && <div>
              <strong>راهنمای سایز سایت · فاکتور {c.guide.number}</strong>
              <p>قد {Number(c.guide.height).toLocaleString("fa-IR")} سانتی‌متر · وزن {Number(c.guide.weight).toLocaleString("fa-IR")} کیلوگرم</p>
              {c.guide.recommendations.map((g,i)=><div key={i}><bdi>{g.sku}</bdi> · سایز پیشنهادی <bdi>{g.size}</bdi></div>)}
            </div>}

          </div>
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            بستن
          </button>
        </div>
      </Solid>

      <Solid className="pad"><CustomerCredit key={c.id} customer={c}/></Solid>
      <Solid className="pad stack" style={{ gap: "var(--s-3)" }}>
        <div className="filters">
          <label>عنوان مشتری<select value={customerTitle} onChange={e => setCustomerTitle(e.target.value)}>
            <option value="">نامشخص</option><option value="mr">آقا</option><option value="ms">خانم</option></select></label>
          <Field label="تاریخ تولد شمسی" optional error={parsedBirth && parsedBirth.kind !== "ok" ? parsedBirth.message : null}>
            <JalaliInput value={birth} onValue={setBirth} /></Field>
          <label className="auth-field">
            <span>نام</span>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="auth-field">
            <span>سقف اعتبار (تومان)</span>
            <AmountInput
              type="text"
              inputMode="numeric"
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || rial === null || (parsedBirth !== null && parsedBirth.kind !== "ok")}
            onClick={() =>
              rial !== null &&
              onPatch({
                fullName: name.trim() === "" ? null : name.trim(),
                salutation:customerTitle === "mr" || customerTitle === "ms" ? customerTitle : null,
                birthDate:parsedBirth?.kind === "ok" ? parsedBirth.iso : null,
                creditLimit: rial.toString(),
              })
            }
          >
            ذخیره
          </button>
        </div>

        {/*
          نشانی و کد پستی — برای ارسال سفارش سایت.

          نشانی متن آزاد است و باید باشد: نشانی ایرانی قالب ثابتی
          ندارد و شکستنش به کوچه و پلاک، پیک را جایی می‌فرستد که
          نیست.

          ⚠️ کد پستی `type="text"` است نه `type="number"` — صفحه‌کلید
          فارسی «۱۲۳۴۵» می‌فرستد و ورودی عددی مرورگر دورش می‌اندازد.
          نرمال‌سازی و سنجش ده رقم در **دیتابیس** انجام می‌شود، پس
          اینجا رقم را دست نمی‌زنیم و پیام خطای سرور را نشان می‌دهیم.
        */}
        <div className="filters">
          <label className="auth-field" style={{ flex: "2 1 20rem" }}>
            <span>نشانی</span>
            <input value={addr} onChange={(e) => setAddr(e.target.value)} />
          </label>
          <label className="auth-field">
            <span>کد پستی</span>
            <input
              type="text"
              inputMode="numeric"
              className="num"
              value={postal}
              onChange={(e) => setPostal(e.target.value)}
              placeholder="۱۰ رقم"
            />
          </label>
          <label className="auth-field">
            <span>شهر</span>
            <input value={city} onChange={(e) => setCity(e.target.value)} />
          </label>
          <label className="auth-field">
            <span>استان</span>
            <input value={province} onChange={(e) => setProvince(e.target.value)} />
          </label>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy}
            onClick={() =>
              onPatch({
                address: addr.trim() === "" ? null : addr.trim(),
                postalCode: postal.trim() === "" ? null : postal.trim(),
                city: city.trim() === "" ? null : city.trim(),
                province: province.trim() === "" ? null : province.trim(),
              })
            }
          >
            ذخیره نشانی
          </button>
        </div>

        <Measures customerId={c.id} />
        <Fitting customerId={c.id} />

        <div className="stack" style={{ gap: "var(--s-2)" }}>
          <fieldset className="solid pad stack" style={{ minInlineSize:0 }}>
            <legend>پیامک‌های مشتری</legend>
            {([
              { key:"consentSms", label:"پیامک فاکتور و اطلاع‌رسانی خرید", inherited:c.receiptInherited,
                checked:c.receiptPreference ?? c.consentSms, enabled:c.storeReceiptsEnabled ?? !(c.receiptPreference && !c.consentSms) },
              { key:"consentMarketing", label:"پیامک تبلیغاتی و کمپین", inherited:c.marketingInherited,
                checked:c.marketingPreference ?? c.consentMarketing, enabled:c.storeOffersEnabled ?? !(c.marketingPreference && !c.consentMarketing) },
            ] as const).map(item => {
              const hint = "sms-" + item.key + "-" + c.id;
              const failed = smsFailure && smsFailure.input[item.key] !== undefined;
              return <div key={item.key}>
                <label className="row" style={{ gap:"var(--s-2)", minHeight:44, flexWrap:"nowrap" }}>
                  <input type="checkbox" checked={item.checked} disabled={busy} aria-describedby={hint}
                    onChange={e => onPatch({ [item.key]:e.target.checked })} />
                  <span>{item.label}</span>
                </label>
                <small className="muted" id={hint}>
                  {item.inherited ? "پیش‌فرض روشن است. انتخاب جداگانه‌ای ثبت نشده است." : item.checked ? "برای این مشتری روشن است." : "برای این مشتری خاموش است."}
                  {!item.enabled && " این گزینه در تنظیمات فروشگاه برای همه خاموش است."}
                </small>
                {failed && <div ref={smsAlert} role="alert" className="pos-alert">
                  <p>ذخیرهٔ تغییر تأیید نشد. {smsFailure.text}</p>
                  <button type="button" className="btn" disabled={busy} onClick={() => onPatch(smsFailure.input)}>تلاش دوباره</button>
                </div>}
              </div>;
            })}
          </fieldset>
          <label className="row" style={{ gap: "var(--s-2)" }}>
            <input
              type="checkbox"
              checked={c.status === "blocked"}
              disabled={busy}
              onChange={(e) => onPatch({ status: e.target.checked ? "blocked" : "active" })}
            />
            <span>مسدود — فروش نسیه به این مشتری ثبت نشود</span>
          </label>
        </div>
      </Solid>

      <Solid className="pad">
        <h3 style={{ marginTop: 0, fontSize: "0.95rem" }}>خریدها</h3>
        {data.invoices.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>هنوز خریدی ثبت نشده است.</p>
        ) : (
          <div className="grid-wrap">
            <table className="grid record-grid">
              <thead>
                <tr>
                  <th scope="col">شماره</th>
                  <th scope="col">تاریخ</th>
                  <th scope="col">کانال</th>
                  <th scope="col">مبلغ</th>
                  <th scope="col">پرداختی</th>
                  <th scope="col">وضعیت</th>
                </tr>
              </thead>
              <tbody>
                {data.invoices.map((i) => (
                  <tr key={i.id}>
                    <td data-label="شماره" className="num">{i.number ?? "—"}</td>
                    <td data-label="تاریخ" className="num">{shortDate(i.occurredAt)}</td>
                    <td data-label="کانال">{channelLabel(i.channel)}</td>
                    <td data-label="مبلغ (تومان)" className="num">{toman(parseRial(i.netAmount))}</td>
                    <td data-label="پرداختی (تومان)" className="num">{toman(parseRial(i.paidAmount))}</td>
                    <td data-label="وضعیت">{statusNames[i.status] ?? "نامعلوم"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Solid>
    </div>
  );
}
