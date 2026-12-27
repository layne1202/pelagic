/**
 * Generates a clean, reproducible Python (xarray + matplotlib + cartopy) plotting script
 * matching the user's current Pelagic view, projection, region, colormap, and unit conversion.
 */

import { detectPresetId } from "@/data/geo/projectionPresets";

export interface PythonExportParams {
  filePath?: string;
  filePaths?: string[];
  variable?: string;
  originalUnit?: string;
  convertedUnit?: string;
  convScale?: number;
  convOffset?: number;
  zDimName?: string;
  zIndex?: number;
  /** Additional collapsed dimension indices (e.g. 4D time/depth slices) for `.isel(...)` */
  extraIsel?: Record<string, number>;
  lonDimName?: string;
  latDimName?: string;
  colormap?: string;
  flipColormap?: boolean;
  vmin?: number;
  vmax?: number;
  centralLon?: number;
  projection?: string;
  bbox?: [number, number, number, number] | null; // [lonMin, lonMax, latMin, latMax]
  gridStepDeg?: number;
  showContours?: boolean;
  contourLevels?: number[];
  title?: string;
  /** Optional active ocean basin filter name noted in script header comments */
  basinName?: string;
  /** Optional active temporal analysis mode noted in script header comments */
  temporalMode?: string;
}

const PROJ_MAP: Record<string, string> = {
  robin: "ccrs.Robinson(central_longitude={lon})",
  eqearth: "ccrs.EqualEarth(central_longitude={lon})",
  moll: "ccrs.Mollweide(central_longitude={lon})",
  eqc: "ccrs.PlateCarree(central_longitude={lon})",
  merc: "ccrs.Mercator(central_longitude={lon})",
  sinu: "ccrs.Sinusoidal(central_longitude={lon})",
  mill: "ccrs.Miller(central_longitude={lon})",
  cea: "ccrs.LambertCylindrical(central_longitude={lon})",
  vandg: "ccrs.Robinson(central_longitude={lon})  # Van der Grinten fallback in Cartopy",
  stere_np: "ccrs.NorthPolarStereo(central_longitude={lon})",
  stere_sp: "ccrs.SouthPolarStereo(central_longitude={lon})",
  npstere: "ccrs.NorthPolarStereo(central_longitude={lon})",
  spstere: "ccrs.SouthPolarStereo(central_longitude={lon})",
  laea_np: "ccrs.LambertAzimuthalEqualArea(central_longitude={lon}, central_latitude=90)",
  laea_sp: "ccrs.LambertAzimuthalEqualArea(central_longitude={lon}, central_latitude=-90)",
};

function mapColormapName(name?: string): string {
  const n = (name ?? "Spectral").trim();
  const cmocean = new Set(["thermal", "haline", "solar", "ice", "gray", "oxy", "deep", "dense", "algae", "matter", "turbid", "speed", "amp", "tempo", "rain", "phase", "topo", "balance", "delta", "curl", "diff", "tarn"]);
  if (cmocean.has(n.toLowerCase())) return `cmocean.cm.${n.toLowerCase()}`;
  return JSON.stringify(n);
}

function resolveProjectionKey(projection?: string): string {
  if (!projection) return "eqc";
  const detected = detectPresetId(projection);
  if (detected && PROJ_MAP[detected]) return detected;
  const low = projection.toLowerCase();
  const direct = Object.keys(PROJ_MAP).find((k) => low.includes(k));
  return direct ?? "eqc";
}

export function generatePythonPlotScript(p: PythonExportParams): string {
  const projKey = resolveProjectionKey(p.projection);
  const centralLon = Number.isFinite(p.centralLon) ? Math.round(p.centralLon!) : 0;
  const projExpr = PROJ_MAP[projKey].replace("{lon}", String(centralLon));
  const cmapExpr = mapColormapName(p.colormap);
  const useCmocean = cmapExpr.startsWith("cmocean.");
  const unitLabel = p.convertedUnit || p.originalUnit || "";
  const title = p.title || `${p.variable ?? "variable"}${unitLabel ? ` [${unitLabel}]` : ""}`;
  const isMulti = p.filePaths && p.filePaths.length > 1;
  const fileLine = isMulti
    ? `FILES = [\n${p.filePaths!.map((f) => `    r"${f}",`).join("\n")}\n]\nds = xr.open_mfdataset(FILES, combine="by_coords")`
    : `FILE_PATH = r"${p.filePath || "path/to/your_file.nc"}"\nds = xr.open_dataset(FILE_PATH)`;

  const scale = p.convScale ?? 1;
  const offset = p.convOffset ?? 0;
  const hasConv = scale !== 1 || offset !== 0;

  // Build combined .isel(...) arguments from extraIsel (4D collapsed dims) + zDimName
  const iselMap: Record<string, number> = {};
  if (p.extraIsel) {
    for (const [dim, idx] of Object.entries(p.extraIsel)) {
      if (dim && Number.isFinite(idx)) {
        iselMap[dim] = Math.max(0, Math.round(idx));
      }
    }
  }
  if (p.zDimName && iselMap[p.zDimName] === undefined) {
    iselMap[p.zDimName] = Math.max(0, Math.round(p.zIndex ?? 0));
  }
  const iselEntries = Object.entries(iselMap);
  const isValidPyIdent = (s: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
  let sliceLine = `da = ds[${JSON.stringify(p.variable ?? "var")}]`;
  if (iselEntries.length > 0) {
    if (iselEntries.every(([k]) => isValidPyIdent(k))) {
      const args = iselEntries.map(([k, v]) => `${k}=${v}`).join(", ");
      sliceLine = `da = ds[${JSON.stringify(p.variable ?? "var")}].isel(${args})`;
    } else {
      const dict = iselEntries.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(", ");
      sliceLine = `da = ds[${JSON.stringify(p.variable ?? "var")}].isel({${dict}})`;
    }
  }

  const convLine = hasConv
    ? `da = da * ${scale} + (${offset})  # unit conversion -> ${unitLabel}\n`
    : "";
  const bboxLine = p.bbox
    ? `ax.set_extent([${p.bbox[0]}, ${p.bbox[1]}, ${p.bbox[2]}, ${p.bbox[3]}], crs=ccrs.PlateCarree())`
    : `ax.set_global()`;
  const gStep = p.gridStepDeg && p.gridStepDeg > 0 ? p.gridStepDeg : 30;
  const vminLine = Number.isFinite(p.vmin) ? `, vmin=${Number(p.vmin!.toPrecision(5))}` : "";
  const vmaxLine = Number.isFinite(p.vmax) ? `, vmax=${Number(p.vmax!.toPrecision(5))}` : "";
  const fixedCmapFinal = p.flipColormap
    ? (useCmocean ? `${cmapExpr}.reversed()` : JSON.stringify(`${(p.colormap ?? "Spectral").trim()}_r`))
    : cmapExpr;
  const contourBlock =
    p.showContours && p.contourLevels && p.contourLevels.length > 0
      ? `\ncs = ax.contour(lon, lat, data, levels=${JSON.stringify(p.contourLevels)}, colors="k", linewidths=0.6, transform=ccrs.PlateCarree())\nax.clabel(cs, fontsize=7, fmt="%.3g")`
      : "";

  const contextNotes: string[] = [];
  if (p.basinName) {
    contextNotes.push(`Active ocean basin filter in Pelagic: ${p.basinName} (apply regional/basin mask in Python if desired).`);
  }
  if (p.temporalMode && p.temporalMode !== "raw") {
    contextNotes.push(`Active temporal analysis mode in Pelagic: ${p.temporalMode} (this script plots a raw slice; apply temporal aggregation as needed).`);
  }
  const notesBlock = contextNotes.length > 0 ? `\n${contextNotes.join("\n")}` : "";

  return `#!/usr/bin/env python3
"""
Generated by Pelagic (layne1202/pelagic)
Reproducible publication-grade map script (xarray + matplotlib + cartopy).${notesBlock}
"""
import numpy as np
import xarray as xr
import matplotlib.pyplot as plt
import matplotlib.ticker as mticker
import cartopy.crs as ccrs
import cartopy.feature as cfeature
${useCmocean ? "import cmocean\n" : ""}
# 1. Load dataset
${fileLine}
${sliceLine}
${convLine}
lon = ds[${JSON.stringify(p.lonDimName ?? "lon")}].values
lat = ds[${JSON.stringify(p.latDimName ?? "lat")}].values
data = da.squeeze().values

# 2. Plot with publication styling
fig = plt.figure(figsize=(10, 5.4), dpi=300)
proj = ${projExpr}
ax = fig.add_subplot(1, 1, 1, projection=proj)
ax.set_facecolor("#EBEAEA")
${bboxLine}

pcm = ax.pcolormesh(
    lon, lat, data,
    cmap=${fixedCmapFinal}${vminLine}${vmaxLine},
    shading="auto",
    transform=ccrs.PlateCarree(),
)
ax.add_feature(cfeature.LAND, facecolor="#EBEAEA", edgecolor="#333333", linewidth=0.4, zorder=3)
ax.coastlines(linewidth=0.5, color="#333333", zorder=4)
${contourBlock}

gl = ax.gridlines(draw_labels=True, linewidth=0.4, color="#666666", alpha=0.45, linestyle="--")
gl.top_labels = False
gl.right_labels = False
gl.xlocator = mticker.MultipleLocator(${gStep})
gl.ylocator = mticker.MultipleLocator(${gStep})

cbar = plt.colorbar(pcm, ax=ax, orientation="horizontal", pad=0.06, shrink=0.72, extend="both")
cbar.set_label(${JSON.stringify(unitLabel ? `${p.variable ?? "value"} [${unitLabel}]` : (p.variable ?? "value"))}, fontsize=10)
ax.set_title(${JSON.stringify(title)}, fontsize=12, fontweight="bold", pad=10)

plt.tight_layout()
out_file = "${(p.variable ?? "figure").replace(/[^a-zA-Z0-9_-]/g, "_")}.png"
plt.savefig(out_file, dpi=300, bbox_inches="tight", facecolor="white")
print(f"Saved {out_file}")
# plt.show()
`;
}
