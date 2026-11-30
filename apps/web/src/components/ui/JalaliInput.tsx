import { useRef, useState, type ComponentPropsWithRef } from "react";
import { JalaliCalendar } from "./JalaliCalendar.tsx";
import { Icon } from "../Icon.tsx";
import { jalaliInputOf, parseJalaliDate } from "../../lib/report-filters.ts";
import { maskJalali } from "../../lib/jalali-mask.ts";

type Props = Omit<ComponentPropsWithRef<"input">,"value"|"onChange"> & {value:string;onValue:(value:string)=>void};

export function JalaliInput({value,onValue,disabled,...props}:Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [calendar, setCalendar] = useState<{selected:string | null; today:string} | null>(null);
  function open() {
    const parsed = parseJalaliDate(value);
    const today = new Intl.DateTimeFormat("sv-SE", {timeZone:"Asia/Tehran"}).format(new Date());
    setCalendar({selected:parsed.kind === "ok" ? parsed.iso : null, today});
  }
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
    <button ref={trigger} className="icon-button" type="button" aria-label="انتخاب از تقویم شمسی" aria-haspopup="dialog"
      disabled={disabled} onClick={open}><Icon name="calendar"/></button>
    {calendar && <JalaliCalendar {...calendar} returnFocus={() => trigger.current} onClose={() => setCalendar(null)}
      onChoose={iso => {
        const chosen = jalaliInputOf(iso);
        if (chosen !== value) onValue(chosen);
        setCalendar(null);
      }} />}
  </div>;
}
