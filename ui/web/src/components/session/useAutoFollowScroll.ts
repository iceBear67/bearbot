import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface UseAutoFollowScrollOptions {
  /** 距离底部多少像素内视作跟随底部，默认 80。 */
  threshold?: number;
  /** 为 true 时暂停自动跟随滚动。 */
  paused?: boolean;
  /** 内容变化时用于触发滚动调整的依赖数组。 */
  deps: ReadonlyArray<unknown>;
}

export function useAutoFollowScroll<T extends HTMLElement = HTMLDivElement>({
  threshold = 80,
  paused = false,
  deps,
}: UseAutoFollowScrollOptions) {
  const [atBottom, setAtBottom] = useState(true);
  const scrollRef = useRef<T | null>(null);
  const autoFollowRef = useRef(true);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const preserveScrollRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
    autoFollowRef.current = nearBottom;
    setAtBottom(nearBottom);
  }, [threshold]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    autoFollowRef.current = true;
    setAtBottom(true);
    if (behavior === "auto") el.scrollTop = el.scrollHeight;
    else el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const enableAutoFollow = useCallback(() => {
    autoFollowRef.current = true;
    setAtBottom(true);
  }, []);

  const disableAutoFollow = useCallback(() => {
    autoFollowRef.current = false;
  }, []);

  const captureScrollPosition = useCallback(() => {
    const el = scrollRef.current;
    if (el) preserveScrollRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
  }, []);

  const contentRef = useCallback((node: HTMLElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pausedRef.current || !autoFollowRef.current || preserveScrollRef.current !== null) return;
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    observer.observe(node);
    observerRef.current = observer;
  }, []);

  useEffect(() => () => {
    observerRef.current?.disconnect();
    observerRef.current = null;
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (preserveScrollRef.current) {
      el.scrollTop = preserveScrollRef.current.scrollTop + Math.max(0, el.scrollHeight - preserveScrollRef.current.scrollHeight);
      preserveScrollRef.current = null;
      return;
    }
    if (pausedRef.current || !autoFollowRef.current) return;
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, paused]);

  return {
    scrollRef,
    contentRef,
    atBottom,
    onScroll,
    scrollToBottom,
    enableAutoFollow,
    disableAutoFollow,
    captureScrollPosition,
  };
}
