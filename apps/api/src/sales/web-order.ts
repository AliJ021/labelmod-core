/**
 * سفارش سایت — ورودی ووکامرس.
 *
 * ── قاعده‌ای که اینجا وارونه است، و چرا ─────────────────────────────
 *
 * صندوق قیمت نمی‌فرستد؛ قیمت از `catalog.price` خوانده می‌شود. **سایت
 * می‌فرستد** — و باید بفرستد.
 *
 * دلیلش یک اصل ساده است: **مشتری همان چیزی را پرداخت کرده که سایت
 * نشانش داده.** اگر ما قیمت جاری `catalog.price` را ثبت کنیم و سایت
 * وسط یک کمپین چیز دیگری گرفته باشد، دفتر دروغ می‌گوید — درآمدی ثبت
 * می‌شود که هرگز دریافت نشده.
 *
 * ولی این «قیمت آزاد» نیست: قیمت سایت دقیقاً از همان مسیر **قیمت
 * دستی** می‌گذرد که برای صندوق ساخته شده. یعنی `unit_price` قیمت
 * پرداختی می‌شود و `list_price` قیمت فهرست — فاکتور یک عدد نشان
 * می‌دهد و تفاوت در گزارش دیده می‌شود. اختلافِ پنهان، همان چیزی است
 * که هرگز پیدا نمی‌شود.
 *
 * ── چرا همه‌چیز در یک تراکنش ───────────────────────────────────────
 *
 * پیش‌نویس، اقلام، پرداخت و نهایی‌سازی همه در یک `runOnce` می‌نشینند.
 * جدا کردنشان یعنی خرابی میانه یک فاکتور نیمه‌کاره جا بگذارد که
 * درآمدش هرگز به دفتر نمی‌رود و کسی هم دنبالش نمی‌گردد.
 *
 * ── مالیات ─────────────────────────────────────────────────────────
 *
 * سایت مالیات را نمی‌فرستد و نباید بفرستد. نرخ مالیات یک تنظیم است
 * (`tax.enabled`، پیش‌فرض خاموش؛ نرخ در `tax.default_rate`) و اگر روزی روشن شود، همان یک
 * تعریف باید همه‌جا حاکم باشد — نه عددی که پلاگین وردپرس حساب کرده.
 */
import { sql } from "kysely";
import type { Transaction } from "kysely";
import type { Database } from "../db/types.ts";
import { parseMoney, serializeMoney } from "../lib/money.ts";
import { InvoiceError, type Executor, type InvoiceService, type LineAdditionAuthorizer } from "./invoice.ts";

export interface WebOrderLineInput {
  sku: string;
  qty: string;
  /** قیمت واحدی که مشتری واقعاً پرداخت کرده — به ریال، رشته. */
  unitPrice: bigint;
  /** تخفیف صریح کل سطر؛ قیمت اصلی مثبت می‌ماند. */
  discountAmount?: bigint | undefined;
}

export interface WebOrderInput {
  branchId: string;
  warehouseId: string;
  /** شماره سفارش در ووکامرس — هویت این عملیات. */
  externalId: string;
  occurredAt?: string | undefined;
  customerMobile?: string | undefined;
  customerName?: string | undefined;
  customerProfile?: {
    address?:string|undefined; province?:string|undefined; city?:string|undefined; postalCode?:string|undefined;
    guides?:Array<{sku:string;height:number;weight:number;size:string}>|undefined;
  }|undefined;
  lines: WebOrderLineInput[];
  shippingAmount: bigint;
  /** روش پرداخت از فهرست `treasury.payment_method`. */
  paymentMethod: string;
  checkoutHold?: string;
  paymentRef?: string | undefined;
  /** مبلغی که درگاه واقعاً گرفته. */
  paidAmount: bigint;
  siteTotals?:{tax:string;total:string};
  note?: string | undefined;
  actorId: string;
  codDelivered?: boolean | undefined;
}

export class WebOrderService {
  readonly #invoices: InvoiceService;

  /**
   * ⚠️ این سرویس عمداً `Db` نگه **نمی‌دارد**.
   *
   * کل سفارش سایت داخل **یک تراکنش** ساخته می‌شود و هر خواندنی باید
   * روی همان تراکنش باشد. نگه‌داشتن یک Pool اینجا دقیقاً همان تله را
   * باز می‌گذاشت که یک بار افتادیم: کدی که داخل تراکنش بنویسد و
   * بیرونش بخواند، پیش‌نویسِ Commit‌نشده را نمی‌بیند و با «فاکتور
   * یافت نشد» رد می‌شود — خطایی که هیچ ربطی به واقعیت ندارد.
   */
  constructor(invoices: InvoiceService) {
    this.#invoices = invoices;
  }

  /**
   * SKU → شناسه تنوع.
   *
   * سایت با **SKU** حرف می‌زند، نه با UUID: در ووکامرس همان SKU روی
   * محصول نشسته و کسی UUID ما را آنجا نمی‌نویسد. بارکد هم کار
   * می‌کرد، ولی SKU چیزی است که انباردار روی برچسب می‌بیند و در
   * ووکامرس وارد می‌کند.
   *
   * `ex` هم Pool را می‌پذیرد هم تراکنش: مسیر HTTP پیش از باز کردن
   * تراکنش صدایش می‌زند تا مجوز قیمت را بگیرد، و `ingest` داخل همان
   * تراکنش. یک تعریف از «SKU چه کالایی است»، نه دو تا.
   */
  private async resolveSkus(ex: Executor, skus: string[]): Promise<Map<string,string>> {
    const rows = await ex.selectFrom("catalog.variation").select(["sku","id","status"])
      .where("sku","in",skus).execute();
    const found = new Map(rows.map(row => [row.sku,row]));
    const ids = new Map<string,string>();
    for (const sku of skus) {
      const row = found.get(sku);
      if (!row) throw new InvoiceError("sku_not_found",`کالایی با SKU «${sku}» در سیستم نیست. سفارش سایت ثبت نشد.`,422);
      if (row.status !== "active") throw new InvoiceError("variation_inactive",`کالای «${sku}» غیرفعال است`,422);
      ids.set(sku,row.id);
    }
    return ids;
  }

  async completeProfile(trx:Transaction<Database>,customerId:string,invoiceId:string,
    input:Pick<WebOrderInput,"branchId"|"customerProfile"|"customerName">,skus:string[]){
      // Link previously unscoped web customers without widening the scope of another branch.
      await sql`INSERT INTO sales.customer_branch(customer_id,branch_id)
        SELECT ${customerId}::uuid,${input.branchId}::uuid WHERE NOT EXISTS(
          SELECT FROM sales.customer_branch WHERE customer_id=${customerId}::uuid) ON CONFLICT DO NOTHING`.execute(trx);
      const p=input.customerProfile;
      // Preserve manually maintained data. Never combine two different addresses.
      await sql`UPDATE sales.customer SET full_name=coalesce(nullif(trim(full_name),''),nullif(${input.customerName??""},'')),
        address=coalesce(nullif(address,''),nullif(${p?.address??""},'')),
        province=coalesce(nullif(province,''),nullif(${p?.province??""},'')),
        city=coalesce(nullif(city,''),nullif(${p?.city??""},'')),
        postal_code=coalesce(nullif(postal_code,''),${p?.postalCode??null})
        WHERE id=${customerId}::uuid AND status='active' AND EXISTS(
          SELECT FROM sales.customer_branch WHERE customer_id=${customerId}::uuid AND branch_id=${input.branchId}::uuid)
          AND (nullif(address,'') IS NULL OR address=${p?.address??null})
          AND (nullif(city,'') IS NULL OR city=${p?.city??null})
          AND (nullif(province,'') IS NULL OR province=${p?.province??null})
          AND (nullif(postal_code,'') IS NULL OR postal_code=${p?.postalCode??null})`.execute(trx);
      const guides=p?.guides?.filter(g=>skus.includes(g.sku))??[];
      const first=guides[0];
      if(first && guides.every(g=>g.height===first.height && g.weight===first.weight)){
        await sql`INSERT INTO sales.web_customer_profile(invoice_id,customer_id,height_cm,weight_kg,recommendations)
          VALUES(${invoiceId}::uuid,${customerId}::uuid,${first.height},${first.weight},
            ${JSON.stringify(guides.map(({sku,size})=>({sku,size})))}::jsonb) ON CONFLICT(invoice_id) DO NOTHING`.execute(trx);
      }
  }

  /**
   * مشتری از روی موبایل — می‌سازد اگر نباشد.
   *
   * `mobile_normalized` کلید تطبیق است، نه کلید اصلی: همان شماره از
   * سایت و از صندوق باید یک مشتری بسازد، وگرنه سابقه خرید دو تکه
   * می‌شود.
   */
  async resolveCustomer(
    trx: Transaction<Database>,
    mobile: string,
    fullName: string | undefined,
  ): Promise<string | null> {
    // نرمال‌سازی در **دیتابیس**، نه اینجا: `sales.normalize_mobile()`
    // از روز اول وجود دارد و «۰۹۱۲…» و «+98912…» را یکی می‌کند. یک
    // نسخه دوم در TypeScript یعنی دو تعریف از یک قاعده — و آنکه
    // در psql دور زده می‌شود همان است که اهمیت دارد.
    // ⚠️ `normalize_mobile` **نرمال‌ساز** است، نه اعتبارسنج: هر چیزی که
    //    رقم نداشته باشد به رشته **خالی** تبدیل می‌شود، نه NULL. و
    //    رشته خالی NULL نیست، پس قید یکتایی رویش **اعمال می‌شود**.
    //
    //    نتیجه‌اش یک باگ واقعی بود که دیده شد: سفارش سایت با تلفن
    //    قلابی («-»، «N/A»، «ندارد»، یک نقطه) همه به **یک** پرونده
    //    مشتری با `mobile_normalized = ''` می‌چسبیدند — پنج شماره
    //    متفاوت، یک مشتری. سابقه خرید، مانده و امتیاز چند نفرِ بی‌ربط
    //    زیر یک پرونده جمع می‌شد، با نام هرکسی که اول آمده بود.
    //
    //    درستش «خطا» نیست: سفارش سایت باید ثبت شود (قاعده حاکم افزونه
    //    می‌گوید ارسال نباید Checkout را خراب کند) و تلفنِ بی‌معنا
    //    دقیقاً یعنی **تلفنی نداریم** — همان حالت فروش ناشناس که
    //    فراخوان برای `customerMobile` تهی از قبل داشت.
    const norm = await sql<{ m: string | null }>`
      SELECT nullif(sales.normalize_mobile(${mobile}), '') AS m
    `.execute(trx);
    const normalized = norm.rows[0]?.m;
    if (!normalized) return null;

    if(!/^09[0-9]{9}$/.test(normalized)) return null;
    const created=await sql<{id:string}>`INSERT INTO sales.customer(mobile_normalized,full_name)
      VALUES(${normalized},nullif(${fullName??""},'')) ON CONFLICT(mobile_normalized) DO NOTHING RETURNING id`.execute(trx);
    if(created.rows[0]) return created.rows[0].id;
    const existing=await trx.selectFrom("sales.customer").select("id")
      .where("mobile_normalized","=",normalized).forUpdate().executeTakeFirstOrThrow();
    return existing.id;
  }

  /**
   * ثبت کامل یک سفارش سایت — در همان تراکنشِ فراخوان.
   *
   * `shippingAmount` روی سرآیند فاکتور می‌نشیند، نه به‌عنوان یک قلم:
   * کرایه ارسال کالا نیست و نباید در گزارش «چه فروختیم» بیاید.
   */
  async ingest(trx: Transaction<Database>, input: WebOrderInput, authorize?: LineAdditionAuthorizer,
    mark?: (stage: string) => void): Promise<string> {
    if (input.lines.length === 0) {
      throw new InvoiceError("empty_order", "سفارش بدون قلم ثبت نمی‌شود", 422);
    }

    // پیش از حسابرسی تغییر قیمت، هویت سفارش و تمام موجودی‌های آن به ترتیب قفل می‌شوند.
    // این مرحله فقط قفل است؛ Snapshot هم‌زمان قیمت هیچ قفل حسابرسی از ما نمی‌بیند.
    const skus = [...new Set(input.lines.map(line=>line.sku))];
    const initialIds = await this.resolveSkus(trx,skus);
    const reservationLines = JSON.stringify(input.lines.map(l => ({ sku: l.sku, qty: l.qty })));
    await sql`SELECT inventory.web_order_reserve(${input.actorId}::uuid, ${input.externalId},
      ${input.branchId}::uuid, ${input.warehouseId}::uuid, ${reservationLines}::jsonb,
      'lock', ${input.codDelivered ?? false})`.execute(trx);

    mark?.("stocklock");
    // Serialize the non-credit path with checkout reservation, even when the phone changed.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`checkout:${input.externalId}`},0))`.execute(trx);
    if(!input.checkoutHold){
      const pending=await sql`SELECT 1 FROM sales.web_credit_use WHERE checkout AND external_id=${input.externalId}
        AND cancelled_at IS NULL AND invoice_id IS NULL`.execute(trx);
      if(pending.rows.length)throw new InvoiceError("credit_checkout_pending","ابتدا وضعیت اعتبار این سفارش را مشخص کنید.",409);
    }

    // `null` از `resolveCustomer` یعنی «تلفن بی‌معنا بود» و با «تلفن
    // نفرستاد» یک‌طور رفتار می‌شود: فروش ناشناس، نه مشتریِ مشترک.
    const customerId =
      (input.customerMobile
        ? await this.resolveCustomer(trx, input.customerMobile, input.customerName)
        : null) ?? undefined;

    const invoiceId = await this.#invoices.createDraftIn(trx, {
      branchId: input.branchId,
      warehouseId: input.warehouseId,
      channel: "web",
      actorId: input.actorId,
      ...(customerId === undefined ? {} : { customerId }),
    });

    if(customerId){
      await this.completeProfile(trx,customerId,invoiceId,input,skus);
    }
    mark?.("draft");
    // Validate the SKU mapping again after the inventory locks. One query covers the entire basket.
    const ids = await this.resolveSkus(trx,skus);
    for (const line of input.lines) {
      const variationId = ids.get(line.sku)!;
      if (variationId !== initialIds.get(line.sku)) throw new InvoiceError("sku_changed","نگاشت کالا هنگام ثبت سفارش تغییر کرد.",409);
      await this.#invoices.addLineIn(trx, {
        invoiceId,
        variationId,
        qty: line.qty,
        unitPrice: line.unitPrice,
        ...(line.discountAmount === undefined ? {} : {
          discountAmount: line.discountAmount, discountReason: "تخفیف ثبت‌شدهٔ سایت",
        }),
        // دلیل ثابت و نه متن آزاد: در گزارش «کدام سطرها قیمت دستی
        // داشتند» باید بشود سایت را از صندوق جدا کرد.
        priceOverrideReason: "قیمت سایت",
        actorId: input.actorId,
      }, authorize);
    }

    mark?.("lines");
    if (input.shippingAmount > 0n) {
      await trx
        .updateTable("sales.invoice")
        .set({ shipping_amount: serializeMoney(input.shippingAmount) })
        .where("id", "=", invoiceId)
        .execute();
      // جمع‌ها را دیتابیس می‌سازد، نه ما: `payable_amount` باید
      // کرایه را هم در خودش داشته باشد.
      await sql`SELECT sales.refresh_invoice_totals(${invoiceId}::uuid)`.execute(trx);
    }

    if(input.siteTotals){
      const calculated=await trx.selectFrom("sales.invoice").select(["tax_amount","payable_amount"]).where("id","=",invoiceId).executeTakeFirstOrThrow();
      if(parseMoney(calculated.tax_amount)!==parseMoney(input.siteTotals.tax) || parseMoney(calculated.payable_amount)!==parseMoney(input.siteTotals.total))
        throw new InvoiceError("woo_totals_mismatch","مالیات یا جمع نهایی سفارش با حسابداری برابر نیست. نرخ مالیات، هزینه‌های سفارش و کرایه را تطبیق دهید.",422);
    }

    // پس از Snapshot قیمت و پیش از دریافت/خروج، سهم همین سفارش آزاد می‌شود.
    // وب هنگام ساخت سطر فقط پیش‌نویس می‌سازد؛ کنترل قطعی موجودی در نهایی‌سازی است.
    // قفل حسابرسی رزرو نباید پیش از خواندن Snapshot، تغییر هم‌زمان قیمت را معطل کند.
    // شکست وجه، تحویل، لغو هم‌زمان یا نهایی‌سازی، کل پیش‌نویس و آزادسازی را برمی‌گرداند.
    await sql`SELECT inventory.web_order_reserve(${input.actorId}::uuid, ${input.externalId},
      ${input.branchId}::uuid, ${input.warehouseId}::uuid,
      ${reservationLines}::jsonb,
      'consume', ${input.codDelivered ?? false})`.execute(trx);

    if(input.paymentMethod==="store_credit"){
      const use=await sql<{amount:string;transfer_ref:string|null}>`UPDATE sales.web_credit_use SET invoice_id=${invoiceId}::uuid
        WHERE customer_id=${customerId??null}::uuid AND external_id=${input.externalId} AND branch_id=${input.branchId}::uuid
          AND total=${String(input.paidAmount)} AND cancelled_at IS NULL AND invoice_id IS NULL
          AND ((NOT checkout AND ${input.checkoutHold??null}::uuid IS NULL) OR
            (checkout AND id=${input.checkoutHold??null}::uuid AND actor_id=${input.actorId}::uuid))
          RETURNING amount::text,transfer_ref`.execute(trx);
      const auth=use.rows[0];
      if(!auth) throw new InvoiceError("credit_not_authorized","شماره سفارش، مشتری و مبلغ را در پروندهٔ مشتری تأیید کنید.",409);
      const amount=BigInt(auth.amount);
      await this.#invoices.addPaymentIn(trx,{invoiceId,methodCode:"points",amount,actorId:input.actorId,
        clientEventId:`woo-credit:${input.externalId}`});
      if(input.paidAmount>amount){
        const ref=input.checkoutHold?input.paymentRef:auth.transfer_ref;
        if(!ref?.trim())throw new InvoiceError("credit_gateway_reference","شناسه پرداخت باقی مبلغ دریافت نشده است.",422);
        await this.#invoices.addPaymentIn(trx,{invoiceId,methodCode:input.checkoutHold?"gateway":"transfer",
          amount:input.paidAmount-amount,refNo:ref,actorId:input.actorId,clientEventId:`woo:${input.externalId}`});
      }
    }else if (input.paidAmount > 0n) {
      await this.#invoices.addPaymentIn(trx, {
        invoiceId,
        methodCode: input.paymentMethod,
        amount: input.paidAmount,
        actorId: input.actorId,
        ...(input.paymentRef === undefined ? {} : { refNo: input.paymentRef }),
        // شماره سفارش سایت، کلید یکتایی پرداخت هم هست: درگاهی که
        // دو بار Callback بزند، پرداخت دوم را نمی‌سازد.
        clientEventId: `woo:${input.externalId}`,
      });
    }

    if (input.codDelivered || input.paymentMethod === "shopino") {
      // سقف اعتبار مشتری مجوز خروج سفارش پرداخت در محلِ پرداخت‌نشده نیست.
      // سفارش کاملاً تخفیف‌خورده با مبلغ صفر بدون ساخت دریافت جعلی مجاز است.
      const settled = await sql<{ payable: string; received: string }>`
        SELECT i.payable_amount::text AS payable,
          coalesce((SELECT sum(p.amount) FROM treasury.payment p
            JOIN treasury.payment_method m ON m.code=p.method_code
            WHERE p.invoice_id=i.id AND p.direction='in' AND p.status IN ('succeeded','settled','reconciled')
              AND m.kind IN ('cash','card_reader','transfer','gateway')),0)::text AS received
        FROM sales.invoice i WHERE i.id=${invoiceId}::uuid
      `.execute(trx);
      const row = settled.rows[0]!;
      if (parseMoney(row.received) !== parseMoney(row.payable)) {
        if (input.paymentMethod === "shopino") {
          throw new InvoiceError("shopino_amount_mismatch", "مبلغ وصول‌شده توسط شاپینو با مبلغ فاکتور برابر نیست", 409);
        }
        throw new InvoiceError("cod_payment_required", "خروج سفارش پرداخت در محل نیازمند ثبت دریافت کامل وجه پس از تحویل است", 409);
      }
    }

    // نهایی‌سازی: کالا از انبار خارج می‌شود و شماره فاکتور می‌خورد.
    // سند درآمد و COGS اینجا زده نمی‌شود — کار `sales.post_batch()`
    // در بستن شبانه دوره کانال است (ADR-003).
    mark?.("settle");
    await this.#invoices.finalizeIn(trx, invoiceId, input.actorId);

    if (input.note) {
      await trx
        .updateTable("sales.invoice")
        .set({ note: input.note })
        .where("id", "=", invoiceId)
        .execute();
    }

    mark?.("finalize");
    return invoiceId;
  }
}

/** مبلغ ریالی رشته‌ای → bigint، با پیام فارسی برای مرز API. */
export function parseWebMoney(value: unknown, field: string): bigint {
  try {
    return parseMoney(value);
  } catch {
    throw new InvoiceError("bad_money", `مبلغ «${field}» معتبر نیست`, 400);
  }
}
