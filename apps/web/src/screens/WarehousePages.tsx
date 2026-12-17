import { useCallback, useState } from "react";
import { useUrlState } from "../lib/use-url-state.ts";
import { api,ApiError } from "../lib/api.ts";
import { useLatestQuery } from "../lib/use-latest-query.ts";
import { normalizeSearch } from "../lib/navigation.ts";
import { formatCount } from "../lib/format.ts";

const size = 50;
type Source = "receipts" | "purchase-orders" | "stock-counts" | "transfers" | "purchase-returns";

export function useWarehousePages<T>(source: Source) {
  const [page,go]=useUrlState(source+".page","1");
  const [term,setTerm]=useUrlState(source+".query","",true);
  const offset=/^[1-9]\d{0,5}$/.test(page)?Math.min(200000,Number(page)-1)*size:0;
  const setOffset=(value:number)=>go(String(1+value/size));
  const [revision,setRevision] = useState(0);
  const refresh = useCallback(()=>setRevision(v=>v+1),[]);
  const params = new URLSearchParams({offset:String(offset),limit:String(size),search:normalizeSearch(term)});
  const url = "/" + source + "?" + params.toString();
  const load = useCallback(async (signal:AbortSignal)=>{
    type Row = T & {matchCount?:number};
    const body = await api.get<Row[] | {transfers: Row[]} | {returns:Row[]}>(url,{signal});
    return Array.isArray(body) ? body : "transfers" in body ? body.transfers : body.returns;
  },[url]);
  const query = useLatestQuery({key:url,version:revision,load,delay: term ? 220 : 0});
  const list = query.data ?? [];
  const total = list[0]?.matchCount ?? (list.length ? offset+list.length : 0);
  const controls = (disabled:boolean, close?:()=>void)=>{
    const change = (start:number)=>{close?.();setOffset(start);};
    return <div className="wh-pages">
      <input type="search" aria-label="جست‌وجوی اسناد انبار" placeholder="جست‌وجو در همهٔ برگه‌ها…" value={term}
        disabled={disabled} maxLength={80} onChange={e=>{setTerm(e.target.value);change(0);}} />
      {query.error instanceof ApiError && query.error.status===403 ? <div role="alert">اجازهٔ مشاهدهٔ این فهرست را ندارید.</div> : query.error ? <div role="alert">خواندن فهرست ممکن نشد. <button className="btn" type="button" onClick={refresh}>تلاش دوباره</button></div>
        : (query.loading || total > 0 || term || offset > 0) && <span role="status">{query.loading ? "در حال خواندن…" : total ? formatCount(offset+1)+" تا "+formatCount(offset+list.length)+" از "+formatCount(total)+" برگه" : "برگه‌ای در این صفحه پیدا نشد."}</span>}
      {(offset>0 || total>size) && <nav aria-label="صفحه‌بندی انبار">
        <button type="button" className="btn" disabled={disabled || offset===0} onClick={()=>change(offset-size)}>صفحهٔ قبل</button>
        <button type="button" className="btn" disabled={disabled || offset+size>=total || query.loading} onClick={()=>change(offset+size)}>صفحهٔ بعد</button>
      </nav>}
    </div>;
  };
  return {list,refresh,controls,ready:!!query.data,showEmpty:!term&&!offset};
}
