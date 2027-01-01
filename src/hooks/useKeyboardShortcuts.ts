"use client";
import { useEffect } from "react";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { performFullReset } from "@/lib/resetState";
import { detectVolumeAxisLayout } from "@/lib/axisOrientation";
import { dismissStarPromptLater } from "@/lib/starPrompt";

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return false;
}

interface CollapsedDimTarget {
  dimIdx: number;
  length: number;
  curIdx: number;
  fullShape: number[];
  rank: number;
}

function getCollapsedPlayDim(): CollapsedDimTarget | null {
  const g = useGlobalStore.getState();
  const z = useZarrStore.getState();
  const p = usePlotStore.getState();
  const meta = (g.zMeta as any[])?.find((m) => m?.name === g.variable);
  const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
  const rank = Math.max(fullShape.length, g.dimNames.length);
  if (rank < 3) return null;

  const mapped = [z.axisMapping.x, z.axisMapping.y, z.axisMapping.z].map((v) =>
    Number.isInteger(v) && v >= 0 && v < rank ? v : -1
  );
  const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !mapped.includes(i));
  const active = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));

  let preferred: CollapsedDimTarget | null = null;
  for (let d = 0; d < rank; d++) {
    if (active.includes(d)) continue;
    const len = fullShape[d] ?? g.dimArrays[d]?.length ?? 0;
    if (len <= 1) continue;
    const sl = z.ndSlices?.[d];
    const curIdx = Array.isArray(sl)
      ? Math.max(0, Math.min(len - 1, sl[0] ?? 0))
      : typeof sl === "number"
        ? Math.max(0, Math.min(len - 1, sl))
        : 0;
    const target: CollapsedDimTarget = { dimIdx: d, length: len, curIdx, fullShape, rank };
    if (p.playingCollapsedDim === d) return target;
    const layout = detectVolumeAxisLayout(g.dimNames[d] ?? "", g.dimUnits[d] ?? "");
    if (layout === "time") return target;
    if (!preferred) preferred = target;
  }
  return preferred;
}

function stepCollapsedDim(target: CollapsedDimTarget, delta: -1 | 1) {
  const z = useZarrStore.getState();
  const p = usePlotStore.getState();
  const nextIdx = ((target.curIdx + delta) % target.length + target.length) % target.length;
  const rank = Math.max(target.rank, z.ndSlices.length);
  const nextSlices: [number, number][] = Array.from({ length: rank }, (_, i) => {
    const existing = z.ndSlices[i];
    if (Array.isArray(existing)) return [existing[0], existing[1]];
    if (typeof existing === "number") return [existing, existing + 1];
    return [0, target.fullShape[i] ?? 1];
  });
  nextSlices[target.dimIdx] = [nextIdx, nextIdx + 1];
  p.setAnimate(false);
  p.setPlayingCollapsedDim(null);
  useZarrStore.setState((s) => ({
    ndSlices: nextSlices,
    isSilentFetching: true,
    silentReFetchNonce: s.silentReFetchNonce + 1,
  }));
}

/**
 * Global keyboard shortcuts for fast scientific inspection:
 * - R: full reset (camera, sections, slices, transect, ranges, CRS, diff)
 * - Space: play / pause animation (3D Z-axis or multi-file / 4D collapsed dimension)
 * - ArrowLeft / ArrowRight: step backward / forward 1 frame
 * - Ctrl+S / Cmd+S: save workspace project (.bzproj)
 * - Ctrl+Shift+E / Cmd+Shift+E: high-DPI PNG export
 * - Esc: centralized layered close for all modals/overlays/fullscreen
 */
export function useKeyboardShortcuts() {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "?") {
        if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        const p = usePlotStore.getState();
        p.setShowShortcutsModal(!p.showShortcutsModal);
        return;
      }

      if (e.key === "Escape") {
        const p = usePlotStore.getState();
        const a = useAnalysisStore.getState();
        // Let UpdateModal handle its own Escape so it can guard mid-download dismissal
        if (p.showUpdateModal) return;
        if (p.showStarPromptModal) {
          e.preventDefault();
          dismissStarPromptLater();
          return;
        }
        if (p.discoveredStarId) {
          e.preventDefault();
          p.setDiscoveredStarId(null);
          return;
        }
        if (p.pendingMultiFiles && p.pendingMultiFiles.length > 0) {
          e.preventDefault();
          p.setPendingMultiFiles(null);
          return;
        }
        if (p.showCommandPalette) {
          e.preventDefault();
          p.setShowCommandPalette(false);
          return;
        }
        if (p.showArrayGrid) {
          e.preventDefault();
          p.setShowArrayGrid(false);
          return;
        }
        if (p.showSplitCompare) {
          e.preventDefault();
          p.setShowSplitCompare(false);
          return;
        }
        if (p.showPythonExportModal) {
          e.preventDefault();
          p.setShowPythonExportModal(false);
          return;
        }
        const exEsc = useImageExportStore.getState();
        if (exEsc.keyFrameEditor) {
          e.preventDefault();
          exEsc.setKeyFrameEditor(false);
          return;
        }
        if (p.showDiskCacheModal) {
          e.preventDefault();
          p.setShowDiskCacheModal(false);
          return;
        }
        if (p.showAboutModal) {
          e.preventDefault();
          p.setShowAboutModal(false);
          return;
        }
        if (p.showFeedbackModal) {
          e.preventDefault();
          p.setShowFeedbackModal(false);
          return;
        }
        if (p.showShortcutsModal) {
          e.preventDefault();
          p.setShowShortcutsModal(false);
          return;
        }
        if (p.profileViewer?.active) {
          e.preventDefault();
          p.setProfileViewer({ varName: null, active: false });
          return;
        }
        if (p.showMetaModal) {
          e.preventDefault();
          p.setShowMetaModal(false);
          return;
        }
        if (p.showDiffModal) {
          e.preventDefault();
          p.setShowDiffModal(false);
          return;
        }
        if (a.showAnalysisPanel) {
          e.preventDefault();
          a.setShowAnalysisPanel(false);
          return;
        }
        if (p.showVectorOverlay) {
          e.preventDefault();
          p.setShowVectorOverlay(false);
          return;
        }
        if (p.showOceanPanel) {
          e.preventDefault();
          p.setShowOceanPanel(false);
          return;
        }
        if (p.showCrossSection) {
          e.preventDefault();
          p.closeCrossSection();
          return;
        }
        if (p.transectMode) {
          e.preventDefault();
          p.setTransectMode(false);
          return;
        }
        if (p.selectTS || p.selectProfile) {
          e.preventDefault();
          if (p.selectTS && p.selectProfile) {
            if (p.activePickTarget === "profile") {
              p.setSelectProfile(false);
            } else {
              p.setSelectTS(false);
            }
          } else if (p.selectTS) {
            p.setSelectTS(false);
          } else {
            p.setSelectProfile(false);
          }
          return;
        }
        if (p.probePinned) {
          e.preventDefault();
          p.setProbePinned(false);
          p.setProbeInfo(null);
          return;
        }
        // Exit fullscreen cleanly when no modal/overlay is open (works on both Landing & Plot views)
        (window as any).browzarrDesktop?.exitFullscreen?.();
        if (typeof document !== "undefined" && document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        }
        return;
      }

      const g = useGlobalStore.getState();
      if (!g.plotOn) return;

      // Ctrl+S / Cmd+S: Save workspace project (.bzproj)
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("browzarr:save-project"));
        return;
      }

      // Ctrl+Shift+E / Cmd+Shift+E: High-DPI static PNG export (always static, never fires MP4 even if Animation mode was open)
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === "e" || e.key === "E")) {
        e.preventDefault();
        const ex = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
          isExportingStatic?: boolean;
          triggerStaticPngExport?: () => void;
        };
        if (ex.isExportingVideo || ex.isExportingStatic) return;
        if (typeof ex.triggerStaticPngExport === "function") {
          ex.triggerStaticPngExport();
        } else {
          useImageExportStore.setState({ animate: false });
          ex.EnableExport();
          ex.ExportImg();
        }
        return;
      }

      if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;

      const ex = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
        isExportingStatic?: boolean;
      };
      if (ex.isExportingVideo || ex.isExportingStatic) return;

      const p = usePlotStore.getState();
      const a = useAnalysisStore.getState();
      const anyModalOpen =
        Boolean(p.discoveredStarId) ||
        Boolean(p.pendingMultiFiles && p.pendingMultiFiles.length > 0) ||
        Boolean(ex.keyFrameEditor) ||
        p.showShortcutsModal ||
        p.showMetaModal ||
        p.showDiffModal ||
        p.showCommandPalette ||
        p.showArrayGrid ||
        p.showSplitCompare ||
        p.showPythonExportModal ||
        p.showAboutModal ||
        p.showDiskCacheModal ||
        p.showStarPromptModal ||
        p.showUpdateModal ||
        p.showFeedbackModal ||
        a.showAnalysisPanel ||
        Boolean(p.profileViewer?.active);
      if (anyModalOpen) return;

      if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        performFullReset();
        return;
      }

      // Multi-file / 4D collapsed-dimension playback & stepping (works in Flat, Sphere & Volume without forcing Volume to Flat!)
      // Disabled while viewing a static temporal mean/trend/climatology overlay so Space/Arrows never step hidden time controls.
      const isStaticTemporalOverlay = Boolean(a.analysisMode && p.temporalMode !== "raw");
      const collapsedDim = isStaticTemporalOverlay ? null : getCollapsedPlayDim();
      const loadedZLen = !g.isFlat && g.dataShape.length >= 3 ? g.dataShape[0] : 1;
      const preferCollapsed =
        collapsedDim !== null &&
        (p.playingCollapsedDim !== null ||
          p.plotType === "volume" ||
          p.plotType === "point-cloud" ||
          loadedZLen <= 1);

      if (preferCollapsed && collapsedDim) {
        if (e.code === "Space") {
          e.preventDefault();
          p.setAnimate(false);
          p.setPlayingCollapsedDim(p.playingCollapsedDim === collapsedDim.dimIdx ? null : collapsedDim.dimIdx);
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          stepCollapsedDim(collapsedDim, 1);
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          stepCollapsedDim(collapsedDim, -1);
          return;
        }
      }

      if (g.isFlat || g.dataShape.length < 3) return;
      const zLen = g.dataShape[0] ?? 1;
      if (zLen <= 1) return;

      if (e.code === "Space") {
        e.preventDefault();
        if (!p.animate && (p.plotType === "volume" || p.plotType === "point-cloud")) {
          p.setPlotType("flat");
          p.setUseOrtho(true);
        }
        p.setAnimate(!p.animate);
        return;
      }

      const step = 1 / Math.max(zLen - 1, 1);
      if (e.key === "ArrowRight") {
        e.preventDefault();
        p.setAnimate(false);
        if (p.plotType === "volume" && p.showSliceZ) {
          p.setSliceZPos(Math.min(1, p.sliceZPos + step));
        } else {
          const next = p.animProg + step;
          p.setAnimProg(next > 1.0001 ? 0 : Math.min(1, next));
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        p.setAnimate(false);
        if (p.plotType === "volume" && p.showSliceZ) {
          p.setSliceZPos(Math.max(0, p.sliceZPos - step));
        } else {
          const prev = p.animProg - step;
          p.setAnimProg(prev < -0.0001 ? 1 : Math.max(0, prev));
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
