import { useState, type ComponentPropsWithRef } from "react";
import { Dialog } from "./Dialog.tsx";
import { Icon } from "../Icon.tsx";
import { jalaliInputOf, jalaliToIso, parseJalaliDate } from "../../lib/report-filters.ts";
import { toJalali } from "../../lib/jalali-period.ts";
import { maskJalali } from "../../lib/jalali-mask.ts";

const months = ["فروردین","اردیبهشت","خرداد","تیر","مرداد","شهریور","مهر","آبان","آذر","دی","بهمن","اسفند"];
const years = Array.from({length:200}, (_,i) => 1499-i);
type Props = Omit<ComponentPropsWithRef<"input">,"value"|"onChange"> & {value:string;onValue:(value:string)=>void};

export function JalaliInput({value,onValue,disabled,...props}:Props) {
  const [month,setMonth] = useState<{year:number;month:number}|null>(null);
  function open() {
    const parsed = parseJalaliDate(value);
    const today = new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Tehran"}).format(new Date());
    setMonth(toJalali(parsed.kind === "ok" ? parsed.iso : today));
  }
  const start = month && jalaliToIso({...month,day:1});
  const first = start ? new Date(start+"T12:00:00Z") : null;
  const offset = first ? (first.getUTCDay()+1)%7 : 0;
  const days = month && first ? Array.from({length:31},(_,i)=>{
    const iso = new Date(first.getTime()+i*86400000).toISOString().slice(0,10);
    return toJalali(iso).month === month.month ? iso : null;
  }) : [];
  return <div className="jalali-entry">
    <input {...props} value={value} disabled={disabled} type="text" dir="ltr" inputMode="numeric" autoComplete="off"
      onChange={e => {
        const input=e.currentTarget, raw=input.value, end=input.selectionStart ?? raw.length;
        const masked=maskJalali(raw,value);
        onValue(masked);
        if (end < raw.length && masked !== raw) {
          const index=maskJalali(raw.slice(0,end),"").length;
          requestAnimationFrame(()=>{if(document.activeElement===input) input.setSelectionRange(index,index);});
        }
      }} />
    <button className="icon-button" type="button" aria-label="انتخاب از تقویم شمسی" disabled={disabled} onClick={open}><Icon name="calendar"/></button>
    {month && <Dialog open onClose={()=>setMonth(null)} title="انتخاب تاریخ شمسی" size="sm">
      <div className="row"><select aria-label="ماه" value={month.month} onChange={e=>setMonth({...month,month:Number(e.target.value)})}>
        {months.map((label,i)=><option key={label} value={i+1}>{label}</option>)}</select>
        <select aria-label="سال" value={month.year} onChange={e=>setMonth({...month,year:Number(e.target.value)})}>
          {years.map(y=><option key={y} value={y}>{String(y).replace(/\d/g,d=>"۰۱۲۳۴۵۶۷۸۹"[Number(d)]!)}</option>)}</select></div>
      <div className="jalali-days" dir="rtl">
        {["ش","ی","د","س","چ","پ","ج"].map(label=><span key={label}>{label}</span>)}
        {Array.from({length:offset},(_,i)=><span key={"empty"+i}/>)}
        {days.map((iso,i)=>iso && <button type="button" className="btn" key={iso} aria-label={jalaliInputOf(iso)}
          onClick={()=>{const chosen=jalaliInputOf(iso);if(chosen!==value) onValue(chosen);setMonth(null);}}>{(i+1).toLocaleString("fa-IR")}</button>)}
      </div>
    </Dialog>}
  </div>;
}
