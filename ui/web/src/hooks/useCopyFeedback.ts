import { useCallback, useEffect, useRef, useState } from "react";

export function useCopyFeedback<K = true>(timeoutMs = 1600) {
  const [copiedKey, setCopiedKey] = useState<K | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const copy = useCallback(
    async (text: string, key: K = true as K) => {
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        setCopiedKey(key);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopiedKey(null), timeoutMs);
      } catch {
        // Clipboard may be unavailable outside secure context.
      }
    },
    [timeoutMs],
  );

  return { copied: copiedKey !== null, copiedKey, copy };
}
