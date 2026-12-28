"use client";

import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { X, Copy, Check, Star } from "lucide-react";
import { usePlotStore } from "@/stores/PlotStore";
import { useLanguageStore } from "@/lib/i18n";

export const ABOUT_DESCRIPTION_ZH =
  "面向大气海洋与地球科学领域的高性能 NetCDF4 / HDF5 / MAT 与 WebGPU 可视化二次开发的桌面端产品。";
export const ABOUT_DESCRIPTION_EN =
  "High-performance derivative desktop visualization product for atmospheric, marine, and Earth sciences, powered by NetCDF4 / HDF5 / MAT and WebGPU.";

export const AboutModal: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const open = usePlotStore((s) => s.showAboutModal);
  const setOpen = usePlotStore((s) => s.setShowAboutModal);
  const [copied, setCopied] = useState(false);

  const appVer = process.env.NEXT_PUBLIC_APP_VERSION || "0.14.0";

  const envInfo = useMemo(() => {
    if (typeof window === "undefined") return { platform: "—", ram: "—" };
    const bridge = (window as any).browzarrDesktop;
    const platMap: Record<string, string> = {
      win32: "Windows (x64)",
      darwin: "macOS",
      linux: "Linux",
    };
    const p = bridge?.platform ? (platMap[bridge.platform] || bridge.platform) : "Web Browser";
    const ram = bridge?.totalMemGB ? `${bridge.totalMemGB} GB` : "—";
    return { platform: p, ram };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setCopied(false);
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  const handleCopyDiag = async () => {
    const text = `Pelagic v${appVer}\nPlatform: ${envInfo.platform}\nRAM: ${envInfo.ram}\nEngine: WebGPU + native netCDF4/HDF5`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center bg-black/45 backdrop-blur-[3px] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="relative w-[min(390px,94vw)] rounded-2xl border border-border/70 bg-popover/95 backdrop-blur-2xl shadow-2xl overflow-hidden text-popover-foreground">
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="absolute top-3.5 right-3.5 h-7 w-7 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer transition-colors z-10"
          aria-label="Close"
        >
          <X className="size-4" />
        </button>

        {/* Hero */}
        <div className="relative px-6 pt-8 pb-6 flex flex-col items-center text-center bg-gradient-to-b from-sky-500/[0.06] via-transparent to-transparent">
          <div className="size-[76px] rounded-[20px] overflow-hidden shadow-[0_12px_32px_-8px_rgba(0,0,0,0.45)] ring-1 ring-white/10 mb-4 bg-background/40">
            <img src="./pelagic-icon.png" alt="Pelagic" className="w-full h-full object-cover" />
          </div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-semibold tracking-tight">Pelagic</h2>
            <span className="px-2 py-0.5 rounded-full text-[10.5px] font-mono font-medium bg-sky-500/12 text-sky-700 dark:text-sky-400 border border-sky-500/25">
              v{appVer}
            </span>
          </div>
          <p className="mt-2 text-xs text-muted-foreground leading-relaxed max-w-[310px]">
            {zh ? ABOUT_DESCRIPTION_ZH : ABOUT_DESCRIPTION_EN}
          </p>
        </div>

        {/* Spec card */}
        <div className="px-5 pb-5 space-y-3">
          <div className="rounded-xl border border-border/60 bg-muted/35 divide-y divide-border/50 text-xs">
            <div className="flex items-center justify-between px-3.5 py-2">
              <span className="text-muted-foreground">{zh ? "作者" : "Author"}</span>
              <span className="font-medium">{zh ? "Layne，Qian" : "Layne, Qian"}</span>
            </div>
            <div className="flex items-center justify-between px-3.5 py-2">
              <span className="text-muted-foreground">{zh ? "运行平台" : "Platform"}</span>
              <span className="font-mono text-[11px]">{envInfo.platform}</span>
            </div>
            <div className="flex items-center justify-between px-3.5 py-2">
              <span className="text-muted-foreground">{zh ? "系统内存" : "Memory"}</span>
              <span className="font-mono text-[11px] tabular-nums">{envInfo.ram}</span>
            </div>
            <div className="flex items-center justify-between px-3.5 py-2">
              <span className="text-muted-foreground">{zh ? "开发说明" : "Origin"}</span>
              <span className="font-medium text-[11px]">{zh ? "基于 Browzarr 二次开发" : "Based on Browzarr"}</span>
            </div>
            <div className="flex items-center justify-between px-3.5 py-2">
              <span className="text-muted-foreground">{zh ? "开源许可" : "License"}</span>
              <span className="font-mono text-[11px]">Apache-2.0</span>
            </div>
          </div>

          <div className="flex flex-wrap justify-center gap-1.5">
            {["WebGPU", "Three.js TSL", "netCDF4 / HDF5", "Electron"].map((tag) => (
              <span
                key={tag}
                className="px-2 py-0.5 rounded-md bg-muted/60 border border-border/50 text-[10px] font-mono text-muted-foreground"
              >
                {tag}
              </span>
            ))}
          </div>

          <div className="flex justify-center pt-0.5">
            <a
              href="https://github.com/layne1202/pelagic"
              target="_blank"
              rel="noopener noreferrer"
              className="group inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/[0.08] px-4 py-1.5 text-xs font-medium text-amber-700 dark:text-amber-300 shadow-[0_1px_12px_rgba(245,158,11,0.12)] hover:border-amber-400/55 hover:bg-amber-500/[0.16] hover:shadow-[0_4px_20px_rgba(245,158,11,0.22)] active:scale-[0.98] transition-all cursor-pointer"
            >
              <Star className="size-3.5 fill-amber-400/80 text-amber-500 dark:text-amber-300 transition-transform duration-200 group-hover:scale-110 group-hover:rotate-12" />
              <span>{zh ? "去 GitHub 点亮 Star" : "Star on GitHub"}</span>
            </a>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-border/50">
            <span className="text-[10.5px] text-muted-foreground">© 2026 Layne, Qian</span>
            <div className="flex items-center gap-1">
              <a
                href="https://github.com/layne1202/pelagic"
                target="_blank"
                rel="noopener noreferrer"
                title={zh ? "访问 GitHub 仓库" : "Visit GitHub Repository"}
                aria-label="GitHub"
                className="inline-flex items-center justify-center h-7 w-7 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer transition-colors"
              >
                <svg viewBox="0 0 24 24" className="size-4 fill-current" aria-hidden="true">
                  <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
                </svg>
              </a>
              <button
                type="button"
                onClick={handleCopyDiag}
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer transition-colors"
              >
                {copied ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3" />}
                {copied ? (zh ? "已复制" : "Copied") : (zh ? "复制环境信息" : "Copy Diagnostics")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
