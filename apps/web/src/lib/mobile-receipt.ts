import { api } from "./api.ts";

interface Job {state:string}
const wait = (ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
export function isMobileRegister() {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1);
}

// The station may prepare a document, but only this handset can authorize spooling.
// Persist that authorization before sending it so a lost response or reload cannot start a second route.
export async function printFromStation(invoiceId:string, signal:AbortSignal):Promise<"sent"|"phone"> {
  const storageKey="lm.print.release."+invoiceId;
  let prior:string|null;
  try { prior=localStorage.getItem(storageKey); } catch { return "phone"; }
  const id=prior || crypto.randomUUID();
  const path="/receipt-print/jobs/"+id;
  const opts=()=>({signal:AbortSignal.any([signal,AbortSignal.timeout(4500)])});
  let authorized=!!prior;
  const clear=()=>localStorage.removeItem(storageKey);
  const unknown=()=>new Error("ممکن است رسید به چاپگر صندوق رسیده باشد. صف چاپ رایانه را بررسی کنید. برای چاپ مجدد عمدی، «چاپ فاکتور / ذخیره PDF» در پروندهٔ فاکتور در دسترس است.");
  try {
    let result=prior ? await api.get<Job>(path,opts()) : await api.post<Job>(path,{invoiceId},opts());
    const until=Date.now()+(prior?3500:9000);
    let spoolDeadline:number|undefined;
    while(!signal.aborted) {
      if (result.state==="done") {clear();return "sent";}
      if (result.state==="unavailable") {clear();return "phone";}
      if (result.state==="unknown") throw unknown();
      if (result.state==="printing") spoolDeadline ??= Date.now()+6000;
      if (Date.now()>(spoolDeadline??until)) break;
      if (result.state==="ready" && !authorized) {
        localStorage.setItem(storageKey,id);
        authorized=true;
        result=await api.post<Job>(path+"/decision",{action:"release"},opts());
      } else {
        await wait(350);
        result=await api.get<Job>(path,opts());
      }
    }
  } catch(error) {
    if(signal.aborted) throw error;
  }
  signal.throwIfAborted();
  if(!authorized) return "phone";
  // Revoke a release atomically with the station's one-shot claim. A timeout is not a rejection.
  try {
    const final=await api.post<Job>(path+"/decision",{action:"withdraw"},opts());
    if(final.state==="unavailable") {clear();return "phone";}
    if(final.state==="done") {clear();return "sent";}
  } catch { /* The next attempt will look up this same job. */ }
  throw unknown();
}
