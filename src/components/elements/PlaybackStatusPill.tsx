"use client";

import React, { useEffect, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { usePlotStore, type PlaybackStatus } from "@/stores/PlotStore";
import { useLanguageStore } from "@/lib/i18n";

/**
 * Sleek bottom-right frosted-glass loading / buffering pill for multi-file playback
 * and background lookahead pre-warming. Fades out smoothly when idle.
 */
export const PlaybackStatusPill: React.FC = () => {
  const status = usePlotStore((s) => s.playbackStatus);
  const zh = useLanguageStore((s) => s.language === "zh");
  const [rendered, setRendered] = useState<PlaybackStatus | null>(status);
  const [visible, setVisible] = useState(Boolean(status));
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (status) {
      setRendered(status);
      setVisible(true);
    } else {
      setVisible(false);
      hideTimerRef.current = setTimeout(() => {
        setRendered(null);
      }, 220);
    }
    return () => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };
  }, [status]);

  if (!rendered) return null;

  const hasProgress =
    typeof rendered.cached === "number" &&
    typeof rendered.total === "number" &&
    rendered.total > 1;
  const pct = hasProgress
    ? Math.max(0, Math.min(100, Math.round((rendered.cached! / rendered.total!) * 100)))
    : null;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`fixed right-[72px] bottom-[44px] z-[63] pointer-events-none select-none transition-all duration-200 ease-out ${
        visible ? "opacity-100 translate-y-0" : "opacity-0 translate-y-1.5"
      }`}
    >
      <div className="relative overflow-hidden flex items-center gap-2 rounded-full border border-[var(--glass-border)] bg-[var(--glass-bg)] backdrop-blur-2xl px-3 py-1.5 text-[11px] text-popover-foreground shadow-[0_8px_24px_var(--glass-shadow)] max-w-[320px]">
        {rendered.loading ? (
          <Loader2 className="size-3.5 animate-spin text-sky-600 dark:text-sky-400 shrink-0" />
        ) : (
          <Check className="size-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
        )}
        <span className="truncate font-medium text-foreground/95">
          {rendered.label}
        </span>
        {hasProgress && (
          <span className="font-mono tabular-nums text-[10px] text-muted-foreground whitespace-nowrap shrink-0">
            {zh
              ? `(已缓存 ${rendered.cached}/${rendered.total})`
              : `(${rendered.cached}/${rendered.total} cached)`}
          </span>
        )}
        {pct !== null && (
          <span
            aria-hidden="true"
            className="absolute bottom-0 left-0 h-[2px] bg-sky-500/75 dark:bg-sky-400/80 transition-[width] duration-200"
            style={{ width: `${pct}%` }}
          />
        )}
      </div>
    </div>
  );
};
