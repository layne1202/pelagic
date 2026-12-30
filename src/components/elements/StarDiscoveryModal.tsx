"use client";

import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, Copy, Sparkles, X } from "lucide-react";
import { usePlotStore } from "@/stores/PlotStore";
import { useLanguageStore } from "@/lib/i18n";
import {
  EARTH_SCIENCE_STARS,
  getEarthScienceStarById,
  type EarthScienceStar,
} from "@/data/earthScienceStars";

export const PELAGIC_DISCOVERED_STARS_KEY = "pelagic_discovered_stars_v1";

const VALID_STAR_IDS = new Set(EARTH_SCIENCE_STARS.map((s) => s.id));

export function loadDiscoveredStarIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PELAGIC_DISCOVERED_STARS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const valid: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && VALID_STAR_IDS.has(item) && !seen.has(item)) {
        seen.add(item);
        valid.push(item);
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export function recordDiscoveredStarId(starId: string): string[] {
  const existing = loadDiscoveredStarIds();
  if (!VALID_STAR_IDS.has(starId)) return existing;
  const next = existing.includes(starId) ? existing : [...existing, starId];
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(PELAGIC_DISCOVERED_STARS_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota / private mode restrictions
    }
  }
  return next;
}

function formatCelestialCoord(star: EarthScienceStar): string {
  const lonAbs = Math.abs(star.celestialLonDeg);
  const lonHem = star.celestialLonDeg >= 0 ? "E" : "W";
  const latAbs = Math.abs(star.celestialLatDeg);
  const latHem = star.celestialLatDeg >= 0 ? "N" : "S";
  return `λ ${lonAbs}°${lonHem} · φ ${latAbs}°${latHem}`;
}

function formatYearForLang(year: string, zh: boolean): string {
  if (zh) return year;
  return year.replace("至今", "Present");
}

export const StarDiscoveryModal: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const discoveredStarId = usePlotStore((s) => s.discoveredStarId);
  const setDiscoveredStarId = usePlotStore((s) => s.setDiscoveredStarId);
  const [discoveredIds, setDiscoveredIds] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);

  const star = useMemo(() => getEarthScienceStarById(discoveredStarId), [discoveredStarId]);

  useEffect(() => {
    if (!star) return;
    setCopied(false);
    const updated = recordDiscoveredStarId(star.id);
    setDiscoveredIds(updated);
  }, [star]);

  // Catalog-ordered list of ONLY already-discovered star IDs (for ← / → revisiting)
  const orderedDiscoveredIds = useMemo(() => {
    const discoveredSet = new Set(discoveredIds);
    return EARTH_SCIENCE_STARS.filter((s) => discoveredSet.has(s.id)).map((s) => s.id);
  }, [discoveredIds]);

  if (!star || typeof document === "undefined") return null;

  const discoveredSet = new Set(orderedDiscoveredIds);
  const discoveredCount = orderedDiscoveredIds.length;
  const currentDiscoveredIdx = orderedDiscoveredIds.indexOf(star.id);
  const [sr, sg, sb] = star.rgb;
  const starTintRgba = `rgba(${sr}, ${sg}, ${sb}, 0.24)`;
  const starCoreRgb = `rgb(${sr}, ${sg}, ${sb})`;

  const handleStep = (delta: -1 | 1) => {
    if (orderedDiscoveredIds.length < 2 || currentDiscoveredIdx < 0) return;
    const nextIdx =
      (currentDiscoveredIdx + delta + orderedDiscoveredIds.length) % orderedDiscoveredIds.length;
    setDiscoveredStarId(orderedDiscoveredIds[nextIdx]);
  };

  const handleCopyCitation = async () => {
    const title = zh ? star.titleZh : star.titleEn;
    const pioneers = zh ? star.pioneersZh : star.pioneersEn;
    const impact = zh ? star.impactZh : star.impactEn;
    const yearDisplay = formatYearForLang(star.year, zh);
    const citation = zh
      ? `[${star.constellationCode}] ${title}（${yearDisplay}）— ${pioneers}。${impact}（发现于 Pelagic 地学星图）`
      : `[${star.constellationCode}] ${title} (${yearDisplay}) — ${pioneers}. ${impact} (Discovered in Pelagic Celestial Atlas)`;
    try {
      await navigator.clipboard.writeText(citation);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = citation;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center bg-[#020612]/72 backdrop-blur-md p-4 animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) setDiscoveredStarId(null);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="star-discovery-title"
        className="relative w-[min(548px,94vw)] max-h-[90vh] overflow-y-auto rounded-2xl border border-sky-300/20 bg-[#060c1a]/92 backdrop-blur-2xl text-slate-100 shadow-[0_24px_90px_rgba(2,8,24,0.85)] animate-in zoom-in-95 fade-in duration-200"
      >
        {/* Subtle top rim starlight sheen */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-[1.5px] bg-gradient-to-r from-transparent via-sky-300/75 to-transparent"
        />
        {/* Ambient Kelvin starlight aura matching this star's own spectral hue */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 -left-20 h-60 w-60 rounded-full blur-3xl opacity-55"
          style={{ background: `radial-gradient(circle, ${starTintRgba} 0%, transparent 72%)` }}
        />

        {/* Delicate custom inline SVG orbital arc & constellation watermark in header corner */}
        <svg
          aria-hidden="true"
          viewBox="0 0 180 120"
          className="pointer-events-none absolute top-0 right-0 h-32 w-48 text-sky-300/[0.13] select-none"
          fill="none"
        >
          <ellipse cx="148" cy="16" rx="92" ry="44" transform="rotate(-18 148 16)" stroke="currentColor" strokeWidth="0.8" />
          <ellipse cx="152" cy="18" rx="64" ry="26" transform="rotate(-18 152 18)" stroke="currentColor" strokeWidth="0.6" strokeDasharray="2 4" />
          <path d="M88 30 L114 48 L142 36 L160 62" stroke="currentColor" strokeWidth="0.7" />
          <circle cx="88" cy="30" r="1.6" fill="currentColor" />
          <circle cx="114" cy="48" r="2.2" fill="currentColor" />
          <circle cx="142" cy="36" r="1.5" fill="currentColor" />
          <circle cx="160" cy="62" r="1.8" fill="currentColor" />
          <path d="M114 42 L115.2 46.8 L120 48 L115.2 49.2 L114 54 L112.8 49.2 L108 48 L112.8 46.8 Z" fill="currentColor" opacity="0.9" />
        </svg>

        {/* Close button */}
        <button
          type="button"
          onClick={() => setDiscoveredStarId(null)}
          className="absolute top-3.5 right-3.5 z-10 inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer"
          aria-label={zh ? "关闭" : "Close"}
        >
          <X className="size-4" />
        </button>

        {/* Main plaque body */}
        <div className="relative px-6 pt-6 pb-5 space-y-5">
          {/* Celestial header: 4-point star emblem + catalog code + discipline pill */}
          <div className="flex flex-wrap items-center gap-2 pr-9">
            <span
              className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-sky-300/25 bg-sky-300/[0.08]"
              style={{ boxShadow: `0 0 18px ${starTintRgba}` }}
            >
              <svg viewBox="0 0 24 24" className="size-3.5" aria-hidden="true">
                <path
                  d="M12 2 L14.1 9.9 L22 12 L14.1 14.1 L12 22 L9.9 14.1 L2 12 L9.9 9.9 Z"
                  fill={starCoreRgb}
                />
              </svg>
            </span>
            <span className="font-mono text-[11px] tracking-[0.14em] uppercase text-sky-200/85">
              {star.constellationCode}
            </span>
            <span className="text-slate-600">·</span>
            <span className="inline-flex items-center rounded-full border border-sky-300/25 bg-sky-400/[0.10] px-2.5 py-0.5 text-[11px] font-medium text-sky-200">
              {zh ? star.fieldZh : star.fieldEn}
            </span>
          </div>

          {/* Authoritative title + year & pioneers */}
          <div className="space-y-2">
            <h2
              id="star-discovery-title"
              className="text-[22px] sm:text-2xl font-semibold tracking-tight text-white leading-snug"
            >
              {zh ? star.titleZh : star.titleEn}
            </h2>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-300/85">
              <span className="font-mono font-medium text-amber-200/90">
                {formatYearForLang(star.year, zh)}
              </span>
              <span className="text-slate-600">—</span>
              <span>{zh ? star.pioneersZh : star.pioneersEn}</span>
            </div>
            <div className="font-mono text-[10.5px] tracking-wider text-sky-300/55">
              {formatCelestialCoord(star)}
            </div>
          </div>

          {/* Story narrative */}
          <p className="text-[13.5px] leading-[1.78] text-slate-200/90">
            {zh ? star.summaryZh : star.summaryEn}
          </p>

          {/* Scientific Legacy glass callout */}
          <div className="rounded-xl border border-sky-300/18 bg-gradient-to-br from-sky-400/[0.08] via-sky-300/[0.04] to-transparent px-4 py-3.5 space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider uppercase text-sky-300/90">
              <Sparkles className="size-3 text-amber-300/90" />
              <span>
                {star.id === "pelagic-2026"
                  ? zh ? "项目理念" : "Project Vision"
                  : zh ? "地学意义" : "Scientific Legacy"}
              </span>
            </div>
            <p className="text-[13px] leading-relaxed text-slate-100/92">
              {zh ? star.impactZh : star.impactEn}
            </p>
          </div>
        </div>

        {/* Persistent Exploration Progress Footer */}
        <div className="relative border-t border-white/[0.08] bg-white/[0.02] px-6 py-4 space-y-3">
          {/* 10 star pips + progress readout */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ul
              className="flex items-center gap-1.5 list-none m-0 p-0"
              aria-label={zh ? "地学星辰探索进度" : "Earth-science star discovery progress"}
            >
              {EARTH_SCIENCE_STARS.map((item) => {
                const isFound = discoveredSet.has(item.id);
                const isCurrent = item.id === star.id;
                if (isFound) {
                  return (
                    <li key={item.id} className="flex items-center justify-center">
                      <button
                        type="button"
                        onClick={() => setDiscoveredStarId(item.id)}
                        title={zh ? item.titleZh : item.titleEn}
                        aria-label={zh ? item.titleZh : item.titleEn}
                        aria-current={isCurrent ? "true" : undefined}
                        className={`group relative flex h-5 w-5 items-center justify-center rounded-full transition-all cursor-pointer ${
                          isCurrent
                            ? "bg-amber-300/20 ring-1 ring-amber-300/75"
                            : "hover:bg-sky-300/15"
                        }`}
                      >
                        <span
                          className={`block rounded-full transition-transform ${
                            isCurrent
                              ? "h-2 w-2 bg-amber-300 shadow-[0_0_10px_rgba(252,211,77,0.95)] scale-110"
                              : "h-1.5 w-1.5 bg-sky-300/90 shadow-[0_0_6px_rgba(125,211,252,0.7)] group-hover:scale-125"
                          }`}
                        />
                      </button>
                    </li>
                  );
                }
                return (
                  <li
                    key={item.id}
                    title={zh ? "未探索的星辰" : "Undiscovered star"}
                    aria-label={zh ? "未探索的星辰" : "Undiscovered star"}
                    className="flex h-5 w-5 items-center justify-center"
                  >
                    <span className="block h-1.5 w-1.5 rounded-full bg-slate-600/65" />
                  </li>
                );
              })}
            </ul>

            <div className="flex items-center gap-2 text-[11.5px] font-medium text-slate-300/85 tabular-nums">
              <span>
                {zh
                  ? `已探索 ${discoveredCount} / ${EARTH_SCIENCE_STARS.length} 颗地学星辰`
                  : `Discovered ${discoveredCount} / ${EARTH_SCIENCE_STARS.length} Earth-Science Stars`}
              </span>
              {discoveredCount === EARTH_SCIENCE_STARS.length && (
                <span className="rounded-full border border-amber-300/35 bg-amber-300/12 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                  {zh ? "星图全亮 ✦" : "All Charted ✦"}
                </span>
              )}
            </div>
          </div>

          {/* Action bar: revisit already-discovered stars + copy citation */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            {discoveredCount >= 2 ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => handleStep(-1)}
                  className="inline-flex h-7 items-center gap-1 rounded-full border border-white/12 bg-white/[0.04] px-2.5 text-[11px] font-medium text-slate-200 hover:border-sky-300/35 hover:bg-sky-400/[0.10] transition-colors cursor-pointer"
                  aria-label={zh ? "上一颗已探索星辰" : "Previous discovered star"}
                >
                  <ChevronLeft className="size-3.5" />
                  <span>{zh ? "上一颗" : "Prev"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleStep(1)}
                  className="inline-flex h-7 items-center gap-1 rounded-full border border-white/12 bg-white/[0.04] px-2.5 text-[11px] font-medium text-slate-200 hover:border-sky-300/35 hover:bg-sky-400/[0.10] transition-colors cursor-pointer"
                  aria-label={zh ? "下一颗已探索星辰" : "Next discovered star"}
                >
                  <span>{zh ? "下一颗" : "Next"}</span>
                  <ChevronRight className="size-3.5" />
                </button>
              </div>
            ) : (
              <span className="text-[11px] text-slate-400/80">
                {zh
                  ? "旋转地球，双击深空星辰继续探索"
                  : "Orbit Earth and double-click distant stars to uncover more"}
              </span>
            )}

            <button
              type="button"
              onClick={handleCopyCitation}
              className="inline-flex h-7 items-center gap-1.5 rounded-full border border-white/12 bg-white/[0.05] px-3 text-[11px] font-medium text-slate-200 hover:border-sky-300/40 hover:bg-sky-400/[0.12] transition-colors cursor-pointer"
            >
              {copied ? (
                <Check className="size-3 text-emerald-400" />
              ) : (
                <Copy className="size-3 text-sky-300/85" />
              )}
              <span>{copied ? (zh ? "已复制" : "Copied") : zh ? "复制铭文" : "Copy Citation"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
