"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, FileSpreadsheet, Maximize2, Minimize2, Sparkles, X } from "lucide-react";
import { useColormapStore } from "@/stores/ColormapStore";
import { evaluateColorMap } from "@/gpu/textures/colormap";
import { useLanguageStore } from "@/lib/i18n";
import { showToast } from "@/lib/toast";

export interface ContourSegment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface ContourLevelGroup {
  level: number;
  segments: ContourSegment[];
  labelAnchor: { x: number; y: number } | null;
}

/**
 * Samples Pelagic's active colormap into a fast 256-entry RGB lookup table (768 bytes).
 * Respects `flipColormap` and `discreteLevels`, with safe fallback to viridis.
 */
export function buildColormapLUT(
  colormapName: string,
  flipColormap = false,
  discreteLevels = 0
): Uint8Array {
  const lut = new Uint8Array(256 * 3);
  const levels = Math.floor(discreteLevels || 0);
  const palette = colormapName?.trim() || "Spectral";

  for (let i = 0; i < 256; i++) {
    let t = i / 255;
    if (levels >= 2) {
      const bin = Math.min(levels - 1, Math.floor(t * levels));
      t = levels > 1 ? bin / (levels - 1) : 0.5;
    }
    let rgb: [number, number, number];
    try {
      rgb = evaluateColorMap(t, palette, flipColormap);
    } catch {
      const g = Math.round(t * 255);
      rgb = [g, g, g];
    }
    lut[i * 3] = Math.max(0, Math.min(255, Math.round(rgb[0])));
    lut[i * 3 + 1] = Math.max(0, Math.min(255, Math.round(rgb[1])));
    lut[i * 3 + 2] = Math.max(0, Math.min(255, Math.round(rgb[2])));
  }
  return lut;
}

/**
 * Computes clean 1–2–5 nice numeric levels strictly inside (or spanning) `[minVal, maxVal]`.
 */
export function computeNiceLevels(
  minVal: number,
  maxVal: number,
  targetCount = 6,
  includeBounds = false
): number[] {
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return [];
  const span = maxVal - minVal;
  if (span <= 1e-15) return [minVal];
  const rawStep = span / Math.max(2, targetCount);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  const niceNorm = norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10;
  const step = niceNorm * mag;
  if (!Number.isFinite(step) || step <= 0) return [];

  const first = includeBounds
    ? Math.floor(minVal / step) * step
    : Math.ceil((minVal + step * 0.15) / step) * step;
  const last = includeBounds ? Math.ceil(maxVal / step) * step : maxVal - step * 0.15;

  const out: number[] = [];
  for (let v = first; v <= last + step * 1e-6 && out.length < 32; v += step) {
    const clean = Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(10));
    out.push(clean);
  }
  return out;
}

/**
 * Marching-squares contour segment extractor on a `[rows][cols]` matrix.
 * Skips cells containing any null/NaN corner so land/bathymetry masks never create spurious edges.
 * Coordinates are returned in continuous grid-index space `[0..cols-1] × [0..rows-1]`.
 */
export function extractMarchingSquaresContours(
  matrix: (number | null)[][],
  levels: number[]
): ContourLevelGroup[] {
  const rows = matrix.length;
  const cols = rows > 0 ? matrix[0].length : 0;
  if (rows < 2 || cols < 2 || levels.length === 0) return [];

  const interp = (va: number, vb: number, lvl: number): number => {
    const d = vb - va;
    if (Math.abs(d) < 1e-12) return 0.5;
    return Math.max(0, Math.min(1, (lvl - va) / d));
  };

  // Subsample very dense matrices (> 160 in either axis) so contours render smoothly at 60fps
  const rStep = rows > 160 ? Math.ceil(rows / 140) : 1;
  const cStep = cols > 160 ? Math.ceil(cols / 140) : 1;

  const groups: ContourLevelGroup[] = [];

  for (const level of levels) {
    const segments: ContourSegment[] = [];

    for (let r = 0; r < rows - 1; r += rStep) {
      const rNext = Math.min(rows - 1, r + rStep);
      const rowA = matrix[r];
      const rowB = matrix[rNext];
      for (let c = 0; c < cols - 1; c += cStep) {
        const cNext = Math.min(cols - 1, c + cStep);
        const v00 = rowA[c];
        const v10 = rowA[cNext];
        const v11 = rowB[cNext];
        const v01 = rowB[c];
        if (
          v00 === null ||
          v10 === null ||
          v11 === null ||
          v01 === null ||
          !Number.isFinite(v00) ||
          !Number.isFinite(v10) ||
          !Number.isFinite(v11) ||
          !Number.isFinite(v01)
        ) {
          continue;
        }

        const b0 = v00 >= level ? 1 : 0; // top-left
        const b1 = v10 >= level ? 2 : 0; // top-right
        const b2 = v11 >= level ? 4 : 0; // bottom-right
        const b3 = v01 >= level ? 8 : 0; // bottom-left
        const mask = b0 | b1 | b2 | b3;
        if (mask === 0 || mask === 15) continue;

        const dx = cNext - c;
        const dy = rNext - r;
        const top: [number, number] = [c + interp(v00, v10, level) * dx, r];
        const right: [number, number] = [cNext, r + interp(v10, v11, level) * dy];
        const bottom: [number, number] = [c + interp(v01, v11, level) * dx, rNext];
        const left: [number, number] = [c, r + interp(v00, v01, level) * dy];

        const addSeg = (p: [number, number], q: [number, number]) => {
          segments.push({ x0: p[0], y0: p[1], x1: q[0], y1: q[1] });
        };

        switch (mask) {
          case 1:
          case 14:
            addSeg(left, top);
            break;
          case 2:
          case 13:
            addSeg(top, right);
            break;
          case 3:
          case 12:
            addSeg(left, right);
            break;
          case 4:
          case 11:
            addSeg(right, bottom);
            break;
          case 5: {
            const center = 0.25 * (v00 + v10 + v11 + v01);
            if (center >= level) {
              addSeg(left, bottom);
              addSeg(top, right);
            } else {
              addSeg(left, top);
              addSeg(right, bottom);
            }
            break;
          }
          case 6:
          case 9:
            addSeg(top, bottom);
            break;
          case 7:
          case 8:
            addSeg(left, bottom);
            break;
          case 10: {
            const center = 0.25 * (v00 + v10 + v11 + v01);
            if (center >= level) {
              addSeg(left, top);
              addSeg(right, bottom);
            } else {
              addSeg(left, bottom);
              addSeg(top, right);
            }
            break;
          }
        }
      }
    }

    if (segments.length > 0) {
      // Pick an interior anchor segment near the middle of the domain for legible contour labeling
      let best = segments[Math.floor(segments.length / 2)];
      let bestScore = Infinity;
      const cx = (cols - 1) * 0.5;
      const cy = (rows - 1) * 0.5;
      const sampleStride = Math.max(1, Math.floor(segments.length / 40));
      for (let i = 0; i < segments.length; i += sampleStride) {
        const s = segments[i];
        const mx = (s.x0 + s.x1) * 0.5;
        const my = (s.y0 + s.y1) * 0.5;
        const nx = (mx - cx) / Math.max(1, cols);
        const ny = (my - cy) / Math.max(1, rows);
        const score = nx * nx + ny * ny;
        if (score < bestScore) {
          bestScore = score;
          best = s;
        }
      }
      groups.push({
        level,
        segments,
        labelAnchor: { x: (best.x0 + best.x1) * 0.5, y: (best.y0 + best.y1) * 0.5 },
      });
    }
  }

  return groups;
}

const PLAIN_NEGATIVE_NUMBER_RE = /^-(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function csvSafeCell(raw: string): string {
  const needsFormulaPrefix = /^[=+\-@\t\r]/.test(raw) && !PLAIN_NEGATIVE_NUMBER_RE.test(raw);
  const safe = needsFormulaPrefix ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1200);
}

export function export2DMatrixCsv(
  fileName: string,
  yAxisName: string,
  xLabels: string[],
  yLabels: string[],
  data: (number | null)[][]
): void {
  const header = [csvSafeCell(yAxisName), ...xLabels.map((l) => csvSafeCell(String(l)))].join(",");
  const rows: string[] = [header];
  for (let r = 0; r < data.length; r++) {
    const row = data[r];
    const cells = [csvSafeCell(String(yLabels[r] ?? r))];
    for (let c = 0; c < row.length; c++) {
      const v = row[c];
      cells.push(v !== null && Number.isFinite(v) ? String(v) : "");
    }
    rows.push(cells.join(","));
  }
  triggerBlobDownload(new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" }), fileName);
}

export function exportLineSeriesCsv(
  fileName: string,
  xName: string,
  yName: string,
  labels: string[],
  values: (number | null)[],
  stdValues?: (number | null)[]
): void {
  const hasStd = Boolean(stdValues && stdValues.some((s) => s !== null && Number.isFinite(s)));
  const header = hasStd
    ? `${csvSafeCell(xName)},${csvSafeCell(yName)},${csvSafeCell(`${yName}_std`)}`
    : `${csvSafeCell(xName)},${csvSafeCell(yName)}`;
  const rows: string[] = [header];
  for (let i = 0; i < labels.length; i++) {
    const v = values[i];
    const vStr = v !== null && v !== undefined && Number.isFinite(v) ? String(v) : "";
    if (hasStd) {
      const s = stdValues?.[i];
      const sStr = s !== null && s !== undefined && Number.isFinite(s) ? String(s) : "";
      rows.push(`${csvSafeCell(String(labels[i]))},${vStr},${sStr}`);
    } else {
      rows.push(`${csvSafeCell(String(labels[i]))},${vStr}`);
    }
  }
  triggerBlobDownload(new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" }), fileName);
}

function fmtCompact(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a === 0) return "0";
  if (a >= 1e6 || (a > 0 && a < 1e-3)) return v.toExponential(2);
  if (a >= 1000) return v.toFixed(0);
  if (a >= 10) return v.toFixed(Math.min(digits, 1));
  return v.toFixed(digits);
}

const ISO_DAY_RE = /^(\d{4}-\d{2})-(\d{2})/;

/**
 * Detects whether a time label array has sub-monthly / daily resolution (e.g. `YYYY-MM-DD`
 * with multiple days in the same month or consecutive steps < 25 days).
 */
export function detectDailyTimeLabels(labels?: string[]): boolean {
  if (!labels || labels.length < 2) return false;
  const seenYm = new Map<string, string>();
  let dayMatches = 0;
  let prevMs: number | null = null;
  let subMonthSteps = 0;
  let totalSteps = 0;
  for (let i = 0; i < labels.length; i++) {
    const lbl = labels[i];
    if (!lbl) continue;
    const m = ISO_DAY_RE.exec(lbl);
    if (!m) continue;
    dayMatches++;
    const ym = m[1];
    const dd = m[2];
    const existing = seenYm.get(ym);
    if (existing !== undefined && existing !== dd) return true;
    seenYm.set(ym, dd);
    const ms = Date.parse(`${ym}-${dd}T00:00:00Z`);
    if (Number.isFinite(ms)) {
      if (prevMs !== null) {
        const diffDays = Math.abs(ms - prevMs) / 86400000;
        if (diffDays > 0) {
          totalSteps++;
          if (diffDays < 25) subMonthSteps++;
        }
      }
      prevMs = ms;
    }
  }
  return dayMatches >= 2 && totalSteps > 0 && subMonthSteps >= totalSteps * 0.5;
}

export interface PhysicalAxisMapping {
  isValid: boolean;
  isNonUniform: boolean;
  ascending: boolean;
  min: number;
  max: number;
  span: number;
  values: number[];
  edges: number[];
}

export function isDepthAxisLabel(axisLabel: string): boolean {
  const low = (axisLabel || "").toLowerCase();
  return (
    low.includes("depth") ||
    low.includes("深") ||
    low.includes("dbar") ||
    low.includes("pressure") ||
    low.includes("气压")
  );
}

/**
 * Builds physical cell-edge geometry `[z_0, z_mid_1, ..., z_mid_{n-1}, z_{n-1}]`
 * for strictly monotonic numeric coordinates (e.g. non-uniform WOA / EN4 / CESM POP2 depths).
 */
export function buildPhysicalAxisMapping(rawValues: (number | null)[]): PhysicalAxisMapping {
  const n = rawValues.length;
  const invalid: PhysicalAxisMapping = {
    isValid: false,
    isNonUniform: false,
    ascending: true,
    min: 0,
    max: 1,
    span: 1,
    values: [],
    edges: [],
  };
  if (n < 2) return invalid;
  const vals = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const v = rawValues[i];
    if (v === null || v === undefined || !Number.isFinite(v)) return invalid;
    vals[i] = v;
  }
  let asc = true;
  let desc = true;
  let minStep = Infinity;
  let maxStep = 0;
  for (let i = 1; i < n; i++) {
    const d = vals[i] - vals[i - 1];
    if (d <= 0) asc = false;
    if (d >= 0) desc = false;
    const ad = Math.abs(d);
    if (ad < minStep) minStep = ad;
    if (ad > maxStep) maxStep = ad;
  }
  if (!asc && !desc) return invalid;
  const min = asc ? vals[0] : vals[n - 1];
  const max = asc ? vals[n - 1] : vals[0];
  const span = max - min;
  if (!Number.isFinite(span) || span <= 1e-12) return invalid;

  const edges = new Array<number>(n + 1);
  edges[0] = vals[0];
  for (let i = 1; i < n; i++) {
    edges[i] = 0.5 * (vals[i - 1] + vals[i]);
  }
  edges[n] = vals[n - 1];

  return {
    isValid: true,
    isNonUniform: minStep > 0 && maxStep / minStep > 1.05,
    ascending: asc,
    min,
    max,
    span,
    values: vals,
    edges,
  };
}

/** Maps a physical coordinate value to normalized [0, 1] fraction (0 = values[0], 1 = values[n-1]). */
export function physicalValueToFrac(z: number, mapping: PhysicalAxisMapping): number {
  if (!mapping.isValid) return 0;
  const frac = mapping.ascending
    ? (z - mapping.min) / mapping.span
    : (mapping.max - z) / mapping.span;
  return Math.max(0, Math.min(1, frac));
}

/** Maps a continuous row index r in [0, n-1] to normalized [0, 1] fraction in physical space. */
export function rowIndexToPhysicalFrac(r: number, mapping: PhysicalAxisMapping): number {
  const n = mapping.values.length;
  if (!mapping.isValid || n < 2) return n <= 1 ? 0.5 : Math.max(0, Math.min(1, r / (n - 1)));
  const clamped = Math.max(0, Math.min(n - 1, r));
  const lo = Math.floor(clamped);
  const hi = Math.min(n - 1, lo + 1);
  const t = clamped - lo;
  const z = mapping.values[lo] + t * (mapping.values[hi] - mapping.values[lo]);
  return physicalValueToFrac(z, mapping);
}

/** Inverse lookup: maps normalized fraction f in [0, 1] back to discrete row index r whose physical cell covers z. */
export function physicalFracToRowIndex(frac: number, mapping: PhysicalAxisMapping): number {
  const n = mapping.values.length;
  if (!mapping.isValid || n < 2) return 0;
  const f = Math.max(0, Math.min(1, frac));
  const z = mapping.ascending
    ? mapping.min + f * mapping.span
    : mapping.max - f * mapping.span;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const midEdge = mapping.edges[mid + 1];
    const goRight = mapping.ascending ? z >= midEdge : z <= midEdge;
    if (goRight) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function formatAxisCoord(
  val: number | null | undefined,
  label: string | undefined,
  axisLabel: string,
  isDailyTime = false
): string {
  const low = axisLabel.toLowerCase();
  if (val !== null && val !== undefined && Number.isFinite(val)) {
    if (low.includes("lat") || low.includes("纬")) {
      if (Math.abs(val) < 0.05) return "0°";
      return `${Math.abs(val).toFixed(Math.abs(val) % 1 < 0.05 ? 0 : 1)}°${val > 0 ? "N" : "S"}`;
    }
    if (low.includes("lon") || low.includes("经")) {
      let n = (((val + 180) % 360) + 360) % 360 - 180;
      if (n === -180 && val > 0) n = 180;
      if (Math.abs(n) < 0.05) return "0°";
      if (Math.abs(Math.abs(n) - 180) < 0.05) return "180°";
      return `${Math.abs(n).toFixed(Math.abs(n) % 1 < 0.05 ? 0 : 1)}°${n > 0 ? "E" : "W"}`;
    }
    if (low.includes("depth") || low.includes("深") || low.includes("dbar")) {
      return Math.abs(val) >= 100 || Math.abs(val - Math.round(val)) < 0.05
        ? `${Math.round(val)}`
        : val.toFixed(1);
    }
    if (low.includes("time") || low.includes("year") || low.includes("时间") || low.includes("年")) {
      if (label && /^\d{4}/.test(label)) {
        if (isDailyTime && /^\d{4}-\d{2}-\d{2}/.test(label)) return label.slice(0, 10);
        return label.slice(0, 7);
      }
      return val >= 1000 && val <= 3000 ? `${Math.round(val)}` : fmtCompact(val, 1);
    }
    return fmtCompact(val, 1);
  }
  if (label && (low.includes("time") || low.includes("year") || low.includes("时间") || low.includes("年"))) {
    if (/^\d{4}/.test(label)) {
      if (isDailyTime && /^\d{4}-\d{2}-\d{2}/.test(label)) return label.slice(0, 10);
      return label.slice(0, 7);
    }
  }
  return label ?? "";
}

function pickTickIndices(n: number, maxTicks = 5): number[] {
  if (n <= 0) return [];
  if (n === 1) return [0];
  const count = Math.min(n, Math.max(2, maxTicks));
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.round((i / (count - 1)) * (n - 1));
    if (out.length === 0 || out[out.length - 1] !== idx) out.push(idx);
  }
  return out;
}

/**
 * Renders a 2× publication-grade white-paper PNG of a scientific SVG (+ optional heatmap canvas).
 */
async function exportPublicationPng(params: {
  svgEl: SVGSVGElement | null;
  bitmapCanvas?: HTMLCanvasElement | null;
  plotRect?: { x: number; y: number; w: number; h: number };
  viewBoxW: number;
  viewBoxH: number;
  fileName: string;
  title?: string;
  subtitle?: string;
}): Promise<void> {
  const { svgEl, bitmapCanvas, plotRect, viewBoxW, viewBoxH, fileName, title, subtitle } = params;
  if (!svgEl || typeof document === "undefined") return;

  const scale = 2;
  const headerH = title ? (subtitle ? 42 : 28) : 10;
  const pad = 16;
  const outW = Math.round((viewBoxW + pad * 2) * scale);
  const outH = Math.round((viewBoxH + headerH + pad * 2) * scale);

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.scale(scale, scale);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, viewBoxW + pad * 2, viewBoxH + headerH + pad * 2);

  // Publication typography header
  if (title) {
    ctx.fillStyle = "#0f172a";
    ctx.font = "600 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText(title, pad, pad);
    if (subtitle) {
      ctx.fillStyle = "#475569";
      ctx.font = "400 10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(subtitle, pad, pad + 18);
    }
  }

  // Draw crisp heatmap bitmap underneath the SVG frame
  if (bitmapCanvas && plotRect) {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      bitmapCanvas,
      pad + plotRect.x,
      pad + headerH + plotRect.y,
      plotRect.w,
      plotRect.h
    );
    ctx.imageSmoothingEnabled = true;
  }

  // Clone SVG and normalize theme colors into publication print ink
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(viewBoxW));
  clone.setAttribute("height", String(viewBoxH));
  // Strip interactive crosshair group from static export
  clone.querySelectorAll("[data-export-ignore='true']").forEach((el) => el.remove());
  // Convert muted/foreground CSS classes to explicit crisp print colors
  clone.querySelectorAll("text").forEach((t) => {
    const cls = t.getAttribute("class") || "";
    if (!t.getAttribute("fill") || t.getAttribute("fill") === "currentColor") {
      t.setAttribute("fill", cls.includes("muted") ? "#334155" : "#0f172a");
    }
    if (cls.includes("font-mono")) {
      t.setAttribute("font-family", "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace");
    } else {
      t.setAttribute("font-family", "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif");
    }
  });
  clone.querySelectorAll("line, rect, path").forEach((el) => {
    if (el.getAttribute("stroke") === "currentColor") {
      el.setAttribute("stroke", "#334155");
    }
  });

  const serialized = new XMLSerializer().serializeToString(clone);
  const svgBlob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
  const svgUrl = URL.createObjectURL(svgBlob);

  try {
    await new Promise<void>((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        ctx.drawImage(img, pad, pad + headerH, viewBoxW, viewBoxH);
        resolve();
      };
      img.onerror = (err) => reject(err);
      img.src = svgUrl;
    });

    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/png", 1.0)
    );
    if (pngBlob) {
      triggerBlobDownload(pngBlob, fileName);
    }
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

export interface ScientificHeatmapChartProps {
  title: string;
  subtitle?: string;
  data: (number | null)[][];
  xValues: (number | null)[];
  xLabels?: string[];
  yValues: (number | null)[];
  yLabels?: string[];
  xAxisLabel: string;
  yAxisLabel: string;
  unit?: string;
  invertY?: boolean;
  colormapName?: string;
  flipColormap?: boolean;
  discreteLevels?: number;
  defaultContours?: boolean;
  diverging?: boolean;
  minVal?: number | null;
  maxVal?: number | null;
  height?: number;
  filePrefix?: string;
  allowModal?: boolean;
}

const HeatmapCore: React.FC<
  ScientificHeatmapChartProps & {
    isModal?: boolean;
    onOpenModal?: () => void;
    onCloseModal?: () => void;
    showContours: boolean;
    onToggleContours: () => void;
    yScaleMode: "physical" | "index";
    onToggleYScaleMode: () => void;
    physicalYMap: PhysicalAxisMapping;
    canTogglePhysicalY: boolean;
  }
> = ({
  title,
  subtitle,
  data,
  xValues,
  xLabels,
  yValues,
  yLabels,
  xAxisLabel,
  yAxisLabel,
  unit = "",
  invertY = false,
  colormapName: cmOverride,
  flipColormap: flipOverride,
  discreteLevels: discOverride,
  diverging = false,
  minVal: minOverride,
  maxVal: maxOverride,
  height = 248,
  filePrefix = "pelagic_2d_section",
  isModal = false,
  onOpenModal,
  onCloseModal,
  showContours,
  onToggleContours,
  yScaleMode,
  onToggleYScaleMode,
  physicalYMap,
  canTogglePhysicalY,
}) => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const storeColormap = useColormapStore((s) => s.colormapName);
  const storeFlip = useColormapStore((s) => s.flipColormap);
  const storeDiscrete = useColormapStore((s) => s.discreteLevels);

  const activeColormap = cmOverride ?? storeColormap;
  const activeFlip = flipOverride ?? storeFlip;
  const activeDiscrete = discOverride ?? storeDiscrete;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hover, setHover] = useState<{
    r: number;
    c: number;
    svgX: number;
    svgY: number;
  } | null>(null);

  const rows = data.length;
  const cols = rows > 0 ? data[0].length : 0;
  const usePhysicalY = Boolean(canTogglePhysicalY && yScaleMode === "physical" && physicalYMap.isValid);
  const xIsDaily = useMemo(() => detectDailyTimeLabels(xLabels), [xLabels]);
  const yIsDaily = useMemo(() => detectDailyTimeLabels(yLabels), [yLabels]);

  // Frame geometry (logical SVG viewBox coordinates)
  const vbW = isModal ? 780 : 490;
  const vbH = isModal ? 420 : height;
  const padL = 56;
  const padR = 64;
  const padT = 14;
  const padB = 38;
  const plotW = Math.max(80, vbW - padL - padR);
  const plotH = Math.max(60, vbH - padT - padB);

  const { vMin, vMax, validCount } = useMemo(() => {
    let mn = Infinity;
    let mx = -Infinity;
    let valid = 0;
    for (let r = 0; r < rows; r++) {
      const row = data[r];
      for (let c = 0; c < cols; c++) {
        const v = row[c];
        if (v !== null && Number.isFinite(v)) {
          valid++;
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
    }
    if (minOverride !== null && minOverride !== undefined && Number.isFinite(minOverride)) {
      mn = minOverride;
    }
    if (maxOverride !== null && maxOverride !== undefined && Number.isFinite(maxOverride)) {
      mx = maxOverride;
    }
    if (!Number.isFinite(mn) || !Number.isFinite(mx)) {
      return { vMin: 0, vMax: 1, validCount: valid };
    }
    if (diverging) {
      const sym = Math.max(Math.abs(mn), Math.abs(mx));
      return { vMin: -sym || -1, vMax: sym || 1, validCount: valid };
    }
    if (mn === mx) {
      const eps = Math.abs(mn) * 0.05 || 1;
      return { vMin: mn - eps, vMax: mx + eps, validCount: valid };
    }
    return { vMin: mn, vMax: mx, validCount: valid };
  }, [data, rows, cols, minOverride, maxOverride, diverging]);

  const lut = useMemo(
    () => buildColormapLUT(activeColormap, activeFlip, activeDiscrete),
    [activeColormap, activeFlip, activeDiscrete]
  );

  // Render crisp 2D matrix onto offscreen/onscreen canvas (supports true physical depth spacing)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || rows === 0 || cols === 0) return;
    const canvasH = usePhysicalY
      ? Math.min(1200, Math.max(rows * 2, Math.round(plotH * 2)))
      : rows;
    canvas.width = cols;
    canvas.height = canvasH;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const img = ctx.createImageData(cols, canvasH);
    const buf = img.data;
    const invSpan = vMax > vMin ? 255 / (vMax - vMin) : 0;

    if (usePhysicalY) {
      for (let py = 0; py < canvasH; py++) {
        const rawFrac = canvasH <= 1 ? 0.5 : py / (canvasH - 1);
        const frac = invertY ? rawFrac : 1 - rawFrac;
        const r = physicalFracToRowIndex(frac, physicalYMap);
        const row = data[r];
        const dstRowOff = py * cols * 4;
        for (let c = 0; c < cols; c++) {
          const v = row[c];
          const o = dstRowOff + c * 4;
          if (v === null || !Number.isFinite(v)) {
            const hatch = ((py + c) & 3) === 0 ? 221 : 235;
            buf[o] = hatch;
            buf[o + 1] = hatch;
            buf[o + 2] = hatch - 1;
            buf[o + 3] = 255;
          } else {
            const idx = Math.max(0, Math.min(255, Math.round((v - vMin) * invSpan)));
            buf[o] = lut[idx * 3];
            buf[o + 1] = lut[idx * 3 + 1];
            buf[o + 2] = lut[idx * 3 + 2];
            buf[o + 3] = 255;
          }
        }
      }
    } else {
      for (let r = 0; r < rows; r++) {
        // invertY=true: row 0 (0m surface) at top (py=0); invertY=false: row 0 (south/oldest) at bottom (py=rows-1)
        const py = invertY ? r : rows - 1 - r;
        const row = data[r];
        const dstRowOff = py * cols * 4;
        for (let c = 0; c < cols; c++) {
          const v = row[c];
          const o = dstRowOff + c * 4;
          if (v === null || !Number.isFinite(v)) {
            // Subtle micro-hatch light stone grey for NaN / bathymetry cells
            const hatch = ((py + c) & 3) === 0 ? 221 : 235;
            buf[o] = hatch;
            buf[o + 1] = hatch;
            buf[o + 2] = hatch - 1;
            buf[o + 3] = 255;
          } else {
            const idx = Math.max(0, Math.min(255, Math.round((v - vMin) * invSpan)));
            buf[o] = lut[idx * 3];
            buf[o + 1] = lut[idx * 3 + 1];
            buf[o + 2] = lut[idx * 3 + 2];
            buf[o + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }, [data, rows, cols, vMin, vMax, invertY, lut, usePhysicalY, physicalYMap, plotH]);

  const contours = useMemo(() => {
    if (!showContours || rows < 2 || cols < 2 || validCount === 0) return [];
    const levels = computeNiceLevels(vMin, vMax, isModal ? 8 : 6, false);
    return extractMarchingSquaresContours(data, levels);
  }, [showContours, data, rows, cols, validCount, vMin, vMax, isModal]);

  // Grid index -> SVG pixel mapping
  const colToSvgX = useCallback(
    (c: number) => padL + (cols <= 1 ? 0.5 : (c + 0.5) / cols) * plotW,
    [cols, plotW]
  );
  const rowToSvgY = useCallback(
    (r: number) => {
      const frac = usePhysicalY
        ? rowIndexToPhysicalFrac(r, physicalYMap)
        : rows <= 1
          ? 0.5
          : (r + 0.5) / rows;
      return invertY ? padT + frac * plotH : padT + (1 - frac) * plotH;
    },
    [rows, plotH, invertY, usePhysicalY, physicalYMap]
  );
  const physValToSvgY = useCallback(
    (val: number) => {
      const frac = physicalValueToFrac(val, physicalYMap);
      return invertY ? padT + frac * plotH : padT + (1 - frac) * plotH;
    },
    [plotH, invertY, physicalYMap]
  );

  // Colorbar gradient stops
  const cbarId = useMemo(
    () => `pelagic-cbar-${Math.random().toString(36).slice(2, 9)}`,
    []
  );
  const cbarStops = useMemo(() => {
    const out: { offset: string; color: string }[] = [];
    for (let i = 0; i <= 16; i++) {
      const frac = i / 16;
      const idx = Math.round((1 - frac) * 255); // top=max, bottom=min
      out.push({
        offset: `${(frac * 100).toFixed(1)}%`,
        color: `rgb(${lut[idx * 3]},${lut[idx * 3 + 1]},${lut[idx * 3 + 2]})`,
      });
    }
    return out;
  }, [lut]);

  const xTicks = useMemo(() => pickTickIndices(cols, isModal ? 7 : 5), [cols, isModal]);
  const yTicks = useMemo(() => pickTickIndices(rows, isModal ? 6 : 5), [rows, isModal]);
  const physicalYTicks = useMemo(() => {
    if (!usePhysicalY || !physicalYMap.isValid) return [];
    const eps = physicalYMap.span * 1e-6;
    const nice = computeNiceLevels(
      physicalYMap.min,
      physicalYMap.max,
      isModal ? 6 : 5,
      true
    ).filter((v) => v >= physicalYMap.min - eps && v <= physicalYMap.max + eps);
    if (nice.length >= 2) return nice;
    return [
      physicalYMap.min,
      physicalYMap.min + physicalYMap.span * 0.5,
      physicalYMap.max,
    ];
  }, [usePhysicalY, physicalYMap, isModal]);

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const el = svgRef.current;
    if (!el || rows === 0 || cols === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const sx = ((e.clientX - rect.left) / rect.width) * vbW;
    const sy = ((e.clientY - rect.top) / rect.height) * vbH;
    if (sx < padL || sx > padL + plotW || sy < padT || sy > padT + plotH) {
      setHover(null);
      return;
    }
    const fx = (sx - padL) / plotW;
    const fy = (sy - padT) / plotH;
    const c = Math.max(0, Math.min(cols - 1, Math.floor(fx * cols)));
    const r = usePhysicalY
      ? physicalFracToRowIndex(invertY ? fy : 1 - fy, physicalYMap)
      : invertY
        ? Math.max(0, Math.min(rows - 1, Math.floor(fy * rows)))
        : Math.max(0, Math.min(rows - 1, Math.floor((1 - fy) * rows)));
    setHover({ r, c, svgX: sx, svgY: sy });
  };

  const handleExportPng = async () => {
    await exportPublicationPng({
      svgEl: svgRef.current,
      bitmapCanvas: canvasRef.current,
      plotRect: { x: padL, y: padT, w: plotW, h: plotH },
      viewBoxW: vbW,
      viewBoxH: vbH,
      fileName: `${filePrefix}.png`,
      title,
      subtitle,
    });
    showToast(zh ? "已导出 2× 出版级 PNG 图像" : "Exported 2× publication PNG", "success");
  };

  const handleExportCsv = () => {
    const xl = Array.from({ length: cols }, (_, c) =>
      formatAxisCoord(xValues[c], xLabels?.[c], xAxisLabel, xIsDaily)
    );
    const yl = Array.from({ length: rows }, (_, r) =>
      formatAxisCoord(yValues[r], yLabels?.[r], yAxisLabel, yIsDaily)
    );
    export2DMatrixCsv(`${filePrefix}.csv`, yAxisLabel, xl, yl, data);
    showToast(zh ? "已导出二维矩阵 CSV" : "Exported 2D matrix CSV", "success");
  };

  const hoverVal = hover ? data[hover.r]?.[hover.c] : null;
  const hoverXText = hover
    ? formatAxisCoord(xValues[hover.c], xLabels?.[hover.c], xAxisLabel, xIsDaily)
    : "";
  const hoverYText = hover
    ? formatAxisCoord(yValues[hover.r], yLabels?.[hover.r], yAxisLabel, yIsDaily)
    : "";

  const leftPct = (padL / vbW) * 100;
  const topPct = (padT / vbH) * 100;
  const widthPct = (plotW / vbW) * 100;
  const heightPct = (plotH / vbH) * 100;

  return (
    <div className="rounded-xl border border-border/60 bg-background/60 p-2.5 space-y-2">
      {/* Crisp chart header + toolbar */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[11.5px] font-semibold text-foreground truncate">{title}</div>
          {subtitle && (
            <div className="text-[10px] font-mono tabular-nums text-muted-foreground truncate">
              {subtitle}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {canTogglePhysicalY && (
            <button
              type="button"
              data-y-scale-toggle="true"
              onClick={onToggleYScaleMode}
              title={
                zh
                  ? "切换真实物理深度比例 / 索引等距模式"
                  : "Toggle physical depth spacing vs equal-index spacing"
              }
              className={`h-6 px-2 rounded-md border text-[10px] font-medium cursor-pointer transition-colors inline-flex items-center ${
                usePhysicalY
                  ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "border-border/60 bg-muted/40 text-muted-foreground hover:text-foreground"
              }`}
            >
              <span>
                {usePhysicalY
                  ? zh
                    ? "物理深度"
                    : "Physical"
                  : zh
                    ? "索引等距"
                    : "Index"}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleContours}
            title={zh ? "切换等值线叠加" : "Toggle contour lines"}
            className={`h-6 px-2 rounded-md border text-[10px] font-medium cursor-pointer transition-colors inline-flex items-center gap-1 ${
              showContours
                ? "border-sky-500/50 bg-sky-500/15 text-sky-700 dark:text-sky-300"
                : "border-border/60 bg-muted/40 text-muted-foreground hover:text-foreground"
            }`}
          >
            <Sparkles className="size-2.5" />
            <span>{zh ? "等值线" : "Contours"}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleExportPng()}
            title={zh ? "导出 2× 白底出版级 PNG" : "Export 2× white-paper PNG"}
            className="h-6 px-1.5 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-[10px] font-mono text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center gap-1"
          >
            <Download className="size-2.5" />
            <span>PNG</span>
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            title={zh ? "导出 CSV 矩阵" : "Export matrix CSV"}
            className="h-6 px-1.5 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-[10px] font-mono text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center gap-1"
          >
            <FileSpreadsheet className="size-2.5" />
            <span>CSV</span>
          </button>
          {!isModal && onOpenModal && (
            <button
              type="button"
              onClick={onOpenModal}
              title={zh ? "放大查看" : "Expand figure"}
              className="h-6 w-6 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center justify-center"
            >
              <Maximize2 className="size-3" />
            </button>
          )}
          {isModal && onCloseModal && (
            <button
              type="button"
              onClick={onCloseModal}
              title={zh ? "收起" : "Close modal"}
              className="h-6 w-6 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center justify-center"
            >
              <Minimize2 className="size-3" />
            </button>
          )}
        </div>
      </div>

      {/* Layered HiDPI canvas + crisp SVG axes/contours/colorbar */}
      <div
        className="relative w-full rounded-lg border border-border/50 bg-muted/20 overflow-hidden"
        style={{ aspectRatio: `${vbW} / ${vbH}` }}
      >
        <canvas
          ref={canvasRef}
          style={{
            position: "absolute",
            left: `${leftPct}%`,
            top: `${topPct}%`,
            width: `${widthPct}%`,
            height: `${heightPct}%`,
            imageRendering: cols <= 80 && rows <= 60 ? "pixelated" : "auto",
          }}
          className="pointer-events-none"
        />

        <svg
          ref={svgRef}
          data-chart-svg="heatmap"
          viewBox={`0 0 ${vbW} ${vbH}`}
          className="relative z-10 w-full h-full block select-none cursor-crosshair"
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHover(null)}
        >
          <defs>
            <linearGradient id={cbarId} x1="0" y1="0" x2="0" y2="1">
              {cbarStops.map((s) => (
                <stop key={s.offset} offset={s.offset} stopColor={s.color} />
              ))}
            </linearGradient>
            <clipPath id={`${cbarId}-clip`}>
              <rect x={padL} y={padT} width={plotW} height={plotH} />
            </clipPath>
          </defs>

          {/* Contour overlay */}
          {showContours && contours.length > 0 && (
            <g data-contour-layer="true" clipPath={`url(#${cbarId}-clip)`}>
              {contours.map((grp) => {
                const d = grp.segments
                  .map(
                    (s) =>
                      `M${colToSvgX(s.x0).toFixed(1)},${rowToSvgY(s.y0).toFixed(1)}L${colToSvgX(s.x1).toFixed(1)},${rowToSvgY(s.y1).toFixed(1)}`
                  )
                  .join("");
                const lbl = fmtCompact(grp.level, 1);
                return (
                  <g key={grp.level}>
                    <path d={d} fill="none" stroke="#ffffff" strokeOpacity={0.55} strokeWidth={1.65} />
                    <path d={d} fill="none" stroke="#0f172a" strokeOpacity={0.82} strokeWidth={0.85} />
                    {grp.labelAnchor && (
                      <g
                        transform={`translate(${colToSvgX(grp.labelAnchor.x).toFixed(1)},${rowToSvgY(grp.labelAnchor.y).toFixed(1)})`}
                      >
                        <rect
                          x={-(lbl.length * 2.8 + 3)}
                          y={-6}
                          width={lbl.length * 5.6 + 6}
                          height={11}
                          rx={2.5}
                          fill="#ffffff"
                          fillOpacity={0.82}
                        />
                        <text
                          textAnchor="middle"
                          y={2.8}
                          fontSize={7.8}
                          fill="#0f172a"
                          className="font-mono font-medium"
                        >
                          {lbl}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>
          )}

          {/* Plot frame */}
          <rect
            x={padL}
            y={padT}
            width={plotW}
            height={plotH}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.45}
            strokeWidth={0.9}
          />

          {/* X ticks */}
          {xTicks.map((ci) => {
            const x = colToSvgX(ci);
            const txt = formatAxisCoord(xValues[ci], xLabels?.[ci], xAxisLabel, xIsDaily);
            return (
              <g key={`x-${ci}`}>
                <line
                  x1={x}
                  x2={x}
                  y1={padT + plotH}
                  y2={padT + plotH + 3.5}
                  stroke="currentColor"
                  strokeOpacity={0.5}
                  strokeWidth={0.85}
                />
                <text
                  x={x}
                  y={padT + plotH + 13}
                  textAnchor="middle"
                  fontSize={8.8}
                  className="fill-muted-foreground font-mono"
                >
                  {txt}
                </text>
              </g>
            );
          })}
          <text
            x={padL + plotW / 2}
            y={vbH - 6}
            textAnchor="middle"
            fontSize={9.5}
            className="fill-foreground font-medium"
          >
            {xAxisLabel}
          </text>

          {/* Y ticks (physical linear ticks when physical depth mode is active, else index ticks) */}
          {usePhysicalY
            ? physicalYTicks.map((zv) => {
                const y = physValToSvgY(zv);
                const txt = formatAxisCoord(zv, undefined, yAxisLabel, yIsDaily);
                return (
                  <g key={`yp-${zv}`}>
                    <line
                      x1={padL - 3.5}
                      x2={padL}
                      y1={y}
                      y2={y}
                      stroke="currentColor"
                      strokeOpacity={0.5}
                      strokeWidth={0.85}
                    />
                    <text
                      x={padL - 6}
                      y={y + 3}
                      textAnchor="end"
                      fontSize={8.8}
                      className="fill-muted-foreground font-mono"
                    >
                      {txt}
                    </text>
                  </g>
                );
              })
            : yTicks.map((ri) => {
                const y = rowToSvgY(ri);
                const txt = formatAxisCoord(yValues[ri], yLabels?.[ri], yAxisLabel, yIsDaily);
                return (
                  <g key={`y-${ri}`}>
                    <line
                      x1={padL - 3.5}
                      x2={padL}
                      y1={y}
                      y2={y}
                      stroke="currentColor"
                      strokeOpacity={0.5}
                      strokeWidth={0.85}
                    />
                    <text
                      x={padL - 6}
                      y={y + 3}
                      textAnchor="end"
                      fontSize={8.8}
                      className="fill-muted-foreground font-mono"
                    >
                      {txt}
                    </text>
                  </g>
                );
              })}
          <text
            transform={`translate(13, ${(padT + plotH / 2).toFixed(1)}) rotate(-90)`}
            textAnchor="middle"
            fontSize={9.5}
            className="fill-foreground font-medium"
          >
            {yAxisLabel}
          </text>

          {/* Right proportional colorbar */}
          <g>
            <rect
              x={padL + plotW + 10}
              y={padT}
              width={10}
              height={plotH}
              rx={2}
              fill={`url(#${cbarId})`}
              stroke="currentColor"
              strokeOpacity={0.35}
              strokeWidth={0.7}
            />
            {[0, 0.5, 1].map((f) => {
              const y = padT + f * plotH;
              const v = vMax - f * (vMax - vMin);
              return (
                <text
                  key={f}
                  x={padL + plotW + 24}
                  y={y + 3}
                  textAnchor="start"
                  fontSize={8.3}
                  className="fill-muted-foreground font-mono"
                >
                  {fmtCompact(v, 1)}
                </text>
              );
            })}
            {unit && (
              <text
                x={padL + plotW + 10}
                y={padT + plotH + 23}
                textAnchor="start"
                fontSize={7.8}
                className="fill-muted-foreground font-mono"
              >
                {unit.slice(0, 10)}
              </text>
            )}
          </g>

          {/* Interactive hover crosshair */}
          {hover && (
            <g data-export-ignore="true" className="pointer-events-none">
              <line
                x1={hover.svgX}
                x2={hover.svgX}
                y1={padT}
                y2={padT + plotH}
                stroke="#0ea5e9"
                strokeWidth={0.9}
                strokeDasharray="3 2"
              />
              <line
                x1={padL}
                x2={padL + plotW}
                y1={hover.svgY}
                y2={hover.svgY}
                stroke="#0ea5e9"
                strokeWidth={0.9}
                strokeDasharray="3 2"
              />
              <circle
                cx={hover.svgX}
                cy={hover.svgY}
                r={3}
                fill="#0ea5e9"
                stroke="#ffffff"
                strokeWidth={1.2}
              />
            </g>
          )}
        </svg>

        {/* Floating hover readout pill */}
        {hover && (
          <div className="pointer-events-none absolute top-1.5 left-1.5 z-20 rounded-md border border-border/70 bg-popover/95 backdrop-blur-md px-2 py-0.5 text-[10px] font-mono tabular-nums shadow-md text-popover-foreground">
            <span>{hoverXText}</span>
            <span className="mx-1 text-muted-foreground">·</span>
            <span>{hoverYText}</span>
            <span className="mx-1 text-muted-foreground">·</span>
            <span className="font-semibold text-sky-700 dark:text-sky-300">
              {hoverVal !== null && Number.isFinite(hoverVal)
                ? `${fmtCompact(hoverVal, 2)}${unit ? ` ${unit}` : ""}`
                : "NaN"}
            </span>
          </div>
        )}
      </div>
    </div>
  );
};

export const ScientificHeatmapChart: React.FC<ScientificHeatmapChartProps> = (props) => {
  const [showContours, setShowContours] = useState(Boolean(props.defaultContours));
  const [modalOpen, setModalOpen] = useState(false);

  const physicalYMap = useMemo(() => buildPhysicalAxisMapping(props.yValues), [props.yValues]);
  const canTogglePhysicalY = useMemo(
    () => Boolean(physicalYMap.isValid && isDepthAxisLabel(props.yAxisLabel)),
    [physicalYMap.isValid, props.yAxisLabel]
  );
  const [yScaleMode, setYScaleMode] = useState<"physical" | "index">(() =>
    physicalYMap.isValid && isDepthAxisLabel(props.yAxisLabel) && physicalYMap.isNonUniform
      ? "physical"
      : "index"
  );
  const userToggledYScaleRef = useRef(false);

  useEffect(() => {
    if (userToggledYScaleRef.current) return;
    setYScaleMode(
      canTogglePhysicalY && physicalYMap.isNonUniform ? "physical" : "index"
    );
  }, [canTogglePhysicalY, physicalYMap.isNonUniform]);

  const handleToggleYScaleMode = useCallback(() => {
    userToggledYScaleRef.current = true;
    setYScaleMode((m) => (m === "physical" ? "index" : "physical"));
  }, []);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen]);

  return (
    <>
      <HeatmapCore
        {...props}
        showContours={showContours}
        onToggleContours={() => setShowContours((v) => !v)}
        yScaleMode={yScaleMode}
        onToggleYScaleMode={handleToggleYScaleMode}
        physicalYMap={physicalYMap}
        canTogglePhysicalY={canTogglePhysicalY}
        onOpenModal={props.allowModal !== false ? () => setModalOpen(true) : undefined}
      />
      {modalOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            className="fixed inset-0 z-[180] flex items-center justify-center bg-black/45 backdrop-blur-sm p-4"
            onClick={() => setModalOpen(false)}
          >
            <div
              className="w-[min(860px,94vw)] rounded-2xl border border-border/70 bg-popover/95 backdrop-blur-2xl p-3.5 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-end mb-1.5">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  aria-label="Close"
                  className="h-6 w-6 rounded-full hover:bg-muted inline-flex items-center justify-center text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X className="size-3.5" />
                </button>
              </div>
              <HeatmapCore
                {...props}
                isModal
                showContours={showContours}
                onToggleContours={() => setShowContours((v) => !v)}
                yScaleMode={yScaleMode}
                onToggleYScaleMode={handleToggleYScaleMode}
                physicalYMap={physicalYMap}
                canTogglePhysicalY={canTogglePhysicalY}
                onCloseModal={() => setModalOpen(false)}
              />
            </div>
          </div>,
          document.body
        )}
    </>
  );
};

export interface ScientificLineBandChartProps {
  title: string;
  subtitle?: string;
  xValues: number[];
  xLabels?: string[];
  values: (number | null)[];
  stdValues?: (number | null)[];
  xAxisLabel: string;
  yAxisLabel: string;
  unit?: string;
  accentColor?: string;
  trend?: {
    slope: number;
    intercept: number;
    label?: string;
  } | null;
  height?: number;
  filePrefix?: string;
  allowModal?: boolean;
}

const LineBandCore: React.FC<
  ScientificLineBandChartProps & {
    isModal?: boolean;
    onOpenModal?: () => void;
    onCloseModal?: () => void;
  }
> = ({
  title,
  subtitle,
  xValues,
  xLabels,
  values,
  stdValues,
  xAxisLabel,
  yAxisLabel,
  unit = "",
  accentColor = "#0ea5e9",
  trend = null,
  height = 205,
  filePrefix = "pelagic_1d_curve",
  isModal = false,
  onOpenModal,
  onCloseModal,
}) => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const vbW = isModal ? 760 : 460;
  const vbH = isModal ? 340 : height;
  const padL = 56;
  const padR = 16;
  const padT = 14;
  const padB = 34;
  const plotW = Math.max(80, vbW - padL - padR);
  const plotH = Math.max(60, vbH - padT - padB);

  const n = Math.min(xValues.length, values.length);
  const xIsDaily = useMemo(() => detectDailyTimeLabels(xLabels), [xLabels]);
  const lineClipId = useMemo(
    () => `pelagic-lb-clip-${Math.random().toString(36).slice(2, 9)}`,
    []
  );

  const { xMin, xMax, yMin, yMax, yTicks, linePath, bandPaths } = useMemo(() => {
    let xLo = Infinity;
    let xHi = -Infinity;
    let yLo = Infinity;
    let yHi = -Infinity;

    for (let i = 0; i < n; i++) {
      const xv = xValues[i];
      const yv = values[i];
      if (Number.isFinite(xv)) {
        if (xv < xLo) xLo = xv;
        if (xv > xHi) xHi = xv;
      }
      if (yv !== null && Number.isFinite(yv)) {
        const s = stdValues?.[i];
        const sd = s !== null && s !== undefined && Number.isFinite(s) ? Math.abs(s) : 0;
        if (yv - sd < yLo) yLo = yv - sd;
        if (yv + sd > yHi) yHi = yv + sd;
      }
    }
    if (!Number.isFinite(xLo) || !Number.isFinite(xHi) || xLo === xHi) {
      xLo = 0;
      xHi = Math.max(1, n - 1);
    }
    if (!Number.isFinite(yLo) || !Number.isFinite(yHi)) {
      yLo = 0;
      yHi = 1;
    } else if (yLo === yHi) {
      const pad = Math.abs(yLo) * 0.08 || 1;
      yLo -= pad;
      yHi += pad;
    } else {
      const pad = (yHi - yLo) * 0.08;
      yLo -= pad;
      yHi += pad;
    }

    const toX = (x: number) => padL + ((x - xLo) / (xHi - xLo || 1)) * plotW;
    const toY = (y: number) => padT + (1 - (y - yLo) / (yHi - yLo || 1)) * plotH;

    let d = "";
    let pen = false;
    const bands: string[] = [];
    let segUpper: string[] = [];
    let segLower: string[] = [];

    const flushBand = () => {
      if (segUpper.length >= 2) {
        bands.push(`M${segUpper.join("L")}L${segLower.reverse().join("L")}Z`);
      }
      segUpper = [];
      segLower = [];
    };

    for (let i = 0; i < n; i++) {
      const xv = xValues[i];
      const yv = values[i];
      if (!Number.isFinite(xv) || yv === null || !Number.isFinite(yv)) {
        pen = false;
        flushBand();
        continue;
      }
      const px = toX(xv);
      const py = toY(yv);
      d += `${pen ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`;
      pen = true;

      const s = stdValues?.[i];
      if (s !== null && s !== undefined && Number.isFinite(s) && s > 0) {
        segUpper.push(`${px.toFixed(1)},${toY(yv + s).toFixed(1)}`);
        segLower.push(`${px.toFixed(1)},${toY(yv - s).toFixed(1)}`);
      } else {
        flushBand();
      }
    }
    flushBand();

    const ticks = computeNiceLevels(yLo, yHi, 4, false);
    const finalTicks = ticks.length >= 2 ? ticks : [yLo, (yLo + yHi) * 0.5, yHi];

    return {
      xMin: xLo,
      xMax: xHi,
      yMin: yLo,
      yMax: yHi,
      yTicks: finalTicks,
      linePath: d,
      bandPaths: bands,
    };
  }, [xValues, values, stdValues, n, plotW, plotH]);

  const toX = (x: number) => padL + ((x - xMin) / (xMax - xMin || 1)) * plotW;
  const toY = (y: number) => padT + (1 - (y - yMin) / (yMax - yMin || 1)) * plotH;
  const xTickIndices = useMemo(() => pickTickIndices(n, isModal ? 7 : 5), [n, isModal]);

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const el = svgRef.current;
    if (!el || n === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const sx = ((e.clientX - rect.left) / rect.width) * vbW;
    if (sx < padL || sx > padL + plotW) {
      setHoverIdx(null);
      return;
    }
    const targetX = xMin + ((sx - padL) / plotW) * (xMax - xMin);
    let bestI = 0;
    let bestDist = Infinity;
    for (let i = 0; i < n; i++) {
      const xv = xValues[i];
      if (!Number.isFinite(xv)) continue;
      const dist = Math.abs(xv - targetX);
      if (dist < bestDist) {
        bestDist = dist;
        bestI = i;
      }
    }
    setHoverIdx(bestI);
  };

  const handleExportPng = async () => {
    await exportPublicationPng({
      svgEl: svgRef.current,
      viewBoxW: vbW,
      viewBoxH: vbH,
      fileName: `${filePrefix}.png`,
      title,
      subtitle,
    });
    showToast(zh ? "已导出 2× 出版级 PNG 图像" : "Exported 2× publication PNG", "success");
  };

  const handleExportCsv = () => {
    const lbls = Array.from({ length: n }, (_, i) =>
      formatAxisCoord(xValues[i], xLabels?.[i], xAxisLabel, xIsDaily)
    );
    exportLineSeriesCsv(
      `${filePrefix}.csv`,
      xAxisLabel,
      unit ? `${yAxisLabel} (${unit})` : yAxisLabel,
      lbls,
      values,
      stdValues
    );
    showToast(zh ? "已导出曲线 CSV" : "Exported series CSV", "success");
  };

  const hVal = hoverIdx !== null ? values[hoverIdx] : null;
  const hStd = hoverIdx !== null ? stdValues?.[hoverIdx] : null;
  const hX = hoverIdx !== null ? xValues[hoverIdx] : null;

  return (
    <div className="rounded-xl border border-border/60 bg-background/60 p-2.5 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[11.5px] font-semibold text-foreground truncate">{title}</div>
          {subtitle && (
            <div className="text-[10px] font-mono tabular-nums text-muted-foreground truncate">
              {subtitle}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void handleExportPng()}
            title={zh ? "导出 2× 白底出版级 PNG" : "Export 2× white-paper PNG"}
            className="h-6 px-1.5 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-[10px] font-mono text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center gap-1"
          >
            <Download className="size-2.5" />
            <span>PNG</span>
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            title={zh ? "导出 CSV" : "Export CSV"}
            className="h-6 px-1.5 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-[10px] font-mono text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center gap-1"
          >
            <FileSpreadsheet className="size-2.5" />
            <span>CSV</span>
          </button>
          {!isModal && onOpenModal && (
            <button
              type="button"
              onClick={onOpenModal}
              title={zh ? "放大查看" : "Expand figure"}
              className="h-6 w-6 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center justify-center"
            >
              <Maximize2 className="size-3" />
            </button>
          )}
          {isModal && onCloseModal && (
            <button
              type="button"
              onClick={onCloseModal}
              title={zh ? "收起" : "Close modal"}
              className="h-6 w-6 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center justify-center"
            >
              <Minimize2 className="size-3" />
            </button>
          )}
        </div>
      </div>

      <div className="relative w-full rounded-lg border border-border/50 bg-muted/20 overflow-hidden">
        <svg
          ref={svgRef}
          data-chart-svg="lineband"
          viewBox={`0 0 ${vbW} ${vbH}`}
          className="w-full h-auto block select-none cursor-crosshair"
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHoverIdx(null)}
        >
          <defs>
            <clipPath id={lineClipId}>
              <rect x={padL} y={padT} width={plotW} height={plotH} />
            </clipPath>
          </defs>

          {/* Horizontal gridlines + Y ticks */}
          {yTicks.map((yv) => {
            const py = toY(yv);
            return (
              <g key={`gy-${yv}`}>
                <line
                  x1={padL}
                  x2={padL + plotW}
                  y1={py}
                  y2={py}
                  stroke="currentColor"
                  strokeOpacity={0.1}
                  strokeWidth={0.8}
                />
                <text
                  x={padL - 6}
                  y={py + 3}
                  textAnchor="end"
                  fontSize={8.8}
                  className="fill-muted-foreground font-mono"
                >
                  {fmtCompact(yv, 1)}
                </text>
              </g>
            );
          })}

          <g clipPath={`url(#${lineClipId})`}>
            {/* ±1σ translucent band */}
            {bandPaths.map((bp, idx) => (
              <path key={idx} d={bp} fill={accentColor} fillOpacity={0.18} stroke="none" />
            ))}

            {/* Main 1D curve */}
            {linePath && (
              <path
                d={linePath}
                fill="none"
                stroke={accentColor}
                strokeWidth={1.85}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}

            {/* Optional linear trend line (strictly clipped inside plot rect) */}
            {trend && Number.isFinite(trend.slope) && Number.isFinite(trend.intercept) && (
              <line
                x1={toX(xMin)}
                y1={toY(trend.intercept + trend.slope * xMin)}
                x2={toX(xMax)}
                y2={toY(trend.intercept + trend.slope * xMax)}
                stroke="#f97316"
                strokeWidth={1.5}
                strokeDasharray="5 3"
              />
            )}
          </g>

          {/* Axis border */}
          <rect
            x={padL}
            y={padT}
            width={plotW}
            height={plotH}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.35}
            strokeWidth={0.85}
          />

          {/* X ticks */}
          {xTickIndices.map((idx) => {
            const px = toX(xValues[idx]);
            const txt = formatAxisCoord(xValues[idx], xLabels?.[idx], xAxisLabel, xIsDaily);
            return (
              <g key={`gx-${idx}`}>
                <line
                  x1={px}
                  x2={px}
                  y1={padT + plotH}
                  y2={padT + plotH + 3.5}
                  stroke="currentColor"
                  strokeOpacity={0.45}
                  strokeWidth={0.85}
                />
                <text
                  x={px}
                  y={padT + plotH + 13}
                  textAnchor="middle"
                  fontSize={8.8}
                  className="fill-muted-foreground font-mono"
                >
                  {txt}
                </text>
              </g>
            );
          })}

          <text
            x={padL + plotW / 2}
            y={vbH - 5}
            textAnchor="middle"
            fontSize={9.4}
            className="fill-foreground font-medium"
          >
            {xAxisLabel}
          </text>
          <text
            transform={`translate(13, ${(padT + plotH / 2).toFixed(1)}) rotate(-90)`}
            textAnchor="middle"
            fontSize={9.4}
            className="fill-foreground font-medium"
          >
            {unit ? `${yAxisLabel} (${unit})` : yAxisLabel}
          </text>

          {/* Interactive hover crosshair */}
          {hoverIdx !== null && hX !== null && Number.isFinite(hX) && (
            <g data-export-ignore="true" className="pointer-events-none">
              <line
                x1={toX(hX)}
                x2={toX(hX)}
                y1={padT}
                y2={padT + plotH}
                stroke={accentColor}
                strokeWidth={0.9}
                strokeDasharray="3 2"
              />
              {hVal !== null && Number.isFinite(hVal) && (
                <circle
                  cx={toX(hX)}
                  cy={toY(hVal)}
                  r={3.5}
                  fill={accentColor}
                  stroke="#ffffff"
                  strokeWidth={1.3}
                />
              )}
            </g>
          )}
        </svg>

        {hoverIdx !== null && (
          <div className="pointer-events-none absolute top-1.5 left-1.5 z-20 rounded-md border border-border/70 bg-popover/95 backdrop-blur-md px-2 py-0.5 text-[10px] font-mono tabular-nums shadow-md text-popover-foreground">
            <span>{formatAxisCoord(hX, xLabels?.[hoverIdx], xAxisLabel, xIsDaily)}</span>
            <span className="mx-1 text-muted-foreground">·</span>
            <span className="font-semibold text-sky-700 dark:text-sky-300">
              {hVal !== null && Number.isFinite(hVal)
                ? `${fmtCompact(hVal, 2)}${hStd !== null && hStd !== undefined && Number.isFinite(hStd) ? ` ± ${fmtCompact(hStd, 2)}` : ""}${unit ? ` ${unit}` : ""}`
                : "NaN"}
            </span>
          </div>
        )}
      </div>

      {trend?.label && (
        <div className="flex items-center justify-end text-[10px] font-mono tabular-nums text-orange-700 dark:text-orange-400">
          <span>{trend.label}</span>
        </div>
      )}
    </div>
  );
};

export const ScientificLineBandChart: React.FC<ScientificLineBandChartProps> = (props) => {
  const [modalOpen, setModalOpen] = useState(false);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen]);

  return (
    <>
      <LineBandCore
        {...props}
        onOpenModal={props.allowModal !== false ? () => setModalOpen(true) : undefined}
      />
      {modalOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            className="fixed inset-0 z-[180] flex items-center justify-center bg-black/45 backdrop-blur-sm p-4"
            onClick={() => setModalOpen(false)}
          >
            <div
              className="w-[min(840px,94vw)] rounded-2xl border border-border/70 bg-popover/95 backdrop-blur-2xl p-3.5 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-end mb-1.5">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  aria-label="Close"
                  className="h-6 w-6 rounded-full hover:bg-muted inline-flex items-center justify-center text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X className="size-3.5" />
                </button>
              </div>
              <LineBandCore {...props} isModal onCloseModal={() => setModalOpen(false)} />
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
