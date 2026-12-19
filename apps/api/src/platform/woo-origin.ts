// The two named hosts are the approved aliases of this installation only.
// Choose before DNS/signing. Never derive a write target from a redirect.
export function wooOrigin(raw: string): string {
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password
      || raw.includes("?") || raw.includes("#") || url.hostname !== "www.labelmod.com") return raw;
  url.hostname = "labelmod.com";
  return url.href;
}
