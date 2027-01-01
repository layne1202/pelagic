/**
 * Generates a clean, reproducible Python (xarray / scipy.io + matplotlib + cartopy) plotting script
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
  /** True when the source variable stores horizontal dims as (lon, lat) instead of (lat, lon) */
  transposeLatLon?: boolean;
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
  /** Optional active diff operation (e.g. "sub", "rsub", "pct", "A - B", "%") */
  diffOp?: string | null;
  /** Optional active GPU analysis operation (e.g. "Correlation2D", "Correlation3D") */
  analysisOperation?: string | null;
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

const CMOCEAN_NAMES = new Set([
  "thermal", "haline", "solar", "ice", "gray", "oxy", "deep", "dense",
  "algae", "matter", "turbid", "speed", "amp", "tempo", "rain", "phase",
  "topo", "balance", "delta", "curl", "diff", "tarn",
]);

/** Canonical standard Matplotlib colormap names (case-sensitive). */
const MATPLOTLIB_STANDARD_CMAPS: readonly string[] = [
  "viridis", "plasma", "inferno", "magma", "cividis", "turbo",
  "twilight", "twilight_shifted",
  "Blues", "BrBG", "BuGn", "BuPu", "CMRmap", "GnBu", "Greens", "Greys",
  "OrRd", "Oranges", "PRGn", "PiYG", "PuBu", "PuBuGn", "PuOr", "PuRd",
  "Purples", "RdBu", "RdGy", "RdPu", "RdYlBu", "RdYlGn", "Reds", "Spectral",
  "Wistia", "YlGn", "YlGnBu", "YlOrBr", "YlOrRd",
  "afmhot", "autumn", "binary", "bone", "brg", "bwr", "cool", "coolwarm",
  "copper", "cubehelix", "flag", "gist_earth", "gist_gray", "gist_heat",
  "gist_ncar", "gist_rainbow", "gist_stern", "gist_yarg", "gnuplot", "gnuplot2",
  "gray", "hot", "hsv", "jet", "nipy_spectral", "ocean", "pink", "prism",
  "rainbow", "seismic", "spring", "summer", "terrain", "winter",
  "Accent", "Dark2", "Paired", "Pastel1", "Pastel2", "Set1", "Set2", "Set3",
  "tab10", "tab20", "tab20b", "tab20c",
];

const MPL_LOWER_MAP = new Map<string, string>(
  MATPLOTLIB_STANDARD_CMAPS.map((name) => [name.toLowerCase(), name])
);

const COLOR_SCHEME_ALIASES: Record<string, { mpl: string; note?: string }> = {
  default: { mpl: "Spectral" },
  grays: { mpl: "Greys" },
  greys: { mpl: "Greys" },
  grey: { mpl: "gray" },
  batlow: { mpl: "viridis", note: "Pelagic palette 'batlow' mapped to Matplotlib 'viridis' (install cmcrameri for native batlow)" },
  batlowk: { mpl: "viridis", note: "Pelagic palette 'batlowK' mapped to Matplotlib 'viridis'" },
  batloww: { mpl: "viridis", note: "Pelagic palette 'batlowW' mapped to Matplotlib 'viridis'" },
  vik: { mpl: "RdBu_r", note: "Pelagic diverging palette 'vik' mapped to Matplotlib 'RdBu_r'" },
  roma: { mpl: "Spectral", note: "Pelagic diverging palette 'roma' mapped to Matplotlib 'Spectral'" },
  broc: { mpl: "BrBG", note: "Pelagic diverging palette 'broc' mapped to Matplotlib 'BrBG'" },
  cork: { mpl: "PRGn", note: "Pelagic diverging palette 'cork' mapped to Matplotlib 'PRGn'" },
  bam: { mpl: "PiYG", note: "Pelagic diverging palette 'bam' mapped to Matplotlib 'PiYG'" },
  icefire: { mpl: "coolwarm", note: "Pelagic diverging palette 'icefire' mapped to Matplotlib 'coolwarm'" },
  vlag: { mpl: "coolwarm", note: "Pelagic diverging palette 'vlag' mapped to Matplotlib 'coolwarm'" },
  mako: { mpl: "viridis", note: "Pelagic palette 'mako' mapped to Matplotlib 'viridis'" },
  rocket: { mpl: "magma", note: "Pelagic palette 'rocket' mapped to Matplotlib 'magma'" },
};

export interface ResolvedPythonColormap {
  useCmocean: boolean;
  /** Python expression for cmocean, or canonical Matplotlib colormap name string */
  name: string;
  /** Optional inline comment explaining a non-Matplotlib palette fallback */
  comment?: string;
}

/**
 * Maps Pelagic / `color-schemes-js` colormap names (including `_N` discrete suffixes
 * like `Spectral_11` or `RdBu_11` and Crameri/Colorcet names like `batlow`) to a
 * guaranteed-valid Matplotlib or cmocean colormap name.
 */
export function resolveMatplotlibColormap(rawName?: string, flip = false): ResolvedPythonColormap {
  const raw = (rawName ?? "Spectral").trim() || "Spectral";
  const lowRaw = raw.toLowerCase();

  if (CMOCEAN_NAMES.has(lowRaw)) {
    return {
      useCmocean: true,
      name: flip ? `cmocean.cm.${lowRaw}.reversed()` : `cmocean.cm.${lowRaw}`,
    };
  }

  // Detect optional _r suffix from input, then strip color-schemes-js discrete _N suffix (e.g. Spectral_11 -> Spectral)
  let base = raw;
  let inputReversed = false;
  if (/_r$/i.test(base)) {
    inputReversed = true;
    base = base.slice(0, -2);
  }
  const stripped = base.replace(/_\d+$/, "");
  const lowStripped = stripped.toLowerCase();

  let mplBase: string | undefined = MPL_LOWER_MAP.get(lowStripped);
  let comment: string | undefined;

  if (!mplBase) {
    const alias = COLOR_SCHEME_ALIASES[lowStripped] ?? COLOR_SCHEME_ALIASES[lowRaw];
    if (alias) {
      if (alias.mpl.endsWith("_r")) {
        mplBase = alias.mpl.slice(0, -2);
        inputReversed = !inputReversed;
      } else {
        mplBase = alias.mpl;
      }
      comment = alias.note;
    }
  }

  if (!mplBase) {
    mplBase = "viridis";
    comment = `Pelagic palette ${JSON.stringify(raw)} mapped to Matplotlib 'viridis'`;
  }

  const effectiveFlip = Boolean(flip) !== inputReversed;
  const finalName = effectiveFlip ? `${mplBase}_r` : mplBase;
  return {
    useCmocean: false,
    name: finalName,
    ...(comment ? { comment } : {}),
  };
}

function resolveProjectionKey(projection?: string): string {
  if (!projection) return "eqc";
  const detected = detectPresetId(projection);
  if (detected && PROJ_MAP[detected]) return detected;
  const low = projection.toLowerCase();
  const direct = Object.keys(PROJ_MAP).find((k) => low.includes(k));
  return direct ?? "eqc";
}

function sanitizeDocstringNote(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/"""/g, '\\"\\"\\"').trim();
}

function isDeltaMode(temporalMode?: string, diffOp?: string | null): boolean {
  const tm = (temporalMode ?? "").toLowerCase();
  if (
    tm === "anomaly" ||
    tm === "detrended" ||
    tm === "trend" ||
    tm === "epoch_diff" ||
    tm === "column_inventory"
  ) {
    return true;
  }
  const op = (diffOp ?? "").toLowerCase();
  if (
    op === "sub" ||
    op === "rsub" ||
    op === "delta" ||
    op.includes("a − b") ||
    op.includes("a - b") ||
    op.includes("b − a") ||
    op.includes("b - a") ||
    op.includes("−") ||
    op.includes("-")
  ) {
    return true;
  }
  return false;
}

function shouldSkipUnitConversion(
  temporalMode?: string,
  diffOp?: string | null,
  analysisOperation?: string | null
): boolean {
  const tm = (temporalMode ?? "").toLowerCase();
  if (tm === "iso_depth" || tm === "iso_thickness" || tm.includes("correlation")) {
    return true;
  }
  const op = (diffOp ?? "").toLowerCase();
  if (op === "pct" || op.includes("%") || op.includes("pct")) {
    return true;
  }
  if (analysisOperation && /correlation/i.test(analysisOperation)) {
    return true;
  }
  return false;
}

export function generatePythonPlotScript(p: PythonExportParams): string {
  const projKey = resolveProjectionKey(p.projection);
  const centralLon = Number.isFinite(p.centralLon) ? Math.round(p.centralLon!) : 0;
  const projExpr = PROJ_MAP[projKey].replace("{lon}", String(centralLon));
  const resolvedCmap = resolveMatplotlibColormap(p.colormap, Boolean(p.flipColormap));
  const useCmocean = resolvedCmap.useCmocean;
  const unitLabel = p.convertedUnit || p.originalUnit || "";
  const title = p.title || `${p.variable ?? "variable"}${unitLabel ? ` [${unitLabel}]` : ""}`;
  const isMulti = Boolean(p.filePaths && p.filePaths.length > 1);
  const primaryPath = p.filePath || p.filePaths?.[0] || "path/to/your_file.nc";
  const isMatFile = !isMulti && /\.mat$/i.test(primaryPath.trim());

  const skipConv = shouldSkipUnitConversion(p.temporalMode, p.diffOp, p.analysisOperation);
  const suppressOffset = skipConv || isDeltaMode(p.temporalMode, p.diffOp);
  const scale = skipConv ? 1 : (Number.isFinite(p.convScale) ? p.convScale! : 1);
  const offset = suppressOffset ? 0 : (Number.isFinite(p.convOffset) ? p.convOffset! : 0);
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

  const varLit = JSON.stringify(p.variable ?? "var");
  const lonDimName = p.lonDimName ?? "lon";
  const latDimName = p.latDimName ?? "lat";
  const lonLit = JSON.stringify(lonDimName);
  const latLit = JSON.stringify(latDimName);

  const formatConvExpr = (lhs: string): string => {
    if (!hasConv) return "";
    if (scale !== 1 && offset !== 0) {
      return `${lhs} = ${lhs} * ${scale} + (${offset})  # unit conversion -> ${unitLabel}\n`;
    }
    if (scale !== 1) {
      return `${lhs} = ${lhs} * ${scale}  # unit conversion -> ${unitLabel}\n`;
    }
    return `${lhs} = ${lhs} + (${offset})  # unit conversion -> ${unitLabel}\n`;
  };

  let loaderImport = "import xarray as xr\n";
  let loadBlock: string;

  if (isMatFile) {
    loaderImport = "import scipy.io as sio\n";
    const zSliceVal = Math.max(0, Math.round(p.zIndex ?? 0));
    const matConvLine = formatConvExpr("data");
    const transposeLine = p.transposeLatLon ? "data = data.T  # transpose (lon, lat) -> (lat, lon)\n" : "";
    loadBlock = `FILE_PATH = ${JSON.stringify(primaryPath)}
VAR_NAME = ${varLit}
LON_NAME = ${lonLit}
LAT_NAME = ${latLit}

try:
    _mat = sio.loadmat(FILE_PATH, squeeze_me=True)
    _raw = np.asarray(_mat[VAR_NAME], dtype=float)
    lon = np.asarray(_mat[LON_NAME], dtype=float).ravel() if LON_NAME in _mat else None
    lat = np.asarray(_mat[LAT_NAME], dtype=float).ravel() if LAT_NAME in _mat else None
except NotImplementedError:
    # MATLAB v7.3 (HDF5-backed .mat file) fallback
    import h5py
    with h5py.File(FILE_PATH, "r") as _hf:
        _raw = np.asarray(_hf[VAR_NAME], dtype=float)
        lon = np.asarray(_hf[LON_NAME], dtype=float).ravel() if LON_NAME in _hf else None
        lat = np.asarray(_hf[LAT_NAME], dtype=float).ravel() if LAT_NAME in _hf else None

data = np.squeeze(_raw)
while data.ndim > 2:
    data = data[min(${zSliceVal}, data.shape[0] - 1)]
${transposeLine}${matConvLine}if lat is None:
    lat = np.linspace(-90.0, 90.0, data.shape[0])
if lon is None:
    lon = np.linspace(-180.0, 180.0, data.shape[1])`;
  } else {
    const fileLine = isMulti
      ? `FILES = [\n${p.filePaths!.map((f) => `    ${JSON.stringify(f)},`).join("\n")}\n]\nds = xr.open_mfdataset(FILES, combine="by_coords")`
      : `FILE_PATH = ${JSON.stringify(primaryPath)}\nds = xr.open_dataset(FILE_PATH)`;

    let sliceLine = `da = ds[${varLit}]`;
    if (iselEntries.length > 0) {
      if (iselEntries.every(([k]) => isValidPyIdent(k))) {
        const args = iselEntries.map(([k, v]) => `${k}=${v}`).join(", ");
        sliceLine = `da = ds[${varLit}].isel(${args})`;
      } else {
        const dict = iselEntries.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(", ");
        sliceLine = `da = ds[${varLit}].isel({${dict}})`;
      }
    }

    const convLine = formatConvExpr("da");
    const transposeLine = p.transposeLatLon
      ? `da = da.squeeze().transpose(${latLit}, ${lonLit})\ndata = da.values`
      : `data = da.squeeze().values`;

    loadBlock = `${fileLine}
${sliceLine}
${convLine}lon = ds[${lonLit}].values
lat = ds[${latLit}].values
${transposeLine}`;
  }

  const bboxLine = p.bbox
    ? `ax.set_extent([${p.bbox[0]}, ${p.bbox[1]}, ${p.bbox[2]}, ${p.bbox[3]}], crs=ccrs.PlateCarree())`
    : `ax.set_global()`;
  const gStep = p.gridStepDeg && p.gridStepDeg > 0 ? p.gridStepDeg : 30;
  const vminLine = Number.isFinite(p.vmin) ? `, vmin=${Number(p.vmin!.toPrecision(5))}` : "";
  const vmaxLine = Number.isFinite(p.vmax) ? `, vmax=${Number(p.vmax!.toPrecision(5))}` : "";

  const cmapSetupBlock = useCmocean
    ? `cmap = ${resolvedCmap.name}`
    : `_cmap_name = ${JSON.stringify(resolvedCmap.name)}${resolvedCmap.comment ? `  # ${resolvedCmap.comment}` : ""}\ncmap = plt.get_cmap(_cmap_name) if _cmap_name in plt.colormaps() else plt.get_cmap("viridis")`;

  const contourBlock =
    p.showContours && p.contourLevels && p.contourLevels.length > 0
      ? `\ncs = ax.contour(lon, lat, data, levels=${JSON.stringify(p.contourLevels)}, colors="k", linewidths=0.6, transform=ccrs.PlateCarree())\nax.clabel(cs, fontsize=7, fmt="%.3g")`
      : "";

  const contextNotes: string[] = [];
  if (p.basinName) {
    contextNotes.push(
      `Active ocean basin filter in Pelagic: ${sanitizeDocstringNote(p.basinName)} (apply regional/basin mask in Python if desired).`
    );
  }
  if (p.temporalMode && p.temporalMode !== "raw") {
    contextNotes.push(
      `Active temporal analysis mode in Pelagic: ${sanitizeDocstringNote(p.temporalMode)} (this script plots a raw slice; apply temporal aggregation as needed).`
    );
  }
  const notesBlock = contextNotes.length > 0 ? `\n${contextNotes.join("\n")}` : "";
  const engineNote = isMatFile ? "scipy.io + matplotlib + cartopy" : "xarray + matplotlib + cartopy";
  const outFileLit = JSON.stringify(`${(p.variable ?? "figure").replace(/[^a-zA-Z0-9_-]/g, "_")}.png`);

  return `#!/usr/bin/env python3
"""
Generated by Pelagic (layne1202/pelagic)
Reproducible publication-grade map script (${engineNote}).${notesBlock}
"""
import numpy as np
${loaderImport}import matplotlib.pyplot as plt
import matplotlib.ticker as mticker
import cartopy.crs as ccrs
import cartopy.feature as cfeature
${useCmocean ? "import cmocean\n" : ""}
# 1. Load dataset
${loadBlock}

# 2. Plot with publication styling
fig = plt.figure(figsize=(10, 5.4), dpi=300)
proj = ${projExpr}
ax = fig.add_subplot(1, 1, 1, projection=proj)
ax.set_facecolor("#EBEAEA")
${bboxLine}

${cmapSetupBlock}
pcm = ax.pcolormesh(
    lon, lat, data,
    cmap=cmap${vminLine}${vmaxLine},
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
out_file = ${outFileLit}
plt.savefig(out_file, dpi=300, bbox_inches="tight", facecolor="white")
print(f"Saved {out_file}")
# plt.show()
`;
}

