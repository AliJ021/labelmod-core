/** Keep the original digit alphabet. A deleted separator stays deleted so backspace can cross it. */
export function maskJalali(raw:string, previous:string):string {
  if (!/^[0-9۰-۹٠-٩/.\-]*$/.test(raw)) return raw;
  if (previous.endsWith("/") && raw===previous.slice(0,-1)) return raw;
  const parts=raw.replace(/[.-]/g,"/").split("/");
  // Preserve explicitly separated unpadded dates, including pasted legacy values.
  if (parts.length>1 && parts[1]!.length===1 && parts.length===3) return parts.join("/");
  const digits=parts.join("");
  if (digits.length>8) return raw;
  return digits.slice(0,4)+(digits.length>=4?"/":"")+digits.slice(4,6)+(digits.length>=6?"/":"")+digits.slice(6);
}
