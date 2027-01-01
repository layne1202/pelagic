<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/pelagic-banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/pelagic-banner-light.svg">
  <img alt="Pelagic" src="./docs/assets/pelagic-banner-dark.svg" width="580">
</picture>

<br/>

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-2c7ca8.svg)](./LICENSE)
[![Terms of Use](https://img.shields.io/badge/Terms-Research%20%26%20Non--Commercial-1e466e.svg)](./TERMS.md)
[![Privacy: Local Offline](https://img.shields.io/badge/Privacy-100%25%20Local%20Offline-0f766e.svg)](./PRIVACY.md)
[![NetCDF4 / HDF5](https://img.shields.io/badge/NetCDF4%20%2F%20HDF5-Native-008B8B)](https://www.unidata.ucar.edu/software/netcdf/)
[![MATLAB MAT](https://img.shields.io/badge/MATLAB%20.mat-v4%20%7C%20v5%20%7C%20v7.3-d97706)](https://www.mathworks.com/)
[![Zarr](https://img.shields.io/badge/Zarr-Compatible-e34b75)](https://zarr.dev/)
[![WebGPU](https://img.shields.io/badge/WebGPU-Enabled-6b4fbb)](https://www.w3.org/TR/webgpu/)
[![Electron](https://img.shields.io/badge/Desktop-Windows%20x64%20%7C%20macOS-1e466e)](https://www.electronjs.org/)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000)](https://nextjs.org/)
[![Three.js](https://img.shields.io/badge/Three.js-0.186-222222)](https://threejs.org/)

<br/>

**High-performance WebGPU desktop visualization toolkit for ocean & earth sciences (`NetCDF4` / `HDF5` / `MATLAB .mat` / `Zarr`).**  
Secondary derivative desktop application built by **Zhenguo Wang** on top of [EarthyScience/Browzarr](https://github.com/EarthyScience/Browzarr) (`v0.9`, Apache-2.0).

面向海洋与地球科学的高性能 **NetCDF4 / HDF5 / MAT / Zarr + WebGPU** 三维可视化二次开发桌面端产品，开箱即用，无需配置 Python 或 Conda 环境。  
桌面打包细节见 [README_DESKTOP.md](./README_DESKTOP.md)。

</div>

---

## Supported Formats · 支持的数据格式

| Format | Extensions | Capabilities |
| --- | --- | --- |
| **NetCDF / HDF5** | `.nc`, `.nc3`, `.nc4`, `.netcdf` | Native C/HDF5 reader via bundled `nc_server` with `hdf5plugin` (Zstd/LZ4/Blosc/Bitshuffle), full CF-convention `scale_factor`/`add_offset`/`_FillValue`, `cftime` & CDO/WRF calendars (`standard`, `noleap`, `360_day`, `Times`), regular, non-uniform (Mercator-stretched), curvilinear (`TLONG`/`TLAT`, POP2/ROMS/WRF 3D & staggered), CF `rotated_latitude_longitude` (CORDEX/COSMO/MetUM), `geostationary` satellite projections (GOES-R/FY-4/Himawari/Meteosat), HDF5 sibling-group coordinates, companion grid auto-discovery (`mesh_mask.nc`/`ocean_static.nc`/`grid.nc`), and profile tables (`N_PROF × N_LEVELS`). |
| **MATLAB** | `.mat` | Built-in support for **MATLAB Level-4 (v4), Level-5 (v5/v7, compressed/uncompressed), and v7.3 (HDF5)** `.mat` workspaces — automatically detects 2D/3D/4D gridded arrays and matching coordinate variables (`lon`/`lat`/`depth`/`time`) with zero MATLAB or SciPy installation required. |
| **Zarr** | `.zarr` / HTTP URL | Direct local and remote Zarr v2/v3 stores, including chunked cloud datasets. |
| **Multi-File Time Series** | Multiple `.nc` files | Virtual time-axis concatenation (`/api/nc/open_multi`) with automatic grid consistency grouping and constant-memory (`<20 MB`) streaming statistics across hundreds of files. |
| **Workspace Project** | `.bzproj` | Save and restore active dataset, variable, view mode, colormap, slice ranges, and annotations (`Ctrl+S`). |

---

## Quick Start · 5 分钟快速上手

### 1. Download & Install · 下载安装
Download the latest installer from [**c6si.com/pelagic**](https://c6si.com/pelagic) or [**GitHub Releases**](https://github.com/layne1202/pelagic/releases/latest) (each release includes `SHA256SUMS.txt` for integrity verification):
- **Windows (x64)**: Windows 10 / 11 (64-bit) with WebGPU-capable GPU (8 GB+ RAM recommended). Run `Pelagic-Setup-<version>-x64.exe` (accept Terms of Use, choose any install folder — automatically creates a `Pelagic` subfolder and registers `.nc`/`.mat`/`.bzproj` file associations).
- **macOS**: macOS 13+ on Apple Silicon (`Pelagic-<version>-mac-arm64.dmg`) or Intel (`Pelagic-<version>-mac-x64.dmg`). Open the DMG and drag **Pelagic** into `Applications`.
  > *Unsigned macOS first launch*: if Gatekeeper blocks opening, run `xattr -cr /Applications/Pelagic.app` or right-click → **Open**.
- By downloading or using official Pelagic installers, you agree to the [**Terms of Use & Disclaimer**](./TERMS.md) (academic research & non-commercial use, provided "as is").

### 2. Open Your Dataset · 打开数据
- **Double-click** any `.nc` / `.mat` / `.bzproj` file directly, drag-and-drop onto the window, or use **File → Open File / Open Multi-File Time Series (文件 → 打开文件 / 多文件合并时间维)**.
- **Double-click any variable name** in the variable picker to plot immediately with smart defaults (or single-click to inspect dimensions, units, and custom slice ranges).

### 3. Explore in 4 Linked Views · 四种视图自由切换
Use the right toolbar (or **View / 视图** menu) to switch between:
1. **3D Globe (`球面`)**: Orthographic Pacific-centered (`160°W`) globe with dark-mode procedural starfield, optional land/ocean basemaps, coastlines, country borders, lakes, and rivers.
2. **2D Flat Map (`平面`)**: Defaults to **Equirectangular (`等经纬 / 等距圆柱`)** centered at `160°W` (so the Pacific is never split). Switch temporarily to **Robinson, Equal Earth, Mollweide, Mercator, Miller, Sinusoidal, Behrmann CEA, Van der Grinten, or Arctic/Antarctic LAEA & Stereographic** — projection changes stay session-only and reset cleanly to Equirectangular on next launch.
3. **3D Volume (`体渲染`)**: Interactive WebGPU ray-marched volume for 3D/4D `(depth/time, lat, lon)` cubes with N/S/E/W axes, real-time value/axis trimming, NaN visibility toggle, and 3D Surface Nets isosurfaces.
4. **3D Point Cloud (`点云`)**: Aligned 3D point visualization for sparse or volumetric fields.

### 4. Interactive Inspection & Scientific Analysis · 交互探查与科研分析
- **Bottom Scrubber (`LayerBar`)**: Scrub or play through depth levels or multi-file/4D time steps (`Space` play/pause, `←`/`→` step 1 frame), with one-click **Raw / Anomaly / Detrend (`原始 | 距平 | 去趋势`)** toggles.
- **Hover Point Probe**: Move cursor anywhere to read live `(lat, lon)`, physical value, basin name, and depth/date; click to pin and copy coordinates.
- **Cross-Sections & `A → B` Transects (左侧截面工具)**: Slice along **Latitude, Longitude, Depth**, or click any two points **`A → B`** for great-circle vertical transects; drag the 3D slice handle directly inside Volume view; overlay contours, OMZ, σ<sub>θ</sub>, and MLD; switch GPU `None / Linear / PCHIP` depth interpolation.
- **Dedicated Time-Series & Depth-Profile Drawers (左侧时间序列 / 深度廓线)**: Click points on the map or globe to compare multi-point horizontal time series and vertical depth profiles side-by-side with CSV/PNG export.
- **Ocean & Atmospheric Analytics (左侧分析面板)**:
  - **Basin Isolation**: Fay & McKinley (2014) ocean biomes with Pacific/Atlantic splits.
  - **Streaming Multi-File Statistics (`<20 MB` RAM)**: Annual mean, seasonal means (`DJF`/`MAM`/`JJA`/`SON`), monthly climatology, monthly anomaly, detrended residual, and OLS linear trend per decade (with Student-*t* `p < 0.05` stippling) — supports both single-depth 2D and multi-depth 3D volume output.
  - **T–S Diagram**: UNESCO **EOS-80** potential density (σ<sub>θ</sub>) contours, mixed-layer depth, thermocline depth, and vertical column integral (`∫X dz`).
  - **Unit Conversion & Vector Overlay**: Click `[unit]` on the Colorbar for non-destructive conversion (`K ↔ °C ↔ °F`, `Pa ↔ hPa ↔ dbar`, `m/s ↔ cm/s ↔ km/h`, `mol/m³ ↔ µmol/kg ↔ mL/L O₂`, `kg m⁻² s⁻¹ → mm/day`, `PSU → g/kg`, or custom `a·x + b`); overlay searchable `(U, V)` velocity arrows from **Tools → Vector Field**.

### 5. Publication-Grade Export & MP4 Animations · 出版级出图与 MP4 动画
- **One-Click High-DPI PNG (`Ctrl+Shift+E`)**: Exports clean white-paper (or dark/transparent) publication figures across **Flat, Globe, Volume, and Point Cloud** views with crisp N/S/E/W axes, graticules, formatted superscript units (`m³ m⁻³`, `µmol kg⁻¹`), and publication colorbars.
- **Vector SVG & PDF**: Available in the left Export panel alongside reproducible **Python (`xarray + matplotlib + cartopy`)** script export.
- **Studio MP4 Animation Export**: Toggle **Image → Animation (`图片 | 动画`)** in the Export panel, pick **Time Sweep / Depth Sweep / 360° Orbit**, FPS (`4/8/12/24`), and `720p` / `1080p`, then click **Export MP4** for H.264 (`yuv420p`, `+faststart`) presentation-ready videos with live per-frame timestamps.

---

## Keyboard Shortcuts · 常用快捷键

| Shortcut | Action |
| --- | --- |
| `Ctrl+K` / `Cmd+K` | Open Command Palette (quick access to all tools & settings) |
| `Ctrl+S` / `Cmd+S` | Save workspace project (`.bzproj`) |
| `Ctrl+Shift+E` / `Cmd+Shift+E` | Export publication-grade PNG of the current view |
| `Space` | Play / pause depth or time animation |
| `←` / `→` | Step backward / forward 1 frame |
| `R` | Smooth adaptive reset of camera, slices, and overlays |
| `Esc` | Layered close for modals, panels, picking modes, or fullscreen |
| `?` | Open Keyboard Shortcuts cheat sheet |

---

## Architecture Highlights · 技术架构亮点

- **Zero-Dependency Desktop Runtime**: Electron shell + standalone PyInstaller `--onedir` backend (`netCDF4`, `cftime`, `numpy`, built-in pure-Python `mat_reader`) with ephemeral ports (`--port 0`) and per-session IPC/HTTP token auth.
- **High-Accuracy Cartography**: Natural Earth 1:50m coastlines, rivers, and GPU-clipped vector lake polygons; non-uniform latitude grid alignment across all 13 `proj4` projections; GPU-only `±180°` seam smoothing without altering source data.
- **Bilingual & Theme-Ready**: Full Chinese / English live UI switching, Dark / Light theme persistence, and cross-upgrade user preference storage (`preferences.json`).
- **Platform-Aware Auto-Updates**: Checks GitHub Releases once on startup and only notifies when a verified installer matching your OS & architecture (`.exe` on Windows, matching `arm64`/`x64` `.dmg` on macOS) with SHA-256 digest is available.

---

## Development & Packaging

### 1. Frontend
```bash
pnpm install
pnpm dev          # local development server
pnpm build        # static export to ./out
pnpm test         # run Vitest unit tests
```

### 2. Standalone NetCDF / MAT Backend (`desktop/`)
```bash
cd desktop
python -m pip install numpy netCDF4 cftime pyinstaller
npm run build:backend   # builds desktop/backend/bin/nc_server(.exe)
```

### 3. Desktop Installers
```bash
cd desktop
npm install
npm run dist:win   # Windows 64-bit NSIS installer (custom install path)
npm run dist:mac   # macOS arm64 & x64 .dmg / .zip (run on macOS)
```

See [README_DESKTOP.md](./README_DESKTOP.md) for detailed packaging notes and unsigned build advisories.

---

## Terms of Use, Privacy, Security & Citation

| Document | Scope |
| --- | --- |
| [**TERMS.md**](./TERMS.md) | Terms of Use & Disclaimer (academic research & non-commercial binary use, scientific & cartographic disclaimers, "AS IS" & liability limitation, interpretation rights reserved by Zhenguo Wang within applicable law) |
| [**PRIVACY.md**](./PRIVACY.md) | Local-only data processing, zero telemetry, and voluntary feedback handling |
| [**SECURITY.md**](./SECURITY.md) | Supported versions, `SHA256SUMS.txt` download verification, and private vulnerability reporting |
| [**THIRD_PARTY_NOTICES.md**](./THIRD_PARTY_NOTICES.md) | Open-source attributions (including EarthyScience/Browzarr, Natural Earth, Three.js, netCDF4, FFmpeg) |
| [**CITATION.cff**](./CITATION.cff) | Academic software citation metadata (use GitHub's *Cite this repository* button) |
| [**CHANGELOG.md**](./CHANGELOG.md) | Release history and notable user-facing changes |

## Repository Status

Pelagic is actively developed as a personal open-source research tool without external institutional funding. Bug reports, suggestions, and pull requests are welcome.

## Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- **Committers and reviewers**: [`layne1202`](https://github.com/layne1202)
- **Approvers**: [`layne1202`](https://github.com/layne1202)
- **Build transparency**: Signed Windows installers are built exclusively from this public repository using GitHub Actions.
- **Privacy**: Pelagic processes local scientific datasets entirely on the user's device and does not collect telemetry. User feedback submissions are strictly voluntary and initiated by the user.

## License & Attribution

- **Maintainer**: **Zhenguo Wang** ([`layne1202`](https://github.com/layne1202)) · Copyright © 2026 Zhenguo Wang
- **Contributors**: Qian He
- **License**: [Apache License, Version 2.0](./LICENSE)
- **Upstream Attribution**: Pelagic builds upon [EarthyScience/Browzarr](https://github.com/EarthyScience/Browzarr) (`v0.9`, commit `7b386fc`, Apache-2.0).
