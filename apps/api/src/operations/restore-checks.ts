import { createHash } from "node:crypto";
import type pg from "pg";
import type { RestorePhase } from "./backup-store.ts";

// Only allow fixed, non-sensitive diagnoses into job history and RPC responses.
const diagnoses = {
  file: "فایل بکاپ ناقص یا تغییرکرده است.",
  version: "نسخهٔ پایگاه داده یا ساختار جداول با بکاپ سازگار نیست.",
  dump: "تهیهٔ فایل پشتیبان با ابزار پایگاه داده کامل نشد.",
  restore: "بازسازی فایل در پایگاه آزمایشی کامل نشد.",
  identity: "هویت پایگاه داده با نسخهٔ مورد انتظار مطابقت ندارد.",
  sessions: "کنترل نشست‌ها یا حساب‌های غیرفعال تأیید نشد.",
  invoices: "فاکتورها، اقلام، مرجوعی‌ها یا تعویض‌ها با نسخهٔ مبنا تطبیق ندارند.",
  stock: "تطبیق موجودی، رزرو یا گردش انبار ناموفق بود.",
  accounts: "تطبیق حساب‌ها، پرداخت‌ها یا گردش خزانه ناموفق بود.",
  ledger: "کنترل اسناد، تراز دفتر یا ماندهٔ اشخاص ناموفق بود.",
  audit: "کنترل زنجیرهٔ حسابرسی ناموفق بود.",
  storage: "امکان ثبت یا خواندن فایل عملیات وجود نداشت.",
  space: "فضای ذخیره‌سازی کافی نیست.",
  writers: "توقف یا راه‌اندازی سرویس‌های ثبت اطلاعات تأیید نشد.",
} as const;
export class RestoreCheckError extends Error {
  constructor(kind:keyof typeof diagnoses) {super(diagnoses[kind]);}
}
const steps:Record<RestorePhase,string>={
  queued:"صف",verifying:"بررسی فایل",rehearsing:"آزمون بازیابی",quiescing:"توقف ثبت اطلاعات",
  safety_backup:"تهیهٔ نسخهٔ بازگشت",swapping:"جایگزینی پایگاه داده",validating:"کنترل نسخهٔ جایگزین",
  resuming:"راه‌اندازی سرویس‌ها",completed:"ثبت پایان عملیات",failed:"ثبت شکست",
  rolled_back:"ثبت بازگشت",manual_recovery:"بررسی دستی",
};
export function failureMessage(phase:RestorePhase,error:unknown) {
  const code=(error as NodeJS.ErrnoException|null)?.code;
  const detail=error instanceof RestoreCheckError ? error.message
    : code==="ENOSPC" || code==="53100" ? diagnoses.space
    : ["EPERM","EACCES","EBUSY","ENOENT","EIO"].includes(code??"") ? diagnoses.storage
    : "مرحله تکمیل نشد. شناسهٔ عملیات را به مدیر سامانه بدهید.";
  return "توقف در مرحلهٔ «"+steps[phase]+"». "+detail;
}

// Fixed, internal table list. Stream bounded batches of ordered row hashes. No business data
// is included in the manifest. The source transaction is the same snapshot used by pg_dump.
const legacyGroups = {
  invoices:["sales.invoice","sales.invoice_line","sales.sale_return","sales.sale_return_line","sales.exchange"],
  stock:["inventory.stock_balance","inventory.stock_movement"],
  accounts:["treasury.account_balance","treasury.payment","treasury.transaction"],
  ledger:["ledger.journal_entry","ledger.journal_line"],
} as const;
const currentGroups = {
  invoices:[...legacyGroups.invoices,"sales.invoice_review","sales.checkout_hold"],
  stock:[...legacyGroups.stock,"inventory.stock_reservation"],
  accounts:[...legacyGroups.accounts,"treasury.receipt_allocation","treasury.bank_deposit","treasury.settlement"],
  ledger:legacyGroups.ledger,
} as const;
type Group = keyof typeof currentGroups;
export type FinancialProof = Record<Group,string> & {version?:2};
export async function financialProof(client:pg.Client,legacy=false):Promise<FinancialProof> {
  const groups=legacy?legacyGroups:currentGroups;
  const proof=(legacy?{}:{version:2}) as FinancialProof;
  await client.query("SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle='ISO, YMD'; SET LOCAL IntervalStyle='postgres'");
  for(const key of Object.keys(groups) as Group[]) {
    const hash=createHash("sha256");
    for(const table of groups[key]) {
      hash.update(table+"\n");
      const order=table==="inventory.stock_balance"?"variation_id,warehouse_id"
        : table==="sales.invoice_review" || table==="sales.checkout_hold"?"invoice_id":"id";
      await client.query(`DECLARE proof_rows NO SCROLL CURSOR FOR
        SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS digest
        FROM ${table} t ORDER BY ${order}`);
      for(;;) {
        const batch=await client.query<{digest:string}>("FETCH 2048 FROM proof_rows");
        for(const row of batch.rows) hash.update(row.digest);
        if(batch.rows.length<2048) break;
      }
      await client.query("CLOSE proof_rows");
    }
    proof[key]=hash.digest("hex");
  }
  return proof;
}
export function compareProof(expected:FinancialProof,actual:FinancialProof) {
  if(expected.version!==actual.version) throw new RestoreCheckError("version");
  const groups=currentGroups;
  for(const key of Object.keys(groups) as Group[]) {
    if(expected[key]!==actual[key]) throw new RestoreCheckError(key);
  }
}
