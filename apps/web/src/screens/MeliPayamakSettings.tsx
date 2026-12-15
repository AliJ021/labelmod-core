import { useEffect, useRef, useState, type ReactNode } from "react";
import { HelpHint } from "../components/ui/HelpHint.tsx";
import { api, ApiError } from "../lib/api.ts";
import "../styles/sms-settings.css";

interface Credential {
  accountName: string;
  hasKey: boolean;
  revision: number;
  storageReady: boolean;
  canEdit: boolean;
  transport?: "console" | "panel";
  otpPattern?: number | null;
  invoicePattern?: number | null;
  digestEnabled?: boolean; digestPattern?: number | null; digestCopy?: string;
  receipts?: {id:string;number:string;provider:string|null;state:string;at:string;tail:string|null;reference:string|null;reason:string|null}[];
  alternateReady?:boolean;
  history?: {day:string;state:string;rendered:string|null}[];
  chequePattern?: number|null; healthPattern?:number|null;
  otpCopy?: string;
  invoiceCopy?: string;
  routing?: { enabled: boolean; provider: string; sender: string; invoiceEnabled: boolean; customerReceiptsEnabled: boolean; hasPublicUrl: boolean; chequeEnabled: boolean; healthEnabled?:boolean };
  examples?: { otp: string; invoice: string };
}

function providerCopy(template: string) {
  let index=0;
  return template.replace(/\{(حضوری|سایت|اینستاگرام|جمع)\}/g,()=>`{${index++}}`);
}



const sections = {
  overview:"نمای کلی", connection:"اتصال", customers:"مشتریان",
  login:"ورود", alerts:"گزارش و هشدار", history:"تاریخچه",
};
type Section = keyof typeof sections;
type Editor = Exclude<Section,"overview"|"history">;
type Setting = {key:string;value:unknown};
type SettingRow = {key:string;dirty:boolean;content:ReactNode};
const routes:Record<string, Section> = {
  "notify.sms_enabled":"overview","notify.sms_provider":"connection","notify.sms_sender":"connection",
  "notify.manager_mobile":"alerts","notify.health_alerts":"alerts","notify.health_alert_codes":"alerts",
  "notify.cheque_due_sms":"alerts","notify.max_attempts":"connection",
};
const group = (key:string) => routes[key] ?? "customers";
const names:Record<string,string> = {log:"آزمایشی",melipayamak:"ملی‌پیامک",smsir:"SMS.ir",kavenegar:"کاوه‌نگار"};
const outcomes:Record<string,string> = {
  pending:"در صف", queued:"در صف", sending:"در حال ارسال", submitted:"درخواست ارسال شد",
  accepted:"پذیرفته‌شده توسط سرویس", failed:"ناموفق", unknown:"نامعلوم، گزارش سرویس را بررسی کنید", skipped:"ارسال نشد",
};
const digits = (s:string) => s.replace(/[۰-۹٠-٩]/g,d=>String(d.charCodeAt(0)&15));
const path = "/settings/melipayamak-credential";

function editorValues(c:Credential) {
  return {
    connection:{accountName:c.accountName,transport:c.transport ?? "console",apiKey:"",clearKey:false},
    customers:{invoicePattern:String(c.invoicePattern ?? ""),invoiceCopy:c.invoiceCopy ?? ""},
    login:{otpPattern:String(c.otpPattern ?? ""),otpCopy:c.otpCopy ?? ""},
    alerts:{digestEnabled:!!c.digestEnabled,digestCopy:c.digestCopy ?? "",digestPattern:String(c.digestPattern ?? ""),
      healthPattern:String(c.healthPattern ?? ""),chequePattern:String(c.chequePattern ?? "")},
  };
}
type Drafts = ReturnType<typeof editorValues>;
function validate(section:Editor, d:Drafts, c:Credential) {
  const account=d.connection;
  if(section==="connection"){
    if(account.transport==="panel" && !account.accountName.trim()) return "نام کاربری پنل را وارد کنید.";
    if(c.hasKey && !account.clearKey && account.transport!==(c.transport ?? "console") && !account.apiKey.trim())
      return "برای تغییر نوع اتصال، کلید مربوط به اتصال جدید را وارد کنید.";
  }
  if(section==="login" && d.login.otpPattern && d.login.otpCopy.trim() && !/^[^{}]*\{0\}[^{}]*$/.test(d.login.otpCopy))
    return "در رونوشت ورود دقیقاً یک جای کد {0} بگذارید.";
  if(section==="customers" && d.customers.invoicePattern && d.customers.invoiceCopy.trim()
    && !/^[^{}]*\{0\}[^{}]*\{1\}[^{}]*$/.test(d.customers.invoiceCopy))
    return "شمارهٔ فاکتور {0} و سپس مبلغ {1} را هر کدام یک بار وارد کنید.";
  if(section==="alerts"){
    const vars=d.alerts.digestCopy.match(/\{(حضوری|سایت|اینستاگرام|جمع)\}/g) ?? [];
    if(vars.length<1 || vars.length>10 || /[{}]/.test(d.alerts.digestCopy.replace(/\{(حضوری|سایت|اینستاگرام|جمع)\}/g,"")))
      return "برای گزارش مدیر یک تا ده متغیر مجاز مثل {جمع} وارد کنید.";
  }
  return "";
}

function validUrl(raw:string, secureOnly=false){
  try {
    const url=new URL(raw);
    return Boolean(url.hostname) && (url.protocol==="https:" || (!secureOnly && url.protocol==="http:"));
  } catch {return false;}
}
function readiness(c:Credential,saved:Setting[]) {
  const get=(key:string,fallback:unknown=false)=>saved.find(s=>s.key===key)?.value ?? fallback;
  const r=c.routing;
  const provider=String(get("notify.sms_provider",r?.provider ?? "log"));
  const master=!!get("notify.sms_enabled",r?.enabled);
  const meli=provider==="melipayamak";
  const sender=digits(String(get("notify.sms_sender",r?.sender ?? "")).trim());
  const manager=digits(String(get("notify.manager_mobile",""))).replace(/[() -]/g,"");
  const managerOk=/^(?:0|\+?98|0098)?9\d{9}$/.test(manager);
  const url=String(get("platform.public_url",r?.hasPublicUrl ? "https://set" : "")).trim();
  const receipts=!!get("notify.customer_receipts",r?.customerReceiptsEnabled ?? true);
  const web=!!get("notify.accounting_web_receipt");
  const cheque=!!get("notify.cheque_due_sms",r?.chequeEnabled);
  const health=!!get("notify.health_alerts",r?.healthEnabled);
  const shared=!master ? "ارسال پیامک فروشگاه خاموش است" : provider==="log" ? "حالت آزمایشی، بدون ارسال پیامک"
    : meli && (!c.hasKey || !c.storageReady) ? "کلید ملی‌پیامک آماده نیست"
    : meli && c.transport==="panel" && !c.accountName.trim() ? "نام کاربری پنل لازم است"
    : !meli && !c.alternateReady ? "کلید سرویس روی سرور آماده نیست" : "";
  const channel=(pattern?:number|null)=>shared || ((meli && pattern) || /^\d+$/.test(sender) ? "" : "خط فرستنده یا الگوی معتبر لازم است");
  const alert=(enabled:boolean,pattern?:number|null)=>!enabled ? "خاموش" : !managerOk ? "موبایل مدیر را کامل کنید" : channel(pattern);
  const blocker=!receipts ? "دریافت رسید برای همه خاموش است" : !validUrl(url) ? "نشانی عمومی فاکتور لازم است" : "";
  const receipt=blocker || (!get("notify.invoice_sms",r?.invoiceEnabled) ? "ارسال پیامک فاکتور خاموش است" : channel(c.invoicePattern));
  const hook=!get("notify.webhook_enabled") ? "خاموش" : blocker ||
    (!validUrl(String(get("notify.webhook_url","")),true) ? "نشانی امن پیام‌رسان لازم است" : "");
  const items:[Editor,string,string,string][]=[
    ["customers","رسید خرید",receipt,"طبق تنظیم پروندهٔ مشتری"],
    ["customers","رسید خرید سایت",web ? receipt : "خاموش","طبق تنظیم مشتری"],
    ["customers","پیام‌رسان رسید",hook,"در پنل فعال است"],
    ["customers","فهرست پیشنهادها",get("notify.customer_offers",true) ? "" : "خاموش","طبق تنظیم مشتری"],
    ["login","کد ورود",!c.storageReady ? "ذخیرهٔ امن آماده نیست" : channel(c.otpPattern),"تنظیمات کامل است"],
    ["alerts","موبایل مدیر",managerOk ? "" : manager ? "شماره نامعتبر است" : "ثبت نشده","ثبت شده"],
    ["alerts","گزارش شبانه",!c.digestEnabled ? "خاموش" : !meli ? "فقط با ملی‌پیامک" : alert(true,c.digestPattern),"پس از نیمه‌شب"],
    ["alerts","پیامک چک",alert(cheque,c.chequePattern),"فعال"],
    ["alerts","پیامک سلامت",alert(health,c.healthPattern),"فعال"],
  ];
  return {master,provider,shared,items,cheque,health,managerOk};
}

function MessageHistory({value}:{value:Credential}){
  if(!value.history && !value.receipts) return <p>تاریخچهٔ کل فروشگاه برای این دسترسی نمایش داده نمی‌شود.</p>;
  return <div className="stack">
    <h3>آخرین رسیدها</h3>
    <p className="muted small">تا ۲۵ رسید اخیر فروشگاه. پذیرش توسط سرویس تحویل به گوشی را تأیید نمی‌کند.</p>
    {!value.receipts?.length && <p>هنوز رسیدی ثبت نشده است.</p>}
    {value.receipts?.map(row=><article key={row.id} className="sms-record">
      <strong>فاکتور <bdi>{row.number}</bdi> · {outcomes[row.state] ?? "نامشخص"}</strong>
      <span>{new Date(row.at).toLocaleString("fa-IR",{timeZone:"Asia/Tehran"})} · {names[row.provider ?? ""] ?? "—"}
        {row.tail && <> · <bdi dir="ltr">•••••••{row.tail}</bdi></>}</span>
      {row.reason && <small>{row.reason}</small>}
      {row.reference && <small>پیگیری <bdi>{row.reference}</bdi></small>}
    </article>)}
    <h3>هفت گزارش اخیر مدیر</h3>
    {!value.history?.length && <p>هنوز گزارشی ثبت نشده است.</p>}
    {value.history?.map(row=><article key={row.day} className="sms-record">
      <strong>{new Date(row.day+"T12:00:00Z").toLocaleDateString("fa-IR")} · {outcomes[row.state] ?? "نامشخص"}</strong>
      {row.rendered && <details><summary>متن گزارش</summary><p>{row.rendered}</p></details>}
    </article>)}
  </div>;
}
export function MeliPayamakSettings({saved,rows,onDirty}:{
  saved:Setting[]; rows:SettingRow[];onDirty:(key:string,dirty:boolean)=>void;
}){
  const [section, select]=useState<Section>("overview");
  const [value,setValue]=useState<Credential|null>(null);
  const [draft,setDraft]=useState<Drafts|null>(null);
  const [busy,setBusy]=useState<"save"|"credit"|"refresh"|null>(null);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const [conflict,setConflict]=useState(false);
  const [load,setLoad]=useState(0);
  const feedback=useRef<HTMLDivElement>(null);
  const endpoint="/settings/melipayamak-credential";
  const original=value && editorValues(value);
  const changed=(part:Editor)=>!!draft && !!original && JSON.stringify(original[part])!==JSON.stringify(draft[part]);
  const pending=(part:Section)=>rows.some(row=>group(row.key)===part && row.dirty)
    || (part!=="history" && part!=="overview" && changed(part));
  const anyDirty=changed("connection")||changed("customers")||changed("login")||changed("alerts");
  useEffect(()=>{onDirty("sms.connection",anyDirty);},[anyDirty,onDirty]);
  useEffect(()=>{
    const controller=new AbortController();
    setError("");
    api.get<Credential>(endpoint,{signal:controller.signal}).then(c=>{
      if(!controller.signal.aborted){ setValue(c);setDraft(editorValues(c)); }
    }).catch((e:unknown)=>{if(!controller.signal.aborted)setError(e instanceof ApiError ? e.message:"دریافت تنظیمات ممکن نشد.");});
    return ()=>controller.abort();
  },[load]);
  useEffect(()=>{
    if(error || message) feedback.current?.scrollIntoView({block:"center"});
  },[error,message]);
  function clear(){setError("");setMessage("");}
  function update<K extends Editor>(part:K, input:Partial<Drafts[K]>){
    clear();
    setDraft(old=>old && ({...old,[part]:{...old[part],...input}}));
  }
  async function refresh(){
    if(!value || !draft) return;
    clear();setBusy("refresh");
    try{
      const latest=await api.get<Credential>(path);
      const next=editorValues(latest);
      const before=editorValues(value);
      const merged=editorValues(latest);
      const review=new Set<string>();
      for(const part of ["connection","customers","alerts","login"] as const){
        for(const [key,field] of Object.entries(draft[part])){
          const was=Reflect.get(before[part],key);
          if(was===field) continue;
          if(latest.revision!==value.revision && (was!==Reflect.get(next[part],key) || key==="apiKey" || key==="clearKey"))
            review.add(sections[part]);
          Object.assign(merged[part],{[key]:field});
        }
      }
      setDraft(merged);setValue(latest);setConflict(false);
      setMessage(review.size ? "تنظیمات هم‌زمان تغییر کرد. پیش‌نویس شما حفظ شد. پیش از ذخیره این بخش‌ها را بازبینی کنید. "+[...review].join("، ")
        : JSON.stringify(merged)!==JSON.stringify(next)
        ? "نسخهٔ تازه دریافت شد. پیش‌نویس شما باقی مانده است. پیش از ذخیره بازبینی کنید." : "نسخهٔ تازه دریافت شد.");
    } catch {setError("دریافت نسخهٔ تازه انجام نشد. دوباره تلاش کنید.");}
    finally{setBusy(null);}
  }
  async function save(part:Editor){
    if (!value || !draft || busy || conflict || !value.canEdit) return;
    clear();
    const invalid=validate(part,draft,value);
    if(invalid){setError(invalid);return;}
    const data:Record<string,unknown>={revision:value.revision,accountName:value.accountName};
    for(const [key,field] of Object.entries(draft[part])){
      if(key==="apiKey"){
        if(!draft.connection.clearKey && draft.connection.apiKey.trim()) data.apiKey=draft.connection.apiKey.trim();
      }else if(key.endsWith("Pattern")) data[key]=field ? Number(field) : null;
      else data[key]=field;
    }
    setBusy("save");
    try{
      const result=await api.put<Credential>(endpoint,data);
      setValue(result);
      setDraft({...draft,[part]:editorValues(result)[part]});
      setMessage(part==="connection" ? "تنظیم اتصال ذخیره شد. برای بررسی کلید، تست اتصال را بزنید." : "تنظیمات این قسمت ذخیره شد.");
    }catch(e){
      setError(e instanceof ApiError ? e.message : "ذخیره انجام نشد. دوباره تلاش کنید.");
      if(e instanceof ApiError && e.status===409)setConflict(true);
    }finally{setBusy(null);}
  }
  async function credit(){
    setBusy("credit");clear();
    try{
      const result=await api.post<{credit:number}>("/settings/melipayamak-credit",{});
      setMessage(result.credit===0 ? "اتصال برقرار است اما اعتبار حساب صفر است. حساب سرویس را شارژ کنید."
        : "اتصال به حساب ذخیره‌شده برقرار است. اعتبار اعلام‌شدهٔ سرویس "+result.credit.toLocaleString("fa-IR"));
    }catch(e){setError(e instanceof ApiError ? e.message:"بررسی اتصال ممکن نشد.");}
    finally{setBusy(null);}
  }
  if(!value || !draft || !original) return error ? <div role="alert">{error}
    <button className="btn" onClick={()=>setLoad(x=>x+1)}>تلاش دوباره</button></div> : <p role="status">دریافت تنظیمات پیامک…</p>;
  const state=readiness(value,saved);
  const disabled=!!busy || !value.canEdit;
  const {connection,customers,login,alerts}=draft;
  const part=section==="overview" || section==="history" ? null : section;
  const buttons=Object.entries(sections) as [Section,string][];
  function go(next:Section){if(!busy){clear();select(next);}}
  const code=(label:string,id:string,change:(id:string)=>void)=>{
    const bad=!!id && (!/^\d+$/.test(id) || Number(id)<1 || Number(id)>2147483647);
    return <label>شناسهٔ پترن {label}
      <input inputMode="numeric" dir="ltr" value={id} aria-invalid={bad} onChange={e=>change(digits(e.target.value.trim()))}/>
      {bad && <small className="field-error" role="alert">شناسه باید از ۱ تا ۲۱۴۷۴۸۳۶۴۷ باشد.</small>}
    </label>;
  };
  const invalidNumber=part && Object.entries(draft[part]).some(([key,id])=>key.endsWith("Pattern") && !!id &&
    (!/^\d+$/.test(String(id)) || Number(id)<1 || Number(id)>2147483647));
  const otp=part==="login";
  const pattern=otp ? login.otpPattern : customers.invoicePattern;
  const copy=otp ? login.otpCopy : customers.invoiceCopy;
  const sample=otp ? ["123456"] : ["۱۴۰۵","۵۰٬۰۰۰"];
  // Keep setting rows mounted so changing SMS sections preserves drafts and reasons.
  const controls=<div className="solid pad sms-rows" hidden={!rows.some(row=>group(row.key)===section)}>
    <small>تغییر هر ردیف را با دکمهٔ همان ردیف ذخیره کنید.</small>
    {rows.map(row=><div key={row.key} hidden={group(row.key)!==section}>{row.content}</div>)}
  </div>;
  const feedbackBox=<div ref={feedback} className="sms-feedback">
      {error && <p role="alert" className="field-error">{error}</p>}
      {message && <p role="status">{message}</p>}
      {conflict && <button className="btn" disabled={!!busy} onClick={()=>void refresh()}>دریافت نسخهٔ تازه و حفظ پیش‌نویس</button>}
    </div>;
  return <section className="sms-center" aria-label="مدیریت پیامک">
    <div className="sms-top">
      <div><small>سرویس پیامک</small><h2>{names[state.provider] ?? "نامشخص"}</h2></div>
      <strong className={state.shared ? "sms-warn" : "sms-ready"}>{state.shared || "کلید ثبت شده است"}</strong>
      {section==="overview" && state.provider==="melipayamak" && value.canEdit && value.hasKey &&
        <button type="button" className="btn" disabled={!!busy || !value.storageReady || changed("connection")}
          onClick={()=>void credit()}>{busy==="credit" ? "در حال استعلام اعتبار…" : "استعلام اعتبار ملی‌پیامک"}</button>}
    </div>
    <div className="sms-nav" role="group" aria-label="بخش‌های پیامک">
      {buttons.map(([key,title])=><button type="button" key={key} aria-pressed={section===key}
        disabled={!!busy} onClick={()=>go(key)}>{title}{pending(key) && <small> · ذخیره‌نشده</small>}</button>)}
    </div>
    {section==="overview" && feedbackBox}
    {controls}
    {section==="overview" && <>
      <div className="sms-grid">
        {state.items.map(([target,title,issue,ok])=><button key={title} className="sms-route" onClick={()=>go(target)}>
          <span className={issue==="خاموش" || issue==="ثبت نشده" ? "muted" : issue ? "sms-warn" : "sms-ready"}>{title} · {issue || ok}</span>
          <small>تنظیم {sections[target]} ←</small>
        </button>)}
      </div>
      <p className="muted small">حالت آزمایشی فقط پیامک را متوقف می‌کند. مسیر پیام‌رسان جداست. خاموش کردن دریافت رسید برای مشتری، هر دو مسیر را می‌بندد.</p>
    </>}
    {section==="history" && <><button className="btn" onClick={()=>void refresh()} disabled={!!busy}>به‌روزرسانی تاریخچه</button>
      <MessageHistory value={value}/></>}
    {section==="connection" && <p className="muted">سرویس و خط را جداگانه ذخیره کنید. تنظیم کلید این صفحه مخصوص ملی‌پیامک است.</p>}
    {section==="customers" && <p className="muted">رسید فقط برای خرید تسویه‌شده ارسال می‌شود. پیام‌رسان برای ارسال به کلید جداگانه روی سرور نیاز دارد. کلید پیشنهادها فهرست مخاطبان مجاز را تغییر می‌دهد و خودش پیام تبلیغاتی نمی‌فرستد.</p>}
    {section==="alerts" && !state.managerOk && <p className="sms-warn">برای گزارش و هشدار پیامکی، موبایل معتبر مدیر را ذخیره کنید.</p>}
    {part && <form className="solid pad sms-editor" onSubmit={e=>{e.preventDefault();if(!invalidNumber && changed(part))void save(part);}}>
      <h3>{part==="connection" ? "اتصال ملی‌پیامک" : "الگوهای ملی‌پیامک"}</h3>
      {!value.canEdit && <small>فقط امکان مشاهده دارید.</small>}
      {part==="connection" && <>
        <p>{value.hasKey ? "کلید ذخیره شده است و مقدار آن نمایش داده نمی‌شود." : "هنوز کلیدی ذخیره نشده است."}</p>
        {!value.storageReady && <p role="status">ذخیرهٔ امن کلید روی سرور آماده نیست.</p>}
        <fieldset disabled={disabled}>
          <label>نوع کلید ملی‌پیامک
            <select value={connection.transport} onChange={e=>update("connection",{transport:e.target.value as "panel"|"console"})}>
              <option value="console">کلید کنسول ملی‌پیامک</option><option value="panel">کلید وب‌سرویس پنل + نام کاربری</option>
            </select>
          </label>
          <label>{connection.transport==="panel" ? "نام کاربری وب‌سرویس (الزامی)" : "نام حساب / نام کاربری پنل (اختیاری)"}
            <input maxLength={100} value={connection.accountName} autoComplete="off" onChange={e=>update("connection",{accountName:e.target.value})}/>
          </label>
          <label>کلید API جدید ملی‌پیامک
            <input type="password" dir="ltr" disabled={!value.storageReady || connection.clearKey} autoComplete="new-password"
              value={connection.apiKey} maxLength={2048} onChange={e=>update("connection",{apiKey:e.target.value})}/>
          </label>
          <small>برای نگه داشتن کلید قبلی این کادر را خالی بگذارید.</small>
          <button type="button" className="btn" disabled={!value.hasKey || changed("connection") || !value.storageReady}
            onClick={()=>void credit()}>{busy==="credit" ? "در حال استعلام اعتبار…" : "تست اتصال ذخیره‌شده و استعلام اعتبار"}</button>
          {value.hasKey && <label className="sms-check sms-warn"><input type="checkbox" checked={connection.clearKey}
            onChange={e=>update("connection",{clearKey:e.target.checked})}/>حذف کلید ذخیره‌شده و توقف ملی‌پیامک</label>}
        </fieldset>
      </>}
      {(part==="customers" || otp) && <fieldset disabled={disabled}>
        <legend>الگوی خدماتی <HelpHint label="الگوی خدماتی">در ملی‌پیامک متن و ترتیب عددها را ثبت کنید. پس از تأیید، کد همان الگو را وارد کنید.</HelpHint></legend>
        {code(otp ? "ورود دومرحله‌ای" : "رسید خرید",pattern,id=>otp ? update("login",{otpPattern:id}) : update("customers",{invoicePattern:id}))}
        <small>{otp ? "برای ورود کارکنان و مشاهدهٔ رسید مشتری. جای کد شش‌رقمی {0} است." : "شمارهٔ فاکتور {0} و مبلغ به تومان {1} است. نشانی ثابت خریدها را در خود پترن ثبت کنید."}</small>
        {!!pattern && <label>رونوشت متن تأییدشده در ملی‌پیامک
          <textarea maxLength={750} value={copy} onChange={e=>otp ? update("login",{otpCopy:e.target.value}) : update("customers",{invoiceCopy:e.target.value})}/>
        </label>}
        <strong>پیش‌نمایش با دادهٔ نمونه</strong>
        <p className="sms-preview">{pattern ? copy.trim().replace(/\{(\d+)\}/g,(token,n:string)=>sample[Number(n)]??token) || "بدون رونوشت، پیش‌نمایش تأیید نشده است." : (otp ? value.examples?.otp : value.examples?.invoice)}</p>
        <small>{pattern ? "متن واقعی را سرویس از پترن ثبت‌شده می‌خواند." : "بدون پترن، خط فرستندهٔ مجاز برای متن آزاد لازم است."}</small>
      </fieldset>}
      {part==="alerts" && <fieldset disabled={disabled}>
        <legend>گزارش شبانهٔ مدیر</legend>
        <label className="sms-check"><input type="checkbox" checked={alerts.digestEnabled} onChange={e=>update("alerts",{digestEnabled:e.target.checked})}/>
          ارسال فروش خالص روز گذشته پس از نیمه‌شب به موبایل مدیر</label>
        {code("گزارش مدیر",alerts.digestPattern,id=>update("alerts",{digestPattern:id}))}
        <label>متن و ترتیب عددها<textarea maxLength={750} value={alerts.digestCopy} onChange={e=>update("alerts",{digestCopy:e.target.value})}/></label>
        <small>{"متغیرها به تومان پس از کسر مرجوعی‌ها هستند. از {حضوری}، {سایت}، {اینستاگرام} و {جمع} استفاده کنید."}</small>
        <strong>متن برای ثبت در ملی‌پیامک</strong><p className="sms-preview">{providerCopy(alerts.digestCopy)}</p>
        <strong>نمونهٔ پیام مدیر</strong><p className="sms-preview">{alerts.digestCopy.replace(/\{(حضوری|سایت|اینستاگرام|جمع)\}/g,(_m,k:string)=>({"حضوری":"۸۰۰٬۰۰۰","سایت":"۴۰۰٬۰۰۰","اینستاگرام":"۳۰۰٬۰۰۰","جمع":"۱٬۵۰۰٬۰۰۰"}[k] ?? ""))}</p>
        {code("هشدار چک · "+(state.cheque?"فعال":"خاموش"),alerts.chequePattern,id=>update("alerts",{chequePattern:id}))}
        <small>{"نمونهٔ پترن چک {0} به مبلغ {1} تومان، {2}"}</small>
        {code("هشدار سامانه · "+(state.health?"فعال":"خاموش"),alerts.healthPattern,id=>update("alerts",{healthPattern:id}))}
        <small>{"نمونهٔ پترن هشدار لیبل مد، {0}، تعداد {1}"}</small>
      </fieldset>}
      {changed(part) && <small className="sms-warn">تغییرات ذخیره‌نشده</small>}
      <div className="sms-actions">
        <button className="btn btn-primary" type="submit" disabled={disabled || conflict || !!invalidNumber || !changed(part)}>
          {busy==="save" ? "در حال ذخیره…" : part==="connection" ? connection.clearKey ? "تأیید حذف کلید" : "ذخیرهٔ اتصال ملی‌پیامک" : "ذخیرهٔ الگوهای "+sections[part]}
        </button>
        {changed(part) && <button className="btn" type="button" disabled={disabled}
          onClick={()=>{clear();setDraft({...draft,[part]:original[part]});}}>بازگردانی این قسمت</button>}
      </div>
    </form>}
    {section!=="overview" && feedbackBox}
  </section>;
}
