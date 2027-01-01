"use client";
import React, { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { RiCloseLargeLine } from "react-icons/ri";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { GetCurrentArray } from "@/lib/helpers";
import { ensureFreshCurrentArray } from "@/data/zarr/GetArray";
import { unwrapLonAxis, wrapLon180 } from "@/lib/lonWrap";
import { exitAnalysisMode } from "@/lib/exitAnalysisMode";
import { getDimAxis } from "@/hooks";
import { ArrayToTexture } from "@/gpu/textures";
import { useColormapStore } from "@/stores/ColormapStore";
import { NetCDF4 } from "@earthyscience/netcdf4-wasm";
import { NativeNetCDFClient } from "@/data/loaders/loadNativeNetCDF";
import { useLanguageStore } from "@/lib/i18n";
import { exitSparseCompositeIfActive } from "@/lib/sparseComposite";
import { withSuppressedPrefsSave } from "@/lib/persistPrefs";
import { showToast } from "@/lib/toast";

type DiffOp = "sub" | "rsub" | "pct" | "avg";

export const DiffModal = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const { showDiffModal, setShowDiffModal, setDiffMeta, diffMeta } = usePlotStore(
    useShallow((s) => ({
      showDiffModal: s.showDiffModal,
      setShowDiffModal: s.setShowDiffModal,
      setDiffMeta: s.setDiffMeta,
      diffMeta: s.diffMeta,
    }))
  );
  const { variable, dataShape, scalingFactors, valueScales } = useGlobalStore(
    useShallow((s) => ({
      variable: s.variable,
      dataShape: s.dataShape,
      scalingFactors: s.scalingFactors,
      valueScales: s.valueScales,
    }))
  );
  const { setAnalysisMode, setAnalysisArray } = useAnalysisStore(
    useShallow((s) => ({
      setAnalysisMode: s.setAnalysisMode,
      setAnalysisArray: s.setAnalysisArray,
    }))
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const clientRef = useRef<any>(null);

  const [fileNameB, setFileNameB] = useState<string>("");
  const [varsB, setVarsB] = useState<{ name: string; shape: number[]; dimensions: string[] }[]>([]);
  const [selectedVarB, setSelectedVarB] = useState<string>("");
  const [op, setOp] = useState<DiffOp>("sub");
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const closeClientB = () => {
    try { clientRef.current?.close?.(); } catch {}
    clientRef.current = null;
  };

  useEffect(() => {
    return () => {
      closeClientB();
    };
  }, []);

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setErrMsg(null);
    setBusy(true);
    closeClientB();
    try {
      const token = (window as any).browzarrDesktop?.apiToken as string | undefined;
      const nativePath = (file as any).path as string | undefined;
      let client: any;
      let meta: any[];
      if (token && nativePath) {
        const res = await fetch("/api/nc/open", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Browzarr-Token": token },
          body: JSON.stringify({ path: nativePath }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        client = new NativeNetCDFClient(data, token);
        meta = data.fullMetadata;
      } else {
        client = await NetCDF4.fromBlobLazy(file);
        meta = await client.getFullMetadata();
      }
      clientRef.current = client;
      const candidates = (meta || [])
        .filter((m: any) => Array.isArray(m?.shape) && m.shape.length >= 2)
        .map((m: any) => ({
          name: String(m.name),
          shape: m.shape.map(Number),
          dimensions: Array.isArray(m.dimensions)
            ? m.dimensions.map((d: any) => (typeof d === "string" ? d : String(d?.name ?? "")))
            : Array.isArray(m.dims)
              ? m.dims.map((d: any) => String(d?.name ?? ""))
              : [],
        }));
      setFileNameB(file.name);
      setVarsB(candidates);
      const exact = candidates.find((c) => c.name === variable) ?? candidates[0];
      setSelectedVarB(exact?.name ?? "");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExitDiff = () => {
    closeClientB();
    exitAnalysisMode();
    setShowDiffModal(false);
  };

  const handleExecuteDiff = async () => {
    if (!clientRef.current || !selectedVarB) return;
    // Restore original pre-composite shape/scales before computing diff so [1,ny,nx] never leaks
    exitSparseCompositeIfActive();
    setErrMsg(null);
    setBusy(true);
    try {
      // Ensure File A is hydrated for the active ndSlices timestep under Gear-1/1.5
      const hydratedA = (await ensureFreshCurrentArray()) as unknown;
      const rawA =
        hydratedA &&
        typeof (hydratedA as ArrayLike<number>).length === "number" &&
        (hydratedA as ArrayLike<number>).length > 0
          ? (hydratedA as ArrayLike<number>)
          : GetCurrentArray();
      const gsNow = useGlobalStore.getState();
      const curShape = [...gsNow.dataShape];
      const curFlipY = gsNow.flipY;
      if (!rawA || rawA.length === 0) {
        throw new Error(zh ? "当前数据集 A 没有已加载的数据" : "Dataset A has no loaded array");
      }

      const squeezeOnes = (shape: number[]): number[] => {
        const nonUnit = shape.filter((d) => d > 1);
        return nonUnit.length >= 2 ? nonUnit : shape.slice();
      };
      const shapesEqual = (a: number[], b: number[]): boolean =>
        a.length === b.length && a.every((v, i) => v === b[i]);

      const activeShapeA = squeezeOnes(curShape);
      const varMetaB = varsB.find((v) => v.name === selectedVarB);
      const shapeB = varMetaB?.shape ?? [];
      const totalB = shapeB.length > 0 ? shapeB.reduce((a, b) => a * b, 1) : 0;
      const { ndSlices } = useZarrStore.getState();

      // Support 4D / current slice comparison by slicing file B to match dataset A's active ndSlices/shape
      let rawB: ArrayLike<number> | null = null;
      let usedStartsB: number[] | null = null;
      let usedCountsB: number[] | null = null;
      let effShapeB: number[] = [...shapeB];
      if (
        (!shapesEqual(activeShapeA, squeezeOnes(shapeB)) || totalB !== rawA.length) &&
        shapeB.length > 0 &&
        typeof clientRef.current.getSlicedVariableArray === "function"
      ) {
        let starts: number[] | null = null;
        let counts: number[] | null = null;
        if (ndSlices.length === shapeB.length) {
          const s = shapeB.map((len, d) =>
            Math.max(0, Math.min(len - 1, Array.isArray(ndSlices[d]) ? ndSlices[d][0] : 0))
          );
          const c = shapeB.map((len, d) => {
            const end = Array.isArray(ndSlices[d]) ? ndSlices[d][1] : len;
            return Math.max(1, Math.min(len - s[d], end - s[d]));
          });
          if (c.reduce((a, b) => a * b, 1) === rawA.length && shapesEqual(activeShapeA, squeezeOnes(c))) {
            starts = s;
            counts = c;
          }
        }
        if (!starts && shapeB.length > activeShapeA.length) {
          const lead = shapeB.length - activeShapeA.length;
          if (activeShapeA.every((len, i) => shapeB[lead + i] === len)) {
            starts = shapeB.map((len, d) =>
              d < lead ? Math.max(0, Math.min(len - 1, Array.isArray(ndSlices[d]) ? ndSlices[d][0] : 0)) : 0
            );
            counts = shapeB.map((len, d) => (d < lead ? 1 : len));
          }
        }
        if (starts && counts) {
          rawB = await clientRef.current.getSlicedVariableArray(selectedVarB, starts, counts);
          usedStartsB = starts;
          usedCountsB = counts;
          effShapeB = counts;
        }
      }
      if (!rawB) {
        rawB = await clientRef.current.getVariableArray(selectedVarB);
      }
      if (!rawB || rawB.length === 0) throw new Error(zh ? "无法读取文件 B 的变量数据" : "Failed to read variable B");
      const effShapeBSqueezed = effShapeB.length > 0 ? squeezeOnes(effShapeB) : [];
      if (
        rawB.length !== rawA.length ||
        (effShapeBSqueezed.length > 0 && !shapesEqual(activeShapeA, effShapeBSqueezed))
      ) {
        throw new Error(
          zh
            ? `维度形状不一致：A=(${curShape.join("×")})，B=(${(effShapeB.length ? effShapeB : shapeB).join("×")})。请确保两份文件各轴维度顺序与大小一致。`
            : `Shape mismatch: A=(${curShape.join("×")}), B=(${(effShapeB.length ? effShapeB : shapeB).join("×")}). Ensure both files share matching axis dimensions.`
        );
      }

      // Check spatial grid alignment (latitude orientation + longitude 0..360 vs -180..180) and auto-align B
      let alignedB: ArrayLike<number> = rawB;
      if (curShape.length >= 2 && varMetaB && varMetaB.dimensions.length >= 2) {
        const ny = curShape[curShape.length - 2];
        const nx = curShape[curShape.length - 1];
        const latDimIdx = varMetaB.dimensions.length - 2;
        const lonDimIdx = varMetaB.dimensions.length - 1;
        const latDimName = varMetaB.dimensions[latDimIdx];
        const lonDimName = varMetaB.dimensions[lonDimIdx];
        const { yArray: latA, xArray: lonA } = getDimAxis();

        let needLatFlip = false;
        let lonRollCols = 0;

        if (latDimName && ny >= 2) {
          let latBFull: ArrayLike<number> | null = null;
          try {
            latBFull = await clientRef.current.getVariableArray(latDimName);
          } catch {
            latBFull = null;
          }
          if (latBFull && latBFull.length >= 2) {
            const latB =
              usedStartsB && usedCountsB && latBFull.length >= usedStartsB[latDimIdx] + usedCountsB[latDimIdx]
                ? Array.from({ length: usedCountsB[latDimIdx] }, (_, i) => Number(latBFull![usedStartsB![latDimIdx] + i]))
                : Array.from({ length: latBFull.length }, (_, i) => Number(latBFull![i]));
            if (latB.length === ny) {
              const flipYA =
                latA && latA.length >= 2
                  ? Number(latA[latA.length - 1]) < Number(latA[0])
                  : curFlipY;
              const flipYB = latB[latB.length - 1] < latB[0];
              if (flipYB !== flipYA) {
                needLatFlip = true;
              }
              if (latA && latA.length === ny) {
                const spanA = Math.abs(Number(latA[ny - 1]) - Number(latA[0]));
                const stepA = spanA / Math.max(1, ny - 1);
                const latTol = Math.max(0.5, stepA * 0.75);
                const sampleRows =
                  ny <= 8
                    ? Array.from({ length: ny }, (_, i) => i)
                    : [0, Math.floor(ny * 0.25), Math.floor(ny * 0.5), Math.floor(ny * 0.75), ny - 1];
                const latMatches = sampleRows.every((r) => {
                  const aVal = Number(latA[r]);
                  const bVal = latB[needLatFlip ? ny - 1 - r : r];
                  return Number.isFinite(aVal) && Number.isFinite(bVal) && Math.abs(bVal - aVal) <= latTol;
                });
                if (!latMatches) {
                  throw new Error(
                    zh
                      ? "文件 A 与文件 B 的纬度网格范围无法对齐，不能直接逐像元对比。"
                      : "Latitude grids of file A and file B do not match and cannot be aligned."
                  );
                }
              }
            }
          }
        }

        if (lonDimName && nx >= 2 && lonA && lonA.length === nx) {
          let lonBFull: ArrayLike<number> | null = null;
          try {
            lonBFull = await clientRef.current.getVariableArray(lonDimName);
          } catch {
            lonBFull = null;
          }
          if (lonBFull && lonBFull.length >= 2) {
            const lonB =
              usedStartsB && usedCountsB && lonBFull.length >= usedStartsB[lonDimIdx] + usedCountsB[lonDimIdx]
                ? Array.from({ length: usedCountsB[lonDimIdx] }, (_, i) => Number(lonBFull![usedStartsB![lonDimIdx] + i]))
                : Array.from({ length: lonBFull.length }, (_, i) => Number(lonBFull![i]));
            if (lonB.length === nx) {
              const uA = unwrapLonAxis(lonA);
              const uB = unwrapLonAxis(lonB);
              const spanA = Math.abs(uA.max - uA.min);
              const spanB = Math.abs(uB.max - uB.min);
              const stepA = spanA / Math.max(1, nx - 1);
              const lonTol = Math.max(0.5, stepA * 0.75);
              const sampleCols =
                nx <= 16
                  ? Array.from({ length: nx }, (_, i) => i)
                  : [
                      0,
                      Math.floor(nx * 0.125),
                      Math.floor(nx * 0.25),
                      Math.floor(nx * 0.5),
                      Math.floor(nx * 0.75),
                      Math.floor(nx * 0.875),
                      nx - 1,
                    ];
              const isShiftAligned = (shift: number) =>
                sampleCols.every((c) => {
                  const d = wrapLon180(lonB[(c + shift) % nx] - Number(lonA[c]));
                  return Number.isFinite(d) && Math.abs(d) <= lonTol;
                });

              if (!isShiftAligned(0)) {
                const isGlobalA = spanA >= 330;
                const isGlobalB = spanB >= 330;
                let foundShift = -1;
                if (isGlobalA && isGlobalB) {
                  const half = Math.round(nx / 2) % nx;
                  if (half > 0 && isShiftAligned(half)) {
                    foundShift = half;
                  } else {
                    let bestShift = -1;
                    let bestErr = Infinity;
                    for (let c = 0; c < nx; c++) {
                      const err = Math.abs(wrapLon180(lonB[c] - Number(lonA[0])));
                      if (err < bestErr) {
                        bestErr = err;
                        bestShift = c;
                      }
                    }
                    if (bestShift > 0 && isShiftAligned(bestShift)) {
                      foundShift = bestShift;
                    }
                  }
                }
                if (foundShift > 0) {
                  lonRollCols = foundShift;
                } else {
                  throw new Error(
                    zh
                      ? "文件 A 与文件 B 的经度网格无法对齐（经度范围或分辨率不匹配）。"
                      : "Longitude grids of file A and file B cannot be aligned (range or resolution mismatch)."
                  );
                }
              }
            }
          }
        }

        if (needLatFlip || lonRollCols > 0) {
          const sliceLen = ny * nx;
          const nz = sliceLen > 0 ? Math.floor(rawB.length / sliceLen) : 1;
          const remapped = new Float32Array(rawB.length);
          for (let z = 0; z < nz; z++) {
            const zOff = z * sliceLen;
            for (let r = 0; r < ny; r++) {
              const srcR = needLatFlip ? ny - 1 - r : r;
              const srcOff = zOff + srcR * nx;
              const dstOff = zOff + r * nx;
              for (let c = 0; c < nx; c++) {
                const srcC = lonRollCols > 0 ? (c + lonRollCols) % nx : c;
                remapped[dstOff + c] = rawB[srcOff + srcC];
              }
            }
          }
          alignedB = remapped;
          if (needLatFlip && lonRollCols > 0) {
            showToast(
              zh
                ? `已自动对齐文件 B 的纬度方向与经度循环偏移（+${lonRollCols} 列）以匹配文件 A`
                : `Auto-aligned file B latitude orientation and longitude roll (+${lonRollCols} cols) to match A`,
              "info"
            );
          } else if (needLatFlip) {
            showToast(
              zh ? "已自动对齐文件 B 的纬度方向以匹配基准文件 A" : "Auto-aligned file B latitude order to match baseline A",
              "info"
            );
          } else {
            showToast(
              zh
                ? `已自动循环对齐文件 B 的经度列（0..360 ↔ -180..180，偏移 ${lonRollCols} 列）`
                : `Auto-aligned file B longitude columns via cyclic roll (+${lonRollCols} cols)`,
              "info"
            );
          }
        }
      }

      const psNow = usePlotStore.getState();
      const origFieldMeta = psNow.origFieldMeta;
      const origScaling =
        origFieldMeta?.scaling ??
        psNow.diffMeta?.origScaling ??
        useAnalysisStore.getState().originalScalingFactor ??
        (gsNow.scalingFactors?.[0] ?? 0);
      const sf = Math.pow(10, origScaling);
      const out = new Float32Array(rawA.length);
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i < rawA.length; i++) {
        const a = rawA[i] * sf;
        const b = alignedB[i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
          out[i] = NaN;
          continue;
        }
        let v: number;
        if (op === "sub") v = a - b;
        else if (op === "rsub") v = b - a;
        else if (op === "pct") v = Math.abs(b) > 1e-8 ? ((a - b) / Math.abs(b)) * 100 : NaN;
        else v = (a + b) * 0.5;
        out[i] = v;
        if (Number.isFinite(v)) {
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
      }
      if (!Number.isFinite(minV) || !Number.isFinite(maxV) || minV === maxV) {
        minV = Number.isFinite(minV) ? minV - 1 : -1;
        maxV = Number.isFinite(maxV) ? maxV + 1 : 1;
      }

      // Preserve TRUE original field metadata (never save anomaly/balance metadata as orig!)
      const cm = useColormapStore.getState();
      const prevMeta = psNow.diffMeta ?? {
        labelA: variable ?? "A",
        labelB: `${fileNameB}:${selectedVarB}`,
        op,
        origMin: origFieldMeta?.minVal ?? gsNow.valueScales[0]?.minVal ?? 0,
        origMax: origFieldMeta?.maxVal ?? gsNow.valueScales[0]?.maxVal ?? 1,
        origScaling,
        origColormapName: origFieldMeta?.colormapName ?? cm.colormapName,
        origFlipColormap: origFieldMeta?.flipColormap ?? cm.flipColormap,
      };
      const opLabel = op === "sub" ? "A − B" : op === "rsub" ? "B − A" : op === "pct" ? "(A−B)/|B|%" : "(A+B)/2";

      setAnalysisArray(out);
      setAnalysisMode(true);
      useAnalysisStore.setState({
        analysisShape: [...curShape],
        analysisDepthRange: null,
        analysisDim: null,
        analysisInfo: { operation: opLabel, kernelOp: undefined } as any,
      });
      useGlobalStore.setState({
        valueScales: [{ minVal: minV, maxVal: maxV }],
        scalingFactors: [0],
      });
      usePlotStore.setState({
        selectedBasinId: 0,
        temporalMode: "raw",
        temporalSigMask: null,
        origFieldMeta: null,
        probePinned: false,
        probeInfo: null,
      });
      setDiffMeta({
        ...prevMeta,
        labelB: `${fileNameB}:${selectedVarB}`,
        op: opLabel,
      });

      // Auto-switch to diverging balance colormap & center zero for difference ops
      if (op !== "avg") {
        withSuppressedPrefsSave(() => {
          useColormapStore.getState().setColormapName("balance");
        });
        const sym = Math.max(Math.abs(minV), Math.abs(maxV));
        const origRange = maxV - minV;
        if (sym > 0 && origRange > 0) {
          usePlotStore.setState({
            cScale: origRange / (2 * sym),
            cOffset: -(-sym - minV) / (2 * sym),
          });
        }
      } else {
        usePlotStore.setState({ cScale: 1, cOffset: 0 });
      }
      // Upload the computed A−B Float32Array directly to GPU textures (matching active useF16Textures!)
      const { useF16Textures, setMainTextures } = useGlobalStore.getState();
      const newTextures = ArrayToTexture(
        { data: out, shape: curShape },
        { minVal: minV, maxVal: maxV },
        useF16Textures
      );
      if (newTextures) setMainTextures(newTextures);
      closeClientB();
      setShowDiffModal(false);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!showDiffModal) return null;

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/55 backdrop-blur-sm p-4"
      onClick={() => setShowDiffModal(false)}
    >
      <div
        className="w-full max-w-[460px] rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl p-5 space-y-4 text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border/80 pb-3">
          <div>
            <h2 className="text-sm font-semibold tracking-tight">
              {zh ? "双文件对比计算" : "Compare Two Files"}
            </h2>
            <p className="text-[11px] text-muted-foreground mt-0.5">
              {zh ? "计算同网格 NetCDF 变量差值、相对偏差或均值" : "Compute difference, relative change, or mean across two matching grids"}
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 rounded-full cursor-pointer text-muted-foreground hover:text-foreground"
            onClick={() => setShowDiffModal(false)}
            aria-label={zh ? "关闭" : "Close"}
          >
            <RiCloseLargeLine className="size-3.5" />
          </Button>
        </div>

        <div className="rounded-xl border border-border/70 bg-muted/40 px-3 py-2.5 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              {zh ? "基准数据 A" : "Baseline A"}
            </div>
            <div className="font-mono text-xs font-medium text-foreground mt-0.5 truncate tabular-nums">
              {variable ?? "—"} <span className="text-muted-foreground">({dataShape.join(" × ")})</span>
            </div>
          </div>
          <span className="px-2 py-0.5 rounded-full bg-primary/10 text-primary text-[10px] font-semibold shrink-0">A</span>
        </div>

        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-muted-foreground">
            {zh ? "对比文件 B (.nc)" : "Comparison File B (.nc)"}
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".nc,.nc4,.netcdf,.cdf"
            className="hidden"
            onChange={handleFilePick}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
            className="w-full rounded-xl border border-dashed border-border hover:border-primary/50 hover:bg-muted/40 px-3 py-3 text-left transition-all cursor-pointer flex items-center justify-between gap-2 disabled:opacity-50"
          >
            <span className="truncate font-mono text-[11px] text-foreground">
              {busy
                ? (zh ? "正在读取文件 B…" : "Loading file B…")
                : (fileNameB || (zh ? "点击选择本地 .nc 文件 B…" : "Click to select local .nc file B…"))}
            </span>
            <span className="px-2 py-0.5 rounded-md bg-secondary text-secondary-foreground text-[11px] font-medium shrink-0">
              {zh ? "浏览" : "Browse"}
            </span>
          </button>
        </div>

        {varsB.length > 0 && (
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-muted-foreground">
              {zh ? "文件 B 变量" : "Variable in B"}
            </div>
            <select
              value={selectedVarB}
              onChange={(e) => setSelectedVarB(e.target.value)}
              className="w-full h-8 rounded-lg bg-background border border-input px-2.5 text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring/50"
            >
              {varsB.map((v) => (
                <option key={v.name} value={v.name}>
                  {v.name} ({v.shape.join(" × ")})
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-muted-foreground">
            {zh ? "运算方式" : "Operation"}
          </div>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted/60 p-1">
            {([
              ["sub", zh ? "A − B 差值" : "A − B Diff"],
              ["rsub", zh ? "B − A 反向差值" : "B − A Reverse"],
              ["pct", zh ? "(A−B)/|B| %" : "(A−B)/|B| %"],
              ["avg", zh ? "(A + B)/2 均值" : "(A + B)/2 Mean"],
            ] as [DiffOp, string][]).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setOp(k)}
                className={`h-7 rounded-lg text-[11px] font-medium cursor-pointer transition-all ${
                  op === k
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {errMsg && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
            {errMsg}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/60">
          <div>
            {diffMeta && (
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-3 text-xs cursor-pointer"
                onClick={handleExitDiff}
              >
                {zh ? "退出对比" : "Exit Diff"}
              </Button>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" className="h-8 px-3 text-xs cursor-pointer" onClick={() => setShowDiffModal(false)}>
              {zh ? "取消" : "Cancel"}
            </Button>
            <Button
              variant="pink"
              size="sm"
              className="h-8 px-4 text-xs font-medium cursor-pointer"
              disabled={busy || !selectedVarB}
              onClick={handleExecuteDiff}
            >
              {zh ? "执行对比" : "Compute Diff"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};
