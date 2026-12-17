import {HelpHint} from "../components/ui/HelpHint.tsx";
import { ExcelButton } from "../components/ExcelExport.tsx";
import { AmountInput } from "../components/ui/AmountInput.tsx";
import { CatalogSummaryRow } from "../components/CatalogSummaryRow.tsx";
import { navigate, useNavigationGuard, useUrlState, useUrlFlag } from "../lib/use-url-state.ts";
/**
 * کالا و قیمت — تعریف مدل، ساخت تنوع‌ها، و تغییر قیمت.
 *
 * ناحیه «متوسط» ADR-002: کارت گروه شیشه‌ای، ولی هر فرم و هر عددی که
 * خوانده یا تایپ می‌شود مات. مثل انبار — کار طولانی است، ولی زیر فشار
 * صف نیست.
 *
 * ── سه چیزی که این صفحه عمداً انجام نمی‌دهد ─────────────────────────
 *
 * **قیمت را حساب نمی‌کند.** هیچ درصدی، هیچ «۲۰٪ تخفیف روی همه». مبلغ
 * دقیق تایپ می‌شود و همان به سرور می‌رود. یک ماشین‌حساب در مرورگر
 * یعنی رقمی که کاربر می‌بیند با رقمی که ثبت می‌شود گرد کردنِ متفاوت
 * داشته باشد.
 *
 * **مجوز را حدس نمی‌زند.** دکمه تغییر قیمت برای همه دیده می‌شود و اگر
 * کاربر `price.change` نداشته باشد، سرور ۴۰۳ با پیام فارسی می‌دهد و
 * همان نشان داده می‌شود. یک `if` روی نام نقش اینجا، همان چیزی است که
 * `.claude/rules/api.md` ممنوع کرده.
 *
 * **قیمت قبلی را پاک نمی‌کند.** تاریخچه از سرور می‌آید و فقط نمایش
 * داده می‌شود. دیتابیس هم اجازه پاک‌کردنش را نمی‌دهد (مهاجرت ۰۳۲).
 *
 * ── ورودی عددی ──────────────────────────────────────────────────────
 *
 * `type="text"` است نه `type="number"` — صفحه‌کلید فارسی «۴۸» می‌فرستد
 * و ورودی عددی مرورگر آن را دور می‌اندازد. `rialFromTomanInput` رقم
 * فارسی و عربی و جداکننده هزارگان را می‌فهمد.
 */
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { TabList, TabPanels, useTabsId } from "../components/Tabs.tsx";
import { Icon } from "../components/Icon.tsx";
import { SectionHeader } from "../components/ui/PageHeader.tsx";
import { Ltr } from "../components/ui/Bidi.tsx";
import { Glass, Solid } from "../components/Glass.tsx";
import { SearchField } from "../components/SearchField.tsx";
import { ProductStockLabels } from "../components/ProductStockLabels.tsx";
import { LabelPrintQueue } from "../components/LabelPrint.tsx";
import { labelQueue } from "../lib/label-queue.ts";
import { clampCount, queueAddMessage, queueItemsForProduct, type QueueItem } from "../lib/label-print.ts";
import { normalizeDigits } from "../lib/settings-value.ts";
import { ResultState } from "../components/ResultState.tsx";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import { api, ApiError } from "../lib/api.ts";
import { ActionKeys, actionFor } from "../lib/action-key.ts";
import { rialFromTomanInput, toman } from "../lib/money.ts";
import { pos } from "../lib/pos.ts";
import { Money } from "../components/ui/Money.tsx";
import { StatusBadge } from "../components/ui/Status.tsx";
import { formatCount, formatQty, formatJalaliMoment } from "../lib/format.ts";
import { DataTable, type Column } from "../components/ui/DataTable.tsx";
import {
  catalog,
  priceSummary,
  splitList,
  type PriceHistoryEntry,
  type PriceKind,
  type Product,
  type Variation,
} from "../lib/catalog.ts";

const PRICE_KIND: Record<string, string> = {
  regular: "عادی",
  markdown: "حراج",
  promo: "کمپین",
};

const VARIATION_STATUS: Record<string, string> = {
  active: "فعال",
  paused: "متوقف",
  preorder: "پیش‌سفارش",
  archived: "بایگانی",
};

function message(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return "ارتباط با سرور برقرار نشد.";
}

function shortDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat("fa-IR", {
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

/** طرح ۱۰: سه زبانهٔ کالا؛ حالت هر زبانه همان پرچم‌های نشانی قبلی است تا پیوندهای موجود بشکنند. */
type CatalogTab = "products" | "labels" | "archive";
const CATALOG_TABS = [
  { key: "products", label: "کالاها", icon: <Icon name="tag" size="sm" /> },
  { key: "labels", label: "چاپ لیبل بارکد", icon: <Icon name="barcode" size="sm" /> },
  { key: "archive", label: "بایگانی", icon: <Icon name="archive" size="sm" /> },
] as const satisfies readonly { key: CatalogTab; label: string; icon: ReactNode }[];

export function Catalog() {
  const tabsId = useTabsId();
  const [search] = useUrlState("catalog.search", "", true);
  const [showArchived] = useUrlFlag("catalog.archived");
  const [pageRaw, setPage] = useUrlState("catalog.page", "1");
  const pageNumber = Number(pageRaw);
  const page = Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= 10000 ? pageNumber : 1;
  const [selectedId, setSelectedId] = useUrlState("catalog.product");
  const selected = selectedId || null;
  const setSelected = (id: string | null) => setSelectedId(id ?? "");
  const [labels] = useUrlState("catalog.labels");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [revision, setRevision] = useState(0);
  const [delay, setDelay] = useState(0);
  // طرح ۱۰: تراشهٔ دسته. فیلتر سمت سرور است تا سقف فهرست کالای دستهٔ دیگری را جای آن نگذارد.
  const [sortRaw] = useUrlState("catalog.sort", "code");
  const sort = ["newest", "oldest", "name"].includes(sortRaw) ? sortRaw : "code";
  const [category] = useUrlState("catalog.category");
  const categoriesLoad = useCallback((signal: AbortSignal) => catalog.refData({ signal }).then(r => r.categories), []);
  const categories = useLatestQuery({ key: "catalog-categories", load: categoriesLoad }).data ?? [];
  const load = useCallback((signal: AbortSignal) => catalog.products({ search, sort, status: showArchived ? "archived" : "active", page, ...(category ? { categoryId: category } : {}) }, { signal }), [search, showArchived, category, page, sort]);
  const query = useLatestQuery({ key: JSON.stringify([search, showArchived, category, page, sort]), version: revision, load, delay, enabled: selected === null });
  const products = query.data?.products ?? [];
  function reload() { setDelay(0); setRevision(v => v + 1); }
  // چاپ گروهی از همین فهرست: چند کالا را تیک بزنید، «از هر تنوع N لیبل»، و همه یک‌جا به
  // همان فهرست چاپ گروهی می‌روند — بی باز کردن صفحهٔ تک‌تک کالاها.
  // انتخاب با جست‌وجو پاک نمی‌شود (شناسه → نام): A را تیک بزنید، B را جست‌وجو و تیک بزنید، هر دو می‌روند.
  const [picked, setPicked] = useState<ReadonlyMap<string, string>>(new Map());
  const [perVariant, setPerVariant] = useState("1");
  const [adding, setAdding] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  function togglePicked(list: readonly Product[], on: boolean) {
    setPicked((prev) => {
      const next = new Map(prev);
      for (const p of list) { if (on) next.set(p.id, p.nameInternal); else next.delete(p.id); }
      return next;
    });
  }
  /**
   * همه یا هیچ: تنوع‌های همهٔ کالاهای انتخاب‌شده اول خوانده می‌شوند و فهرست فقط یک بار
   * عوض می‌شود. خطای یک کالا فهرست را دست‌نخورده و انتخاب را سر جایش می‌گذارد، پس تلاش
   * دوباره کالایی را دوبار نمی‌افزاید.
   */
  async function addPickedToQueue() {
    const ids = [...picked].map(([id, name]) => ({ id, name }));
    const count = clampCount(Number(normalizeDigits(perVariant)));
    if (ids.length === 0 || count === 0 || adding) return;
    setAdding(true); setError(null); setNote(null);
    try {
      const items: QueueItem[] = [];
      for (const p of ids) {
        const detail = await catalog.product(p.id);
        items.push(...queueItemsForProduct({ id: p.id, name: detail.product.nameInternal }, detail.variations, count));
      }
      if (!alive.current) return;
      const r = labelQueue.add(items);
      // فقط همان‌هایی که فرستاده شدند؛ تیکی که در حین خواندن زده شد می‌ماند.
      setPicked((prev) => { const next = new Map(prev); for (const p of ids) next.delete(p.id); return next; });
      setNote(queueAddMessage(r.added, r.requested, `${ids.length.toLocaleString("fa-IR")} کالا`));
    } catch (e) {
      if (!alive.current) return;
      setError(`${e instanceof ApiError ? e.message : "خواندن تنوع‌ها ممکن نشد."} چیزی به فهرست چاپ افزوده نشد و انتخاب‌ها سر جایشان هستند؛ دوباره تلاش کنید.`);
    } finally { if (alive.current) setAdding(false); }
  }
  // فیلتر و برگشت به صفحهٔ اول یک تغییر نشانی‌اند؛ Back ترکیب نیمه‌کاره نمی‌بیند.
  function changeFilters(values: Record<string, string>, replace = false) {
    const url = new URL(window.location.href);
    url.searchParams.delete("catalog.page");
    for (const [key, value] of Object.entries(values)) {
      if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
    }
    navigate(url.href, replace);
  }
  function changeSearch(value: string) { changeFilters({ "catalog.search": value }, true); setDelay(value === "" ? 0 : 250); }
  function changePage(next: number) { setDelay(0); setPage(String(next)); }

  if (selected !== null) {
    return (
      <ProductDetail
        key={selected}
        productId={selected}
        labelMode={labels === "1"}
        initialNote={note}
        onBack={() => {
          setNote(null);
          setSelected(null);
          reload();
        }}
      />
    );
  }

  const tab: CatalogTab = labels === "1" ? "labels" : showArchived ? "archive" : "products";
  function changeTab(next: CatalogTab) {
    changeFilters({ "catalog.labels": next === "labels" ? "1" : "", "catalog.archived": next === "archive" ? "1" : "" });
    setDelay(0);
  }

  return (
    <div className="stack catalog-page">
      <TabList id={tabsId} items={CATALOG_TABS} value={tab} onChange={changeTab} label="کالا و قیمت" />
      <TabPanels id={tabsId} items={CATALOG_TABS} value={tab} className="stack catalog-panel">
      {tab === "products" ? <CatalogSummaryRow /> : null}
      {labels === "1" ? <LabelPrintQueue /> : null}

      {creating ? (
        <ProductForm
          onDone={(id, code) => {
            setCreating(false);
            setNote(`کالا با کد ${code} ساخته شد. حالا تنوع‌هایش را بسازید.`);
            setSelected(id);
          }}
          onError={setError}
        />
      ) : null}

      {error !== null ? (
        <p className="solid pos-alert" role="alert">
          <span className="dot dot--crit" aria-hidden="true">●</span> {error}
        </p>
      ) : null}
      {note !== null ? (
        <p className="solid pos-alert" role="status">
          <span className="dot dot--good" aria-hidden="true">●</span> {note}
        </p>
      ) : null}

      <div aria-busy={query.loading}>
      <Solid as="section" className="list-card catalog-list" aria-labelledby="catalog-list-title">
        <SectionHeader id="catalog-list-title" title={tab === "labels" ? "انتخاب کالا برای چاپ لیبل" : tab === "archive" ? "کالاهای بایگانی‌شده" : "فهرست کالا"}
          actions={<button type="button" className={creating ? "btn" : "btn btn--primary"} onClick={() => setCreating((v) => !v)}>
            <Icon name={creating ? "close" : "plus"} size="sm" />{creating ? "انصراف" : "کالای تازه"}</button>} />
        <div className="catalog-toolbar">
          <SearchField label="جست‌وجوی کد یا نام کالا" value={search} onChange={changeSearch} onSearch={reload} onClear={reload} />
          <ExcelButton name="کالا و قیمت" load={async () => {
            const all = new Map<string, Product>();
            for (let n = 1; ; n++) {
              const result = await catalog.products({ search, sort, status:showArchived ? "archived" : "active", page:n, ...(category && { categoryId:category }) });
              for (const item of result.products) {
                if (all.has(item.id)) throw new Error("فهرست هنگام دریافت تغییر کرد. دوباره خروجی بگیرید.");
                all.set(item.id,item);
              }
              if (!result.hasMore) break;
              if (!result.products.length) throw new Error("صفحهٔ بعد کالاها دریافت نشد.");
            }
            const list = [...all.values()];
            return [{title:"کالا و قیمت", columns:["کد کالا","نام کالا","دسته","برند","تعداد تنوع","کمترین قیمت (ریال)","بیشترین قیمت (ریال)"],
              rows:list.map(p=>[p.code,p.nameInternal,p.categoryName,p.brandName,p.variationCount,p.priceMin,p.priceMax])},
              {title:"موجودی انبارهای مجاز",columns:["کد کالا","نام کالا","انبار","موجودی"],
                rows:list.flatMap(p=>(p.inventory?.stock ?? []).map(w=>[p.code,p.nameInternal,w.warehouseName,w.qty]))}];
          }} />
          <label className="catalog-sort">مرتب‌سازی
            <select value={sort} onChange={e => { changeFilters({ "catalog.sort": e.target.value }); setDelay(0); }}>
              <option value="code">کد کالا</option><option value="newest">جدیدترین کالاها</option>
              <option value="oldest">قدیمی‌ترین کالاها</option><option value="name">نام کالا</option>
            </select>
          </label>
          {categories.length > 0 ? <div className="catalog-categories" role="group" aria-label="دستهٔ کالا">
            <button type="button" className="pick-chip" aria-pressed={category === ""} onClick={() => { changeFilters({ "catalog.category": "" }); setDelay(0); }}>همه</button>
            {categories.map(c => <button key={c.id} type="button" className="pick-chip" aria-pressed={category === c.id}
              onClick={() => { changeFilters({ "catalog.category": c.id }); setDelay(0); }}>{c.name}</button>)}
          </div> : null}
        </div>
        {query.loading ? (
          <ResultState kind="loading" title="در حال جست‌وجوی کالاها…" />
        ) : query.error ? (
          <ResultState kind="error" title={message(query.error)} actionLabel="تلاش دوباره" onAction={reload} />
        ) : products.length === 0 ? (
          <ResultState title={search ? "برای این جست‌وجو کالایی پیدا نشد." : "کالایی برای نمایش در این فهرست نیست."} description={search ? "کد یا نام دیگری را امتحان کنید." : "با افزودن کالا، تعریف تنوع‌ها و قیمت‌گذاری را شروع کنید."} actionLabel={search ? "پاک‌کردن جست‌وجو" : "افزودن کالا"} onAction={() => { if (search) { changeSearch(""); reload(); } else setCreating(true); }} />
        ) : (
          <>
          {labels === "1" ? <div className="row" style={{ gap: "var(--s-2)", flexWrap: "wrap", alignItems: "end", marginBottom: "var(--s-3)" }}>
            <label className="auth-field">از هر تنوع (لیبل)<input inputMode="numeric" style={{ width: "5em" }} value={perVariant} onChange={(e) => setPerVariant(e.target.value)} /></label>
            <button type="button" className="btn btn--primary" disabled={picked.size === 0 || adding || clampCount(Number(normalizeDigits(perVariant))) === 0}
              onClick={() => void addPickedToQueue()}>{adding ? "در حال افزودن به فهرست چاپ…" : `افزودن ${picked.size.toLocaleString("fa-IR")} کالای انتخاب‌شده به فهرست چاپ`}</button>
            {picked.size > 0 ? <button type="button" className="btn" disabled={adding} onClick={() => setPicked(new Map())}>پاک‌کردن انتخاب</button> : null}
          </div> : null}
          {labels === "1" ? <label className="catalog-pick-all">
            <input type="checkbox" aria-label="انتخاب همهٔ کالاهای این فهرست" checked={products.length > 0 && products.every((p) => picked.has(p.id))}
              onChange={(e) => togglePicked(products, e.target.checked)} />
            <span aria-hidden="true">انتخاب همهٔ این صفحه</span>
          </label> : null}
          <div className="catalog-table"><DataTable<Product>
            caption="فهرست کالا؛ قیمت‌ها به تومان"
            stack
            rows={products}
            rowKey={(p) => p.id}
            columns={[
              ...(labels === "1" ? [{ key: "pick", header: "انتخاب", cell: (p: Product) => <input type="checkbox" aria-label={`انتخاب ${p.nameInternal} برای چاپ گروهی`} checked={picked.has(p.id)}
                onChange={(e) => togglePicked([p], e.target.checked)} /> }] : []),
              ...productColumns(products),
            ]}
            rowActions={(p) => labels === "1"
              // تا پایان افزودن گروهی، صفحهٔ کالا باز نمی‌شود؛ وگرنه نتیجه بی‌پیام در پس‌زمینه ثبت می‌شد.
              ? <button type="button" className="btn" disabled={adding} onClick={() => setSelected(p.id)}>انتخاب تنوع و چاپ لیبل</button>
              : <button type="button" className="icon-button invoice-icon" aria-label="باز کردن" title="باز کردن" disabled={adding} onClick={() => setSelected(p.id)}><Icon name="chevron" size="sm" /></button>}
          /></div>
          </>
        )}
        <nav className="site-orders-pager" aria-label="صفحه‌های کالا">
          <button type="button" className="btn" disabled={page === 1 || query.loading} onClick={() => changePage(1)}>صفحهٔ اول</button>
          <button type="button" className="btn" disabled={page === 1 || query.loading} onClick={() => changePage(page - 1)}>صفحهٔ قبل</button>
          <span role="status">صفحهٔ {formatCount(page)}{query.data ? ` · ${formatCount(products.length)} کالا در این صفحه` : ""}</span>
          <button type="button" className="btn" disabled={query.loading || !query.data?.hasMore || page >= 10000} onClick={() => changePage(page + 1)}>صفحهٔ بعد</button>
        </nav>
      </Solid>
      </div>
      </TabPanels>
    </div>
  );
}

// ── ستون‌های فهرست کالا (طرح ۱۰) ──────────────────────────────────────

const dash = (why: string) => <span className="muted" title={why}>—<span className="sr-only">{why}</span></span>;

/**
 * ستون‌های V10: کد، کالا (رنگ‌ها · دسته)، سایزها، موجودی هر انبار، قیمت فروش، بها (فقط با `cost.view`)
 * و وضعیت کمبود. همهٔ عددها از سرور؛ ستون انبار از خودِ پاسخ ساخته می‌شود، نه از فهرست ثابت.
 * انبار بی‌سطر برای یک کالا «—» است (سابقه‌ای ندارد)، نه صفر.
 */
function productColumns(products: readonly Product[]): Column<Product>[] {
  // فروشگاه اول، بعد انبار (همان ترتیب سرور)، تا ستون‌ها از کالایی به کالای دیگر جابه‌جا نشوند.
  const rank = (kind?: string) => { const i = ["store", "outlet", "stock"].indexOf(kind ?? ""); return i < 0 ? 9 : i; };
  const warehouses = new Map<string, { name: string; kind?: string }>();
  for (const p of products) for (const w of p.inventory?.stock ?? []) warehouses.set(w.warehouseId, { name: w.warehouseName, ...(w.warehouseKind ? { kind: w.warehouseKind } : {}) });
  const ordered = [...warehouses].sort((a, b) => rank(a[1].kind) - rank(b[1].kind) || a[1].name.localeCompare(b[1].name, "fa") || a[0].localeCompare(b[0]))
    .map(([id, w]) => [id, w.name] as const);
  const seesCost = products.some((p) => p.inventory?.costVisible);
  return [
    { key: "code", header: "کد", cell: (p) => <Ltr>{p.code}</Ltr> },
    { key: "name", header: "کالا", cell: (p) => {
      const meta = [(p.inventory?.colors ?? []).join("، "), p.categoryName, p.brandName].filter(Boolean).join(" · ");
      return <span className="cell-stack"><strong className="cell-title">{p.nameInternal}</strong>{meta ? <small className="cell-sub">{meta}</small> : null}</span>;
    } },
    { key: "sizes", header: "سایزها", cell: (p) => p.inventory ? (p.inventory.sizes.length ? <bdi className="catalog-sizes">{p.inventory.sizes.join(" · ")}</bdi> : dash("سایز ندارد")) : dash("نامعلوم") },
    ...ordered.map(([id, name]): Column<Product> => ({
      key: `wh:${id}`, header: name, numeric: true,
      cell: (p) => {
        const row = p.inventory?.stock.find((w) => w.warehouseId === id);
        return row ? <span className="num">{formatQty(row.qty)}</span> : dash("در این انبار سابقه ندارد");
      },
    })),
    { key: "price", header: "قیمت فروش", cell: (p) => <ProductPrice product={p} /> },
    ...(seesCost ? [{ key: "cost", header: "بهای واحد", numeric: true, cell: (p: Product) => {
      const inv = p.inventory;
      if (!inv?.costVisible || inv.unitCostMin === null || inv.unitCostMax === null) return dash("موجودی یا بها ندارد");
      return inv.unitCostMin === inv.unitCostMax ? <Money rial={BigInt(inv.unitCostMin)} />
        : <span className="cell-inline"><Money rial={BigInt(inv.unitCostMin)} unit={false} /> تا <Money rial={BigInt(inv.unitCostMax)} /></span>;
    } }] : []),
    { key: "status", header: "وضعیت", cell: (p) => p.status === "archived" ? <StatusBadge state="archived" label="بایگانی" />
      : p.inventory?.lowStock ? <span title={`${formatCount(p.inventory.lowStock)} ردیف تنوع و انبار با موجودی قابل‌فروش برابر یا کمتر از آستانه`}><StatusBadge state="warning" label="کمبود" /></span>
      : p.inventory?.lowStock === 0 ? <StatusBadge state="completed" label="عادی" quiet />
      : <StatusBadge state="active" label="فعال" quiet /> },
  ];
}

// ── قیمت فروش در فهرست ───────────────────────────────────────────────

/**
 * قیمت جاری کالا — همان قیمتی که صندوق برای تنوع فعال می‌خواند.
 *
 * برابر ← یک مبلغ؛ متفاوت ← بازه؛ بی‌قیمت ← «بدون قیمت» با هشدار، هرگز
 * صفر. تنوع فروختنیِ بی‌قیمت زیر مبلغ جدا گفته می‌شود: بی‌آن، مبلغ
 * کامل به نظر می‌رسید و سایزی که صندوق رد می‌کند پنهان می‌ماند.
 */
function ProductPrice({ product }: { product: Product }) {
  const summary = priceSummary(product);
  if (summary.kind === "none") {
    return <span className="muted">تنوع فعال ندارد</span>;
  }
  if (summary.kind === "unpriced") {
    return <StatusBadge state="warning" label="بدون قیمت" />;
  }
  return (
    <span className="catalog-price">
      {summary.kind === "single" ? (
        <Money rial={summary.rial} exact />
      ) : (
        <span className="catalog-price-range">
          <Money rial={summary.min} unit={false} exact /> <span className="muted">تا</span>{" "}
          <Money rial={summary.max} exact />
        </span>
      )}
      {summary.missing > 0 ? (
        <StatusBadge state="warning" quiet label={`${formatCount(summary.missing)} تنوع بی‌قیمت`} />
      ) : null}
    </span>
  );
}

// ── فرم ساخت کالا ────────────────────────────────────────────────────

function ProductForm({
  onDone,
  onError,
}: {
  onDone: (id: string, code: string) => void;
  onError: (msg: string) => void;
}) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [nameWeb, setNameWeb] = useState("");
  const [fit, setFit] = useState("");
  const [season, setSeason] = useState("");
  /** فهرست فصل‌ها از سرور — این کامپوننت هیچ فصلی را نمی‌شناسد. */
  const [seasons, setSeasons] = useState<
    Array<{ code: string; label: string; climate: string }>
  >([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = await pos.seasons();
        if (alive) setSeasons(r.seasons);
      } catch {
        // فهرست فصل نیامد؟ انتخاب‌گر خالی می‌ماند و «بدون فصل»
        // انتخاب می‌شود. ساخت کالا نباید به‌خاطر یک میدان اختیاری
        // متوقف شود.
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  /**
   * کلید Idempotency داخل کامپوننت، نه در سطح ماژول — مثل بقیه
   * صفحات. کلیدی که در سطح ماژول بنشیند، پس از خروج و ورودِ کاربرِ
   * دیگر هم زنده می‌ماند و «کالای تکراری» را به‌جای ساخت، Replay
   * می‌کند.
   */
  const [keys] = useState(() => new ActionKeys());

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return; // دو بار زدن دکمه، دو کالا نمی‌سازد
    setBusy(true);
    const action = actionFor("product.create", { code, name });
    try {
      const r = await catalog.createProduct(
        {
          // خالی = کد خودکار یکتا از سرور؛ مرورگر هیچ کدی حدس نمی‌زند.
          ...(code.trim() === "" ? {} : { code: code.trim() }),
          nameInternal: name.trim(),
          ...(nameWeb.trim() === "" ? {} : { nameWeb: nameWeb.trim() }),
          ...(fit.trim() === "" ? {} : { fit: fit.trim() }),
          ...(season.trim() === "" ? {} : { season: season.trim() }),
        },
        { idempotencyKey: keys.keyFor(action) },
      );
      keys.clear(action);
      onDone(r.id, r.code);
    } catch (err) {
      onError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Solid className="pad" as="section">
      <form onSubmit={submit} className="stack">
        <label>
          <span>کد کالا — اختیاری</span>
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="خالی = خودکار، مثل LM00042"
            autoComplete="off"
          />
          <small className="muted">
            خالی بگذارید تا سیستم یک کد یکتا بسازد؛ یا کد خودتان را با حروف لاتین، رقم و خط تیره بنویسید.
            روی SKU می‌نشیند و پس از ساخت عوض نمی‌شود؛ بارکد کالاهای قبلی تغییر نمی‌کند.
          </small>
        </label>
        <label>
          <span>نام کالا</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="شلوار پارچه‌ای رگولار کمر ایتالیایی"
            required
          />
        </label>
        <label>
          <span>عنوان سایت — اختیاری</span>
          <input
            type="text"
            value={nameWeb}
            onChange={(e) => setNameWeb(e.target.value)}
          />
        </label>
        <div className="row" style={{ gap: ".5rem" }}>
          <label style={{ flex: 1 }}>
            <span>فرم — اختیاری</span>
            <input
              type="text"
              value={fit}
              onChange={(e) => setFit(e.target.value)}
              placeholder="رگولار"
            />
          </label>
          {/*
            فصل یک **انتخاب** است، نه متن آزاد.

            تا پیش از این، «پاییز»، «پاييز» (با ی عربی) و «Autumn» سه
            فصل متفاوت می‌شدند و فیلتر انبار هیچ‌کدام را کامل
            نمی‌گرفت. حالا فهرست از `GET /seasons` می‌آید — افزودن
            فصل تازه یک `INSERT` در Seed است، نه یک خط اینجا.
          */}
          <label style={{ flex: 1 }}>
            <span>فصل — اختیاری</span>
            <select
              className="set-input"
              value={season}
              onChange={(e) => setSeason(e.target.value)}
            >
              <option value="">بدون فصل</option>
              {seasons.map((x) => (
                <option key={x.code} value={x.code}>
                  {x.label} ({x.climate === "warm" ? "گرم" : x.climate === "cold" ? "سرد" : "چهارفصل"})
                </option>
              ))}
            </select>
          </label>
        </div>
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {busy ? "در حال ثبت…" : "ساخت کالا"}
        </button>
      </form>
    </Solid>
  );
}

// ── جزئیات کالا ──────────────────────────────────────────────────────

const PRODUCT_SECTIONS = [
  { key: "variants", label: "تنوع و قیمت", icon: <Icon name="tag" size="sm" /> },
  { key: "labels", label: "موجودی و لیبل", icon: <Icon name="barcode" size="sm" /> },
  { key: "manage", label: "مدیریت کالا", icon: <Icon name="archive" size="sm" /> },
] as const;
type ProductSection = typeof PRODUCT_SECTIONS[number]["key"];

function ProductDetail({
  labelMode,
  productId,
  onBack,
  initialNote = null,
}: {
  productId: string;
  labelMode: boolean;
  onBack: () => void;
  /** پیام ساخت کالا (با کد نهایی سرور) — پیش از این تنظیم می‌شد ولی صفحهٔ جزئیات آن را نشان نمی‌داد. */
  initialNote?: string | null;
}) {
  const [statusBusy, setStatusBusy] = useState(false);
  const loadManage = useCallback((signal: AbortSignal) =>
    api.get<{verdict: string}>("/auth/can?operation=catalog.manage", {signal}), []);
  const canManage = useLatestQuery({key: "catalog.manage", load: loadManage}).data?.verdict === "allow";
  const [editingName, setEditingName] = useState(false);
  const [product, setProduct] = useState<Product | null>(null);
  const tabsId = useTabsId();
  const [section, setSection] = useState<ProductSection>(labelMode ? "labels" : initialNote ? "manage" : "variants");
  const [visitedLabels, setVisitedLabels] = useState(labelMode);
  function selectSection(next: ProductSection) {
    setSection(next);
    if (next === "labels") setVisitedLabels(true);
  }
  function panelProps(key: ProductSection) {
    return { role: "tabpanel", tabIndex: 0, hidden: section !== key,
      id: `${tabsId}-panel-${key}`, "aria-labelledby": `${tabsId}-tab-${key}`, className: "catalog-product-panel" };
  }
  const [variations, setVariations] = useState<Variation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(initialNote);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [stockOf,setStockOf] = useState<string|null>(null);
  const [historyOf, setHistoryOf] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await catalog.product(productId);
      setProduct(r.product);
      setVariations(r.variations);
      setError(null);
    } catch (err) {
      setError(message(err));
    }
  }, [productId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggleSale(variation: Variation) {
    if (!canManage || statusBusy || product?.status !== "active" ||
        (variation.status !== "active" && variation.status !== "paused")) return;
    const target = variation.status === "active" ? "paused" : "active";
    setStatusBusy(true);
    setError(null);
    setNote(null);
    try {
      await catalog.setVariationStatus(variation.id, target, variation.status);
      setVariations(rows => rows.map(row => row.id === variation.id ? {...row, status: target} : row));
      setNote(`فروش ${variation.sku} ${target === "active" ? "فعال" : "متوقف"} شد.`);
    } catch (err) {
      await load();
      setError(message(err));
    } finally {
      setStatusBusy(false);
    }
  }

  function toggle(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (product === null) {
    return (
      <Solid className="pad">
        {error !== null ? (
          <p className="pos-alert" role="alert">
            <span className="dot dot--crit" aria-hidden="true">●</span> {error}
          </p>
        ) : (
          <p className="muted" style={{ margin: 0 }}>
            در حال بارگذاری…
          </p>
        )}
        <button type="button" className="btn" onClick={onBack} style={{ marginTop: ".75rem" }}>
          بازگشت
        </button>
      </Solid>
    );
  }

  return (
    <div className="stack catalog-detail">
      <Glass as="section" className="pad">
        <div className="catalog-product-heading">
          <div className="catalog-product-title">
            <h2>{product.nameInternal}</h2>
            <p className="muted" style={{ margin: ".25rem 0 0" }}>
              <bdi dir="ltr">{product.code}</bdi> · {formatCount(variations.length)} تنوع
              {product.status === "archived" ? " — بایگانی‌شده" : ""}
            </p>
          </div>
          <button type="button" className="btn" onClick={() => setEditingName(true)} disabled={editingName}>ویرایش نام کالا</button>
          <button type="button" className="btn" onClick={onBack}>
            بازگشت به فهرست
          </button>
        </div>
      </Glass>

      {editingName ? <ProductNameEditor product={product} onCancel={() => setEditingName(false)} onSaved={(name) => {
        setProduct(p => p ? { ...p, nameInternal: name } : p);
        setEditingName(false);
        setNote("نام کالا ذخیره شد.");
      }} /> : null}

      {error !== null ? (
        <p className="solid pos-alert" role="alert">
          <span className="dot dot--crit" aria-hidden="true">●</span> {error}
        </p>
      ) : null}
      {note !== null ? (
        <p className="solid pos-alert" role="status">
          <span className="dot dot--good" aria-hidden="true">●</span> {note}
        </p>
      ) : null}

      <TabList id={tabsId} items={PRODUCT_SECTIONS} value={section} onChange={selectSection} label="پرونده کالا" />
      <div {...panelProps("variants")}>
        <Solid className="pad" as="section">
          <h3 style={{ fontSize: ".95rem", marginTop: 0 }}>تنوع‌ها</h3>
          {variations.length > 0 ? <label className="catalog-pick-all">
            <input type="checkbox" aria-label="انتخاب همهٔ تنوع‌ها"
              checked={variations.every(v => picked.has(v.id))}
              ref={el => { if (el) el.indeterminate = variations.some(v => picked.has(v.id)) && !variations.every(v => picked.has(v.id)); }}
              onChange={e => setPicked(e.target.checked ? new Set(variations.map(v => v.id)) : new Set())} />
            <span>انتخاب همهٔ تنوع‌ها · {formatCount(picked.size)} از {formatCount(variations.length)} انتخاب شده</span>
          </label> : null}
          {variations.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              هنوز تنوعی ساخته نشده. تا تنوع نباشد، نه بارکدی هست نه قیمتی.
            </p>
          ) : (
            <div className="catalog-variation-scroll" role="region" aria-label="فهرست تنوع‌ها" tabIndex={0}><table className="grid">
              <thead>
                <tr>
                  <th />
                  <th>SKU</th>
                  <th>رنگ</th>
                  <th>سایز</th>
                  <th>بارکد</th>
                  <th>قیمت (تومان)</th>
                  <th>وضعیت</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {variations.map((v) => (
                <Fragment key={v.id}>
                  <tr className="variation-line">
                    <td>
                      <input
                        type="checkbox"
                        checked={picked.has(v.id)}
                        onChange={() => toggle(v.id)}
                        aria-label={`انتخاب ${v.sku}`}
                      />
                    </td>
                    <td><bdi dir="ltr">{v.sku}</bdi></td>
                    <td data-field="رنگ">{v.color ?? "—"}</td>
                    <td data-field="سایز"><bdi>{v.size ?? "—"}</bdi></td>
                    <td data-field="بارکد"><bdi dir="ltr" className="num">{v.barcode ?? "—"}</bdi></td>
                    <td data-field="قیمت (تومان)">
                      {v.price === null ? (
                        <span>
                          <span className="dot dot--warn" aria-hidden="true">●</span>{" "}
                          بدون قیمت
                        </span>
                      ) : (
                        <>
                          <span className="num">{toman(BigInt(v.price))}</span>
                          {v.priceKind !== null && v.priceKind !== "regular" ? (
                            <span className="muted"> ({PRICE_KIND[v.priceKind]})</span>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td><div className="variation-tools"><span>{VARIATION_STATUS[v.status] ?? v.status}</span>
                      {canManage && product.status === "active" && (v.status === "active" || v.status === "paused") &&
                        <button type="button" className="btn btn--quiet btn--small" disabled={statusBusy}
                          aria-label={`${v.status === "active" ? "توقف فروش" : "فعال‌کردن فروش"} ${v.sku}`}
                          onClick={() => void toggleSale(v)}>{v.status === "active" ? "توقف فروش" : "فعال‌کردن فروش"}</button>}
                    </div></td>
                    <td><div className="variation-tools">
                      {canManage && <button className="btn" type="button" aria-expanded={stockOf===v.id}
                        onClick={()=>setStockOf(stockOf===v.id ? null : v.id)}>گردش موجودی</button>}
                      <button
                        type="button"
                        className="btn btn--quiet"
                        aria-expanded={historyOf === v.id}
                        onClick={() => setHistoryOf(historyOf === v.id ? null : v.id)}
                      >
                        {historyOf === v.id ? "بستن تاریخچه" : "تاریخچه قیمت"}
                      </button>
                    </div></td>
                  </tr>
                  {historyOf === v.id && <tr><td colSpan={8}><PriceHistory variationId={v.id} /></td></tr>}
                  {canManage && stockOf===v.id && <tr><td colSpan={8}><StockTimeline v={v}/></td></tr>}
                </Fragment>
                ))}
              </tbody>
            </table></div>
          )}
        </Solid>

        <PricePanel
          picked={[...picked]}
          variations={variations}
          onDone={(msg) => {
            setNote(msg);
            setPicked(new Set());
            void load();
          }}
          onError={setError}
        />

      </div>
      <div {...panelProps("labels")}>
        {visitedLabels && <>
          <ProductStockLabels productId={productId} productName={product.nameInternal} variations={variations} selected={[...picked]} />
          {labelMode ? <LabelPrintQueue /> : null}
        </>}
      </div>
      <div {...panelProps("manage")}>
        <VariationBuilder
          productId={productId}
          onDone={(msg) => {
            setNote(msg);
            void load();
          }}
          onError={setError}
        />

        <Solid className="pad" as="section">
          <h3 style={{ fontSize: ".95rem", marginTop: 0 }}>وضعیت کالا</h3>
          <p className="muted" style={{ marginTop: 0 }}>
            بایگانی، تنوع‌های فعال را هم می‌بندد تا از راه اسکن بارکد وارد سبد
            نشوند. کالا حذف نمی‌شود — فاکتورهای قبلی به همین سطر ارجاع می‌دهند.
          </p>
          <button
            type="button"
            className="btn"
            disabled={statusBusy}
            aria-busy={statusBusy}
            onClick={async () => {
              if (statusBusy) return;
              setStatusBusy(true);
              const next = product.status === "archived" ? "active" : "archived";
              try {
                await catalog.setProductStatus(productId, next);
                setNote(next === "archived" ? "کالا بایگانی شد." : "کالا فعال شد.");
                await load();
              } catch (err) {
                setError(message(err));
              } finally { setStatusBusy(false); }
            }}
          >
            {statusBusy ? "در حال ثبت…" : product.status === "archived" ? "فعال‌کردن کالا" : "بایگانی‌کردن کالا"}
          </button>
        </Solid>
      </div>
    </div>
  );
}

// ── ساخت تنوع ────────────────────────────────────────────────────────

function ProductNameEditor({ product, onCancel, onSaved }: {
  product: Product; onCancel: () => void; onSaved: (name: string) => void;
}) {
  const [name, setName] = useState(product.nameInternal);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = name.trim();
  useNavigationGuard(busy || next !== product.nameInternal, "نام کالا هنوز ذخیره نشده است. از ویرایش خارج می‌شوید؟");
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !next || next === product.nameInternal) return;
    setBusy(true); setError(null);
    try {
      await catalog.renameProduct(product.id, next, product.nameInternal);
      onSaved(next);
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }
  return <Solid as="section" className="pad">
    <form className="stack" onSubmit={e => void submit(e)} aria-label="ویرایش نام کالا" aria-busy={busy}>
      <label className="auth-field">نام کالا<input value={name} maxLength={120} required disabled={busy} onChange={e => setName(e.target.value)} /></label>
      <p className="muted">این نام در فهرست کالا و لیبل چاپی استفاده می‌شود. نام سایت جداگانه است.</p>
      {error ? <p role="alert">{error}</p> : null}
      <div className="row" style={{ gap: "var(--s-2)", flexWrap: "wrap" }}>
        <button type="submit" className="btn btn--primary" disabled={busy || !next || next === product.nameInternal}>{busy ? "در حال ذخیره…" : "ذخیرهٔ نام"}</button>
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>انصراف از ویرایش</button>
      </div>
    </form>
  </Solid>;
}

const LETTER_SIZES = ["S", "M", "L", "XL", "XXL", "XXXL", "XXXXL", "XXXXXL"];
const NUMBER_SIZES = Array.from({ length: 31 }, (_, i) => String(i + 30));

function termKey(value: string) {
  return value.trim().toLowerCase().replaceAll("ي", "ی").replaceAll("ك", "ک")
    .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x6f0))
    .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660));
}

function uniqueTerms(values: string[]) {
  const terms = new Map<string, string>();
  for (const value of values) {
    const key = termKey(value);
    if (key && !terms.has(key)) terms.set(key, value.trim());
  }
  return [...terms.values()];
}

type AttributeKind = "color" | "size";
type SizeGroup = "letter" | "number";
const sizeGroups: ReadonlyArray<{id: SizeGroup; label: string}> = [
  {id: "letter", label: "S تا XXXXXL"},
  {id: "number", label: "۳۰ تا ۶۰"},
];

function catalogSpelling(value: string, suggestions: string[]) {
  const key = termKey(value);
  return suggestions.find(term => termKey(term) === key) ?? value.trim();
}

function AttributeInput({kind, value, suggested, onChange, onSave, disabled}: {
  kind: AttributeKind;
  value: string;
  suggested: string[];
  onChange: (value: string) => void;
  onSave: (kind: AttributeKind, term: string) => Promise<boolean>;
  disabled: boolean;
}) {
  const [group, setGroup] = useState<SizeGroup>("letter");
  const label = kind === "color" ? "رنگ" : "سایز";
  const parts = value.split(/[,،;؛\n]/);
  const query = parts.pop() ?? "";
  const selected = uniqueTerms(parts);
  const chosen = new Set(selected.map(termKey));
  const saved = new Map(suggested.map(term => [termKey(term), term]));
  const standard = new Set([...LETTER_SIZES, ...NUMBER_SIZES].map(termKey));
  const custom = suggested.filter(term => !standard.has(termKey(term)));
  const groups = {letter: LETTER_SIZES, number: NUMBER_SIZES};
  const pool = kind === "color" ? suggested : [
    ...groups[group].map(term => saved.get(termKey(term)) ?? term),
    ...(query.trim() ? custom : []),
  ];
  const matches = uniqueTerms(pool).filter(term => !chosen.has(termKey(term)) && termKey(term).startsWith(termKey(query)));
  const update = (terms: string[], pending = "") => onChange([...uniqueTerms(terms), pending].join("،"));
  const add = (term: string) => update([...selected, catalogSpelling(term, [...suggested, ...pool])]);
  async function save() {
    if (await onSave(kind, query.trim())) add(query);
  }

  return <fieldset className="attr-picker" disabled={disabled}>
    <legend>{label}‌ها</legend>
    {kind === "size" && <div className="row wrap" role="group" aria-label="گروه سایز">
      {sizeGroups.map(g =>
        <button key={g.id} type="button" className="btn btn--small" aria-pressed={group === g.id}
          onClick={() => { setGroup(g.id); update(selected); }}>{g.label}</button>)}
    </div>}
    {selected.length > 0 && <div className="row wrap" aria-label={label + "‌های انتخاب‌شده"}>
      {selected.map(term => <button key={termKey(term)} type="button" className="attr-chip" aria-label={`حذف ${label} ${term}`}
        onClick={() => update(selected.filter(value => termKey(value) !== termKey(term)), query)}>
        <bdi>{term}</bdi><span aria-hidden="true">×</span>
      </button>)}
    </div>}
    <input aria-label={label + "‌ها"} value={query} onChange={e => update(selected, e.target.value)}
      placeholder={kind === "color" ? "مثلاً استخوانی" : "مثلاً XL"} onKeyDown={e => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing && query.trim()) {
          e.preventDefault();
          add(query);
        }
      }}/>
    <div className="row wrap" role="group" aria-label={"پیشنهادهای " + label}>
      {(kind === "color" ? matches.slice(0, 12) : matches).map(term =>
        <button key={termKey(term)} type="button" className="btn btn--small" onClick={() => add(term)}>{term}</button>)}
      {query.trim() && !saved.has(termKey(query)) && !chosen.has(termKey(query)) &&
        <button type="button" className="btn btn--small" disabled={query.trim().length > 64} onClick={() => void save()}>ذخیرهٔ «{query.trim()}» برای کالاهای بعد</button>}
    </div>
  </fieldset>;
}

function VariationBuilder({
  productId,
  onDone,
  onError,
}: {
  productId: string;
  onDone: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [colors, setColors] = useState("");
  const [sizes, setSizes] = useState("");
  const [version,refreshTerms]=useState(0);
  const loadTerms=useCallback((signal:AbortSignal)=>catalog.attributeTerms({signal}),[]);
  const terms=useLatestQuery({key:"catalog-attribute-terms",version,load:loadTerms});
  const [busy, setBusy] = useState(false);

  async function saveTerm(kind: AttributeKind, term: string) {
    if (busy) return false;
    setBusy(true);
    try {
      await catalog.saveAttribute(kind, term);
      refreshTerms(n => n + 1);
      return true;
    } catch (error) {
      onError(message(error));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const colorTerms = (terms.data ?? []).filter(term => term.kind === "color").map(term => term.label);
      const sizeTerms = [...(terms.data ?? []).filter(term => term.kind === "size").map(term => term.label), ...LETTER_SIZES, ...NUMBER_SIZES];
      const r = await catalog.generateVariations(productId, {
        colors: uniqueTerms(splitList(colors).map(value => catalogSpelling(value, colorTerms))),
        sizes: uniqueTerms(splitList(sizes).map(value => catalogSpelling(value, sizeTerms))),
      });
      onDone(
        `${r.createdCount} تنوع ساخته شد` +
          (r.skippedCount > 0 ? `، ${r.skippedCount} از قبل بود` : "") +
          ". قیمت هنوز ثبت نشده.",
      );
      setColors("");
      setSizes("");
    } catch (err) {
      onError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Solid className="pad" as="section">
      <h3 style={{ fontSize: ".95rem", marginTop: 0 }}>ساخت تنوع <HelpHint label="رنگ و سایز">حرف اول رنگ را بزنید و از پیشنهادها انتخاب کنید. رنگ تازه را می‌توانید برای کالاهای بعد ذخیره کنید.</HelpHint></h3>
      <p className="muted" style={{ marginTop: 0 }}>
        برای هر ترکیب رنگ و سایز یک بارکد ساخته می‌شود. می‌توانید چند مقدار را با ویرگول جدا کنید.
      </p>
      <form onSubmit={submit} className="stack variation-builder">
        {(["color","size"] as const).map(kind=><AttributeInput key={kind} kind={kind} disabled={busy}
          suggested={(terms.data??[]).filter(t=>t.kind===kind).map(t=>t.label)}
          value={kind==="color"?colors:sizes} onChange={kind==="color"?setColors:setSizes}
          onSave={saveTerm}/>)}
        {!!terms.error&&<p role="status">پیشنهادها دریافت نشدند. رنگ و سایز را می‌توانید بنویسید.</p>}
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {busy ? "در حال ساخت…" : "ساخت ترکیب‌ها"}
        </button>
      </form>
    </Solid>
  );
}

// ── قیمت‌گذاری ───────────────────────────────────────────────────────

function PricePanel({
  picked,
  variations,
  onDone,
  onError,
}: {
  picked: string[];
  variations: Variation[];
  onDone: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [raw, setRaw] = useState("");
  const [kind, setKind] = useState<PriceKind>("regular");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const rial = rialFromTomanInput(raw);
  const ready = picked.length > 0 && rial !== null && rial > 0n;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready || busy || rial === null) return;
    setBusy(true);
    try {
      const r = await catalog.setPriceBulk({
        variationIds: picked,
        amount: rial.toString(),
        kind,
        ...(reason.trim() === "" ? {} : { reason: reason.trim() }),
      });
      onDone(`قیمت ${r.updated} تنوع ثبت شد. قیمت قبلی در تاریخچه ماند.`);
      setRaw("");
      setReason("");
    } catch (err) {
      onError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const unpriced = variations.filter((v) => v.price === null).length;

  return (
    <Solid className="pad" as="section">
      <h3 style={{ fontSize: ".95rem", marginTop: 0 }}>تعیین قیمت</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        تنوع‌ها را از جدول بالا انتخاب کنید، مبلغ را به تومان بزنید. قیمت
        قبلی پاک نمی‌شود؛ بسته می‌شود و قیمت تازه از همین لحظه معتبر است.
        فاکتورهای قبلی تکان نمی‌خورند.
        {unpriced > 0 ? (
          <>
            {" "}
            <span>
              <span className="dot dot--warn" aria-hidden="true">●</span>{" "}
              {unpriced} تنوع هنوز قیمت ندارد و فروختنی نیست.
            </span>
          </>
        ) : null}
      </p>

      <form onSubmit={submit} className="catalog-price-form">
          <label>
            <span>مبلغ (تومان)</span>
            {/*
              type="text" و نه number — صفحه‌کلید فارسی «۴۸» می‌فرستد و
              ورودی عددی مرورگر آن را دور می‌اندازد.
            */}
            <AmountInput
              type="text"
              inputMode="numeric"
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
              placeholder="۴۳۸٬۰۰۰"
            />
          </label>
          <label>
            <span>نوع</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as PriceKind)}>
              <option value="regular">عادی</option>
              <option value="markdown">حراج</option>
              <option value="promo">کمپین</option>
            </select>
          </label>
        <label>
          <span>دلیل تغییر قیمت (اختیاری)</span>
          <input
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="حراج پایان فصل"
          />
        </label>

        {rial !== null && rial > 0n ? (
          <p className="muted" style={{ margin: 0 }}>
            {picked.length} تنوع × {toman(rial)} تومان
          </p>
        ) : null}

        <button type="submit" className="btn btn--primary" disabled={!ready || busy}>
          {busy
            ? "در حال ثبت…"
            : picked.length === 0
              ? "اول تنوع را انتخاب کنید"
              : `ثبت قیمت برای ${picked.length} تنوع`}
        </button>
      </form>
    </Solid>
  );
}

// ── تاریخچه قیمت ─────────────────────────────────────────────────────

function PriceHistory({ variationId }: { variationId: string }) {
  const [rows, setRows] = useState<PriceHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = await catalog.priceHistory(variationId);
        if (alive) setRows(r.history);
      } catch (err) {
        if (alive) setError(message(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [variationId]);

  return (
    <Solid className="pad" as="section">
      <h3 style={{ fontSize: ".95rem", marginTop: 0 }}>تاریخچه قیمت</h3>
      {error !== null ? (
        <p className="pos-alert" role="alert">
          <span className="dot dot--crit" aria-hidden="true">●</span> {error}
        </p>
      ) : rows === null ? (
        <p className="muted" style={{ margin: 0 }}>
          در حال بارگذاری…
        </p>
      ) : rows.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          هنوز قیمتی ثبت نشده.
        </p>
      ) : (
        <div className="variation-history"><table className="grid record-grid" aria-label="تاریخچه قیمت">
          <thead>
            <tr>
              <th>مبلغ (تومان)</th>
              <th>نوع</th>
              <th>از</th>
              <th>تا</th>
              <th>دلیل</th>
              <th>توسط</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.validFrom}-${r.amount}`}>
                <td data-label="مبلغ (تومان)" className="num">{toman(BigInt(r.amount))}</td>
                <td data-label="نوع">{PRICE_KIND[r.kind] ?? r.kind}</td>
                <td data-label="از">{shortDate(r.validFrom)}</td>
                <td data-label="تا">{r.validTo === null ? "جاری" : shortDate(r.validTo)}</td>
                <td data-label="دلیل">{r.reason ?? "—"}</td>
                <td data-label="توسط">{r.byUser ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </Solid>
  );
}

type Movement = {qty:string; kind:string; warehouse:string; occurredAt:string; document:string|null; returnNumber:string|null};
const movementNames:Record<string,string> = {
  loan_issue:"تحویل امانی برای فاکتور", loan_return:"پس گرفتن امانت فاکتور", loan_close:"خروج از امانت برای ثبت فروش فاکتور",
  opening:"موجودی اول دوره", purchase_receipt:"رسید خرید", purchase_return:"برگشت از خرید", sale:"فاکتور فروش",
  sale_return:"برگشت از فاکتور", transfer_in:"انتقال به انبار", transfer_out:"انتقال از انبار", count_adjust:"انبارگردانی",
  defective:"کالای معیوب", lost:"کسری", correction:"اصلاح موجودی", revaluation:"اصلاح ارزش کالا"
};
function StockTimeline({v}:{v:Variation}) {
  const [offset,setOffset]=useState(0);
  const [version,retry]=useState(0);
  const load=useCallback((signal:AbortSignal)=>api.get<{rows:Movement[];more:boolean}>(
    `/variations/${v.id}/movements?offset=${offset}`,{signal}),[v.id,offset]);
  const {data,error,loading}=useLatestQuery({key:`${v.id}:${offset}`,version,load});
  return <section className="stock-story" aria-label="گردش موجودی">
    <strong>گردش موجودی · <bdi>{v.sku}</bdi></strong>
    {loading && <p role="status">در حال دریافت گردش…</p>}
    {error ? <button className="btn" type="button" onClick={()=>retry(version+1)}>دریافت نشد · تلاش دوباره</button>:null}
    {data && !data.rows.length && <p>هنوز تغییری ثبت نشده است.</p>}
    {data?.rows.map((m,index)=>{
      const amount=Number(m.qty);
      return <div key={index} className="stock-entry">
        <span style={{color:amount>0?"var(--good)":amount<0?"var(--crit)":"inherit"}}>
          {amount ? <>{formatQty(m.qty.replace("-",""))} عدد {[v.color,v.size && `سایز ${v.size}`].filter(Boolean).join("، ")} {amount>0?"اضافه شد":"کم شد"}</>:"تعداد تغییر نکرد"}</span>
        <span>{movementNames[m.kind] ?? "تغییر موجودی"} <bdi>{m.document}</bdi> {m.returnNumber && <>· برگ <bdi>{m.returnNumber}</bdi></>} · {m.warehouse}</span>
        <time className="muted" dateTime={m.occurredAt}>{formatJalaliMoment(m.occurredAt)}</time>
      </div>;
    })}
    {data && (offset>0 || data.more) ? <div>
      <button type="button" className="btn" disabled={!offset} onClick={()=>setOffset(offset-20)}>جدیدتر</button>
      <button type="button" className="btn" disabled={!data.more} onClick={()=>setOffset(offset+20)}>قدیمی‌تر</button>
    </div>:null}
  </section>;
}
