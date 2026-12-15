/**
 * بهداشت فایل منبع — نگهبانی که هوک محلی نمی‌تواند باشد.
 *
 * یک بایت کنترلی خام داخل یک فایل TypeScript کافی است تا گیت کل فایل را
 * باینری بداند. آن‌وقت سه دفاع هم‌زمان و **بی‌صدا** خاموش می‌شوند:
 *
 *   git diff    → «Binary files differ»، پس بازبینی کد ممکن نیست
 *   git grep -I → فایل را رد می‌کند، پس اسکن راز pre-push رویش اجرا نمی‌شود
 *   git log -p  → هیچ تغییری نشان نمی‌دهد
 *
 * دقیقاً همین اتفاق افتاد: `apps/api/src/http/purchasing-routes.ts` یک
 * NUL را به‌شکل بایت خام داخل یک Regex داشت و ۳۴ مسیر خرید و انبار
 * — همه پول‌خیز — ماه‌ها بدون Diff و بدون اسکن راز Merge شدند.
 *
 * ⚠️ چرا اینجا و نه فقط در هوک: هوک با `--no-verify` دور زده می‌شود و
 * روی هر کلون تازه باید دوباره نصب شود (بند ۹ SECURITY.md). CI نه.
 *
 * ⚠️ چرا در بسته `api` و نه جای دیگر: بررسی کل مخزن است، ولی تست باید
 * داخل یک بسته باشد تا `pnpm -r test` اجرایش کند.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();

/** پسوندهایی که محتوایشان قطعاً متن است. */
const SOURCE_GLOBS = [
  "*.ts",
  "*.tsx",
  "*.js",
  "*.mjs",
  "*.sql",
  "*.sh",
  "*.php",
  "*.md",
  "*.json",
  "*.yml",
  "*.yaml",
  "*.css",
  "*.html",
  "*.txt",
];

function trackedSources(): string[] {
  return execFileSync("git", ["ls-files", "--", ...SOURCE_GLOBS], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\n")
    .filter((f) => f !== "");
}

/**
 * بایت‌های مجاز: هر چیزی جز نویسه کنترلی C0 — به‌استثنای Tab، LF و CR
 * که در متن معنا دارند. `\x7f` (DEL) هم مجاز نیست.
 */
function controlBytes(buf: Buffer): number[] {
  const found = new Set<number>();
  for (const b of buf) {
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (b < 0x20 || b === 0x7f) found.add(b);
  }
  return [...found].sort((a, b) => a - b);
}

test("هیچ فایل منبعی بایت کنترلی خام ندارد", () => {
  const files = trackedSources();
  assert.ok(files.length > 100, `فهرست فایل‌ها مشکوک است: ${files.length} فایل`);

  const dirty: string[] = [];
  for (const rel of files) {
    let buf: Buffer;
    try {
      buf = readFileSync(join(ROOT, rel));
    } catch {
      continue; // فایل ردیابی‌شده ولی حذف‌شده در کپی کاری
    }
    const bad = controlBytes(buf);
    if (bad.length > 0) {
      const where = buf.indexOf(bad[0]!);
      const line = buf.subarray(0, where).toString("utf8").split("\n").length;
      dirty.push(
        `${rel}:${line} — بایت‌های ${bad.map((b) => "0x" + b.toString(16).padStart(2, "0")).join(", ")}`,
      );
    }
  }

  assert.deepEqual(
    dirty,
    [],
    "این فایل‌ها بایت کنترلی خام دارند. گیت آن‌ها را باینری می‌بیند، پس\n" +
      "نه Diff دارند و نه اسکن راز. به‌جای بایت خام Escape بنویسید:\n  " +
      dirty.join("\n  "),
  );
});

test("گیت هیچ فایل منبعی را باینری نمی‌بیند", () => {
  // همان چیزی که `git grep -I` می‌سنجد، ولی از بیرون: فایلی که با -a
  // پیدا شود و با -I نه، یعنی گیت باینری‌اش می‌داند. این تست مکمل تست
  // بالاست، نه تکرارش — گیت معیار خودش را دارد (بایت NUL در ۸ کیلوبایت
  // اول) و ممکن است روزی عوض شود.
  // Two repository-wide queries avoid thousands of process starts on Windows.
  // A git error must fail the test instead of being mistaken for no binary files.
  const seen = (flag: "-a" | "-I") => new Set(
    execFileSync("git", ["grep", "-l", "-z", flag, "-e", "", "--", ...SOURCE_GLOBS], {
      cwd: ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    }).split("\\0").filter(Boolean),
  );
  const text = seen("-I");
  const opaque = [...seen("-a")].filter(f => !text.has(f));

  assert.deepEqual(
    opaque,
    [],
    `گیت این فایل‌ها را باینری می‌بیند: ${opaque.join(", ")}`,
  );
});

/**
 * رگرسیون نقطه‌ای — دو جایی که واقعاً شکسته بودند.
 *
 * تست بالا کلاسِ باگ را می‌گیرد؛ این یکی مطمئن می‌شود همان دو خط
 * دوباره با بایت خام نوشته نشوند، حتی اگر روزی معیار تست بالا شل شود.
 */
test("دو رگرسیون تأییدشده: Regex نویسه کنترلی و جداکننده کلید مجوز", () => {
  // ⚠️ خانه این الگو **یک** پرونده است، نه چهار تا. تا پیش از این،
  //    همین تعریف در چهار مسیر کپی شده بود — و یک فیلتر امنیتی با
  //    چهار نسخه، چهار برابر شانس عقب‌ماندن دارد.
  const text = readFileSync(join(ROOT, "apps/api/src/lib/text.ts"), "utf8");
  const m = text.match(/export const CONTROL_CHARS = (\/\[[^\n]*?\]\/);/);
  assert.ok(m, "تعریف CONTROL_CHARS پیدا نشد");

  // و هیچ‌جای دیگری تعریفش نمی‌کند.
  for (const f of [
    "apps/api/src/http/catalog-routes.ts",
    "apps/api/src/http/product-routes.ts",
    "apps/api/src/http/purchasing-routes.ts",
    "apps/api/src/http/treasury-routes.ts",
  ]) {
    const src = readFileSync(join(ROOT, f), "utf8");
    assert.ok(
      !src.includes("const CONTROL_CHARS ="),
      `${f} نباید نسخه دوم CONTROL_CHARS داشته باشد`,
    );
    assert.ok(src.includes('from "../lib/text.ts"'), `${f} باید از تعریف مشترک بخواند`);
  }
  assert.ok(
    m[1]!.includes("\\u0000"),
    "CONTROL_CHARS باید Escape باشد، نه بایت خام",
  );

  // و باید همان کاری را بکند که قرار بود: نویسه کنترلی و جهت‌دهی را رد کند
  const re = new RegExp(m[1]!.slice(1, -1));
  assert.equal(re.test("تأمین‌کننده الف"), false, "نام سالم نباید رد شود");
  assert.equal(re.test(`x${String.fromCodePoint(0x0000)}y`), true, "NUL");
  assert.equal(re.test(`x${String.fromCodePoint(0x001f)}y`), true, "C0");
  assert.equal(re.test(`x${String.fromCodePoint(0x007f)}y`), true, "DEL");
  assert.equal(re.test(`x${String.fromCodePoint(0x009f)}y`), true, "C1");
  assert.equal(re.test(`x${String.fromCodePoint(0x200e)}y`), true, "LRM");
  assert.equal(re.test(`x${String.fromCodePoint(0x202e)}y`), true, "RLO");
  assert.equal(re.test(`x${String.fromCodePoint(0x2069)}y`), true, "PDI");
  assert.equal(re.test("قیمت ۱۲۳٬۴۵۶ ریال"), false, "رقم فارسی نباید رد شود");

  const perms = readFileSync(
    join(ROOT, "apps/web/src/screens/Permissions.tsx"),
    "utf8",
  );
  assert.match(
    perms,
    /`\$\{r\.roleCode\}\\u0000\$\{r\.operation\}`/,
    "جداکننده کلید مجوز باید \\u0000 نوشته شود، نه بایت خام NUL",
  );
});


/**
 * ردیف تکراری در Seed مجوزها — یک شکست کاملاً بی‌صدا.
 *
 * `INSERT ... ON CONFLICT (role_code, operation) DO NOTHING` دو ردیف
 * یکسان در **همان** VALUES را بی‌هیچ خطایی رد می‌کند. یعنی می‌شود یک
 * قاعده مجوز را دوباره نوشت — با مقدار **متفاوت** — و هیچ‌کس نفهمد
 * کدام‌یک واقعاً نشسته است. آنکه می‌نشیند اولی است، نه آنکه نویسنده
 * فکر می‌کند.
 *
 * یک بار همین اتفاق افتاد: `stock.transfer` برای انباردار و مدیر از
 * قبل در Seed بود و یک ویرایش بعدی دوباره اضافه‌اش کرد.
 */
test("Seed مجوزها ردیف تکراری ندارد", () => {
  const seed = readFileSync(join(ROOT, "db/seed/040_reference.sql"), "utf8");

  // فقط ردیف‌های ('نقش','عملیات', ... — کامنت و بقیه جدول‌ها را نمی‌گیرد.
  const rows = [...seed.matchAll(/^\('([a-z_]+)','([a-z_]+\.[a-z_]+)',/gm)].map(
    (m) => `${m[1]} ${m[2]}`,
  );
  assert.ok(rows.length > 50, `ردیف مجوز پیدا نشد (${rows.length})`);

  const seen = new Set<string>();
  const dupes: string[] = [];
  for (const r of rows) {
    if (seen.has(r)) dupes.push(r);
    seen.add(r);
  }
  assert.deepEqual(dupes, [], `ردیف مجوز تکراری: ${dupes.join("، ")}`);
});

/**
 * `pnpm lint` واقعاً چیزی را Lint می‌کند.
 *
 * ── چرا این ادعا لازم است ──────────────────────────────────────────
 *
 * ماه‌ها اسکریپت ریشه `pnpm -r --if-present lint` بود. `--if-present`
 * روی پکیجی که اسکریپت `lint` ندارد **بی‌صدا رد می‌شود و صفر
 * برمی‌گرداند** — پس `pnpm check` و CI هر دو سبز می‌شدند بی‌آنکه یک
 * خط Lint شده باشد.
 *
 * این دقیقاً همان الگویی است که در این مخزن چند بار گرفته شده: دفاعی
 * که خاموش است ولی سبز گزارش می‌دهد. برگشتنش هم آسان است — کافی است
 * کسی اسکریپت را «ساده» کند.
 *
 * پس ادعا روی **خودِ پیکربندی** است، نه روی رفتار: فایل پیکربندی
 * وجود دارد، اسکریپت ریشه واقعاً ESLint را صدا می‌زند، و CI اجرایش
 * می‌کند.
 */
test("Lint یک no-op نیست", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };

  const lint = pkg.scripts["lint"] ?? "";
  assert.ok(lint.includes("eslint"), `اسکریپت lint باید ESLint را صدا بزند، نه «${lint}»`);
  assert.ok(
    !lint.includes("--if-present"),
    "`--if-present` روی پکیج بدون اسکریپت، بی‌صدا صفر برمی‌گرداند",
  );

  // پیکربندی باید باشد، وگرنه ESLint هیچ فایلی را نمی‌سنجد.
  assert.ok(
    existsSync(join(ROOT, "eslint.config.js")),
    "eslint.config.js نیست — ESLint بدون آن چیزی را Lint نمی‌کند",
  );

  // و CI باید اجرایش کند، وگرنه فقط روی دستگاه توسعه‌دهنده معنا دارد.
  const ci = readFileSync(join(ROOT, ".github/workflows/db-tests.yml"), "utf8");
  assert.ok(ci.includes("pnpm lint"), "CI باید `pnpm lint` را اجرا کند");
});

/**
 * قاعده‌های زیرمجموعه strip-only در پیکربندی هستند.
 *
 * `enum`، `namespace` و parameter property هر سه از `tsc` رد می‌شوند
 * ولی Node با `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` می‌ایستد — یعنی
 * خطایی که فقط در **زمان اجرا** دیده می‌شود، و روی سرور تولید.
 *
 * اگر روزی کسی این قاعده‌ها را از پیکربندی بردارد، این ادعا قرمز
 * می‌شود.
 */
test("قاعده‌های strip-only در پیکربندی Lint هستند", () => {
  const cfg = readFileSync(join(ROOT, "eslint.config.js"), "utf8");
  for (const selector of ["TSEnumDeclaration", "TSModuleDeclaration", "TSParameterProperty"]) {
    assert.ok(cfg.includes(selector), `قاعده ${selector} از پیکربندی افتاده است`);
  }
});

/**
 * فهرست استثناهای CSRF و مسیرهای عمومی قفل است.
 *
 * ── چرا ادعا روی خودِ فهرست است ────────────────────────────────────
 *
 * رفتار CSRF جای دیگری سنجیده می‌شود: مسیری بدون توکن ۴۰۳ می‌گیرد.
 * ولی آن تست چیزی درباره **اندازه فهرست استثنا** نمی‌گوید — و خطر
 * واقعی همان‌جاست: کسی که فردا یک مسیر تازه را «چون کار نمی‌کرد» به
 * `CSRF_EXEMPT_PATHS` اضافه کند، هیچ تستی را قرمز نمی‌کند و دفاع
 * بی‌صدا یک سوراخ پیدا می‌کند.
 *
 * پس فهرست اینجا **عیناً** نوشته شده. افزودن یک مسیر تازه باید این
 * تست را قرمز کند تا تصمیم دیده شود، نه اینکه در یک Diff بزرگ گم
 * شود. اگر افزودن درست بود، هر دو جا با هم عوض می‌شوند — و آن یک
 * تصمیم آگاهانه است، نه یک لغزش.
 */
test("استثناهای CSRF و مسیرهای عمومی، همان‌اند که باید", () => {
  const src = readFileSync(join(ROOT, "apps/api/src/http/app.ts"), "utf8");

  const listOf = (name: string): string[] => {
    const m = new RegExp(`const ${name} = new Set\\(\\[(.*?)\\]\\)`, "s").exec(src);
    assert.ok(m, `${name} پیدا نشد`);
    return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!).sort();
  };

  // CSRF فقط جایی برداشته می‌شود که **هنوز نشستی نیست** — پس توکن
  // Double-Submit هم وجود ندارد. دفاع آنجا خودِ بلیت HttpOnly است.
  assert.deepEqual(listOf("CSRF_EXEMPT_PATHS"), [
    "/auth/2fa/recovery",
    // مرحله دوم SMS فقط با بلیت HttpOnly حاصل از رمز درست؛ ثبت شماره استثنا نیست.
    "/auth/2fa/sms",
    "/auth/2fa/sms/request",
    "/auth/2fa/totp",
    "/auth/2fa/webauthn/begin",
    "/auth/2fa/webauthn/verify",
    "/auth/login",
    "/customer-receipts/logout",
    "/customer-receipts/start",
    "/customer-receipts/verify",
  ]);

  // ⚠️ `/auth/2fa/webauthn` (بدون پسوند) عمداً **نیست**: آن مسیر
  //    فهرست کلیدهای کاربر را می‌دهد و باید پشت نشست بماند. اگر
  //    روزی کسی نامش را ساده کند، همین‌جا قرمز می‌شود.
  assert.deepEqual(listOf("PUBLIC_PATHS"), [
    "/auth/2fa/recovery",
    "/auth/2fa/sms",
    "/auth/2fa/sms/request",
    "/auth/2fa/totp",
    "/auth/2fa/webauthn/begin",
    "/auth/2fa/webauthn/verify",
    "/auth/login",
    "/auth/logout",
    "/auth/reauth",
    "/auth/unlock",
    "/health",
  ]);
});

/**
 * عددی که در README نوشته شده، با واقعیت مخزن یکی است.
 *
 * ── چرا این تست وجود دارد ────────────────────────────────────────────
 *
 * README گفته بود «۲۴ فایل تست مالی» و «۶۱ حساب» در حالی که ۲۷ و ۵۸
 * بودند، و «lint هنوز واقعی نیست» ماه‌ها پس از واقعی‌شدنش آنجا مانده
 * بود. هیچ‌کدام خطا نمی‌دادند — فقط خواننده را به نتیجه غلط
 * می‌رساندند. همان چیزی که CLAUDE.md می‌گوید: سندی که عقب بماند
 * **غلط** می‌شود، نه فقط قدیمی.
 *
 * ── چرا فقط این دو عدد ───────────────────────────────────────────────
 *
 * عمداً شمار تست‌ها (۹۳۵ / ۷۰۶ / ۶۰) قفل **نشده**. آن سه با هر تست
 * تازه‌ای عوض می‌شوند و قفل‌کردنشان یعنی هر PR ناچار README را هم دست
 * بزند — سر و صدایی که خودش باعث می‌شود کسی عدد را بی‌فکر به‌روز کند.
 *
 * این دو فرق دارند: **ساختاری‌اند و به‌ندرت عوض می‌شوند.** فایل تست
 * مالی تازه یا حساب تازه در کدینگ، هر دو تصمیم‌اند نه جزئیات — و
 * دقیقاً همان دو تایی بودند که بی‌صدا عقب ماندند.
 */
test("عددهای ساختاری README با واقعیت مخزن می‌خوانند", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");

  // رقم فارسی به لاتین، تا مقایسه با شمارش واقعی ممکن باشد.
  const toLatin = (s: string): string =>
    s.replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)));

  const sqlTests = readdirSync(join(ROOT, "db/test")).filter((f) =>
    f.endsWith(".sql"),
  ).length;
  const claimedTests = /([۰-۹]+) فایل تست مالی/.exec(readme);
  assert.ok(claimedTests !== null, "README دیگر شمار فایل‌های تست مالی را نمی‌گوید");
  assert.equal(
    Number(toLatin(claimedTests[1] ?? "")),
    sqlTests,
    `README می‌گوید ${claimedTests[1]} فایل تست مالی، ولی db/test/ الان ${sqlTests} تا دارد`,
  );

  // حساب‌ها از خودِ Seed شمرده می‌شوند، نه از یک دیتابیس زنده: این
  // تست باید بدون DATABASE_URL هم معنا داشته باشد.
  const seed = readFileSync(join(ROOT, "db/seed/010_accounts.sql"), "utf8");
  const accounts = (seed.match(/^\s*\('[0-9]+'/gm) ?? []).length;
  const claimedAccounts = /\| کدینگ حساب \| ([۰-۹]+) حساب/.exec(readme);
  assert.ok(claimedAccounts !== null, "README دیگر شمار حساب‌ها را نمی‌گوید");
  assert.equal(
    Number(toLatin(claimedAccounts[1] ?? "")),
    accounts,
    `README می‌گوید ${claimedAccounts[1]} حساب، ولی Seed الان ${accounts} تا دارد`,
  );
});

/**
 * هر مهاجرت تازه دقیقاً یک `BEGIN;` و یک `COMMIT;` دارد.
 *
 * `ops/db.sh migrate` هر فایل را با یک psql اجرا می‌کند و ثبتش در
 * `public.schema_migration` را با psql **جدایی** می‌زند. فایلی که خودش
 * تراکنش نداشته باشد، اگر وسطش بشکند اثر نیمه‌کاره می‌گذارد و ثبت نمی‌شود؛
 * اجرای بعدی روی اشیای نیمه‌ساخته می‌شکند. ممیزی ۲۰۲۶/۱۱/۱۲ (LM-10) چهارده
 * مهاجرت تاریخی این‌شکلی پیدا کرد.
 *
 * ⚠️ مهاجرت اجراشده ویرایش نمی‌شود (هشش در دفتر نشسته)، پس آن چهارده تا در
 *    فهرست بستهٔ پایین می‌مانند. این ادعا جلوی **پانزدهمی** را می‌گیرد و
 *    فهرست فقط کوچک‌تر می‌شود، هرگز بزرگ‌تر.
 */
test("هر مهاجرت تازه دقیقاً یک تراکنش صریح دارد", () => {
  const legacy = new Set([
    "041_manager_panel.sql", "042_customer_profile.sql", "043_season_outlet.sql",
    "044_gift_recipient.sql", "045_size_fit.sql", "046_device_drivers.sql",
    "047_driver_registry_write.sql", "051_audit_verify.sql", "052_party_exists.sql",
    "057_web_push.sql", "060_definer_acl.sql", "061_tafsili_branch_scope.sql",
    "073_instore_purchase_push.sql", "104_low_stock.sql",
  ]);
  // سه مهاجرت اولیه چند تراکنش پشت‌سرهم دارند؛ هر کدام بسته است.
  const multi = new Set(["005_cheques.sql", "006_sessions.sql", "007_device_trust.sql"]);
  const dir = join(ROOT, "db/migrations");
  const offenders: string[] = [];
  let checked = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const text = readFileSync(join(dir, file), "utf8");
    const begins = (text.match(/^\s*BEGIN\s*;/gim) ?? []).length;
    const commits = (text.match(/^\s*COMMIT\s*;/gim) ?? []).length;
    if (legacy.has(file)) {
      // فهرست تاریخی باید راست بماند: مهاجرتی که تراکنش گرفته از آن بیرون می‌رود.
      assert.equal(begins + commits, 0, `${file} در فهرست تاریخی است ولی دیگر بی‌تراکنش نیست`);
      continue;
    }
    if (multi.has(file)) {
      assert.ok(begins === commits && begins > 1, `${file}: تراکنش‌های باز و بسته نمی‌خوانند`);
      continue;
    }
    checked += 1;
    if (begins !== 1 || commits !== 1) offenders.push(`${file} (BEGIN=${begins}، COMMIT=${commits})`);
  }
  assert.ok(checked > 90, `فقط ${checked} مهاجرت سنجیده شد؛ این تست دیگر چیزی را نمی‌سنجد`);
  assert.deepEqual(offenders, [], "مهاجرت تازه باید داخل یک BEGIN; … COMMIT; باشد");
});

/**
 * `runOnce` تراکنش Inbox را به `run` می‌دهد — و `run` باید از آن استفاده کند.
 *
 * یافتهٔ ممیزی LM-04: سه مسیر خزانه و چک `run: async () =>` داشتند و سرویس
 * تراکنش جدای خودش را باز و Commit می‌کرد. همه‌چیز کار می‌کرد و هر آزمونی
 * سبز بود؛ فقط خرابی میان دو Commit، پرداخت تکراری می‌ساخت.
 *
 * رفتارش در `treasury.integration.test.ts` با تزریق خرابی سنجیده می‌شود.
 * این ادعا **کلاس** را می‌بندد: مسیر تازه‌ای که پارامتر تراکنش را نگیرد،
 * نمی‌تواند اثرش را روی همان تراکنش بگذارد.
 */
test("هیچ run ِ runOnce در لایهٔ HTTP تراکنش Inbox را نادیده نمی‌گیرد", () => {
  const dir = join(ROOT, "apps/api/src/http");
  const offenders: string[] = [];
  let seen = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const lines = readFileSync(join(dir, file), "utf8").split("\n");
    lines.forEach((line, index) => {
      if (!/\brun:\s*(async\s*)?\(/.test(line)) return;
      seen += 1;
      if (/\brun:\s*(async\s*)?\(\s*\)/.test(line)) offenders.push(`${file}:${index + 1}`);
    });
  }
  // ضد‌پوچی: اگر الگو دیگر چیزی پیدا نکند، ادعای پایین بی‌معنا سبز می‌شود.
  assert.ok(seen >= 20, `الگوی run: فقط ${seen} مورد پیدا کرد؛ این تست دیگر چیزی را نمی‌سنجد`);
  assert.deepEqual(offenders, [], "run باید پارامتر تراکنش را بگیرد و اثر را روی همان بگذارد");
});

/**
 * ابزارِ موقت نباید در مخزن جا بماند — و این یک بار CI را شکست.
 *
 * ── چه شد ───────────────────────────────────────────────────────────
 *
 * وسط یک ممیزی، دو اسکریپت سنجش عملکرد به `apps/api/` کپی شدند (فقط
 * برای اینکه `import` شان `kysely` را پیدا کند) و ناخواسته Commit شدند.
 * CI روی همان کامیت مرحلهٔ **Lint** را شکست:
 *
 *     apps/api/bench-pos.mjs   'process' is not defined   no-undef
 *                              'console' is not defined   no-undef
 *     ⇒ مراحل «بررسی تایپ»، «تست‌ها»، «Build» و «pnpm audit» همه skip
 *
 * یعنی یک فایل دورریختنی، **کل** سنجش‌های بعدی را از اجرا انداخت.
 *
 * ── چرا `.mjs` ──────────────────────────────────────────────────────
 *
 * این مخزن هیچ `.mjs` مجازی ندارد و لازم هم ندارد: TypeScript بی مرحلهٔ
 * Build اجرا می‌شود (`--experimental-strip-types`) و هر کد واقعی `.ts`
 * است. پس وجود یک `.mjs` **همیشه** یعنی یک ابزار موقت جا مانده.
 *
 * ⚠️ اگر روزی `.mjs` واقعاً لازم شد، این ادعا باید **عمداً** عوض شود —
 *    و همان دیده‌شدن، تمام نکتهٔ این تست است.
 */
test("هیچ ابزار موقتی در مخزن جا نمانده", () => {
  const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

  const stray = tracked.filter((f) => f.endsWith(".mjs"));
  assert.deepEqual(
    stray,
    [],
    `فایل .mjs در مخزن — ابزار موقت جا مانده؟\n${stray.join("\n")}\n` +
      "کد واقعی این مخزن .ts است و بی مرحلهٔ Build اجرا می‌شود.",
  );

  // و ریشهٔ هر پکیج فقط چیزهای شناخته‌شده دارد. یک اسکریپت رهاشده
  // اینجا می‌نشیند، نه داخل `src/` یا `test/`.
  const allowedAtPackageRoot = new Set([
    "package.json",
    "tsconfig.json",
    "Dockerfile",
    "index.html",
    "vite.config.ts",
    ".dockerignore",
  ]);
  const junk = tracked.filter((f) => {
    const m = /^apps\/(api|web)\/([^/]+)$/.exec(f);
    // پیکربندی آزمون مرورگر، فایل دائمی و مشخص پکیج وب است.
    if (f === "apps/web/playwright.config.ts") return false;
    return m !== null && !allowedAtPackageRoot.has(m[2] as string);
  });
  assert.deepEqual(junk, [], `فایل ناشناخته در ریشهٔ پکیج:\n${junk.join("\n")}`);
});

/**
 * سرجمع معیارهای پذیرش از **خودِ جدول** شمرده می‌شود، نه با دست.
 *
 * ⚠️ این بار سوم است. سرجمع دستیِ ۷۴ بند یک بار غلط بود، جدول شدت
 *    یافته‌ها یک بار، و سرجمع معیارهای پذیرش یک بار — و هر سه
 *    **خودسازگار** به نظر می‌رسیدند، که دقیقاً دلیل دیده‌نشدنشان بود.
 *
 * ⚠️ و ادعا فقط «جمع = ۱۴» نیست. «پیاده‌سازی‌شده ولی راستی‌آزمایی‌نشده»
 *    یک وضعیت **جدا** از «کامل و آزموده‌شده» است و بخش ۴ پرامپت صریح
 *    گفته این دو یکی نوشته نشوند. پس سطر خلاصه باید **هر دو عدد** را
 *    بگوید، وگرنه یک معیارِ مسدود به ووکامرس واقعی، «برقرار» شمرده
 *    می‌شود.
 */
test("سرجمع معیارهای پذیرش با خودِ جدول می‌خواند", () => {
  const md = readFileSync(join(ROOT, "docs/audit/ACCEPTANCE.md"), "utf8");

  const rows = [...md.matchAll(/^\|\s*([۰-۹]+)\s*\|([^|]*)\|([^|]*)\|\s*$/gm)];
  assert.equal(rows.length, 14, `جدول معیارها ${rows.length} ردیف دارد، نه ۱۴`);

  let verified = 0;
  let unverified = 0;
  for (const r of rows) {
    const status = (r[3] as string).trim();
    if (status.startsWith("کامل و آزموده")) verified += 1;
    else if (status.startsWith("پیاده‌سازی‌شده")) unverified += 1;
    else assert.fail(`وضعیت ناشناخته در ردیف ${r[1]}: «${status}»`);
  }
  assert.equal(verified + unverified, 14, "جمع وضعیت‌ها ۱۴ نشد");

  // سطر خلاصه باید همین دو عدد را بگوید.
  const fa = (n: number) => String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)] as string);
  const summary = /⇒ \*\*([۰-۹]+) از ۱۴ برقرار/.exec(md);
  assert.ok(summary !== null, "ACCEPTANCE.md دیگر سطر خلاصه ندارد");
  assert.equal(
    summary[1],
    fa(verified),
    `خلاصه می‌گوید ${summary[1]} برقرار، ولی جدول ${fa(verified)} «کامل و آزموده‌شده» دارد`,
  );

  if (unverified > 0) {
    assert.ok(
      md.includes(`${fa(unverified)} راستی‌آزمایی‌نشده`),
      `${fa(unverified)} معیار راستی‌آزمایی‌نشده هست و خلاصه نامش را نمی‌برد`,
    );
  }

  // و REPORT.md همان عدد را بگوید — دو سند، یک حقیقت.
  const rep = readFileSync(join(ROOT, "docs/audit/REPORT.md"), "utf8");
  assert.ok(
    rep.includes(`${fa(verified)} از ۱۴`),
    `REPORT.md عدد ${fa(verified)} از ۱۴ را ندارد`,
  );
});

/**
 * هر پروندهٔ `integrations/woocommerce/test/*.php` باید مستقل اجرا شود.
 *
 * `stock-run-case.php` یک کمکی است که `payload-test.php` آن را
 * `require` می‌کند. تا وقتی نامش `stock-run-test.php` بود و در همان
 * پوشه می‌نشست، هر `for f in test/*.php` یک **PHP Fatal** (کد ۲۵۵)
 * می‌داد و آدم فکر می‌کرد چیزی شکسته است. CI اثری نمی‌دید چون فهرست
 * خودش را دارد — یعنی نگهبانی که فقط برای آدم‌ها خراب بود.
 *
 * ⚠️ ادعا **رفتاری** است نه ساختاری: هر پرونده واقعاً اجرا می‌شود.
 *    نسخهٔ اول این تست می‌خواست از روی محتوا حدس بزند کدام «کمکی» است
 *    و `payload-test.php` را قرمز کرد — چون آن **قانوناً** خودش
 *    `set_settings` را تعریف می‌کند. حدس، جای اجرا را نمی‌گیرد.
 *
 * کد خروج ۲ فقط برای آزمون وابسته به وردپرس مجاز است: `stock-integration.php` بی وردپرس واقعی
 *    عمداً رد می‌شود و «پاس» وانمود نمی‌کند. آنچه مجاز **نیست** یک
 *    Fatal است.
 */
test("هر تست PHP افزونه مستقل اجرا می‌شود", () => {
  const dir = join(ROOT, "integrations/woocommerce/test");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".php"))
    .sort();
  assert.ok(files.length >= 3, `انتظار دست‌کم ۳ پرونده، ${files.length} پیدا شد`);

  for (const f of files) {
    let code = 0;
    let out: string;
    try {
      out = execFileSync("php", [join(dir, f)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      if (e.status == null) throw err;
      code = e.status;
      out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
    assert.ok(
      !/Fatal error/i.test(out),
      `${f} با PHP Fatal می‌شکند — اگر کمکی است جایش test/helpers/ است:\n${out.slice(0, 300)}`,
    );
    assert.ok(code === 0 || (f === "stock-integration.php" && code === 2 && out.includes("A disposable WordPress directory is required.")),
      `${f}: PHP exit ${code}: ${out.slice(0, 300)}`);
  }
});

test("ایمیج‌های پایهٔ CI ابتدا از ECR Public می‌آیند و fallback و پیش‌فرض تولید Docker Hub رسمی می‌ماند", () => {
  // pull ناشناس Docker Hub روی رانرهای GitHub با 429 می‌شکست و deploy-build و
  // db-tests پیش از اجرای هر آزمونی می‌مردند. آینه همان Docker Official Images است.
  const MIRROR = "public.ecr.aws/docker/library";
  const dockerfiles = ["apps/api/Dockerfile", "apps/web/Dockerfile", "ops/deploy/Dockerfile.scheduler"];
  for (const f of dockerfiles) {
    const src = readFileSync(join(ROOT, f), "utf8");
    // پیش‌فرض تولید و Compose (که build arg نمی‌دهد) همان docker.io/library است.
    assert.match(src, /^ARG BASE_REGISTRY=docker\.io\/library$/m, `${f}: پیش‌فرض رجیستری`);
    const froms = src.match(/^FROM .+$/gm) ?? [];
    assert.ok(froms.length > 0, `${f}: FROM ندارد`);
    const stages = new Set<string>();
    for (const from of froms) {
      if (stages.has(from.split(" ")[1]!)) continue;
      // مرحلهٔ ساخته‌شده در همین فایل (FROM deps) استثناست؛ هر ایمیج بیرونی از آرگومان.
      assert.match(from, /^FROM \$\{BASE_REGISTRY\}\/[a-z0-9]+:[\w.-]+@sha256:[0-9a-f]{64}( AS [\w-]+)?$/, `${f}: «${from}» از BASE_REGISTRY نمی‌خواند`);
      const stage = / AS ([\w-]+)$/.exec(from)?.[1];
      if (stage) stages.add(stage);
    }
  }
  const ci = readFileSync(join(ROOT, ".github/workflows/db-tests.yml"), "utf8");
  const wrapper = readFileSync(join(ROOT, ".github/scripts/build-image.sh"), "utf8");
  const checkBuilds = (workflow: string, script: string): void => {
    const calls = [...workflow.matchAll(/^\s*run: (\.github\/scripts\/build-image\.sh .+)\r?$/gm)]
      .map((m) => m[1]!.trim());
    assert.deepEqual(calls, [
      ".github/scripts/build-image.sh apps/api/Dockerfile labelmod-api:ci",
      ".github/scripts/build-image.sh apps/web/Dockerfile labelmod-web:ci",
      ".github/scripts/build-image.sh ops/deploy/Dockerfile.scheduler labelmod-scheduler:ci",
      ".github/scripts/build-image.sh apps/api/Dockerfile labelmod-panel-backup:ci panel-backup",
    ], "هر Dockerfile با tag درست دقیقاً یک بار از wrapper ساخته شود");
    assert.doesNotMatch(workflow, /^\s*(?:run:\s*)?docker build\b/m, "build مستقیم نباید wrapper را دور بزند");
    const builds = script.match(/docker build .*/g)?.map((s) => s.trim()) ?? [];
    assert.deepEqual(builds, [
      `docker build "\${target[@]}" --progress=plain --build-arg BASE_REGISTRY=${MIRROR} -f "$1" -t "$2" . 2>&1 | tee "$log"; then`,
      'docker build "${target[@]}" --progress=plain --build-arg BASE_REGISTRY=docker.io/library -f "$1" -t "$2" .',
    ], "تلاش اول ECR و تنها تلاش جایگزین Docker Hub رسمی با همان ورودی‌ها باشد");
    assert.ok(script.includes("if grep -Eq 'ERROR:.*(failed to resolve source metadata|failed to copy: httpReadSeeker).*https://public\\.ecr\\.aws/.*(429 Too Many Requests|toomanyrequests)' \"$log\"; then"), "fallback فقط با خطای دانلود 429 از ECR فعال شود");
    assert.doesNotMatch(script, /^\s*(?:for|while|until)\b/m, "fallback نباید حلقهٔ retry داشته باشد");
    assert.match(workflow, /^\s*run: \.github\/scripts\/test-build-image\.sh\s*$/m, "کنترل رفتاری محدودیت fallback در CI اجرا شود");
  };
  checkBuilds(ci, wrapper);
  // کنترل منفی: حذف یک ساخت یا جایگزینی رجیستری اولیه باید همین نگهبان را بشکند.
  assert.throws(() => checkBuilds(ci.replace("run: .github/scripts/build-image.sh apps/web/Dockerfile labelmod-web:ci", "run: echo missing-build"), wrapper), assert.AssertionError);
  assert.throws(() => checkBuilds(ci, wrapper.replace(`BASE_REGISTRY=${MIRROR}`, "BASE_REGISTRY=docker.io/library")), assert.AssertionError);
  // ایمیج سرویس و هر ایمیج بیرونی که CI مستقیم اجرا می‌کند، با نشانی کامل آینه.
  const code = ci.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  for (const img of ["postgres:19-alpine", "caddy:2-alpine", "node:22-alpine"]) {
    for (const m of code.matchAll(new RegExp(`(\\S*)${img.replace(/[.]/g, "\\.")}`, "g")))
      assert.equal(m[1], `${MIRROR}/`, `ارجاع بی آینه به ${img}: «${m[0]}»`);
  }
  // پستگرس db-tests سرویس نیست (کشیدن سرویس پیش از checkout بی fallback می‌مرد)؛ همان قاعدهٔ
  // ساخت ایمیج: اول ECR، و Docker Hub رسمی فقط یک بار و فقط پس از محدودیت دانلود.
  const pg = readFileSync(join(ROOT, ".github/scripts/start-postgres.sh"), "utf8");
  const checkPostgres = (workflow: string, script: string): void => {
    assert.doesNotMatch(workflow.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n"), /^\s*services:/m,
      "ایمیج سرویس پیش از هر step کشیده می‌شود و fallback ندارد");
    const steps = [...workflow.matchAll(/^\s*run: (\.github\/scripts\/(?:test-)?start-postgres\.sh)\s*$/gm)].map((m) => m[1]);
    assert.deepEqual(steps, [".github/scripts/test-start-postgres.sh", ".github/scripts/start-postgres.sh"],
      "کنترل رفتاری و راه‌اندازی پستگرس هر کدام یک بار، کنترل اول");
    assert.ok(workflow.indexOf("run: .github/scripts/start-postgres.sh") < workflow.indexOf("run: ./ops/db.sh migrate"),
      "پستگرس پیش از مهاجرت بالا بیاید");
    const refs = [...script.matchAll(/^(ECR|HUB)_REF=(\S+)$/gm)].map((m) => `${m[1]}=${m[2]}`);
    assert.deepEqual(refs, [`ECR=${MIRROR}/postgres:19-alpine`, "HUB=docker.io/library/postgres:19-alpine"], "همان ایمیج رسمی از دو رجیستری");
    const pulls = script.match(/docker pull .*/g)?.map((s) => s.trim()) ?? [];
    assert.deepEqual(pulls, ['docker pull "$ECR_REF" 2>&1 | tee "$log"; then', 'docker pull "$HUB_REF" || exit "$?"'],
      "تلاش اول ECR و تنها تلاش جایگزین Docker Hub");
    assert.ok(script.includes(`if ! grep -Eq '429 Too Many Requests|toomanyrequests|Data limit exceeded' "$log"; then exit "\${statuses[0]}"; fi`),
      "خطای غیرمحدودیت کد خودش را نگه دارد");
    assert.ok(script.indexOf('docker pull "$HUB_REF"') < script.indexOf("for _ in"), "حلقهٔ انتظار سلامت، حلقهٔ retry کشیدن نیست");
  };
  checkPostgres(ci, pg);
  // کنترل منفی: برگرداندن سرویس، Hub در تلاش اول یا fallback بی شرط باید همین نگهبان را بشکند.
  assert.throws(() => checkPostgres(ci.replace("    env:\n      DATABASE_URL:", "    services:\n      postgres: {}\n    env:\n      DATABASE_URL:"), pg), assert.AssertionError);
  assert.throws(() => checkPostgres(ci, pg.replace(`ECR_REF=${MIRROR}/`, "ECR_REF=docker.io/library/")), assert.AssertionError);
  assert.throws(() => checkPostgres(ci, pg.replace("if ! grep -Eq", "if false && ! grep -Eq")), assert.AssertionError);
  assert.match(ci, /^\s*run: \.github\/scripts\/test-start-postgres\.sh\s*$/m, "کنترل رفتاری fallback پستگرس در CI اجرا شود");
});
