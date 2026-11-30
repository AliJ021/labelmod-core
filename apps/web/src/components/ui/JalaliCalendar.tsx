import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Dialog } from "./Dialog.tsx";
import { Icon } from "../Icon.tsx";
import { jalaliInputOf, jalaliToIso, MAX_JALALI_YEAR, MIN_JALALI_YEAR } from "../../lib/report-filters.ts";
import { toJalali } from "../../lib/jalali-period.ts";

const months = ["فروردین","اردیبهشت","خرداد","تیر","مرداد","شهریور","مهر","آبان","آذر","دی","بهمن","اسفند"];
const weekdays = ["شنبه","یکشنبه","دوشنبه","سه‌شنبه","چهارشنبه","پنجشنبه","جمعه"];
const years = Array.from({length: MAX_JALALI_YEAR - MIN_JALALI_YEAR + 1}, (_, i) => MAX_JALALI_YEAR - i);
const fa = new Intl.NumberFormat("fa-IR", {useGrouping:false});

function plusDays(iso: string, delta: number) {
  return new Date(Date.parse(iso + "T12:00:00Z") + delta * 86400000).toISOString().slice(0, 10);
}
function weekday(iso: string) {
  return (new Date(iso + "T12:00:00Z").getUTCDay() + 1) % 7;
}
function monthLength(first: string) {
  const next = toJalali(plusDays(first, 31));
  return 32 - next.day;
}

interface Props {
  selected: string | null;
  today: string;
  onChoose: (iso: string) => void;
  onClose: () => void;
  returnFocus: () => HTMLElement | null;
}

export function JalaliCalendar({selected, today, onChoose, onClose, returnFocus}: Props) {
  const [cursor, setCursor] = useState(selected ?? today);
  const [jump, setJump] = useState(false);
  const active = useRef<HTMLButtonElement>(null);
  const focusDay = useRef(false);
  const {year, month, day} = toJalali(cursor);
  const heading = months[month - 1] + " " + fa.format(year);
  const first = plusDays(cursor, 1 - day);
  const length = monthLength(first);
  const offset = weekday(first);

  useLayoutEffect(() => {
    if (focusDay.current) {
      active.current?.focus({preventScroll:true});
      focusDay.current = false;
    }
  }, [cursor]);

  function move(iso: string, focus: boolean) {
    const targetYear = toJalali(iso).year;
    if (targetYear < MIN_JALALI_YEAR || targetYear > MAX_JALALI_YEAR) return;
    focusDay.current = focus && iso !== cursor;
    if (focus && iso === cursor) active.current?.focus();
    setCursor(iso);
  }
  function moveMonth(targetYear: number, targetMonth: number, focus = false) {
    // A single month index also handles Esfand ↔ Farvardin.
    const index = targetYear * 12 + targetMonth - 1;
    const y = Math.floor(index / 12);
    if (y < MIN_JALALI_YEAR || y > MAX_JALALI_YEAR) return;
    const start = jalaliToIso({year:y, month:index % 12 + 1, day:1});
    if (start) move(plusDays(start, Math.min(day, monthLength(start)) - 1), focus);
  }
  function navigate(event: KeyboardEvent<HTMLButtonElement>, iso: string) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const offsets: Record<string, number> = {
      ArrowLeft:1, ArrowRight:-1, ArrowUp:-7, ArrowDown:7, Home:-weekday(iso), End:6-weekday(iso),
    };
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      moveMonth(year, month + (event.key === "PageUp" ? -1 : 1) * (event.shiftKey ? 12 : 1), true);
    } else if (Object.hasOwn(offsets, event.key)) {
      event.preventDefault();
      move(plusDays(iso, offsets[event.key]!), true);
    }
  }

  return <Dialog open onClose={onClose} title="انتخاب تاریخ شمسی" size="sm"
    initialFocus={() => active.current} returnFocus={returnFocus}>
    <section className="jalali-calendar" dir="rtl" aria-label="تقویم شمسی">
      <div className="jalali-month-nav">
        <button type="button" className="icon-button" aria-label="ماه قبل" onClick={() => moveMonth(year, month - 1)}
          disabled={year === MIN_JALALI_YEAR && month === 1}><Icon name="chevron" mirror /></button>
        <button type="button" className="jalali-month-title" aria-expanded={jump} onClick={() => setJump(!jump)}>
          <span aria-live="polite" aria-atomic="true">{heading}</span><Icon name="chevron" size="sm" />
        </button>
        <button type="button" className="icon-button" aria-label="ماه بعد" onClick={() => moveMonth(year, month + 1)}
          disabled={year === MAX_JALALI_YEAR && month === 12}><Icon name="chevron" /></button>
      </div>
      {jump && <div className="jalali-jump">
        <select aria-label="ماه" value={month} onChange={e => moveMonth(year, Number(e.target.value))}>
          {months.map((label,i) => <option key={label} value={i+1}>{label}</option>)}
        </select>
        <select aria-label="سال" value={year} onChange={e => moveMonth(Number(e.target.value), month)}>
          {years.map(y => <option key={y} value={y}>{fa.format(y)}</option>)}
        </select>
      </div>}
      <div className="jalali-days" role="group" aria-label={heading}>
        {weekdays.map(label => <abbr title={label} key={label}>{label[0]}</abbr>)}
        {Array.from({length:offset}, (_, i) => <span aria-hidden="true" key={"gap"+i} />)}
        {Array.from({length}, (_, i) => {
          const iso = plusDays(first, i);
          return <button type="button" className="jalali-day" key={iso} ref={iso === cursor ? active : null}
            tabIndex={iso === cursor ? 0 : -1} aria-label={jalaliInputOf(iso)}
            aria-pressed={iso === selected} aria-current={iso === today ? "date" : undefined}
            onKeyDown={e => navigate(e, iso)} onClick={() => onChoose(iso)}>{fa.format(i+1)}</button>;
        })}
      </div>
      <div className="jalali-footer"><button type="button" className="jalali-today" onClick={() => move(today, true)}>رفتن به امروز</button></div>
    </section>
  </Dialog>;
}
