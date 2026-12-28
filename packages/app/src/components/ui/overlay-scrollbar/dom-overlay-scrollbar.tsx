import React, { useCallback, useLayoutEffect, type RefObject } from "react";
import { OverlayScrollbar, useOverlayScrollbarMetrics } from "./overlay-scrollbar";

export function DomOverlayScrollbar({
  scrollContainerRef,
  onUserScrollUp,
}: {
  scrollContainerRef: RefObject<HTMLElement | null>;
  onUserScrollUp: () => void;
}) {
  const [metrics, reportMetrics] = useOverlayScrollbarMetrics();

  useLayoutEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;
    let frame: number | null = null;
    const scheduleMetrics = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        reportMetrics({
          offset: Math.max(0, scrollContainer.scrollTop),
          viewportSize: Math.max(0, scrollContainer.clientHeight),
          contentSize: Math.max(0, scrollContainer.scrollHeight),
        });
      });
    };
    scheduleMetrics();
    scrollContainer.addEventListener("scroll", scheduleMetrics, { passive: true });
    const observer = new ResizeObserver(scheduleMetrics);
    observer.observe(scrollContainer);
    const content = scrollContainer.firstElementChild;
    if (content) observer.observe(content);
    return () => {
      scrollContainer.removeEventListener("scroll", scheduleMetrics);
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollContainerRef, reportMetrics]);

  const scrollToOffset = useCallback(
    (offset: number) => {
      const scrollContainer = scrollContainerRef.current;
      if (scrollContainer) scrollContainer.scrollTop = offset;
    },
    [scrollContainerRef],
  );

  return (
    <OverlayScrollbar
      metrics={metrics}
      onScrollToOffset={scrollToOffset}
      onUserScrollUp={onUserScrollUp}
    />
  );
}
