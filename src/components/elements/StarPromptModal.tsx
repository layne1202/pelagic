"use client";

import React from "react";
import { createPortal } from "react-dom";
import { Star, X } from "lucide-react";
import { usePlotStore } from "@/stores/PlotStore";
import { useLanguageStore } from "@/lib/i18n";
import { showToast } from "@/lib/toast";
import {
  PELAGIC_GITHUB_URL,
  dismissStarPromptLater,
  markUserStarred,
} from "@/lib/starPrompt";

/**
 * Minimalist centered GitHub Star reminder modal (v2 design).
 * Shown gently after positive milestones once eligibility, 30-day cooldown,
 * and 3-time lifetime cap rules are satisfied. Never includes a "Don't ask again" button.
 */
export const StarPromptModal: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const open = usePlotStore((s) => s.showStarPromptModal);

  if (!open || typeof document === "undefined") return null;

  const handleStarClick = () => {
    markUserStarred();
    showToast(
      zh ? "感谢支持 Pelagic！" : "Thank you for supporting Pelagic!",
      "success"
    );
  };

  const handleLater = () => {
    dismissStarPromptLater();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[95] flex items-center justify-center bg-[#020612]/50 backdrop-blur-[4px] p-4 animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleLater();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="star-prompt-title"
        className="relative w-[min(344px,92vw)] overflow-hidden rounded-[20px] border border-slate-900/[0.09] dark:border-white/[0.11] bg-white/[0.97] dark:bg-[#0e121c]/[0.94] backdrop-blur-2xl px-[26px] pt-8 pb-[22px] text-center text-slate-900 dark:text-slate-100 shadow-[0_24px_64px_-16px_rgba(15,23,42,0.22)] dark:shadow-[0_28px_80px_-14px_rgba(0,0,0,0.82)] animate-in zoom-in-95 fade-in duration-200"
      >
        {/* Soft warm starlight top-center aura */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-[72px] left-1/2 h-[140px] w-[210px] -translate-x-1/2 rounded-full"
          style={{
            background:
              "radial-gradient(circle, rgba(251,191,36,0.14) 0%, transparent 72%)",
          }}
        />

        {/* Quiet close button */}
        <button
          type="button"
          onClick={handleLater}
          className="absolute top-[13px] right-[13px] z-10 inline-flex h-[26px] w-[26px] items-center justify-center rounded-[7px] text-slate-400/80 hover:bg-slate-900/[0.06] hover:text-slate-700 dark:hover:bg-white/[0.08] dark:hover:text-slate-200 transition-colors cursor-pointer"
          aria-label={zh ? "关闭" : "Close"}
        >
          <X className="size-3.5" />
        </button>

        {/* Pelagic squircle icon + floating golden star badge */}
        <div className="relative mx-auto mb-[18px] h-[54px] w-[54px]">
          <img
            src="./pelagic-icon.png"
            alt="Pelagic"
            className="block h-[54px] w-[54px] rounded-[14px] object-cover shadow-[0_8px_20px_-8px_rgba(15,23,42,0.24)] ring-1 ring-slate-900/[0.07] dark:shadow-[0_10px_24px_-8px_rgba(0,0,0,0.65)] dark:ring-white/10"
          />
          <span
            aria-hidden="true"
            className="absolute -right-1 -bottom-1 flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 border-white dark:border-[#0e121c] bg-gradient-to-br from-amber-400 to-amber-600 shadow-[0_3px_10px_rgba(245,158,11,0.45)]"
          >
            <Star className="size-[11px] fill-amber-50 text-amber-50" />
          </span>
        </div>

        {/* Ultra-minimal copy */}
        <h2
          id="star-prompt-title"
          className="mb-[7px] text-[17px] font-semibold tracking-[-0.015em] leading-[1.35] text-slate-900 dark:text-slate-50"
        >
          {zh ? "你觉得 Pelagic 有帮助吗？" : "Finding Pelagic helpful?"}
        </h2>
        <p className="mb-[22px] text-[12.5px] leading-[1.55] text-slate-500 dark:text-slate-400">
          {zh
            ? "欢迎在 GitHub 点亮 Star 支持项目。"
            : "Support the project with a GitHub Star."}
        </p>

        {/* Primary Star CTA + borderless Later */}
        <div className="flex flex-col gap-1.5">
          <a
            href={PELAGIC_GITHUB_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleStarClick}
            className="group inline-flex h-[39px] w-full items-center justify-center gap-[7px] rounded-[11px] bg-slate-900 text-[13px] font-semibold text-white shadow-[0_8px_18px_-8px_rgba(15,23,42,0.42)] hover:bg-slate-800 dark:border dark:border-amber-400/45 dark:bg-gradient-to-b dark:from-amber-500/[0.22] dark:to-amber-600/[0.14] dark:text-amber-100 dark:shadow-[0_6px_18px_-6px_rgba(245,158,11,0.28)] dark:hover:border-amber-400/65 dark:hover:from-amber-500/[0.30] dark:hover:to-amber-600/[0.20] active:scale-[0.985] transition-all cursor-pointer"
          >
            <Star className="size-3.5 fill-amber-400 text-amber-400 transition-transform duration-200 group-hover:scale-110 group-hover:rotate-12" />
            <span>{zh ? "去 GitHub 点 Star" : "Star on GitHub"}</span>
          </a>

          <button
            type="button"
            onClick={handleLater}
            className="inline-flex h-8 w-full items-center justify-center rounded-[9px] text-[12px] font-medium text-slate-500 hover:bg-slate-900/[0.04] hover:text-slate-700 dark:text-slate-400/75 dark:hover:bg-white/[0.05] dark:hover:text-slate-200 transition-colors cursor-pointer"
          >
            {zh ? "稍后" : "Later"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
