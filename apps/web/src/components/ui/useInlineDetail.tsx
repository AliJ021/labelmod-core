import { useCallback, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

// A reload can temporarily remove the selected row. Keep its editor mounted
// so unsaved input, pending requests and confirmation dialogs survive the reload.
export function useInlineDetail(key: string | null | undefined) {
  const [host] = useState(() => document.createElement("div"));
  const anchor = useRef<HTMLDivElement | null>(null);
  const fallback = useRef<HTMLDivElement | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    anchor.current = node;
    (node ?? fallback.current)?.appendChild(host);
  }, [host]);
  const attachFallback = useCallback((node: HTMLDivElement | null) => {
    fallback.current = node;
    if (!anchor.current) node?.appendChild(host);
  }, [host]);
  return {
    expandedRow: key ? { key, attach } : undefined,
    render: (detail: ReactNode) => detail && <>
      <div className="inline-detail-fallback" ref={attachFallback} />
      {createPortal(detail, host)}
    </>,
  };
}
