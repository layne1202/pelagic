"use client";

import React from "react";
import { createPortal } from "react-dom";
import { X, Keyboard, Sparkles } from "lucide-react";
import { usePlotStore } from "@/stores/PlotStore";
import { useLanguageStore } from "@/lib/i18n";

export interface ShortcutRow {
  keys?: string[];
  keysZh?: string[];
  keysEn?: string[];
  labelZh: string;
  labelEn: string;
}

export const SHORTCUTS: ShortcutRow[] = [
  { keys: ["?"], labelZh: "打开 / 关闭快捷键速查", labelEn: "Toggle shortcuts sheet" },
  { keys: ["Ctrl", "K"], labelZh: "命令面板（快速跳转功能/变量）", labelEn: "Command palette" },
  { keys: ["Ctrl", "O"], labelZh: "打开本地 NetCDF 文件", labelEn: "Open local NetCDF file" },
  { keys: ["Ctrl", "Shift", "O"], labelZh: "打开多文件合并预览", labelEn: "Open multiple files (merge)" },
  { keys: ["Ctrl", "S"], labelZh: "保存工作区工程 (.bzproj)", labelEn: "Save workspace project (.bzproj)" },
  { keys: ["Ctrl", "Shift", "E"], labelZh: "导出高分辨率 PNG 图片", labelEn: "Export high-DPI PNG figure" },
  { keysZh: ["Ctrl", "右键拖拽"], keysEn: ["Ctrl", "Right-Drag"], labelZh: "平移主图视图", labelEn: "Pan / move main view" },
  { keys: ["Ctrl", "+ / - / 0"], labelZh: "放大 / 缩小 / 重置缩放", labelEn: "Zoom in / out / reset zoom" },
  { keys: ["R"], labelZh: "重置视图、切片、距平与色标范围", labelEn: "Reset view, slices & ranges" },
  { keys: ["Space"], labelZh: "播放 / 暂停时间或深度动画", labelEn: "Play / pause animation" },
  { keys: ["←", "→"], labelZh: "逐帧切换时间 / 深度层", labelEn: "Previous / next frame" },
  { keys: ["F11"], labelZh: "切换全屏模式", labelEn: "Toggle fullscreen" },
  { keys: ["Esc"], labelZh: "逐层关闭当前弹窗 / 退出全屏", labelEn: "Close active modal / exit fullscreen" },
];

const TIPS: { titleZh: string; titleEn: string; descZh: string; descEn: string }[] = [
  {
    titleZh: "双击变量名直接出图",
    titleEn: "Double-click variable to plot",
    descZh: "无需再点底部「绘图」按钮，快速预览 NetCDF 变量。",
    descEn: "Skips the parameter dialog and renders immediately.",
  },
  {
    titleZh: "右键 / Shift+左键平移地球",
    titleEn: "Right-drag / Shift+drag pan globe",
    descZh: "球心旋转轴保持不变，平移后仍沿真实地轴自转。",
    descEn: "Uses camera view offset so the globe still spins on its true axis.",
  },
  {
    titleZh: "点击色标单位即可换算",
    titleEn: "Click colorbar unit to convert",
    descZh: "自动筛选物理兼容的显示单位（如 K↔°C、m↔km）。",
    descEn: "Shows only dimensionally compatible display units.",
  },
  {
    titleZh: "拖放多个 .nc 文件",
    titleEn: "Drop multiple .nc files",
    descZh: "自动弹出合并预览，检查缺月、网格一致性与时间跨度。",
    descEn: "Opens pre-merge preview for time span, gaps & grid check.",
  },
];

export const ShortcutsModal: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const open = usePlotStore((s) => s.showShortcutsModal);
  const setOpen = usePlotStore((s) => s.setShowShortcutsModal);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/45 backdrop-blur-[3px] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="w-[min(520px,95vw)] max-h-[90vh] overflow-y-auto rounded-2xl border border-border/70 bg-popover/95 backdrop-blur-2xl shadow-2xl p-4 text-popover-foreground space-y-4">
        <div className="flex items-center justify-between border-b border-border/50 pb-2.5">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Keyboard className="size-4 text-sky-600 dark:text-sky-400" />
            <span>{zh ? "快捷键与隐藏操作" : "Keyboard Shortcuts & Tips"}</span>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="h-7 w-7 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer"
            aria-label="Close"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="space-y-1.5">
          {SHORTCUTS.map((row) => {
            const rowKeys = zh ? (row.keysZh ?? row.keys ?? []) : (row.keysEn ?? row.keys ?? []);
            return (
              <div
                key={row.labelEn}
                className="flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs hover:bg-muted/40 transition-colors"
              >
                <span className="text-foreground/90">{zh ? row.labelZh : row.labelEn}</span>
                <span className="flex items-center gap-1 shrink-0">
                  {rowKeys.map((k) => (
                    <kbd
                      key={k}
                      className="inline-flex min-w-[22px] h-5 items-center justify-center rounded border border-border/80 bg-background/80 px-1.5 text-[10.5px] font-mono font-medium text-foreground shadow-xs"
                    >
                      {k}
                    </kbd>
                  ))}
                </span>
              </div>
            );
          })}
        </div>

        <div className="border-t border-border/50 pt-3 space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            <Sparkles className="size-3.5 text-amber-600 dark:text-amber-400" />
            <span>{zh ? "实用技巧" : "Discovery Hints"}</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {TIPS.map((tip) => (
              <div
                key={tip.titleEn}
                className="rounded-xl border border-border/50 bg-background/50 px-2.5 py-2 space-y-0.5"
              >
                <div className="text-[11.5px] font-medium text-foreground">
                  {zh ? tip.titleZh : tip.titleEn}
                </div>
                <div className="text-[10.5px] leading-snug text-muted-foreground">
                  {zh ? tip.descZh : tip.descEn}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
