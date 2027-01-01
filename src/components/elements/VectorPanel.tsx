"use client";

import React, { useMemo, useRef, useState, useEffect } from "react";
import { RiCloseLargeLine } from "react-icons/ri";
import { Search, ChevronDown, Check } from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useLanguageStore } from "@/lib/i18n";

const U_RE = /^(u|uo|uvel|uwnd|u10|u_vel|u_wind|u_curr|taux|tau_x|eastward.*|zonal_wind.*)$/i;
const V_RE = /^(v|vo|vvel|vwnd|v10|v_vel|v_wind|v_curr|tauy|tau_y|northward.*|meridional_wind.*)$/i;

interface VarMetaItem {
  name: string;
  longName: string;
  shapeText: string;
  rank: number;
}

const SearchableVarSelect: React.FC<{
  label: string;
  value: string | null;
  autoValue: string;
  items: VarMetaItem[];
  zh: boolean;
  onChange: (val: string | null) => void;
}> = ({ label, value, autoValue, items, zh, onChange }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const boxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTimeout(() => inputRef.current?.focus(), 20);
    const onDocDown = (ev: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) => it.name.toLowerCase().includes(q) || it.longName.toLowerCase().includes(q)
    );
  }, [items, query]);

  const activeName = value ?? autoValue;

  return (
    <div ref={boxRef} className="relative space-y-0.5">
      <span className="text-[10.5px] text-muted-foreground">{label}</span>
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          setQuery("");
        }}
        className="w-full h-7 rounded-md border border-input bg-background/85 hover:bg-muted/50 px-2 flex items-center justify-between gap-1 text-[11px] font-mono cursor-pointer transition-colors"
      >
        <span className="truncate">
          {activeName || (zh ? "自动 / 未选" : "Auto / None")}
        </span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60" />
      </button>

      {open && (
        <div className="absolute left-0 right-0 top-[calc(100%+4px)] z-[120] rounded-lg border border-border bg-popover text-popover-foreground shadow-2xl overflow-hidden">
          <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-border/60 bg-muted/30">
            <Search className="size-3 text-muted-foreground shrink-0" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={zh ? "搜索变量名或说明…" : "Search var or name…"}
              className="w-full bg-transparent text-[11px] outline-none placeholder:text-muted-foreground/70"
            />
          </div>
          <div className="max-h-48 overflow-y-auto p-1 space-y-0.5">
            <button
              type="button"
              onClick={() => {
                onChange(null);
                setOpen(false);
              }}
              className={`w-full flex items-center justify-between px-2 py-1 rounded text-[11px] text-left cursor-pointer hover:bg-accent ${
                value === null ? "bg-accent/70 font-medium" : ""
              }`}
            >
              <span className="truncate">
                {zh ? `自动检测${autoValue ? ` (${autoValue})` : ""}` : `Auto${autoValue ? ` (${autoValue})` : ""}`}
              </span>
              {value === null && <Check className="size-3 shrink-0 text-primary" />}
            </button>
            {filtered.length === 0 ? (
              <div className="px-2 py-2 text-[10.5px] text-muted-foreground text-center">
                {zh ? "无匹配变量" : "No matches"}
              </div>
            ) : (
              filtered.map((it) => {
                const selected = value === it.name;
                return (
                  <button
                    key={it.name}
                    type="button"
                    onClick={() => {
                      onChange(it.name);
                      setOpen(false);
                    }}
                    className={`w-full flex items-center justify-between gap-1.5 px-2 py-1 rounded text-left cursor-pointer hover:bg-accent ${
                      selected ? "bg-accent/80 font-medium" : ""
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-[11px] truncate">{it.name}</div>
                      {it.longName && (
                        <div className="text-[9.5px] text-muted-foreground truncate">
                          {it.longName}
                        </div>
                      )}
                    </div>
                    <span className="font-mono text-[9.5px] text-muted-foreground/80 shrink-0">
                      {it.shapeText}
                    </span>
                    {selected && <Check className="size-3 shrink-0 text-primary" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export const VectorPanel = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    showVectorOverlay, plotType, vectorMode, vectorUName, vectorVName,
    vectorStride, vectorScale, vectorColor,
    setShowVectorOverlay, setVectorMode, setVectorUName, setVectorVName,
    setVectorStride, setVectorScale, setVectorColor,
  } = usePlotStore();
  const variables = useGlobalStore((s) => s.variables);
  const zMeta = useGlobalStore((s) => s.zMeta);

  const varItems = useMemo<VarMetaItem[]>(() => {
    const metaMap = new Map<string, any>();
    if (Array.isArray(zMeta)) {
      for (const m of zMeta as any[]) {
        if (m?.name) metaMap.set(m.name, m);
      }
    }
    return variables
      .map((v) => {
        const m = metaMap.get(v);
        const sh: number[] = Array.isArray(m?.shape) ? m.shape : [];
        return {
          name: v,
          longName: String(m?.attributes?.long_name ?? m?.attributes?.standard_name ?? ""),
          shapeText: sh.length > 0 ? sh.join("×") : "",
          rank: sh.length || 2,
        };
      })
      .filter((it) => it.rank >= 2);
  }, [variables, zMeta]);

  const autoU = useMemo(() => varItems.find((v) => U_RE.test(v.name))?.name ?? "", [varItems]);
  const autoV = useMemo(() => varItems.find((v) => V_RE.test(v.name))?.name ?? "", [varItems]);

  // Clear stale U/V selections if they no longer exist in the currently loaded dataset's variables
  useEffect(() => {
    if (vectorUName && !variables.includes(vectorUName)) {
      setVectorUName(null);
    }
    if (vectorVName && !variables.includes(vectorVName)) {
      setVectorVName(null);
    }
  }, [variables, vectorUName, vectorVName, setVectorUName, setVectorVName]);

  if (!showVectorOverlay) return null;

  const isUnsupportedView = plotType === "volume" || plotType === "point-cloud";

  return (
    <div className="fixed left-[68px] top-[84px] z-[58] w-[286px] max-h-[calc(100vh-254px)] overflow-visible rounded-xl border border-border bg-popover/95 backdrop-blur-xl shadow-2xl p-3 text-xs text-popover-foreground space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="font-semibold">{zh ? "矢量场叠加（箭头 / 流线）" : "Vector Field Overlay"}</span>
        <Button size="icon" variant="ghost" className="size-6 rounded-full cursor-pointer" onClick={() => setShowVectorOverlay(false)}>
          <RiCloseLargeLine className="size-3" />
        </Button>
      </div>
      {isUnsupportedView && (
        <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-[10.5px] leading-snug text-sky-800 dark:text-sky-300">
          {zh
            ? "矢量场 / 流线叠加显示在球面（Sphere）与平面地图（Flat）视图中；切换视图即可呈现。"
            : "Vector / streamline overlay is displayed on Sphere and Flat Map views."}
        </div>
      )}
      <div className="grid grid-cols-1 gap-2 text-[11px]">
        <SearchableVarSelect
          label={zh ? "U 分量（纬向）" : "U Component (Zonal)"}
          value={vectorUName}
          autoValue={autoU}
          items={varItems}
          zh={zh}
          onChange={setVectorUName}
        />
        <SearchableVarSelect
          label={zh ? "V 分量（经向）" : "V Component (Meridional)"}
          value={vectorVName}
          autoValue={autoV}
          items={varItems}
          zh={zh}
          onChange={setVectorVName}
        />
      </div>
      <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/60 p-0.5 text-[11px]">
        {(["arrows", "streamlines"] as const).map((m) => (
          <button
            key={m} type="button" onClick={() => setVectorMode(m)}
            className={`h-6 rounded-md font-medium cursor-pointer ${vectorMode === m ? "bg-background text-foreground shadow-sm" : "text-muted-foreground"}`}
          >
            {m === "arrows" ? (zh ? "箭头" : "Arrows") : (zh ? "流线" : "Streamlines")}
          </button>
        ))}
      </div>
      <label className="block space-y-1">
        <div className="flex justify-between text-[11px]"><span className="text-muted-foreground">{zh ? "抽样间隔" : "Stride"}</span><span className="font-mono">{vectorStride}</span></div>
        <input type="range" min={2} max={18} step={1} value={vectorStride} onChange={(e) => setVectorStride(Number(e.target.value))} className="w-full accent-primary cursor-pointer" />
      </label>
      <label className="block space-y-1">
        <div className="flex justify-between text-[11px]"><span className="text-muted-foreground">{zh ? "缩放长度" : "Scale"}</span><span className="font-mono">{vectorScale.toFixed(1)}×</span></div>
        <input type="range" min={0.3} max={3} step={0.1} value={vectorScale} onChange={(e) => setVectorScale(Number(e.target.value))} className="w-full accent-primary cursor-pointer" />
      </label>
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-muted-foreground">{zh ? "线条颜色" : "Color"}</span>
        <input type="color" value={vectorColor} onChange={(e) => setVectorColor(e.target.value)} className="w-8 h-6 rounded border border-border cursor-pointer bg-transparent" />
      </div>
      {!autoU && !vectorUName && (
        <p className="text-[10.5px] text-amber-700 dark:text-amber-400">
          {zh ? "未自动匹配到 u/v 分量，请在上方搜索选择" : "No u/v auto-detected; search & select above"}
        </p>
      )}
    </div>
  );
};
