import { api } from "../lib/api.ts";
import { useEffect, useRef, useState } from "react";
import { featureOperations, findFeatures, normalizeSearch } from "../lib/navigation.ts";
import { navigate } from "../lib/use-url-state.ts";
import { isSearchShortcut } from "../lib/shortcuts.ts";
import { Icon } from "./Icon.tsx";

/**
 * جست‌وجوی بخش‌ها — ورودی سراسری پوسته و پایهٔ آیندهٔ پالت فرمان.
 * «/» یا Ctrl/⌘+K فوکوس را اینجا می‌آورد؛ Esc پاک می‌کند.
 */
export function FeatureSearch() {
  const [query, setQuery] = useState("");
  const [allowed, setAllowed] = useState<Set<string>>(new Set());
  const [checking, setChecking] = useState(false);
  const [checked,setChecked]=useState("");
  const [failed,setFailed]=useState(false);
  const [attempt,retry]=useState(0);
  const [index,select]=useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const active = query.trim().length > 0;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isSearchShortcut(e)) return;
      e.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController(); setChecking(true); setFailed(false);select(-1); setAllowed(new Set());
    const operations = featureOperations(query);
    const recheck=()=>{setChecked("");retry(v=>v+1);};
    window.addEventListener("focus",recheck);
    const timer=window.setTimeout(()=>void Promise.allSettled(operations.map(async operation => {
      const verdict = await api.get<{verdict: string}>(`/auth/can?operation=${encodeURIComponent(operation)}`, {signal: controller.signal});
      if(!["allow","deny","needs_approval"].includes(verdict?.verdict))throw new Error("پاسخ مجوز کامل نیست.");
      return verdict.verdict === "allow" ? operation : null;
    })).then(results => { if (!controller.signal.aborted) {
      setChecked(query);
      setFailed(results.some(r=>r.status==="rejected"));
      setAllowed(new Set(results.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : []))); setChecking(false);
    }}),180);
    return () => {controller.abort();window.clearTimeout(timer);window.removeEventListener("focus",recheck);};
  }, [active,attempt,query]);
  const needle = normalizeSearch(query).toLocaleLowerCase();
  const results = findFeatures(query,checked===query?allowed:new Set<string>());
  function close(){setQuery("");setChecked("");select(-1);}
  function move(delta:number){
    if(!results.length)return;
    const next=index<0?(delta===1?0:results.length-1):(index+delta+results.length)%results.length;
    select(next); document.getElementById("feature-"+next)?.scrollIntoView({block:"nearest"});
  }
  // «باز» تا وقتی متنی هست: روی گوشی، فیلد فشرده با جست‌وجوی نیمه‌کاره جمع نمی‌شود.
  return <div className="feature-search" data-open={query !== "" ? "" : undefined}>
    <div className="feature-search-field">
      <Icon name="search" size="sm" />
      <input ref={input} type="search" value={query} aria-label="پیداکردن بخش یا ابزار" aria-keyshortcuts="Control+K Meta+K /"
        placeholder="پیداکردن بخش یا ابزار…" maxLength={80} aria-controls={active?"feature-results":undefined} aria-activedescendant={results[index]?"feature-"+index:undefined}
        onChange={e => {select(-1);setChecked("");setQuery(e.target.value);}}
        onKeyDown={e => {
          if(e.nativeEvent.isComposing)return;
          if(e.key==="Escape"){e.preventDefault();close();}
          if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();move(e.key==="ArrowDown"?1:-1);}
          if(e.key==="Enter"&&!checking){const f=results[Math.max(index,0)];if(f){e.preventDefault();navigate(f.href);close();}}
        }} />
      <kbd className="feature-search-kbd" aria-hidden="true">/</kbd>
    </div>
    {needle && <div id="feature-results" className="feature-results solid" aria-label="نتایج جست‌وجوی بخش‌ها">
      {results.map((f,i) => <a id={"feature-"+i} data-active={index===i} aria-label={f.label} aria-describedby={"step-"+i} href={f.href} key={f.label} onClick={e => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault(); navigate(f.href); close();
      }}><strong>{f.label}</strong><small id={"step-"+i}>{f.hint??("رفتن به "+f.label)}</small></a>)}
      {checking && <p role="status">بررسی دسترسی‌ها…</p>}
      {failed&&<p role="alert">بررسی دسترسی کامل نشد. <button className="btn" type="button" onClick={()=>retry(v=>v+1)}>تلاش دوباره</button></p>}
      {!checking && !failed && !results.length && <p role="status">بخشی با این نام پیدا نشد.</p>}
    </div>}
  </div>;
}
