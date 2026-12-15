import { AmountInput } from "../components/ui/AmountInput.tsx";
import { useUrlState } from "../lib/use-url-state.ts";
/**
 * سقف مجوزها — سقف تخفیف، سقف بازپرداخت، و «چه نقشی چه کاری می‌کند».
 *
 * قاعده پروژه از اول این بود که **هیچ شرط دسترسی در کد نباشد** — و
 * نبود. ولی تغییرشان فقط از psql ممکن بود، که برای مالک یعنی «باید
 * کد بزنی». این صفحه همان جدول را قابل ویرایش می‌کند.
 *
 * ── فهرست عملیات از داده می‌آید، نه از کد ───────────────────────────
 *
 * ستون‌های این جدول از `identity.permission_matrix` می‌آیند که خودش
 * عملیات‌ها را از قواعد موجود درمی‌آورد. اگر فردا عملیات تازه‌ای اضافه
 * شود، این صفحه بدون یک خط تغییر نشانش می‌دهد — همان قاعده‌ای که صفحه
 * تنظیمات دارد.
 *
 * ── `null` با صفر یکی نیست ──────────────────────────────────────────
 *
 * سقف تهی یعنی **بی‌سقف**. سقف صفر یعنی **هیچ مبلغی مجاز نیست**. اگر
 * صفحه این دو را یکی می‌کرد، خالی‌گذاشتن یک میدان می‌توانست بی‌صدا
 * دسترسی را باز کند یا ببندد.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { SearchField } from "../components/SearchField.tsx";
import { ResultState } from "../components/ResultState.tsx";
import { Button, Field, Switch } from "../components/ui/Controls.tsx";
import { HelpHint } from "../components/ui/HelpHint.tsx";
import { permissionHelp } from "../lib/permission-help.ts";
import { Money } from "../components/ui/Money.tsx";
import { PageHeader, SectionHeader } from "../components/ui/PageHeader.tsx";
import { StatusBadge } from "../components/ui/Status.tsx";
import { Solid } from "../components/Glass.tsx";
import { ApiError } from "../lib/api.ts";
import { admin, type PermissionRule } from "../lib/admin.ts";
import { formatCount } from "../lib/format.ts";
import { rialFromTomanInput, toman } from "../lib/money.ts";
import { normalizeDigits } from "../lib/settings-value.ts";

function message(e: unknown): string {
  return e instanceof ApiError ? e.message : "ارتباط با سرور برقرار نشد";
}

function key(r: { roleCode: string; operation: string }) {
  return `${r.roleCode}\u0000${r.operation}`;
}

export function Permissions() {
  const [rules, setRules] = useState<PermissionRule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [filter, setFilter] = useUrlState("permissions.filter", "", true);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let alive = true;
    setError(null);
    admin
      .permissionRules()
      .then((r) => alive && setRules(r.rules))
      .catch((e: unknown) => alive && setError(message(e)));
    return () => {
      alive = false;
    };
  }, [revision]);

  /** گروه‌بندی بر اساس عملیات — چون سؤال همیشه «چه کسی می‌تواند X» است. */
  const byOperation = useMemo(() => {
    const out = new Map<string, PermissionRule[]>();
    const query = filter.trim().toLowerCase();
    for (const r of rules ?? []) {
      const searchable = [r.operation, r.roleName, permissionHelp(r.operation)?.title ?? ""];
      if (query && !searchable.some(value => value.toLowerCase().includes(query))) continue;
      const list = out.get(r.operation);
      if (list) list.push(r);
      else out.set(r.operation, [r]);
    }
    return out;
  }, [rules, filter]);

  async function save(
    r: PermissionRule,
    input: {
      allowed: boolean;
      maxAmount: string | null;
      maxPercent: number | null;
      reason: string;
    },
  ) {
    if (busyRef.current) return; // قفل همگام: دو کلیک پیش از رندر بعدی، دو ذخیره نمی‌سازد
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const saved = await admin.savePermissionRule(r.roleCode, r.operation, {
        allowed: input.allowed,
        maxAmount: input.maxAmount,
        maxPercent: input.maxPercent,
        needsApprovalFrom: r.needsApprovalFrom,
        ...(input.reason.trim() === "" ? {} : { reason: input.reason.trim() }),
      });
      setRules((list) =>
        (list ?? []).map((x) => (key(x) === key(r) ? { ...x, ...saved, hasRule: true } : x)),
      );
      setEditing(null);
      setNote(`مجوز «${permissionHelp(r.operation)?.title ?? r.operation}» برای ${r.roleName} ذخیره شد.`);
    } catch (e: unknown) {
      setError(message(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  // سرعنوان در هر سه حالت یکی است تا بارگذاری و خطا هم بگویند کجا هستیم.
  const header = <PageHeader title="مجوزها و سقف‌ها"
    context={<>سقف تهی یعنی <strong>بی‌سقف</strong>؛ سقف صفر یعنی <strong>هیچ مبلغی مجاز نیست</strong>. این دو یکی نیستند.</>} />;

  if (error && !rules) {
    return (
      <div className="settings-page">
        {header}
        <Solid as="section" className="pad">
          <ResultState kind="error" title={error} actionLabel="تلاش دوباره" onAction={() => setRevision(v => v + 1)} />
        </Solid>
      </div>
    );
  }

  if (!rules) {
    return <div className="settings-page" aria-busy="true">{header}<Solid as="section" className="pad"><ResultState kind="loading" title="در حال بارگذاری مجوزها…" /></Solid></div>;
  }

  return (
    <div className="settings-page">
      {header}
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

      <Solid as="section" className="pad" aria-label="فهرست مجوزها">
        <SearchField label="جست‌وجوی عملیات یا نقش" value={filter} onChange={setFilter} />
        {byOperation.size === 0 ? <ResultState title={filter ? "برای این جست‌وجو مجوزی پیدا نشد." : "مجوزی برای نمایش وجود ندارد."} actionLabel={filter ? "پاک‌کردن جست‌وجو" : undefined} onAction={() => setFilter("")} /> : null}

        {[...byOperation.entries()].map(([operation, list]) => {
          const help = permissionHelp(operation);
          return <section key={operation} className="perm-group" aria-labelledby={`perm-${operation}`}>
            <SectionHeader id={`perm-${operation}`} title={help?.title ?? "مجوز اختصاصی"} level={3}
              titleAccessory={<HelpHint label={help?.title ?? operation}>
                {help ? <>مثلاً {help.example}</> : "این مجوز در تنظیمات این نصب تعریف شده و هنوز راهنمای اختصاصی ندارد. پیش از تغییر، کاربرد کد آن را از مدیر سامانه بپرسید."}
              </HelpHint>}
              description={<><bdi dir="ltr">{operation}</bdi> · {formatCount(list.length)} نقش</>} />
            <ul className="perm-list">
              {list.map((r) =>
                editing === key(r) ? (
                  <li key={key(r)}>
                    <RuleForm
                      rule={r}
                      busy={busy}
                      onCancel={() => setEditing(null)}
                      onSave={(input) => void save(r, input)}
                    />
                  </li>
                ) : (
                  <li key={key(r)} className="perm-row">
                    <span className="perm-role">{r.roleName}</span>
                    {r.allowed ? <StatusBadge state="completed" label="مجاز" /> : <StatusBadge state="cancelled" label="ممنوع" />}
                    {/* سقف تهی «بی‌سقف» است، نه «نامعلوم»؛ پس Money فقط برای مقدار واقعی. */}
                    <span className="muted small perm-caps">
                      {operation !== "sale.refund_draft" && <>{r.maxPercent === null ? "بی‌سقف درصدی" : `تا ${formatCount(r.maxPercent)}٪`} · </>}
                      {r.maxAmount === null ? "بی‌سقف مبلغی" : <>تا <Money rial={r.maxAmount} /></>}
                    </span>
                    <Button variant="quiet" onClick={() => setEditing(key(r))} disabled={busy}
                      aria-label={`ویرایش مجوز «${operation}» برای ${r.roleName}`}>
                      ویرایش
                    </Button>
                  </li>
                ),
              )}
            </ul>
          </section>;
        })}
      </Solid>
    </div>
  );
}

function RuleForm(props: {
  rule: PermissionRule;
  busy: boolean;
  onCancel: () => void;
  onSave: (input: {
    allowed: boolean;
    maxAmount: string | null;
    maxPercent: number | null;
    reason: string;
  }) => void;
}) {
  const { rule: r, busy } = props;
  const [allowed, setAllowed] = useState(r.allowed);
  const [percent, setPercent] = useState(r.maxPercent === null ? "" : String(r.maxPercent));
  // مبلغ به **تومان** نشان داده و گرفته می‌شود، مثل بقیه صفحه‌ها؛
  // تبدیل به ریال فقط در مرز API.
  const [amount, setAmount] = useState(r.maxAmount === null ? "" : toman(BigInt(r.maxAmount)));
  const [reason, setReason] = useState("");
  const [bad, setBad] = useState<string | null>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setBad(null);

    const p = percent.trim();
    let maxPercent: number | null = null;
    if (p !== "") {
      const n = Number(normalizeDigits(p));
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        setBad("سقف درصدی باید بین ۰ و ۱۰۰ باشد.");
        return;
      }
      maxPercent = n;
    }

    const a = amount.trim();
    let maxAmount: string | null = null;
    if (a !== "") {
      const rial = rialFromTomanInput(a);
      if (rial === null) {
        setBad("سقف مبلغی معتبر نیست.");
        return;
      }
      maxAmount = rial.toString();
    }

    props.onSave({ allowed, maxAmount, maxPercent, reason });
  }

  return (
    <form className="perm-form settings-form" onSubmit={submit} aria-label={`ویرایش مجوز ${r.roleName}`}>
      <span className="perm-role">{r.roleName}</span>
      <Switch label="اجازهٔ این نقش" checked={allowed} onChange={setAllowed} stateLabels={["مجاز", "ممنوع"]} />
      {r.operation !== "sale.refund_draft" && <Field label="سقف درصدی" optional hint="خالی یعنی بی‌سقف؛ صفر یعنی هیچ درصدی مجاز نیست.">
        <input className="num" type="text" inputMode="decimal" value={percent} onChange={(e) => setPercent(e.target.value)} />
      </Field>}
      <Field label="سقف مبلغی (تومان)" optional hint="خالی یعنی بی‌سقف؛ صفر یعنی هیچ مبلغی مجاز نیست.">
        <AmountInput className="num" type="text" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </Field>
      <Field label="دلیل" optional hint="در ردّ حسابرسی تغییر می‌نشیند.">
        <input value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <div className="settings-actions">
        <Button type="submit" variant="primary" busy={busy} busyLabel="در حال ذخیره…">ذخیره</Button>
        <Button onClick={props.onCancel} disabled={busy}>انصراف</Button>
      </div>
      {bad ? <p className="field-error" role="alert">{bad}</p> : null}
    </form>
  );
}
