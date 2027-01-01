"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen, HardDrive, RefreshCw, Trash2, X, Zap } from "lucide-react";
import { usePlotStore } from "@/stores/PlotStore";
import { useLanguageStore } from "@/lib/i18n";
import { recordDiskCachePrefs } from "@/lib/persistPrefs";
import { showToast } from "@/lib/toast";

interface DiskCacheStatus {
  enabled: boolean;
  dir: string;
  isSsd?: boolean | null;
  recommendedSsdDir?: string | null;
  maxBytes: number;
  maxGB: number;
  effectiveMaxBytes: number;
  usedBytes: number;
  entryCount: number;
  pendingWrites: number;
  hits: number;
  subsliceHits: number;
  tilingHits: number;
  misses: number;
  bytesRead: number;
  bytesWritten: number;
  avgReadMs: number;
  freeDiskBytes: number;
  totalDiskBytes: number;
  writeDrops: number;
  lastError: string | null;
}

const SIZE_PRESETS_GB = [5, 10, 20, 35, 50] as const;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function getDesktopBridge(): any {
  if (typeof window === "undefined") return null;
  return (window as any).browzarrDesktop ?? null;
}

export const DiskCacheModal: React.FC = () => {
  const open = usePlotStore((s) => s.showDiskCacheModal);
  const setOpen = usePlotStore((s) => s.setShowDiskCacheModal);
  const zh = useLanguageStore((s) => s.language === "zh");

  const [status, setStatus] = useState<DiskCacheStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const apiPost = useCallback(async (endpoint: string, payload: Record<string, unknown> = {}) => {
    const bridge = getDesktopBridge();
    const token = bridge?.apiToken ?? "";
    if (!token) throw new Error(zh ? "仅桌面端支持本地 SSD 二级缓存" : "Local SSD cache is available in desktop builds only");
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Browzarr-Token": token,
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }, [zh]);

  const fetchStatus = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await apiPost("/api/nc/disk_cache/status");
      if (reqId !== reqIdRef.current) return;
      setStatus(data as DiskCacheStatus);
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [apiPost]);

  useEffect(() => {
    if (!open) return;
    void fetchStatus();
  }, [open, fetchStatus]);

  const applyConfig = useCallback(
    async (patch: { enabled?: boolean; maxGB?: number; dir?: string }) => {
      const reqId = ++reqIdRef.current;
      setBusy(true);
      setErrorMsg(null);
      try {
        const data = (await apiPost("/api/nc/disk_cache/config", patch)) as DiskCacheStatus;
        if (reqId !== reqIdRef.current) return;
        setStatus(data);
        const parsedMaxGB = Number(data.maxGB);
        const prefPatch: Partial<{ diskEnabled: boolean; diskMaxGB: number; diskDir: string }> = {
          diskEnabled: Boolean(data.enabled),
          diskMaxGB: Number.isFinite(parsedMaxGB) ? parsedMaxGB : 20,
        };
        // Only persist diskDir when the user explicitly chose or migrated a custom directory
        if (typeof patch.dir === "string" && patch.dir.trim()) {
          prefPatch.diskDir = data.dir || patch.dir.trim();
        }
        recordDiskCachePrefs(prefPatch);
        showToast(zh ? "已更新本地 SSD 缓存配置" : "Updated local SSD cache settings", "success");
      } catch (err) {
        if (reqId !== reqIdRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMsg(msg);
        showToast(msg, "warn");
      } finally {
        if (reqId === reqIdRef.current) setBusy(false);
      }
    },
    [apiPost, zh]
  );

  const handlePickDir = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge?.pickCacheDir || busy) return;
    setBusy(true);
    try {
      const picked = await bridge.pickCacheDir(status?.dir || "");
      if (typeof picked === "string" && picked.trim()) {
        await applyConfig({ dir: picked.trim() });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      showToast(msg, "warn");
    } finally {
      setBusy(false);
    }
  }, [applyConfig, busy, status?.dir]);

  const handleOpenDir = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge?.openCacheDir || !status?.dir) return;
    const res = await bridge.openCacheDir();
    if (res && !res.ok && res.error) {
      showToast(res.error, "warn");
    }
  }, [status?.dir]);

  const handleClear = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setBusy(true);
    setErrorMsg(null);
    try {
      const data = await apiPost("/api/nc/disk_cache/clear");
      if (reqId !== reqIdRef.current) return;
      if (data.status) setStatus(data.status as DiskCacheStatus);
      else await fetchStatus();
      showToast(
        zh
          ? `已清空磁盘缓存（释放 ${formatBytes(Number(data.freedBytes) || 0)}）`
          : `Cleared disk cache (freed ${formatBytes(Number(data.freedBytes) || 0)})`,
        "success"
      );
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      showToast(msg, "warn");
    } finally {
      if (reqId === reqIdRef.current) setBusy(false);
    }
  }, [apiPost, fetchStatus, zh]);

  if (!open) return null;

  const usedBytes = status?.usedBytes ?? 0;
  const effMax = Math.max(1, status?.effectiveMaxBytes || status?.maxBytes || 1);
  const usedPct = status?.enabled ? Math.min(100, Math.round((usedBytes / effMax) * 100)) : 0;
  const totalLookups = (status?.hits ?? 0) + (status?.misses ?? 0);
  const hitRatePct = totalLookups > 0 ? Math.round(((status?.hits ?? 0) / totalLookups) * 100) : null;

  return (
    <div
      className="fixed inset-0 z-[130] flex items-center justify-center bg-black/45 backdrop-blur-xs p-4"
      onClick={() => setOpen(false)}
      role="dialog"
      aria-modal="true"
      aria-label={zh ? "本地 SSD 二级缓存" : "Local SSD Disk L2 Cache"}
    >
      <div
        className="w-full max-w-[460px] rounded-2xl border border-[var(--glass-border)] bg-[var(--glass-bg)] backdrop-blur-2xl shadow-[0_24px_64px_var(--glass-shadow)] text-popover-foreground overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border/50">
          <div className="flex items-center gap-2.5">
            <span className="size-7 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center text-sky-600 dark:text-sky-400">
              <HardDrive className="size-4" />
            </span>
            <div>
              <h2 className="text-[13.5px] font-semibold leading-tight text-foreground">
                {zh ? "本地 SSD 二级缓存 (Disk L2)" : "Local SSD Cache (Disk L2)"}
              </h2>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {zh
                  ? "免解压持久化浮点块至本机高速固态，低内存实现 20–40 ms 秒开"
                  : "Persists decoded float32 slabs on local NVMe/SSD for ~20–40 ms reads with low RAM"}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void fetchStatus()}
              disabled={loading || busy}
              className="size-7 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors cursor-pointer disabled:opacity-40"
              title={zh ? "刷新状态" : "Refresh status"}
            >
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="size-7 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors cursor-pointer"
              aria-label={zh ? "关闭" : "Close"}
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        <div className="p-5 space-y-4 text-[12px]">
          {(errorMsg || status?.lastError) && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11.5px] text-rose-600 dark:text-rose-300">
              {errorMsg || status?.lastError}
            </div>
          )}

          {status?.isSsd === false && (
            <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2.5 text-[11.5px] text-amber-700 dark:text-amber-300 space-y-2">
              <div>
                {zh
                  ? "检测到当前缓存目录位于机械硬盘（HDD），读写速度受限且会与数据盘争抢磁头。强烈建议迁移到本机固态硬盘（SSD）分区以获得最佳加速体验。"
                  : "Current cache folder is on a mechanical HDD, which bottlenecks 3D volume streaming. Moving it to an SSD partition unlocks 10x+ faster reads."}
              </div>
              {status.recommendedSsdDir && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void applyConfig({ dir: status.recommendedSsdDir!, enabled: true })}
                  className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-[11px] font-medium cursor-pointer transition-colors disabled:opacity-40"
                >
                  <Zap className="size-3" />
                  {zh ? `一键切换至 SSD (${status.recommendedSsdDir})` : `Switch to SSD (${status.recommendedSsdDir})`}
                </button>
              )}
            </div>
          )}

          {/* Enable Toggle */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-muted/25 px-3.5 py-2.5">
            <div>
              <div className="font-medium text-foreground">
                {zh ? "启用本地 SSD 二级缓存" : "Enable Local SSD Cache"}
              </div>
              <div className="text-[11px] text-muted-foreground mt-0.5">
                {zh
                  ? "源文件修改时自动失效，重启软件依然生效；自动保留至少 2 GB 磁盘余量"
                  : "Auto-invalidates if source files change; survives restarts with ≥2 GB free-space floor"}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(status?.enabled)}
              disabled={busy || !status}
              onClick={() => void applyConfig({ enabled: !status?.enabled })}
              className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border transition-colors cursor-pointer disabled:opacity-40 ${
                status?.enabled
                  ? "bg-sky-500 border-sky-500"
                  : "bg-muted border-border"
              }`}
            >
              <span
                className={`pointer-events-none inline-block size-4 rounded-full bg-white shadow transition-transform mt-[1px] ${
                  status?.enabled ? "translate-x-[17px]" : "translate-x-[1px]"
                }`}
              />
            </button>
          </div>

          {/* Usage bar & telemetry */}
          {status && (
            <div className="rounded-xl border border-border/60 bg-muted/20 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between text-[11.5px]">
                <span className="text-muted-foreground">{zh ? "缓存已用空间" : "Cache Usage"}</span>
                <span className="font-mono tabular-nums font-medium text-foreground">
                  {formatBytes(usedBytes)} / {formatBytes(status.effectiveMaxBytes || status.maxBytes)}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-sky-500 transition-[width] duration-300"
                  style={{ width: `${usedPct}%` }}
                />
              </div>
              <div className="grid grid-cols-3 gap-2 pt-1 text-[11px]">
                <div className="rounded-lg bg-background/50 border border-border/40 px-2.5 py-1.5">
                  <div className="text-muted-foreground">{zh ? "缓存块" : "Cached Blobs"}</div>
                  <div className="font-mono tabular-nums font-semibold text-foreground mt-0.5">
                    {status.entryCount}
                    {status.pendingWrites > 0 && (
                      <span className="text-[10px] text-sky-500 ml-1">+{status.pendingWrites}</span>
                    )}
                  </div>
                </div>
                <div className="rounded-lg bg-background/50 border border-border/40 px-2.5 py-1.5">
                  <div className="text-muted-foreground flex items-center gap-1">
                    <Zap className="size-3 text-emerald-500" />
                    {zh ? "SSD 命中" : "SSD Hits"}
                  </div>
                  <div className="font-mono tabular-nums font-semibold text-foreground mt-0.5">
                    {status.hits}
                    {hitRatePct !== null && (
                      <span className="text-[10px] text-muted-foreground ml-1">({hitRatePct}%)</span>
                    )}
                  </div>
                </div>
                <div className="rounded-lg bg-background/50 border border-border/40 px-2.5 py-1.5">
                  <div className="text-muted-foreground">{zh ? "平均耗时" : "Avg Read"}</div>
                  <div className="font-mono tabular-nums font-semibold text-foreground mt-0.5">
                    {status.hits > 0 ? `${status.avgReadMs.toFixed(1)} ms` : "—"}
                  </div>
                </div>
              </div>
              {status.bytesRead > 0 && (
                <div className="text-[10.5px] text-muted-foreground flex items-center justify-between pt-0.5">
                  <span>
                    {zh
                      ? `本次会话已通过 SSD 加速读取 ${formatBytes(status.bytesRead)}`
                      : `Accelerated ${formatBytes(status.bytesRead)} from SSD this session`}
                  </span>
                  <span className="font-mono tabular-nums">
                    {zh ? `磁盘可用 ${formatBytes(status.freeDiskBytes)}` : `${formatBytes(status.freeDiskBytes)} free`}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Size Limit Selector */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">{zh ? "空间上限（超限自动覆盖最旧块）" : "Max Cache Limit (LRU Auto-Evict)"}</span>
              <span className="font-mono tabular-nums text-[11px] text-sky-600 dark:text-sky-400">
                {status ? `${Math.round(status.maxGB)} GB` : "20 GB"}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {SIZE_PRESETS_GB.map((gb) => {
                const active = status && Math.round(status.maxGB) === gb;
                return (
                  <button
                    key={gb}
                    type="button"
                    disabled={busy || !status}
                    onClick={() => void applyConfig({ maxGB: gb, enabled: true })}
                    className={`h-8 rounded-lg font-mono text-[11.5px] border transition-colors cursor-pointer disabled:opacity-40 ${
                      active
                        ? "bg-sky-500 text-white border-sky-500 font-semibold"
                        : "bg-muted/40 border-border/60 text-foreground hover:bg-muted"
                    }`}
                  >
                    {gb} GB
                  </button>
                );
              })}
            </div>
          </div>

          {/* Cache Folder */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="font-medium text-foreground">{zh ? "缓存目录" : "Cache Directory"}</span>
                {status?.isSsd === true && (
                  <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.2 text-[9.5px] font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                    SSD
                  </span>
                )}
                {status?.isSsd === false && (
                  <span className="rounded-full bg-amber-500/15 border border-amber-500/30 px-1.5 py-0.2 text-[9.5px] font-mono font-semibold text-amber-600 dark:text-amber-400">
                    HDD
                  </span>
                )}
              </div>
              {status?.freeDiskBytes ? (
                <span className="font-mono tabular-nums text-[10.5px] text-muted-foreground">
                  {zh ? `当前分区剩余 ${formatBytes(status.freeDiskBytes)}` : `${formatBytes(status.freeDiskBytes)} free on drive`}
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              <div
                className="flex-1 min-w-0 h-8 px-2.5 rounded-lg border border-border/60 bg-muted/30 flex items-center text-[11px] font-mono text-foreground/90 truncate"
                title={status?.dir || ""}
              >
                {status?.dir || "—"}
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePickDir()}
                className="h-8 px-2.5 rounded-lg border border-border/60 bg-muted/40 hover:bg-muted text-[11.5px] font-medium shrink-0 cursor-pointer transition-colors disabled:opacity-40"
              >
                {zh ? "更改…" : "Change…"}
              </button>
              <button
                type="button"
                disabled={!status?.dir}
                onClick={() => void handleOpenDir()}
                className="size-8 rounded-lg border border-border/60 bg-muted/40 hover:bg-muted inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors disabled:opacity-40"
                title={zh ? "在文件夹中打开" : "Open folder"}
              >
                <FolderOpen className="size-3.5" />
              </button>
            </div>
          </div>

          {/* Footer Actions */}
          <div className="flex items-center justify-between pt-2 border-t border-border/50">
            <button
              type="button"
              disabled={busy || !status || usedBytes === 0}
              onClick={() => void handleClear()}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-rose-600 dark:text-rose-400 text-[11.5px] font-medium cursor-pointer transition-colors disabled:opacity-40"
            >
              <Trash2 className="size-3.5" />
              {zh ? "清空缓存" : "Clear Cache"}
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="h-8 px-4 rounded-lg bg-foreground text-background hover:opacity-90 text-[11.5px] font-medium cursor-pointer transition-opacity"
            >
              {zh ? "完成" : "Done"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
