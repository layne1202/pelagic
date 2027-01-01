# Changelog · 更新日志

All notable user-facing changes to Pelagic are documented in this file.  
Full release assets and SHA-256 checksums are published on [GitHub Releases](https://github.com/layne1202/pelagic/releases).

## [v0.15.2] - 2027-01-01
### Fixed
- **System-Proxy-Aware In-App Updater (`electron.net.request`)**:
  - Replaced raw Node `https.get()` calls in the desktop updater with Electron's Chromium `net.request` transport so Windows and macOS system proxies, PAC scripts, and VPN rules are honored automatically instead of timing out directly against GitHub.
  - Preserved strict manual per-hop redirect allowlisting (`isAllowedUpdateUrl`), enforced real connect/idle stall timers with automatic failover to the `c6si.com/pelagic/dl/` direct edge mirror when GitHub is unreachable, and waited for Windows file-handle close before SHA-256 verification and launching the installer.
- **Update Modal Error UX**: Distinguished update-check vs. download failure headings and added a one-click **Direct Download** (`https://c6si.com/pelagic/#download`) fallback button on the error screen.

## [v0.15.1] - 2027-01-01
### Fixed & Improved
- **Context-Strict Unit Conversion Selector**:
  - Updated both the Colorbar unit popover and Command Palette (`Ctrl+K`) to display **only conversions physically applicable to the active variable's current unit** (plus `Original` and `Custom (a·x + b)`), removing unrelated categories that previously caused ambiguity.
  - Added a concise inline hint when a dataset's unit has no built-in preset conversions, and synchronized seawater density (`ρ`) and custom `(a, b, unit)` inputs when restoring `.bzproj` workspaces.
- **Scientific Unit Matching & Domain Accuracy Audit**:
  - Strictly separated species-specific and domain-specific conversions: O₂-specific `mL/L` and `mg/L` conversions now appear only for dissolved oxygen variables (never for `NO3`, `PO4`, `DIC`, `ALK`, or chlorophyll); precipitation `mm/day` vs. carbon flux `gC m⁻² yr⁻¹` no longer cross-contaminate `kg m⁻² s⁻¹` / `mol m⁻² s⁻¹`; wind/current `m s⁻¹` no longer suggests `mm/day` (and precipitation `m/s` no longer suggests `kt`/`km/h`); seawater density `σ` (`ρ − 1000`) is scoped strictly to seawater density fields (never chlorophyll, aerosol, or air density); `g/kg` separates specific humidity (`kg/kg`) from TEOS-10 salinity (`PSU`); column `mol m⁻² → DU` is restricted to ozone/trace column gases; and arbitrary dimensionless `units="1"` variables (`pH`, `AOD`, `LAI`) no longer suggest `fraction → %`.
  - Replaced loose substring checks with exact unit-token and boundary matching so rate/gradient units (`kelvin/s`, `degrees_celsius/m`, `Pa s-1`, `hPa/day`, `m/s2`) never falsely match base-unit conversions, and added normalization for middle-dot (`·`), asterisk (`*`), and bracketed (`[K]`) unit strings.
  - Filtered mode-inapplicable presets automatically (hiding additive-offset conversions in column-integral mode and pure density-offset shifts in delta/anomaly/trend modes) and added missing exact bidirectional conversions (`hPa ↔ kPa`, `dbar ↔ kPa`, `mmol/m³ ↔ mL/L (O₂)`, `mol/m³ → mL/L & mg/L (O₂)`, `mL/L ↔ mg/L (O₂)`, `mg/m³ ↔ µg/m³`, `µg/L ↔ mg/m³`, `ppb ↔ ppt`, `mm/day ↔ mm/h & mm/yr`, `molC m⁻² s⁻¹ ↔ gC m⁻² day⁻¹`, `km/h ↔ kt`).

## [v0.15.0] - 2027-01-01
### Added
- **Numerical Model & Satellite NetCDF Compatibility (Batch 1)**:
  - **CF Rotated Latitude–Longitude (`rotated_latitude_longitude`)**: Analytical spherical inverse transform supporting CORDEX, COSMO, RegCM, and MetUM regional climate grids across Globe, Flat, and 3D Volume views.
  - **CF Geostationary Satellite Projection (`geostationary`)**: Ellipsoidal inverse projection supporting both `sweep_angle_axis="x"` (GOES-16/18) and `"y"` (FY-4A/B, Himawari-8/9, Meteosat) with automatic radian/meter axis scaling and off-limb `NaN` masking.
  - **WRF Native Output & CDO Packed Dates**: Automatic slicing of 3D time-varying `XLAT`/`XLONG(Time, y, x)` and staggered `_U`/`_V` grids, 2D character `Times(Time, 19)` parsing, and CDO/ECMWF integer date decoding (`day as %Y%m%d.%f`, `month as %Y%m.%f`, `yyyymmdd`).
  - **Modern HDF5 Compression Filters (`hdf5plugin`)**: Bundled Zstd, LZ4, Blosc, Blosc2, Bitshuffle, and BZip2 HDF5 plugins with automatic `h5py` fallback decoding across Windows and macOS builds.
  - **NetCDF-4 Sibling Group & Companion Grid Discovery**: Automatic coordinate linking across HDF5 sibling groups (NASA/ESA L2/L3 SWOT, PACE, Sentinel-5P, VIIRS, SMAP), generalized same-directory companion grid auto-discovery (NEMO `mesh_mask.nc`, MOM6 `ocean_static.nc`, MITgcm `grid.nc`, POP2, ROMS), safe radian-to-degree conversion, and runtime `POST /api/nc/attach_grid` support.
- **Direct Edge Update Mirror Fallback**: Added automatic failover to `https://c6si.com/pelagic/api/latest-release` and `https://c6si.com/pelagic/dl/<tag>/<asset>` for in-app update checks and downloads when GitHub is slow or unreachable, while preserving strict URL allowlisting and mandatory fail-closed SHA-256 + file-size verification.

### Changed
- Streamlined the Export panel by removing the `1×3` and `2×2` multi-panel figure layouts to keep single-view publication PNG, SVG, PDF, Python script, and MP4 export flows clean and focused.

### Fixed
- **Full-Stack Audit & 58 Defect Fixes across Data Pipeline, Rendering, Analytics, Exports & Desktop Security**:
  - **Data & Caching**: Fixed Disk L2 cache cross-dataset/grid-config key collisions, NaN-tolerant binary slice comparisons, multi-file session cache invalidation, `h5py` thread-safety and reader lifecycle cleanup, MATLAB `.mat` edge-case axis parsing, and race-free request cancellation.
  - **Views, Shaders & Spatial Alignment**: Fixed cross-dateline (`0..360` vs `-180..180`) longitude wrapping in region boxes, point probes, transects, and surface markers; fixed 3D Volume / Flat / Sphere coordinate alignment, flipY latitude handling, WebGPU texture/buffer disposal leaks, and seamless reset cleanup (`performFullReset`).
  - **Scientific Analytics & Units**: Fixed cos(lat) area-weighted statistics and depth profiles with seafloor NaN truncation, unit-conversion propagation across overlays, isosurfaces, cross-sections, Hovmöller, and statistical exports, and transactional error recovery on analysis mode exit.
  - **Exports, Workspace Projects & Security**: Hardened `.bzproj` workspace save/restore state parity, fixed high-DPI PNG/SVG/PDF/Python export edge cases, tightened Electron IPC origin/path validation, and verified zero regressions across automated frontend, backend, and security test suites.

## [v0.14.9] - 2026-12-30
### Performance & Stability
- **Zero-Reload 3D Volume Evolution & Synchronized Cross-Section / Isosurface Fast Path**:
  - Added a dedicated adaptive GPU volume texture ring cache (`volumeFrameCache`, up to 3,200 MiB on 32 GB systems — fitting 44 full-resolution 3D cubes in RAM) paired with a vectorized 8-thread `/api/nc/volume_frame` backend normalizer (cutting 3D frame transfers 4× from 276 MB to 69 MB with zero-copy `mmap` NVMe reads).
  - Replaced aborting sliding-window preloads with a persistent, non-aborting Volume preloader (`startPersistentVolumePreloader`) whose playhead updates in place (`updateAnchor`) with monotonic progress tracking and zero request cancellations.
  - Unlocked the zero-reload Gear-1.5 fast path when **Cross-Section** (lat/lon/depth/A→B transect) or **3D Isosurface** overlays are open: playback decodes active 2D slices directly from the GPU volume buffer in `< 1 ms` (with reusable canvas buffers, dense-grid `index` copy optimization, and no per-frame React meta re-renders), then transparently upgrades the paused slice via a tiny ~0.5 MB exact `Float32` 2D fetch from NVMe SSD for full scientific precision on hover readouts and exports.
  - Removed redundant per-frame `GetCurrentArray()` 138 MB stitches in `DataCube` and `uniformUpdater`, and skipped duplicate `createDataTexture()` passes on `.bzproj` restore when custom colorbar scales already match.
- **Zero-Drop NVMe Disk L2 & Automatic SSD Selection**:
  - Upgraded Disk L2 background persistence to 2 parallel writer threads with expanded queue capacity (48 items / 1.5 GB) and serialized Windows index commits, eliminating cache write drops during rapid playback bursts.
  - Added non-admin Windows `IOCTL_STORAGE_QUERY_PROPERTY` SSD vs. HDD detection: auto-selects a fast non-system NVMe SSD cache directory when available, displays live `SSD` / `HDD` status badges inside **Tools → Local SSD Cache…**, and offers a one-click SSD migration action if the cache directory currently sits on a mechanical HDD.

### Fixed
- Fixed a stale bottom-right "Caching volume frames…" status pill remaining visible after active playback started or background caching completed (`✓`).

## [v0.14.8] - 2026-12-30
### Added & Fixed
- **Local NVMe / SSD Disk L2 Cache**: Added a crash-safe, lossless bit-exact (`float32`/`float64`) local SSD L2 cache (`.pgl2` 64-byte CRC-protected blobs) with direct `fp.seek()` contiguous sub-slicing, contiguous Z-slab tiling, bounded asynchronous background writing, automatic source-file mtime/size invalidation, cross-session & single/multi-file cache sharing, drive free-space safety floor, and a dedicated **Tools → Local SSD Cache…** configuration & telemetry panel (configurable 5–50 GB quota, custom cache directory, live hit-rate/read-speed stats, and one-click clear). Cuts repeated NetCDF/HDF5 frame loads by ~50× on local NVMe while keeping memory usage lean.
- **Deduplicated Country Land Borders & Zero Coastline Conflict**: Replaced full closed country polygons in the Country Borders overlay with a deduplicated interior land-border layer (`world_land_borders_chn.json`) aligned to the authoritative China 2023 Standard Map border (eliminating duplicate border lines along China–India and neighboring frontiers) while completely separating borders from ocean coastlines (`ne_50m_coastline.json`).

## [v0.14.7] - 2026-12-30
### Fixed & Improved
- **Zero-Reload Multi-File Preloading & Playback**: Fixed repeated reloading and spurious `0/N` cache resets when stepping, scrubbing, playing, or pausing multi-file merged time series.
  - Canonicalized scalar vs. single-step cache keys (`t` and `[t, t+1]`) and normalized non-time slice fingerprints so frame 0 is never fetched twice and the first playback step never aborts background caching.
  - Added synchronous `CacheStore` pre-scanning before emitting preload progress, real shared-Promise in-flight deduplication, and strict skip/error accounting so failed frames never report a false ready (`✓`) state.
  - Added smart `shouldRecenterPreloadAnchor` window control (never restarts once uncapped full series finishes; smooth forward-biased sliding window when RAM-capped, with honest `sliding window` progress and badge indicators) and eliminated competing duplicate prefetchers.
  - Enabled `< 0.2 ms` Gear-1 2D-plane cache hits for manual stepping (`<`/`>`, time slider, arrow keys) in Sphere/Flat views and eliminated forced 3D reloads on pause (lazy full-3D hydration only when switching to Volume or opening Cross-Section / Analysis).
  - Rebalanced adaptive RAM budgets between frontend Float16 `CacheStore` / `plane2dCache` and backend Float32 `binSliceCache`, and added backend contiguous Z-slab memory tiling plus parent/child sub-slab deduplication to eliminate double disk reads.
- **Non-Intrusive GitHub Star Prompt**: Added a minimalist, friendly prompt reminding users to star Pelagic on GitHub after 3 cumulative active days or 3 successful exports (30-day cooldown, at most 3 prompts lifetime).

## [v0.14.6] - 2026-12-30
### Performance & Multi-File Caching
- **Multi-File Silent Preload & Priority Preemption**: Upgraded multi-file temporal merge caching with interactive-first backend preemption (`X-Priority`), dedicated background HDF5 decode pool, deduplicated lookahead queue, new batched `/api/nc/slice_batch` endpoint, 128-handle local `h5py` pool with Windows NTFS non-ASCII hardlink fallback, playhead-centered bidirectional 2D-plane-first sliding window preloader, and 4D Z-axis virtual chunking for large high-resolution 4D cubes.
- **Zero-Copy Frame Access & Rendering Acceleration**: Added zero-copy single-chunk fast path and stitched-buffer memo in `GetCurrentArray()` (eliminating multi-GB/s GC during globe hover & slicing), 1D separable fast path and LRU UV caching in `ProjectionTexture` (~700× faster cylindrical reprojection), native `Float16Array` GPU texture packing, persistent in-place 3D volume transfer-function LUT, 256-entry `Uint32Array` colormap LUT for Cross-Section rendering (30×–60× faster), and memoized `useCoordBounds` + narrow store subscriptions to eliminate 60 FPS geometry rebuild churn.
- **Vectorized Scientific Compute**: Accelerated backend & frontend Theil-Sen/Mann-Kendall trends, batched parallel multi-file temporal statistics, cache-tiled vertical diagnostics, unrolled transect bilinear sampling & range-culled contouring, split-memoized 3D isosurfaces, lock-free curvilinear lookup generation, and zero-base64 binary NetCDF derived-field export.

### Fixed
- Fixed `MemoryLRU` active-frame eviction & oversized-entry self-eviction, `coarsen3DArray` off-by-one shear bug when `factor >= 3`, `CrossSectionPanel` 1-frame lag during silent multi-file stepping, `sentinelCache` thread-safety race, `_InFlightSlot` wait sharing, missing `timeCalendar` in `/api/nc/open_multi`, and non-dated 65–120 file timestamp extrapolation.
- Fixed WebGPU `CustomShader` / `DataProcess` buffer VRAM leaks, Volume NaN Porter-Duff alpha compositing, `sphere.ts` border latitude cosine, `DataCube` atmospheric/land vertical flip consistency, `PointCloud` 5× scale mismatch, and `PlotPoints` disposal leak.
- Fixed `.bzproj` 16 MB open limit, cold-start preference overwrite race, `useF16Textures` & 2D `derivedField` restore issues, `unitDensityRef` persistence, `OceanAnalysisPanel` transactional error recovery & colormap restore, `CrossSectionPanel` OMZ native-unit conversion & `0 m` log-depth preservation, `TimeSeriesDrawer` coarsen/slice/scaling & disjoint-epoch CSV bounds, small-magnitude scientific formatting (`<1e-3`), Multi-Panel volume/climatology export, and macOS no-window menu actions.
- Added an interactive Pelagic project star inside the Sphere dark-mode starfield.

## [v0.14.5] - 2026-12-30
### Added
- Bilingual **Terms of Use & Disclaimer** ([TERMS.md](./TERMS.md)) defining academic research / non-commercial distribution scope, scientific computation & cartographic disclaimers, and limitation of liability.
- Windows NSIS installer license/terms acceptance step requiring explicit user agreement before installation.
- Standard release & compliance documentation: [PRIVACY.md](./PRIVACY.md), [SECURITY.md](./SECURITY.md), [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md), [CITATION.cff](./CITATION.cff), structured GitHub Issue templates, and release `SHA256SUMS.txt`.

## [v0.14.4] - 2026-12-29
### Added & Fixed
- Automatic return to 3D Volume view after selecting A → B transect endpoints (and on `Esc` cancel / re-pick).
- High-contrast WebGPU dual-layer A → B great-circle line and ringed **A / B** endpoint markers rendered directly on the 3D Volume top surface.

## [v0.14.3] - 2026-12-29
### Added & Fixed
- Fixed 3D Volume depth-stacking animation coastlines detaching/piercing through the volume; coastlines now remain strictly pinned to the top surface (or atmospheric ground plane).
- Enabled simultaneous side-by-side display of Depth Profile and Time Series drawers on multi-file / 4D datasets with independent map-picking focus.
- Upgraded `.bzproj` workspace project format to v3 to save and instantaneously restore open drawers, extracted curves, derived fields, camera pose/pan, theme, and language.
- Auto-close Cross-Section panel when switching active variables.

## [v0.14.2] - 2026-12-28
### Fixed
- Resolved React error #310 hook ordering issue in `LayerBar` and added an automated AST Rules-of-Hooks regression test across all components and hooks.

## [v0.14.1] - 2026-12-28
### Added & Fixed
- Analytics Workbench Batch 1 + 2: interactive region box drawing, NetCDF export of derived statistical fields, main-view `p < 0.05` significance stippling, regional/multi-epoch depth profiles with `±1σ` envelopes, 3D outlier QC highlighting, vertical mean/column inventory/isosurface depth/threshold volume series, zonal/meridional sections, Hovmöller diagrams, custom baseline anomalies, two-epoch Welch *t* comparison, and deseasonalized Theil-Sen / Mann-Kendall trends.
- Zero-flicker offscreen MP4 recording studio.

## [v0.14.0] - 2026-12-28
### Added & Fixed
- Compact publication figure export layouts, cinematic camera trajectories for MP4 export, 100+ geoscience unit conversions, custom colorbar range bounds, and domain-aware ocean/atmosphere 3D volume borders.

## [v0.13.0 – v0.13.7] - 2026-12-25 to 2026-12-27
### Added & Fixed
- Native MATLAB `.mat` (v4/v5/v7.3) support, multi-file virtual time-axis concatenation with streaming statistics, Pacific-centered (`160°W`) Equirectangular & Sphere defaults, dedicated Time Series & Depth Profile drawers, adaptive 3D depth axis labels, and macOS DMG-gated auto-updates.
