# Changelog · 更新日志

All notable user-facing changes to Pelagic are documented in this file.  
Full release assets and SHA-256 checksums are published on [GitHub Releases](https://github.com/layne1202/pelagic/releases).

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
