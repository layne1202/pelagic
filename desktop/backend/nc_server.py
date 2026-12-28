#!/usr/bin/env python3
"""
Browzarr Desktop native NetCDF4 / HDF5 backend server.
Serves both Browzarr's static UI (`out/`) and high-speed native NetCDF slicing
endpoints on a single localhost origin (127.0.0.1) with zero CORS overhead.
"""

from __future__ import annotations

import argparse
import atexit
import bisect
import concurrent.futures
import ctypes
import gc
import itertools
import json
import math
import mimetypes
import os
import re
import secrets
import shutil
import signal
import socket
import sys
import threading
import time as _time
import urllib.parse
import zlib
from collections import Counter, OrderedDict, deque
from datetime import datetime, timedelta
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import netCDF4 as nc
import numpy as np
try:
    import h5py  # type: ignore
except Exception:
    h5py = None  # type: ignore
try:
    import cftime  # type: ignore
except Exception:
    cftime = None  # type: ignore

H5PY_AVAILABLE = h5py is not None
_H5Z_FILTER_DEFLATE = 1
_H5Z_FILTER_SHUFFLE = 2
_H5_ALLOWED_FILTERS = frozenset({_H5Z_FILTER_DEFLATE, _H5Z_FILTER_SHUFFLE})
_H5_WORKERS = min(16, max(2, os.cpu_count() or 4))
_H5_EXECUTOR_LOCK = threading.Lock()
_H5_EXECUTOR: concurrent.futures.ThreadPoolExecutor | None = None


def _get_h5_executor() -> concurrent.futures.ThreadPoolExecutor:
    global _H5_EXECUTOR
    ex = _H5_EXECUTOR
    if ex is not None:
        return ex
    with _H5_EXECUTOR_LOCK:
        if _H5_EXECUTOR is None:
            _H5_EXECUTOR = concurrent.futures.ThreadPoolExecutor(
                max_workers=_H5_WORKERS,
                thread_name_prefix="pelagic-h5",
            )
            atexit.register(_shutdown_h5_executor)
        return _H5_EXECUTOR


def _shutdown_h5_executor() -> None:
    global _H5_EXECUTOR
    ex = _H5_EXECUTOR
    _H5_EXECUTOR = None
    if ex is not None:
        try:
            ex.shutdown(wait=False, cancel_futures=True)
        except Exception:
            pass

_BACKEND_DIR = str(Path(__file__).resolve().parent)
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)
import geo_proj  # noqa: E402
import mat_reader  # noqa: E402

# Ensure correct MIME types on Windows (registry often lacks .wasm / .mjs / .webp)
EXTRA_MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".glsl": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}

DTYPE_MAP = {
    "int8": "int8",
    "uint8": "uint8",
    "int16": "int16",
    "uint16": "uint16",
    "int32": "int32",
    "uint32": "uint32",
    "int64": "int64",
    "uint64": "uint64",
    "float32": "float32",
    "float64": "float64",
    "str": "string",
    "bytes": "string",
}

TYPE_SIZE_FALLBACK = {
    "int8": 1,
    "uint8": 1,
    "int16": 2,
    "uint16": 2,
    "int32": 4,
    "uint32": 4,
    "int64": 8,
    "uint64": 8,
    "float32": 4,
    "float64": 8,
}


def serialize_attr_value(val: Any) -> Any:
    """Match netcdf4-wasm attribute encoding: strings stay str, numbers become lists."""
    if isinstance(val, (str, bytes)):
        return val.decode("utf-8", errors="replace") if isinstance(val, bytes) else val
    if isinstance(val, np.ndarray):
        if val.dtype.kind in ("U", "S", "O"):
            if val.size == 1:
                item = val.item()
                return item.decode("utf-8", errors="replace") if isinstance(item, bytes) else str(item)
            return [
                x.decode("utf-8", errors="replace") if isinstance(x, bytes) else str(x)
                for x in val.ravel().tolist()
            ]
        arr = val.ravel()
        out = []
        for x in arr.tolist():
            if isinstance(x, float) and (np.isnan(x) or np.isinf(x)):
                out.append(None)
            else:
                out.append(x)
        return out
    if isinstance(val, (np.generic,)):
        py = val.item()
        if isinstance(py, float) and (np.isnan(py) or np.isinf(py)):
            return [None]
        return [py]
    if isinstance(val, (int, float, bool)):
        if isinstance(val, float) and (np.isnan(val) or np.isinf(val)):
            return [None]
        return [val]
    return str(val)


def read_attrs(nc_obj: Any) -> dict[str, Any]:
    attrs: dict[str, Any] = {}
    for name in nc_obj.ncattrs():
        try:
            attrs[name] = serialize_attr_value(nc_obj.getncattr(name))
        except Exception:
            attrs[name] = ""
    return attrs


def resolve_group_and_var(ds: nc.Dataset, var_path: str) -> tuple[nc.Dataset, nc.Variable]:
    parts = [p for p in var_path.split("/") if p]
    if not parts:
        raise KeyError("Empty variable name")
    grp = ds
    for g in parts[:-1]:
        grp = grp.groups[g]
    return grp, grp.variables[parts[-1]]


def collect_var_info(ds: nc.Dataset, var_path: str) -> dict[str, Any]:
    grp, var = resolve_group_and_var(ds, var_path)
    shape = [int(s) for s in var.shape]
    dim_names = list(var.dimensions)
    dims_meta: list[dict[str, Any]] = []
    size = 1
    for dname, dlen in zip(dim_names, shape):
        size *= dlen
        units = None
        coord_id: str | None = None
        # Search upward for coordinate variable matching dim name; fallback to a unique 1D
        # coordinate variable whose sole dimension is (dname,) (e.g. bry_time(time), ocean_time(time), pco2_time(ptime))
        cur: nc.Dataset | None = grp
        while cur is not None:
            if dname in cur.variables:
                gpath = cur.path.strip("/")
                coord_id = f"{gpath}/{dname}" if gpath else dname
                coord_var = cur.variables[dname]
                if "units" in coord_var.ncattrs():
                    u = serialize_attr_value(coord_var.getncattr("units"))
                    units = u if isinstance(u, str) else str(u)
                break
            cur = cur.parent
        if coord_id is None and dlen >= 1:
            dl = dname.lower()
            cur = grp
            while cur is not None and coord_id is None:
                cands: list[tuple[int, str, Any]] = []
                for cvn, cv in cur.variables.items():
                    if getattr(cv, "ndim", 0) != 1 or tuple(cv.dimensions) != (dname,):
                        continue
                    dt = getattr(cv, "dtype", None)
                    if dt is str or not isinstance(dt, np.dtype) or not np.issubdtype(dt, np.number):
                        continue
                    cvl = cvn.lower()
                    if cvl.endswith(("_bnds", "_bounds", "_qc", "_flag", "_error")):
                        continue
                    score = 0
                    u_cv = str(getattr(cv, "units", "") or "").lower()
                    if "since" in u_cv or "degree" in u_cv:
                        score += 6
                    if dl in cvl:
                        score += 4
                    if any(k in cvl for k in ("time", "lat", "lon", "depth", "pres", "lev", "sigma", "date")):
                        score += 3
                    if score > 0:
                        cands.append((score, cvn, cv))
                if cands:
                    cands.sort(key=lambda item: (-item[0], len(item[1]), item[1]))
                    _, best_vn, best_cv = cands[0]
                    gpath = cur.path.strip("/")
                    coord_id = f"{gpath}/{best_vn}" if gpath else best_vn
                    if "units" in best_cv.ncattrs():
                        u = serialize_attr_value(best_cv.getncattr("units"))
                        units = u if isinstance(u, str) else str(u)
                    break
                cur = cur.parent
        is_unlimited = False
        cur_dim: nc.Dataset | None = grp
        while cur_dim is not None:
            if dname in cur_dim.dimensions:
                is_unlimited = bool(cur_dim.dimensions[dname].isunlimited())
                break
            cur_dim = cur_dim.parent
        calendar = None
        if coord_id:
            try:
                _, cvar = resolve_group_and_var(ds, coord_id)
                if "calendar" in cvar.ncattrs():
                    cal = serialize_attr_value(cvar.getncattr("calendar"))
                    calendar = cal if isinstance(cal, str) else str(cal)
            except Exception:
                pass
        dims_meta.append({
            "name": dname,
            "len": int(dlen),
            "id": coord_id,
            "units": units,
            "calendar": calendar,
            "unlimited": is_unlimited,
        })

    raw_dtype = "str" if var.dtype is str else str(var.dtype)
    dtype = DTYPE_MAP.get(raw_dtype, raw_dtype)
    chunk_info = var.chunking()
    if isinstance(chunk_info, (list, tuple)) and len(chunk_info) == len(shape):
        is_chunked = True
        chunks = [int(c) for c in chunk_info]
    else:
        is_chunked = False
        chunks = shape

    itemsize = int(getattr(var.dtype, "itemsize", TYPE_SIZE_FALLBACK.get(dtype, 4)))
    attrs = read_attrs(var)
    total_float32 = int(size * 4)
    # VRAM/memory guardrail recommendation for large 2D/3D/4D fields
    rec_coarsen = 1
    if total_float32 > 512 * 1024 * 1024:
        rec_coarsen = 4
    elif total_float32 > 200 * 1024 * 1024:
        rec_coarsen = 2
    grid_type, vertical_type, warnings = _detect_grid_warnings(ds, var, dim_names, attrs)
    if len(shape) == 2 and total_float32 > 512 * 1024 * 1024:
        warnings.append(f"Very large 2D raster ({shape[0]}x{shape[1]}, ~{total_float32 // (1024*1024)} MB). Enable coarsening ({rec_coarsen}x) to avoid out-of-memory issues.")
    return {
        "name": var_path,
        "dtype": dtype,
        "dtype_base": dtype,
        "shape": shape,
        "dims": dims_meta,
        "dimensions": dim_names,
        "size": int(size),
        "totalSize": int(size * itemsize),
        "estimatedFloat32Bytes": total_float32,
        "recommendedCoarsen": rec_coarsen,
        "gridType": grid_type,
        "verticalType": vertical_type,
        "warnings": warnings,
        "attributes": attrs,
        "chunked": is_chunked,
        "chunks": chunks,
    }


def _detect_grid_warnings(ds: nc.Dataset, var: nc.Variable, dim_names: list[str], attrs: dict[str, Any]) -> tuple[str, str, list[str]]:
    """Detect curvilinear/unstructured grids and sigma vertical coords so UI can advise accurately."""
    warnings: list[str] = []
    grid_type = "regular"
    vertical_type = "standard"

    coord_attr = str(attrs.get("coordinates", "") or "")
    coord_tokens = [t.strip() for t in coord_attr.replace(",", " ").split() if t.strip()]
    for name in list(ds.variables.keys())[:200]:
        low = name.lower()
        if low in ("nav_lon", "nav_lat", "tlon", "tlat", "ulon", "ulat", "xlon", "xlat", "lon_rho", "lat_rho"):
            v = ds.variables[name]
            if len(v.dimensions) >= 2:
                grid_type = "curvilinear"
                break
    if grid_type == "regular":
        for tok in coord_tokens:
            if tok in ds.variables and len(ds.variables[tok].dimensions) >= 2:
                grid_type = "curvilinear"
                break
    low_dims = [d.lower() for d in dim_names]
    if "node" in low_dims or "nele" in low_dims:
        grid_type = "unstructured"
    elif ("n_prof" in low_dims and ("n_levels" in low_dims or "n_level" in low_dims)) or (
        "n_stations" in low_dims and "n_samples" in low_dims
    ):
        grid_type = "profile_table"
    elif (
        any(d in ("s_rho", "s_w") for d in low_dims)
        and (
            (("xi_rho" in low_dims or "xi_u" in low_dims) and not any(d in ("eta_rho", "eta_v") for d in low_dims))
            or (("eta_rho" in low_dims or "eta_v" in low_dims) and not any(d in ("xi_rho", "xi_u") for d in low_dims))
        )
    ):
        grid_type = "boundary_curtain"

    if any(d.lower() in ("s_rho", "s_w", "sigma", "lev_sigma", "hybrid_sigma") for d in dim_names):
        vertical_type = "sigma"
    elif any("sigma" in str(attrs.get(k, "")).lower() for k in ("standard_name", "formula_terms")):
        vertical_type = "sigma"

    if grid_type == "curvilinear":
        warnings.append("Curvilinear/2D lon-lat grid detected (e.g. NEMO/ORCA/ROMS). Index-space preview may look warped; regrid to regular lon/lat for accurate maps.")
    elif grid_type == "unstructured":
        warnings.append("Unstructured triangular mesh detected (e.g. FVCOM). Direct raster display is unsupported; interpolate to a regular grid first.")
    elif grid_type == "profile_table":
        warnings.append("Non-gridded profile/CTD table detected (e.g. GTSPP/Argo/GEOTRACES). Values are indexed by station/level rather than regular lon/lat map coordinates.")
    elif grid_type == "boundary_curtain":
        warnings.append("Open-boundary vertical curtain (sigma x boundary transect) detected. Use Flat or 3D Volume view (Sphere map does not apply to vertical boundary walls).")
    if vertical_type == "sigma":
        warnings.append("Terrain-following sigma vertical coordinate detected. Depth labels reflect sigma levels rather than geometric meters.")
    return grid_type, vertical_type, warnings


def collect_dataset_summary(ds: nc.Dataset) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]]]:
    global_attrs = read_attrs(ds)
    is_ioapi = ("GDTYP" in global_attrs and "XORIG" in global_attrs and "XCELL" in global_attrs)
    variables: dict[str, Any] = {}
    full_meta: list[dict[str, Any]] = []
    var_index = 0

    def _visit(grp: nc.Dataset, prefix: str, ancestor_dims: set[str]) -> None:
        nonlocal var_index
        local_dims = ancestor_dims | set(grp.dimensions.keys())
        for vname in grp.variables.keys():
            vpath = f"{prefix}/{vname}" if prefix else vname
            try:
                info = collect_var_info(ds, vpath)
            except Exception:
                continue
            full_meta.append(info)
            if is_ioapi and vname.upper() == "TFLAG":
                var_index += 1
                continue
            # Match netcdf4-wasm: exclude pure coordinate variables & 0D scalar metadata (e.g. crs, profile counts)
            if vname not in local_dims and len(info.get("shape", [])) >= 1:
                variables[vpath] = {"id": var_index, "name": vpath}
            var_index += 1
        for gname, sub in grp.groups.items():
            sub_prefix = f"{prefix}/{gname}" if prefix else gname
            _visit(sub, sub_prefix, local_dims)

    _visit(ds, "", set())
    return global_attrs, variables, full_meta


MEMORY_OPEN_LIMIT_BYTES = int(os.environ.get("BROWZARR_MEMORY_OPEN_MB", "1536")) * 1024 * 1024
MAX_SLICE_BYTES = 512 * 1024 * 1024
SESSION_MAX_COUNT = int(os.environ.get("PELAGIC_MAX_SESSIONS", "32"))
SESSION_IDLE_TTL_SEC = float(os.environ.get("PELAGIC_SESSION_TTL_SEC", "3600"))
TEMPORAL_CACHE_MAX_BYTES = 256 * 1024 * 1024
TEMPORAL_CACHE_MAX_ENTRY_BYTES = 128 * 1024 * 1024
CLIM_CACHE_MAX_BYTES = 256 * 1024 * 1024
CLIM_CACHE_MAX_ENTRY_BYTES = 128 * 1024 * 1024
# Global re-entrant lock protecting non-thread-safe libnetcdf/libhdf5 across concurrent HTTP sessions.
# Lock order invariant: always acquire entry["lock"] BEFORE NC_GLOBAL_LOCK (never reverse).
NC_GLOBAL_LOCK = threading.RLock()
# Process-global per-st_dev active HDF5 handle registry for zero-inode volumes (WinFsp/SSHFS Z:/X:).
# Protected strictly by NC_GLOBAL_LOCK so cross-session opens never alias libhdf5 (st_dev, 0) handles.
_ZERO_INO_ACTIVE_BY_DEV: dict[int, dict[str, Any]] = {}


def _normalize_var_path(var_path: Any) -> str:
    if not isinstance(var_path, str):
        raise ValueError("Invalid variable name")
    norm = "/".join(p for p in var_path.strip().split("/") if p)
    if not norm:
        raise ValueError("Empty variable name")
    return norm


def _ensure_entry_open(entry: dict[str, Any]) -> None:
    if entry.get("closed"):
        raise KeyError("Session closed")


def _dim_coord_id(info: dict[str, Any], ax_idx: int) -> str:
    dims_meta = info.get("dims") or []
    if 0 <= ax_idx < len(dims_meta):
        cid = dims_meta[ax_idx].get("id")
        if cid:
            return str(cid)
    dims = info.get("dimensions") or []
    return str(dims[ax_idx]) if 0 <= ax_idx < len(dims) else ""


def _finite_or_none(val: Any, ndigits: int | None = None) -> float | None:
    try:
        fv = float(val)
    except Exception:
        return None
    if not math.isfinite(fv):
        return None
    return round(fv, ndigits) if ndigits is not None else fv


def _validate_slice_bounds(
    info: dict[str, Any] | None,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
) -> tuple[list[int] | None, list[int] | None]:
    if info is None:
        return starts, counts
    shape = [int(s) for s in info.get("shape", [])]
    if starts is None and counts is None:
        total = 1
        for s in shape:
            total *= max(1, s)
        elem_bytes = 8 if is_coord_full else 4
        if total * elem_bytes > MAX_SLICE_BYTES:
            raise ValueError(
                f"Requested full slice (~{total * elem_bytes // (1024 * 1024)} MB) exceeds {MAX_SLICE_BYTES // (1024 * 1024)} MB limit"
            )
        return None, None
    if not isinstance(starts, (list, tuple)) or not isinstance(counts, (list, tuple)):
        raise ValueError("starts and counts must both be arrays")
    if len(starts) != len(counts) or len(starts) != len(shape):
        raise ValueError(f"starts/counts rank mismatch (expected {len(shape)})")
    clean_s: list[int] = []
    clean_c: list[int] = []
    total = 1
    for ax, (raw_s, raw_c) in enumerate(zip(starts, counts)):
        if isinstance(raw_s, bool) or isinstance(raw_c, bool):
            raise ValueError("starts/counts must contain integers")
        try:
            si = int(raw_s)
            ci = int(raw_c)
        except Exception as exc:
            raise ValueError("starts/counts must contain integers") from exc
        if si < 0 or ci < 0 or si + ci > shape[ax]:
            raise ValueError(f"Slice out of bounds on axis {ax}: start={si}, count={ci}, len={shape[ax]}")
        clean_s.append(si)
        clean_c.append(ci)
        total *= max(1, ci)
    if total * 4 > MAX_SLICE_BYTES:
        raise ValueError(
            f"Requested slice (~{total * 4 // (1024 * 1024)} MB) exceeds {MAX_SLICE_BYTES // (1024 * 1024)} MB limit"
        )
    return clean_s, clean_c


def _win_short_path(path: str) -> str | None:
    if os.name != "nt":
        return None
    try:
        buf_len = 1024
        buf = ctypes.create_unicode_buffer(buf_len)
        needed = ctypes.windll.kernel32.GetShortPathNameW(path, buf, buf_len)
        if needed >= buf_len:
            buf = ctypes.create_unicode_buffer(needed + 1)
            needed = ctypes.windll.kernel32.GetShortPathNameW(path, buf, needed + 1)
        if needed > 0 and buf.value:
            return buf.value
    except Exception:
        pass
    return None


_PID_LINK_RE = re.compile(r"^pid(\d+)_")


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, int(pid))
            if not handle:
                return ctypes.windll.kernel32.GetLastError() == 5
            try:
                exit_code = ctypes.c_ulong(0)
                ok = ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code))
                return bool(ok and exit_code.value == 259)
            finally:
                ctypes.windll.kernel32.CloseHandle(handle)
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _get_ascii_link_dir(drive: str) -> str | None:
    """Return a user-writable pure-ASCII directory on the same drive for NTFS hardlinks / temp exports."""
    if not drive or not drive.isascii():
        return None
    for env_k in ("TEMP", "TMP"):
        tdir = os.environ.get(env_k, "").strip()
        if tdir and tdir.isascii() and os.path.splitdrive(tdir)[0].upper() == drive.upper():
            return os.path.join(tdir, "pelagic_tmp_links")
    return os.path.join(drive + os.sep, ".pelagic_tmp_links")


def _sweep_stale_temp_links() -> None:
    """Remove leftover hardlinks/temp files created by dead processes at startup."""
    cand_dirs: list[str] = []
    for env_k in ("TEMP", "TMP"):
        tdir = os.environ.get(env_k, "").strip()
        if tdir:
            p = os.path.join(tdir, "pelagic_tmp_links")
            if os.path.isdir(p) and p not in cand_dirs:
                cand_dirs.append(p)
    if os.name == "nt":
        for drv_letter in "CDEFGHIJKLMNOPQRSTUVWXYZ":
            for sub in (".pelagic_tmp_links", ".browzarr_tmp_links"):
                p = f"{drv_letter}:\\{sub}"
                if os.path.isdir(p) and p not in cand_dirs:
                    cand_dirs.append(p)
    for d in cand_dirs:
        try:
            for fname in os.listdir(d):
                m = _PID_LINK_RE.match(fname)
                if not m:
                    continue
                pid = int(m.group(1))
                if not _is_pid_alive(pid):
                    try:
                        os.unlink(os.path.join(d, fname))
                    except OSError:
                        pass
            if not os.listdir(d):
                os.rmdir(d)
        except OSError:
            pass


def _detect_path_inode_info(path: str) -> tuple[bool, int | None]:
    """Return (is_zero_inode, st_dev) to detect WinFsp/SSHFS/virtual mounts where st_ino == 0."""
    try:
        st = os.stat(path)
        return (st.st_ino == 0), int(st.st_dev)
    except OSError:
        return True, None


def _evict_zero_ino_dev_locked(st_dev: int | None) -> None:
    """Close any active HDF5 handle on a zero-inode st_dev across all sessions. Caller MUST hold NC_GLOBAL_LOCK."""
    if st_dev is None:
        return
    prev_entry = _ZERO_INO_ACTIVE_BY_DEV.pop(st_dev, None)
    if prev_entry is None:
        return
    mcache = prev_entry.get("multiCache")
    if mcache is not None:
        for old_idx in list(mcache.keys()):
            _close_cached_handle(mcache.pop(old_idx))
        prev_entry["ds"] = None
    else:
        ds_prev = prev_entry.get("ds")
        if ds_prev is not None:
            _close_cached_handle((ds_prev, prev_entry.get("memBuf"), prev_entry.get("linkPath")))
            prev_entry["ds"] = None
            prev_entry["memBuf"] = None
            prev_entry["linkPath"] = None


def _open_nc_unicode_safe(resolved: str) -> tuple[Any, bytes | None, str | None]:
    """
    Open a NetCDF or MATLAB (.mat v4/v5/v7/v7.3) file safely on Windows even when the path
    contains Chinese/non-ASCII characters. Returns (dataset, memory_buffer_ref, temp_hardlink_path).
    """
    if mat_reader.is_mat_file(resolved):
        if not mat_reader.is_mat_v73_hdf5(resolved):
            # Pure-Python MATLAB Level 5/4 parser natively handles arbitrary Unicode paths
            return mat_reader.MatDatasetAdapter(resolved), None, None
        # MATLAB v7.3 (HDF5): open underlying HDF5 dataset Unicode-safely, then wrap in MatDatasetAdapter
        h5_ds, mem_buf, link_path = _open_hdf5_unicode_safe(resolved)
        try:
            return mat_reader.MatDatasetAdapter(resolved, h5_ds=h5_ds), mem_buf, link_path
        except Exception:
            _close_cached_handle((h5_ds, mem_buf, link_path))
            raise
    return _open_hdf5_unicode_safe(resolved)


def _open_hdf5_unicode_safe(resolved: str) -> tuple[nc.Dataset, bytes | None, str | None]:
    """
    Open a NetCDF/HDF5 file safely on Windows even when the path contains Chinese/non-ASCII
    characters (netCDF-C / HDF5 on Windows often fails with Errno 22 on ANSI fopen).
    Returns (dataset, memory_buffer_ref, temp_hardlink_path).
    """
    is_zero, st_dev = _detect_path_inode_info(resolved)

    # 1. Direct open (fastest for ASCII paths and POSIX systems)
    try:
        with NC_GLOBAL_LOCK:
            if is_zero:
                _evict_zero_ino_dev_locked(st_dev)
            return nc.Dataset(resolved, "r"), None, None
    except OSError as direct_err:
        if resolved.isascii():
            raise direct_err

    # 2. Windows 8.3 short path (zero copy, instant, any size)
    short_path = _win_short_path(resolved)
    if short_path and short_path.isascii():
        try:
            with NC_GLOBAL_LOCK:
                if is_zero:
                    _evict_zero_ino_dev_locked(st_dev)
                return nc.Dataset(short_path, "r"), None, None
        except OSError:
            pass

    file_size = os.path.getsize(resolved)
    ascii_name = os.path.basename(resolved).encode("ascii", "ignore").decode("ascii").strip() or "dataset.nc"
    if not ascii_name.lower().endswith((".nc", ".nc3", ".nc4", ".netcdf", ".mat")):
        ascii_name = "dataset.nc"

    # 3. Same-drive NTFS hardlink (zero bytes copied, <1 ms, zero extra RAM even for GB files)
    drive = os.path.splitdrive(resolved)[0]
    link_dir = _get_ascii_link_dir(drive) if os.name == "nt" else None
    if link_dir:
        link_path = os.path.join(link_dir, f"pid{os.getpid()}_{secrets.token_hex(10)}_{ascii_name}")
        try:
            os.makedirs(link_dir, exist_ok=True)
            os.link(resolved, link_path)
            with NC_GLOBAL_LOCK:
                if is_zero:
                    _evict_zero_ino_dev_locked(st_dev)
                ds = nc.Dataset(link_path, "r")
            return ds, None, link_path
        except Exception:
            try:
                if os.path.exists(link_path):
                    os.unlink(link_path)
                if os.path.isdir(link_dir) and not os.listdir(link_dir):
                    os.rmdir(link_dir)
            except OSError:
                pass

    # 4. Unicode-safe Python binary read -> HDF5 in-memory open (fallback for exFAT/network drives)
    if file_size > MEMORY_OPEN_LIMIT_BYTES:
        raise MemoryError(
            f"File on non-ASCII/network path ({file_size // (1024 * 1024)} MB) exceeds "
            f"{MEMORY_OPEN_LIMIT_BYTES // (1024 * 1024)} MB in-memory open limit. "
            "Move or rename the file to an ASCII path or increase BROWZARR_MEMORY_OPEN_MB."
        )
    with open(resolved, "rb") as fp:
        raw_bytes = fp.read()
    with NC_GLOBAL_LOCK:
        ds = nc.Dataset(ascii_name, "r", memory=raw_bytes)
    return ds, raw_bytes, None


def _detect_total_ram_bytes() -> int:
    try:
        if os.name == "nt":
            class _MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]
            st = _MEMORYSTATUSEX()
            st.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
                return int(st.ullTotalPhys)
        elif hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_sz = os.sysconf("SC_PAGE_SIZE")
            if pages > 0 and page_sz > 0:
                return int(pages) * int(page_sz)
    except Exception:
        pass
    return 8 * 1024 * 1024 * 1024


def _pick_bin_slice_cache_bytes() -> int:
    env_mb = os.environ.get("PELAGIC_SLICE_CACHE_MB", "").strip()
    if env_mb.isdigit() and int(env_mb) >= 128:
        return int(env_mb) * 1024 * 1024
    ram_gb = _detect_total_ram_bytes() / (1024 ** 3)
    if ram_gb >= 24.0:
        return 2560 * 1024 * 1024
    if ram_gb >= 15.5:
        return 1792 * 1024 * 1024
    if ram_gb >= 11.5:
        return 1024 * 1024 * 1024
    return 768 * 1024 * 1024


_NUM_TOKEN_RE = re.compile(r"(\d+)")
MULTI_LRU_MAX_OPEN = 32
BIN_SLICE_CACHE_MAX_BYTES = _pick_bin_slice_cache_bytes()
BIN_SLICE_MAX_ENTRY_BYTES = 384 * 1024 * 1024


def _bin_cache_get(entry: dict[str, Any], key: tuple[Any, ...]) -> tuple[np.ndarray, str, list[int]] | None:
    cache: OrderedDict[tuple[Any, ...], tuple[np.ndarray, str, list[int], int]] | None = entry.get("binSliceCache")
    if not cache:
        return None
    if key in cache:
        cache.move_to_end(key)
        arr, dtype_name, shape, _nbytes = cache[key]
        return arr, dtype_name, shape
    # Sub-slice fast hit: e.g. a single depth layer requested when the full 3D timestep is already cached in RAM!
    req_var, req_starts, req_counts = key
    if req_starts is not None and req_counts is not None:
        ndim = len(req_starts)
        for c_key in reversed(list(cache.keys())):
            c_var, c_starts, c_counts = c_key
            if c_var != req_var or c_starts is None or c_counts is None or len(c_starts) != ndim:
                continue
            fits = True
            for ax in range(ndim):
                if req_starts[ax] < c_starts[ax] or (req_starts[ax] + req_counts[ax]) > (c_starts[ax] + c_counts[ax]):
                    fits = False
                    break
            if fits:
                c_arr, c_dtype, _c_shape, _nb = cache[c_key]
                if c_arr.ndim == ndim:
                    sl = tuple(
                        slice(req_starts[ax] - c_starts[ax], req_starts[ax] - c_starts[ax] + req_counts[ax])
                        for ax in range(ndim)
                    )
                    sub = np.ascontiguousarray(c_arr[sl])
                    return sub, c_dtype, [int(s) for s in sub.shape]
    return None


def _bin_cache_put(entry: dict[str, Any], key: tuple[Any, ...], arr: np.ndarray, dtype_name: str, shape: list[int]) -> None:
    nbytes = int(arr.nbytes)
    if arr.size <= 1 or nbytes <= 0 or nbytes > BIN_SLICE_MAX_ENTRY_BYTES:
        return
    cache: OrderedDict[tuple[Any, ...], tuple[np.ndarray, str, list[int], int]] | None = entry.get("binSliceCache")
    if cache is None:
        cache = OrderedDict()
        entry["binSliceCache"] = cache
        entry["binSliceCacheBytes"] = 0
    if key in cache:
        _, _, _, old_bytes = cache.pop(key)
        entry["binSliceCacheBytes"] = max(0, int(entry.get("binSliceCacheBytes", 0)) - old_bytes)
    cache[key] = (arr, dtype_name, shape, nbytes)
    cache.move_to_end(key)
    total = int(entry.get("binSliceCacheBytes", 0)) + nbytes
    while total > BIN_SLICE_CACHE_MAX_BYTES and cache:
        _, (_, _, _, evicted_bytes) = cache.popitem(last=False)
        total = max(0, total - evicted_bytes)
    entry["binSliceCacheBytes"] = total


def _natural_sort_key(file_path: str) -> list[Any]:
    name = os.path.basename(file_path).lower()
    return [int(tok) if tok.isdigit() else tok for tok in _NUM_TOKEN_RE.split(name)]


def _close_cached_handle(handle: tuple[nc.Dataset, bytes | None, str | None]) -> None:
    ds_item, _mem, lp = handle
    with NC_GLOBAL_LOCK:
        try:
            ds_item.close()
        except Exception:
            pass
    if lp:
        try:
            if os.path.exists(lp):
                os.unlink(lp)
            parent = os.path.dirname(lp)
            if os.path.isdir(parent) and not os.listdir(parent):
                os.rmdir(parent)
        except OSError:
            pass


def _detect_unique_inodes(paths: list[str]) -> bool:
    """
    Detect virtual/network filesystems (e.g. WinFsp/SSHFS Z:/X:, some exFAT/SMB mounts)
    where os.stat().st_ino is 0 or shared across distinct files. libhdf5 keys open file
    handles by (dev, ino) and will silently alias distinct files if multiple are kept open.
    """
    sample = paths[:min(4, len(paths))]
    seen: set[tuple[int, int]] = set()
    for p in sample:
        try:
            st = os.stat(p)
            if st.st_ino == 0:
                return False
            key = (int(st.st_dev), int(st.st_ino))
            if key in seen:
                return False
            seen.add(key)
        except OSError:
            return False
    return True


def _get_multi_dataset(entry: dict[str, Any], file_idx: int) -> nc.Dataset:
    """
    Lazy LRU opener for multi-file sessions.
    - Local filesystems with unique inodes: keeps up to MULTI_LRU_MAX_OPEN (16) HDF5 handles open
      (capped at 2 when in-memory buffers are active to bound RAM).
    - Network/virtual filesystems with st_ino==0 or shared inodes (e.g. WinFsp/SSHFS Z:):
      strictly evicts any active handle on the same st_dev across ALL sessions BEFORE opening
      the next file, completely preventing libhdf5 inode aliasing.
    """
    with NC_GLOBAL_LOCK:
        cache: OrderedDict[int, tuple[nc.Dataset, bytes | None, str | None]] = entry["multiCache"]
        if file_idx in cache:
            cache.move_to_end(file_idx)
            return cache[file_idx][0]

        unique_inodes = entry.get("uniqueInodes", True)
        zero_inode = bool(entry.get("zeroInode", False)) or (not unique_inodes)
        st_dev = entry.get("stDev")
        if zero_inode:
            # Must close ALL currently open handles on this st_dev across sessions AND this cache BEFORE opening
            _evict_zero_ino_dev_locked(st_dev)
            for old_idx in list(cache.keys()):
                _close_cached_handle(cache.pop(old_idx))
            entry["ds"] = None
            path = entry["paths"][file_idx]
            ds_item, mem_buf, link_path = _open_nc_unicode_safe(path)
            ds_item.set_auto_maskandscale(True)
            cache[file_idx] = (ds_item, mem_buf, link_path)
            entry["ds"] = ds_item
            if st_dev is not None and mem_buf is None:
                _ZERO_INO_ACTIVE_BY_DEV[st_dev] = entry
            return ds_item

        path = entry["paths"][file_idx]
        ds_item, mem_buf, link_path = _open_nc_unicode_safe(path)
        ds_item.set_auto_maskandscale(True)
        cache[file_idx] = (ds_item, mem_buf, link_path)
        cache.move_to_end(file_idx)
        has_mem = any(h[1] is not None for h in cache.values())
        max_open = 2 if has_mem else MULTI_LRU_MAX_OPEN
        while len(cache) > max_open:
            old_idx, old_handle = cache.popitem(last=False)
            if old_idx == 0 and max_open > 2 and len(cache) >= max_open:
                # Keep file 0 (schema reference) warm when inodes are unique and not memory-capped
                cache[old_idx] = old_handle
                cache.move_to_end(old_idx, last=True)
                old_idx, old_handle = cache.popitem(last=False)
            _close_cached_handle(old_handle)
        return ds_item


def _get_entry_dataset(entry: dict[str, Any], file_idx: int = 0) -> nc.Dataset:
    with NC_GLOBAL_LOCK:
        if entry.get("multiCache") is not None:
            return _get_multi_dataset(entry, file_idx)
        ds = entry.get("ds")
        if ds is not None:
            return ds
        # Lazily reopen single-file handle if it was evicted by another zero-inode session on the same st_dev
        st_dev = entry.get("stDev")
        if entry.get("zeroInode", False):
            _evict_zero_ino_dev_locked(st_dev)
        ds_item, mem_buf, link_path = _open_nc_unicode_safe(entry["path"])
        ds_item.set_auto_maskandscale(True)
        entry["ds"] = ds_item
        entry["memBuf"] = mem_buf
        entry["linkPath"] = link_path
        if entry.get("zeroInode", False) and st_dev is not None and mem_buf is None:
            _ZERO_INO_ACTIVE_BY_DEV[st_dev] = entry
        return ds_item


_DEPTH_DIM_RE = re.compile(
    r"^(depth|depth_std|depth_level|depth_t|depth_w|deptht|depthu|depthv|std_depth|dep|dep_\w+|lev|level|olevel|st_ocean|sw_ocean|z|z_t|z_t_\w+|z_w|z_w_\w+|zt|zw|zlev|moc_z|plev|pres|pressure|altitude|alt|sigma|eta|s_rho|s_w|rho_level)$",
    re.IGNORECASE,
)
_DEPTH_UNIT_RE = re.compile(
    r"^(m|meters?|metres?|cm|centimeters?|centimetres?|mm|millimeters?|millimetres?|km|dbar|decibars?|hpa|pa|mbar)$",
    re.IGNORECASE,
)


def _is_depth_dim(name: str, unit: str | None = None) -> bool:
    if _DEPTH_DIM_RE.match((name or "").strip()):
        return True
    if unit and _DEPTH_UNIT_RE.match(unit.strip()):
        return True
    return False


_CURV_KNOWN_PAIRS = (
    ("tlat", "tlong"),
    ("ulat", "ulong"),
    ("tlat", "tlon"),
    ("ulat", "ulon"),
    ("nav_lat", "nav_lon"),
    ("geolat", "geolon"),
    ("geolat_t", "geolon_t"),
    ("geolat_c", "geolon_c"),
    ("lat_rho", "lon_rho"),
    ("lat_u", "lon_u"),
    ("lat_v", "lon_v"),
    ("lat_psi", "lon_psi"),
    ("lat_r", "lon_r"),
    ("lats", "lons"),
    ("xlat", "xlong"),
    ("xlat_m", "xlong_m"),
    ("yc", "xc"),
    ("latitude", "longitude"),
    ("lat", "lon"),
)


def _has_valid_1d_geo_coord(ds: nc.Dataset, grp: nc.Dataset, dim_name: str, dim_len: int) -> bool:
    cur: nc.Dataset | None = grp
    cvar = None
    while cur is not None:
        if dim_name in cur.variables:
            cvar = cur.variables[dim_name]
            break
        cur = cur.parent
    if cvar is None or cvar.ndim != 1 or len(cvar) != dim_len:
        return False
    if cvar.dtype is str or not isinstance(cvar.dtype, np.dtype) or not np.issubdtype(cvar.dtype, np.number):
        return False
    units = str(getattr(cvar, "units", "") or "").lower()
    low = dim_name.lower()
    if any(k in units for k in ("degree", "deg_", "north", "south", "east", "west")):
        return True
    if low in ("lat", "latitude", "lon", "longitude", "long"):
        try:
            v0 = float(cvar[0])
            v1 = float(cvar[-1])
            if math.isfinite(v0) and math.isfinite(v1) and -185.0 <= min(v0, v1) and max(v0, v1) <= 365.0:
                return True
        except Exception:
            pass
    return False


def _classify_2d_geo_var(vname: str, vobj: nc.Variable) -> str | None:
    units = str(getattr(vobj, "units", "") or "").lower()
    std = str(getattr(vobj, "standard_name", "") or "").lower()
    low = vname.lower()
    if "degrees_north" in units or "degree_north" in units or std == "latitude":
        return "lat"
    if "degrees_east" in units or "degree_east" in units or std == "longitude":
        return "lon"
    if ("lat" in low) and ("lon" not in low) and not low.endswith(("_bnds", "_bounds", "_area")):
        return "lat"
    if ("lon" in low) and ("lat" not in low) and not low.endswith(("_bnds", "_bounds", "_area")):
        return "lon"
    return None


def _find_curvilinear_pair_for_var(
    ds: nc.Dataset, var_path: str, var: nc.Variable, grp: nc.Dataset
) -> tuple[str, str, bool] | None:
    """Return (lat2d_path, lon2d_path, transposed) when var's last 2 dims are curvilinear 2D lon/lat."""
    if var.ndim < 2:
        return None
    if var.dtype is str or not isinstance(var.dtype, np.dtype) or not np.issubdtype(var.dtype, np.number):
        return None
    dims = list(var.dimensions)
    low_dims = [d.lower() for d in dims]
    if "node" in low_dims or "nele" in low_dims:
        return None
    if "n_prof" in low_dims and ("n_levels" in low_dims or "n_level" in low_dims):
        return None

    dy, dx = dims[-2], dims[-1]
    ny, nx = int(var.shape[-2]), int(var.shape[-1])
    if ny < 8 or nx < 8 or dy == dx:
        return None
    if _has_valid_1d_geo_coord(ds, grp, dy, ny) and _has_valid_1d_geo_coord(ds, grp, dx, nx):
        return None

    def _resolve_2d(name_tok: str) -> tuple[str, nc.Variable] | None:
        cur: nc.Dataset | None = grp
        while cur is not None:
            if name_tok in cur.variables:
                v = cur.variables[name_tok]
                if v.ndim == 2:
                    gp = cur.path.strip("/")
                    vp = f"{gp}/{name_tok}" if gp else name_tok
                    return vp, v
            cur = cur.parent
        return None

    # Priority 1: explicit CF 'coordinates' attribute (e.g. "TLONG TLAT z_t time", "ULONG ULAT z_t time")
    coord_attr = str(getattr(var, "coordinates", "") or "")
    if coord_attr:
        lat_hit: tuple[str, bool] | None = None
        lon_hit: tuple[str, bool] | None = None
        for tok in coord_attr.replace(",", " ").split():
            tok = tok.strip()
            if not tok:
                continue
            found = _resolve_2d(tok)
            if not found:
                continue
            vp, cv = found
            if tuple(cv.dimensions) == (dy, dx):
                trans = False
            elif tuple(cv.dimensions) == (dx, dy):
                trans = True
            else:
                continue
            kind = _classify_2d_geo_var(tok, cv)
            if kind == "lat" and lat_hit is None:
                lat_hit = (vp, trans)
            elif kind == "lon" and lon_hit is None:
                lon_hit = (vp, trans)
        if lat_hit and lon_hit and lat_hit[1] == lon_hit[1]:
            if var_path in (lat_hit[0], lon_hit[0]):
                return None
            return lat_hit[0], lon_hit[0], lat_hit[1]

    # Priority 2: fallback well-known 2D curvilinear coordinate variable pairs in same/ancestor group
    cur_g: nc.Dataset | None = grp
    while cur_g is not None:
        low_map = {k.lower(): k for k in cur_g.variables.keys()}
        gp = cur_g.path.strip("/")
        for lat_k, lon_k in _CURV_KNOWN_PAIRS:
            if lat_k in low_map and lon_k in low_map:
                lv_name = low_map[lat_k]
                lov_name = low_map[lon_k]
                lv = cur_g.variables[lv_name]
                lov = cur_g.variables[lov_name]
                if lv.ndim == 2 and lov.ndim == 2:
                    if tuple(lv.dimensions) == (dy, dx) and tuple(lov.dimensions) == (dy, dx):
                        lp = f"{gp}/{lv_name}" if gp else lv_name
                        lop = f"{gp}/{lov_name}" if gp else lov_name
                        if var_path in (lp, lop):
                            return None
                        return lp, lop, False
                    if tuple(lv.dimensions) == (dx, dy) and tuple(lov.dimensions) == (dx, dy):
                        lp = f"{gp}/{lv_name}" if gp else lv_name
                        lop = f"{gp}/{lov_name}" if gp else lov_name
                        if var_path in (lp, lop):
                            return None
                        return lp, lop, True
        # Priority 3: Generalized 2D lat/lon variable pair sharing (dy, dx) or (dx, dy)
        lat_cands: list[tuple[str, bool]] = []
        lon_cands: list[tuple[str, bool]] = []
        for vn, vv in cur_g.variables.items():
            if getattr(vv, "ndim", 0) != 2:
                continue
            dt = getattr(vv, "dtype", None)
            if dt is str or not isinstance(dt, np.dtype) or not np.issubdtype(dt, np.number):
                continue
            vdims = tuple(vv.dimensions)
            if vdims == (dy, dx):
                trans = False
            elif vdims == (dx, dy):
                trans = True
            else:
                continue
            vlow = vn.lower()
            if vlow.endswith(("_bnds", "_bounds", "_area", "_mask", "_qc", "_flag")):
                continue
            kind = _classify_2d_geo_var(vn, vv)
            vp = f"{gp}/{vn}" if gp else vn
            if vp == var_path:
                continue
            if kind == "lat":
                lat_cands.append((vp, trans))
            elif kind == "lon":
                lon_cands.append((vp, trans))
        for lp, ltrans in lat_cands:
            for lop, lotrans in lon_cands:
                if ltrans == lotrans:
                    return lp, lop, ltrans
        cur_g = cur_g.parent
    return None


def _wrap_lon_keep_pos180(lon: np.ndarray) -> np.ndarray:
    w = ((lon + 180.0) % 360.0) - 180.0
    return np.where(np.isclose(lon, 180.0, atol=1e-6), 180.0, w)


def _inspect_curvilinear_target_grid_from_arrays(
    lat2d: np.ndarray,
    lon2d: np.ndarray,
    lat2d_path: str,
    lon2d_path: str,
    transposed: bool = False,
    label: str | None = None,
    keep_arrays: bool = False,
) -> dict[str, Any] | None:
    """Inspect 2D curvilinear/projected coordinate arrays (~5 ms) and define the regular 1D target grid."""
    lat2d = np.asarray(lat2d, dtype=np.float64)
    lon2d = np.asarray(lon2d, dtype=np.float64)
    if transposed:
        lat2d = lat2d.T
        lon2d = lon2d.T
    if lat2d.ndim != 2 or lat2d.shape != lon2d.shape:
        return None
    ny, nx = lat2d.shape
    valid_src = (
        np.isfinite(lat2d)
        & np.isfinite(lon2d)
        & (np.abs(lat2d) <= 90.001)
        & (np.abs(lon2d) <= 360.001)
    )
    if int(valid_src.sum()) < 16:
        return None
    lon_w = _wrap_lon_keep_pos180(lon2d)
    v_lat = lat2d[valid_src]
    v_lon = lon_w[valid_src]
    # Check circular longitude coverage via 36 bins of 10 degrees
    bins = np.unique(np.floor((((v_lon + 180.0) % 360.0)) / 10.0).astype(np.int32) % 36)
    is_global = bool(bins.size >= 32)
    use_360 = False
    if is_global:
        step = 0.5 if (ny >= 600 and nx >= 1000) else 1.0
        t_lat = np.arange(-90.0 + step * 0.5, 90.0, step, dtype=np.float64)
        t_lon = np.arange(-180.0 + step * 0.5, 180.0, step, dtype=np.float64)
    else:
        lat_min, lat_max = float(v_lat.min()), float(v_lat.max())
        # Detect regional antimeridian crossing (e.g. 150E..150W or ROMS -280..-45)
        lon_360 = lon2d[valid_src] % 360.0
        span_180 = float(v_lon.max() - v_lon.min())
        span_360 = float(lon_360.max() - lon_360.min())
        if span_360 < span_180 - 10.0:
            use_360 = True
            lon_min, lon_max = float(lon_360.min()), float(lon_360.max())
        else:
            lon_min, lon_max = float(v_lon.min()), float(v_lon.max())
        if lat_max - lat_min < 1e-4 or lon_max - lon_min < 1e-4:
            return None
        h = max(8, min(360, ny))
        w = max(8, min(720, nx))
        t_lat = np.linspace(lat_min, lat_max, h, dtype=np.float64)
        t_lon = np.linspace(lon_min, lon_max, w, dtype=np.float64)
        step = max((lat_max - lat_min) / max(1, h - 1), (lon_max - lon_min) / max(1, w - 1))

    spec: dict[str, Any] = {
        "lat2dPath": lat2d_path,
        "lon2dPath": lon2d_path,
        "transposed": transposed,
        "srcShape": [int(ny), int(nx)],
        "tLat": t_lat,
        "tLon": t_lon,
        "isGlobal": is_global,
        "use360": use_360,
        "step": float(step),
        "label": label or f"{lat2d_path}/{lon2d_path}",
        "mapData": None,  # Built lazily via 3D unit-sphere Voronoi JFA on first slice read
    }
    if keep_arrays:
        spec["lat2dArray"] = lat2d
        spec["lon2dArray"] = lon2d
        spec["transposed"] = False
    return spec


def _inspect_curvilinear_target_grid(
    ds: nc.Dataset, lat2d_path: str, lon2d_path: str, transposed: bool
) -> dict[str, Any] | None:
    """Inspect 2D curvilinear coordinates once (~5 ms) and define the target regular 1D lat/lon grid."""
    lat_arr, _ = _read_single_ds_var(ds, lat2d_path, None, None, True)
    lon_arr, _ = _read_single_ds_var(ds, lon2d_path, None, None, True)
    return _inspect_curvilinear_target_grid_from_arrays(
        lat_arr, lon_arr, lat2d_path, lon2d_path, transposed=transposed
    )


def _build_curvilinear_lookup(ds: nc.Dataset, spec: dict[str, Any]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Pure-NumPy 3D unit-sphere Voronoi nearest-cell lookup table (src_iy, src_ix, valid_mask)
    using spherical-distance Jump Flooding Algorithm (JFA+1).
    Handles displaced poles (CESM POP2 over Greenland), tripolar ORCA grids, regional 180E
    boundaries, IOAPI/CF projected grids, and the +/-180 deg antimeridian with zero holes.
    """
    if "lat2dArray" in spec and "lon2dArray" in spec:
        lat2d = np.asarray(spec["lat2dArray"], dtype=np.float64)
        lon2d = np.asarray(spec["lon2dArray"], dtype=np.float64)
    else:
        lat_arr, _ = _read_single_ds_var(ds, spec["lat2dPath"], None, None, True)
        lon_arr, _ = _read_single_ds_var(ds, spec["lon2dPath"], None, None, True)
        lat2d = np.asarray(lat_arr, dtype=np.float64)
        lon2d = np.asarray(lon_arr, dtype=np.float64)
        if spec["transposed"]:
            lat2d = lat2d.T
            lon2d = lon2d.T
    ny, nx = lat2d.shape
    t_lat: np.ndarray = spec["tLat"]
    t_lon: np.ndarray = spec["tLon"]
    is_global: bool = bool(spec["isGlobal"])
    use_360: bool = bool(spec.get("use360", False))
    step: float = float(spec["step"])
    h, w = int(t_lat.size), int(t_lon.size)

    valid_src = (
        np.isfinite(lat2d)
        & np.isfinite(lon2d)
        & (np.abs(lat2d) <= 90.001)
        & (np.abs(lon2d) <= 360.001)
    )
    flat_valid_idx = np.flatnonzero(valid_src.ravel()).astype(np.int32)
    v_lat = lat2d[valid_src]
    v_lon_raw = lon2d[valid_src]
    v_lon = (v_lon_raw % 360.0) if (not is_global and use_360) else _wrap_lon_keep_pos180(v_lon_raw)

    # 3D unit-sphere vectors for exact spherical chord distance (immune to poles & dateline!)
    s_lat_r = np.deg2rad(v_lat)
    s_lon_r = np.deg2rad(v_lon)
    sc = np.cos(s_lat_r)
    sx = sc * np.cos(s_lon_r)
    sy = sc * np.sin(s_lon_r)
    sz = np.sin(s_lat_r)

    t_lat_r = np.deg2rad(t_lat)[:, None]
    t_lon_r = np.deg2rad(t_lon)[None, :]
    tc = np.cos(t_lat_r)
    tx = tc * np.cos(t_lon_r)
    ty = tc * np.sin(t_lon_r)
    tz = np.broadcast_to(np.sin(t_lat_r), (h, w)).copy()

    # Step 1: Vectorized splat into nearest target bin
    dlat_bin = max(1e-9, (float(t_lat[-1]) - float(t_lat[0])) / max(1, h - 1))
    dlon_bin = max(1e-9, (float(t_lon[-1]) - float(t_lon[0])) / max(1, w - 1))
    j_bin = np.clip(np.round((v_lat - float(t_lat[0])) / dlat_bin).astype(np.int32), 0, h - 1)
    i_bin = np.clip(np.round((v_lon - float(t_lon[0])) / dlon_bin).astype(np.int32), 0, w - 1)
    d2_splat = (sx - tx[j_bin, i_bin]) ** 2 + (sy - ty[j_bin, i_bin]) ** 2 + (sz - tz[j_bin, i_bin]) ** 2
    flat_bin = j_bin * w + i_bin
    order = np.lexsort((d2_splat, flat_bin))
    fb_s = flat_bin[order]
    first = np.empty(fb_s.size, dtype=bool)
    first[0] = True
    first[1:] = fb_s[1:] != fb_s[:-1]
    chosen_pos = order[first]

    best_k = np.full((h, w), -1, dtype=np.int32)
    best_d2 = np.full((h, w), np.inf, dtype=np.float64)
    best_k.ravel()[fb_s[first]] = chosen_pos
    best_d2.ravel()[fb_s[first]] = d2_splat[chosen_pos]

    # Step 2: Spherical-distance Jump Flooding Algorithm (JFA+1) with periodic lon roll on global grids
    max_dim = max(h, w)
    jump_steps: list[int] = []
    s_jump = 1
    while s_jump < max_dim:
        s_jump <<= 1
    s_jump >>= 1
    while s_jump >= 1:
        jump_steps.append(s_jump)
        s_jump >>= 1
    jump_steps.append(1)

    unit_shifts = ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1))
    for jump in jump_steps:
        for dj_u, di_u in unit_shifts:
            dj = dj_u * jump
            di = di_u * jump
            if abs(dj) >= h:
                continue
            if (not is_global) and abs(di) >= w:
                continue
            cand = np.full((h, w), -1, dtype=np.int32)
            src_j0 = max(0, -dj)
            src_j1 = h - max(0, dj)
            dst_j0 = max(0, dj)
            dst_j1 = h - max(0, -dj)
            if is_global:
                cand[dst_j0:dst_j1, :] = np.roll(best_k[src_j0:src_j1, :], di % w, axis=1)
            else:
                src_i0 = max(0, -di)
                src_i1 = w - max(0, di)
                dst_i0 = max(0, di)
                dst_i1 = w - max(0, -di)
                cand[dst_j0:dst_j1, dst_i0:dst_i1] = best_k[src_j0:src_j1, src_i0:src_i1]
            has = cand >= 0
            if not np.any(has):
                continue
            ck = cand[has]
            cd2 = (sx[ck] - tx[has]) ** 2 + (sy[ck] - ty[has]) ** 2 + (sz[ck] - tz[has]) ** 2
            cur_d2 = best_d2[has]
            better = cd2 < cur_d2
            if np.any(better):
                hy, hx = np.nonzero(has)
                by, bx = hy[better], hx[better]
                best_k[by, bx] = ck[better]
                best_d2[by, bx] = cd2[better]

    # Derive max_deg from local source grid median angular spacing instead of hardcoded 1.6 deg floor
    lat_r2 = np.deg2rad(np.where(valid_src, lat2d, 0.0))
    lon_r2 = np.deg2rad(np.where(valid_src, lon2d, 0.0))
    c2 = np.cos(lat_r2)
    x2, y2, z2 = c2 * np.cos(lon_r2), c2 * np.sin(lon_r2), np.sin(lat_r2)
    med_spacings: list[float] = []
    if ny >= 2:
        v_dy = valid_src[:-1, :] & valid_src[1:, :]
        if np.any(v_dy):
            d2_y = (x2[1:, :][v_dy] - x2[:-1, :][v_dy]) ** 2 + (y2[1:, :][v_dy] - y2[:-1, :][v_dy]) ** 2 + (z2[1:, :][v_dy] - z2[:-1, :][v_dy]) ** 2
            ang_y = np.rad2deg(2.0 * np.arcsin(np.clip(0.5 * np.sqrt(d2_y), 0.0, 1.0)))
            ang_y = ang_y[ang_y > 1e-6]
            if ang_y.size:
                med_spacings.append(float(np.median(ang_y)))
    if nx >= 2:
        v_dx = valid_src[:, :-1] & valid_src[:, 1:]
        if np.any(v_dx):
            d2_x = (x2[:, 1:][v_dx] - x2[:, :-1][v_dx]) ** 2 + (y2[:, 1:][v_dx] - y2[:, :-1][v_dx]) ** 2 + (z2[:, 1:][v_dx] - z2[:, :-1][v_dx]) ** 2
            ang_x = np.rad2deg(2.0 * np.arcsin(np.clip(0.5 * np.sqrt(d2_x), 0.0, 1.0)))
            ang_x = ang_x[ang_x > 1e-6]
            if ang_x.size:
                med_spacings.append(float(np.median(ang_x)))
    src_med_deg = max(med_spacings) if med_spacings else step
    max_deg = min(8.0, max(0.05, max(src_med_deg * 1.6, step * 1.5)))
    max_d2 = (2.0 * np.sin(np.deg2rad(max_deg * 0.5))) ** 2
    valid_mask = (best_k >= 0) & (best_d2 <= max_d2)
    safe_k = np.where(best_k >= 0, best_k, 0)
    orig_flat = flat_valid_idx[safe_k]
    src_iy = (orig_flat // nx).astype(np.int32)
    src_ix = (orig_flat % nx).astype(np.int32)
    return src_iy, src_ix, valid_mask


def _extract_meshgrid_1d_coords(
    ds: nc.Dataset, full_meta: list[dict[str, Any]], synthetic_coords: dict[str, np.ndarray]
) -> None:
    """
    When a dataset has missing 1D coordinates for dimensions (e.g. `biopump_model_output_Nowicki.nc`
    storing 3D meshgrid arrays `LAT(depth, longitude, latitude)`, `LON`, `DEPTH`), sample 3 slices
    (<1 ms) to verify single-axis variation and synthesize clean 1D coordinates automatically.
    """
    missing_dims: dict[str, int] = {}
    for info in full_meta:
        for d in info.get("dims") or []:
            if d.get("id") is None and int(d.get("len", 0)) >= 2:
                missing_dims[d["name"]] = int(d["len"])
    if not missing_dims:
        return

    found_1d: dict[str, tuple[np.ndarray, str | None]] = {}
    for vn, var in ds.variables.items():
        if getattr(var, "ndim", 0) not in (2, 3):
            continue
        dt = getattr(var, "dtype", None)
        if dt is str or not isinstance(dt, np.dtype) or not np.issubdtype(dt, np.number):
            continue
        if int(getattr(var, "size", 0)) > 20_000_000:
            continue
        vlow = vn.lower()
        kind: str | None = None
        if re.match(r"^(lat|latitude|ylat)$", vlow):
            kind = "lat"
        elif re.match(r"^(lon|longitude|xlon)$", vlow):
            kind = "lon"
        elif re.match(r"^(depth|dep|pres|pressure|lev|z)$", vlow):
            kind = "depth"
        if kind is None:
            continue
        vdims = list(var.dimensions)
        for ax, dname in enumerate(vdims):
            if dname not in missing_dims or dname in found_1d:
                continue
            dl = dname.lower()
            if kind == "lat" and "lat" not in dl and dl != "y":
                continue
            if kind == "lon" and "lon" not in dl and dl != "x":
                continue
            if kind == "depth" and not _is_depth_dim(dname):
                continue
            try:
                sl0 = [0] * var.ndim
                sl0[ax] = slice(None)
                vec = np.asarray(var[tuple(sl0)], dtype=np.float64)
                if not np.any(np.isfinite(vec)):
                    continue
                ok = True
                for oax in range(var.ndim):
                    if oax == ax or var.shape[oax] < 2:
                        continue
                    slm = list(sl0)
                    slm[oax] = var.shape[oax] // 2
                    vec2 = np.asarray(var[tuple(slm)], dtype=np.float64)
                    both = np.isfinite(vec) & np.isfinite(vec2)
                    if np.any(both) and float(np.max(np.abs(vec[both] - vec2[both]))) > 1e-4:
                        ok = False
                        break
                if ok and float(np.nanmax(vec) - np.nanmin(vec)) > 1e-6:
                    unit = str(getattr(var, "units", "") or "").strip() or (
                        "degrees_north" if kind == "lat" else ("degrees_east" if kind == "lon" else "m")
                    )
                    found_1d[dname] = (vec, unit)
            except Exception:
                continue

    if not found_1d:
        return
    existing = set(ds.variables.keys()) | {m["name"] for m in full_meta} | set(synthetic_coords.keys())
    dim_to_syn: dict[str, tuple[str, str | None]] = {}
    for dname, (vec, unit) in found_1d.items():
        cname = dname if dname not in existing else f"pelagic_1d_{dname}"
        existing.add(cname)
        synthetic_coords[cname] = np.ascontiguousarray(vec, dtype=np.float64)
        dim_to_syn[dname] = (cname, unit)
        full_meta.append({
            "name": cname,
            "dtype": "float64",
            "dtype_base": "float64",
            "shape": [int(vec.size)],
            "dims": [{"name": dname, "len": int(vec.size), "id": cname, "units": unit, "calendar": None, "unlimited": False}],
            "dimensions": [dname],
            "size": int(vec.size),
            "totalSize": int(vec.size * 8),
            "estimatedFloat32Bytes": int(vec.size * 4),
            "recommendedCoarsen": 1,
            "gridType": "regular",
            "verticalType": "standard",
            "warnings": [],
            "attributes": {"long_name": f"{dname} (extracted from 3D meshgrid)", "units": unit or ""},
            "chunked": False,
            "chunks": [int(vec.size)],
        })
    for info in full_meta:
        for d in info.get("dims") or []:
            if d.get("id") is None and d["name"] in dim_to_syn:
                cname, unit = dim_to_syn[d["name"]]
                d["id"] = cname
                if not d.get("units") and unit:
                    d["units"] = unit


def _discover_roms_companion_grid(
    file_path: str | None, dims: dict[str, int]
) -> dict[str, Any] | None:
    """
    Universal companion ROMS/NEMO grid file auto-discovery:
    When a ROMS forcing/output/boundary file has `(eta_rho, xi_rho)` (or `eta_rho`/`xi_rho` alone
    on boundary curtains) without embedded `lat_rho`/`lon_rho`, scan up to 6 `*grd*.nc`/`*grid*.nc`
    files in the same or immediate parent/sibling `ROMS_forcing`/`grid` folder for an exact shape match.
    """
    if not file_path:
        return None
    has_eta = "eta_rho" in dims
    has_xi = "xi_rho" in dims
    if not (has_eta or has_xi):
        return None
    want_eta = dims.get("eta_rho")
    want_xi = dims.get("xi_rho")

    base_dir = os.path.dirname(os.path.abspath(file_path))
    search_dirs: list[str] = [base_dir]
    parent_dir = os.path.dirname(base_dir)
    if parent_dir and parent_dir != base_dir:
        search_dirs.append(parent_dir)
        for sub in ("ROMS_forcing", "grid", "Grid", "grids", "ROMS_grid"):
            cand_dir = os.path.join(parent_dir, sub)
            if os.path.isdir(cand_dir) and cand_dir not in search_dirs:
                search_dirs.append(cand_dir)
        # Check grandparent/ROMS_forcing too (e.g. output/Y2019/02.annual -> ../../ROMS_forcing)
        gp = os.path.dirname(parent_dir)
        if gp and gp != parent_dir:
            for sub in ("ROMS_forcing", "grid", "ROMS_grid"):
                cand_dir = os.path.join(gp, sub)
                if os.path.isdir(cand_dir) and cand_dir not in search_dirs:
                    search_dirs.append(cand_dir)
            ggp = os.path.dirname(gp)
            if ggp and ggp != gp:
                for sub in ("ROMS_forcing", "grid"):
                    cand_dir = os.path.join(ggp, sub)
                    if os.path.isdir(cand_dir) and cand_dir not in search_dirs:
                        search_dirs.append(cand_dir)

    candidates: list[str] = []
    self_abs = os.path.abspath(file_path)
    for d in search_dirs:
        try:
            entries = sorted(os.listdir(d))
        except OSError:
            continue
        for fname in entries:
            fl = fname.lower()
            if not fl.endswith((".nc", ".nc4", ".nc3")):
                continue
            if not any(tok in fl for tok in ("_grd", "grd.", "grid", "mesh_mask")):
                continue
            full = os.path.join(d, fname)
            if os.path.abspath(full) == self_abs or not os.path.isfile(full):
                continue
            candidates.append(full)
            if len(candidates) >= 6:
                break
        if len(candidates) >= 6:
            break

    for cpath in candidates:
        handle = None
        try:
            handle = _open_hdf5_unicode_safe(cpath)
            gds = handle[0]
            gdims = {k: len(v) for k, v in gds.dimensions.items()}
            if want_eta is not None and gdims.get("eta_rho") != want_eta:
                continue
            if want_xi is not None and gdims.get("xi_rho") != want_xi:
                continue
            low_vars = {k.lower(): k for k in gds.variables.keys()}
            if "lat_rho" not in low_vars or "lon_rho" not in low_vars:
                continue
            lat_rho = np.asarray(gds.variables[low_vars["lat_rho"]][:], dtype=np.float64)
            lon_rho = np.asarray(gds.variables[low_vars["lon_rho"]][:], dtype=np.float64)
            if lat_rho.ndim != 2 or lat_rho.shape != lon_rho.shape:
                continue
            res: dict[str, Any] = {
                "gridFile": os.path.basename(cpath),
                "lat_rho": lat_rho,
                "lon_rho": lon_rho,
            }
            if "lat_u" in low_vars and "lon_u" in low_vars:
                res["lat_u"] = np.asarray(gds.variables[low_vars["lat_u"]][:], dtype=np.float64)
                res["lon_u"] = np.asarray(gds.variables[low_vars["lon_u"]][:], dtype=np.float64)
            if "lat_v" in low_vars and "lon_v" in low_vars:
                res["lat_v"] = np.asarray(gds.variables[low_vars["lat_v"]][:], dtype=np.float64)
                res["lon_v"] = np.asarray(gds.variables[low_vars["lon_v"]][:], dtype=np.float64)
            return res
        except Exception:
            continue
        finally:
            if handle is not None:
                _close_cached_handle(handle)
    return None


def _apply_curvilinear_metadata(
    ds: nc.Dataset, full_meta: list[dict[str, Any]], file_path: str | None = None
) -> tuple[dict[str, Any] | None, dict[str, np.ndarray]]:
    """
    Universal geographic coordinate synthesis & curvilinear regridding:
      1) Extract 1D axes from 2D/3D rectilinear meshgrid vars (e.g. Nowicki biopump).
      2) Synthesize IOAPI-3.1 / CMAQ projected grids (GDTYP 1/2/5/6/7/9 + TFLAG time + VGLVLS).
      3) Detect embedded 2D curvilinear lon/lat grids (CESM POP2, NEMO, MOM6, ROMS, WRF, Tide).
      4) Synthesize CF `grid_mapping` projected grids (LCC, PolarStereo, Mercator, Albers, LAEA, TMerc, Sinu).
      5) Auto-discover companion ROMS `*grd*.nc` grids (for horizontal forcing/output AND boundary curtains).
    """
    synthetic_coords: dict[str, np.ndarray] = {}
    pair_specs: dict[tuple[str, str, bool], dict[str, Any] | None] = {}
    var_map: dict[str, tuple[str, str, bool]] = {}

    # 1) Extract 1D coords from 3D/2D rectilinear meshgrid variables if present
    _extract_meshgrid_1d_coords(ds, full_meta, synthetic_coords)

    # 2) IOAPI-3.1 (CMAQ / MCIP) time, layer & projected grid synthesis
    ioapi_info = geo_proj.synthesize_ioapi_grid(ds)
    if ioapi_info is not None:
        if ioapi_info.get("timeCoord") is not None:
            t_arr = np.asarray(ioapi_info["timeCoord"], dtype=np.float64)
            t_units = ioapi_info.get("timeUnits") or "hours since 1970-01-01 00:00:00"
            t_name = "pelagic_ioapi_time"
            synthetic_coords[t_name] = t_arr
            full_meta.append({
                "name": t_name, "dtype": "float64", "dtype_base": "float64",
                "shape": [int(t_arr.size)],
                "dims": [{"name": "TSTEP", "len": int(t_arr.size), "id": t_name, "units": t_units, "calendar": "standard", "unlimited": False}],
                "dimensions": ["TSTEP"], "size": int(t_arr.size),
                "totalSize": int(t_arr.size * 8), "estimatedFloat32Bytes": int(t_arr.size * 4),
                "recommendedCoarsen": 1, "gridType": "regular", "verticalType": "standard",
                "warnings": [], "attributes": {"long_name": "IOAPI Time", "units": t_units, "calendar": "standard"},
                "chunked": False, "chunks": [int(t_arr.size)],
            })
            for info in full_meta:
                for d in info.get("dims") or []:
                    if d["name"] == "TSTEP" and d.get("id") is None:
                        d["id"] = t_name
                        d["units"] = t_units
                        d["calendar"] = "standard"
        if ioapi_info.get("layCoord") is not None:
            l_arr = np.asarray(ioapi_info["layCoord"], dtype=np.float64)
            l_units = ioapi_info.get("layUnits") or "sigma"
            l_name = "pelagic_ioapi_lay"
            synthetic_coords[l_name] = l_arr
            full_meta.append({
                "name": l_name, "dtype": "float64", "dtype_base": "float64",
                "shape": [int(l_arr.size)],
                "dims": [{"name": "LAY", "len": int(l_arr.size), "id": l_name, "units": l_units, "calendar": None, "unlimited": False}],
                "dimensions": ["LAY"], "size": int(l_arr.size),
                "totalSize": int(l_arr.size * 8), "estimatedFloat32Bytes": int(l_arr.size * 4),
                "recommendedCoarsen": 1, "gridType": "regular", "verticalType": "sigma",
                "warnings": [], "attributes": {"long_name": "IOAPI Layer", "units": l_units},
                "chunked": False, "chunks": [int(l_arr.size)],
            })
            for info in full_meta:
                for d in info.get("dims") or []:
                    if d["name"] == "LAY" and d.get("id") is None:
                        d["id"] = l_name
                        d["units"] = l_units
        if ioapi_info.get("lat2d") is not None and ioapi_info.get("lon2d") is not None:
            ioapi_key = ("__ioapi_lat__", "__ioapi_lon__", False)
            ioapi_spec = _inspect_curvilinear_target_grid_from_arrays(
                ioapi_info["lat2d"], ioapi_info["lon2d"],
                "__ioapi_lat__", "__ioapi_lon__",
                transposed=False,
                label=ioapi_info.get("projLabel") or "IOAPI Projected Grid",
                keep_arrays=True,
            )
            if ioapi_spec is not None:
                pair_specs[ioapi_key] = ioapi_spec
                for info in full_meta:
                    dims_i = info.get("dimensions") or []
                    if len(dims_i) >= 2 and dims_i[-2] == "ROW" and dims_i[-1] == "COL":
                        var_map[info["name"]] = ioapi_key

    # 3) Embedded 2D curvilinear coords & CF `grid_mapping` projected grids
    cf_gm_cache: dict[tuple[str, str, str], tuple[str, str, bool] | None] = {}
    for info in full_meta:
        vpath = info["name"]
        if vpath in var_map:
            continue
        try:
            grp, var = resolve_group_and_var(ds, vpath)
        except Exception:
            continue
        pair = _find_curvilinear_pair_for_var(ds, vpath, var, grp)
        if pair is not None:
            if pair not in pair_specs:
                try:
                    pair_specs[pair] = _inspect_curvilinear_target_grid(ds, pair[0], pair[1], pair[2])
                except Exception:
                    pair_specs[pair] = None
            if pair_specs[pair] is not None:
                var_map[vpath] = pair
                continue

        # 4) CF `grid_mapping` projected grid fallback when last 2 dims have no 1D lat/lon degrees
        gm_name_ref = str(getattr(var, "grid_mapping", "") or "").strip()
        if gm_name_ref and getattr(var, "ndim", 0) >= 2:
            dy, dx = var.dimensions[-2], var.dimensions[-1]
            if not (_has_valid_1d_geo_coord(ds, grp, dy, int(var.shape[-2])) and _has_valid_1d_geo_coord(ds, grp, dx, int(var.shape[-1]))):
                ckey = (gm_name_ref, dy, dx)
                if ckey not in cf_gm_cache:
                    cf_gm_cache[ckey] = None
                    try:
                        synth = geo_proj.synthesize_cf_projected_grid(ds, grp, gm_name_ref, dy, dx)
                        if synth is not None:
                            lat2d_cf, lon2d_cf, lbl_cf = synth
                            pk = (f"__cf_{gm_name_ref}_{dy}__", f"__cf_{gm_name_ref}_{dx}__", False)
                            sp = _inspect_curvilinear_target_grid_from_arrays(
                                lat2d_cf, lon2d_cf, pk[0], pk[1], transposed=False, label=lbl_cf, keep_arrays=True
                            )
                            if sp is not None:
                                pair_specs[pk] = sp
                                cf_gm_cache[ckey] = pk
                    except Exception:
                        pass
                pk_hit = cf_gm_cache.get(ckey)
                if pk_hit is not None:
                    var_map[vpath] = pk_hit

    # 5) Universal ROMS/NEMO companion grid auto-discovery (only if ROMS rho/u/v dims lack embedded 2D lat/lon)
    ds_dims = {k: len(v) for k, v in ds.dimensions.items()}
    needs_roms_grid = (
        ("eta_rho" in ds_dims or "xi_rho" in ds_dims)
        and not any(k.lower() in ("lat_rho", "lon_rho") for k in ds.variables.keys())
        and not var_map
    )
    if needs_roms_grid:
        comp = _discover_roms_companion_grid(file_path, ds_dims)
        if comp is not None:
            gfile = comp["gridFile"]
            # Horizontal 2D/3D/4D ROMS fields on Arakawa-C staggered grids:
            # (eta_rho, xi_rho), (eta_rho, xi_u), and (eta_v, xi_rho)
            lat_rho = comp["lat_rho"]
            lon_rho = comp["lon_rho"]

            def _mid_lon(a: np.ndarray, b: np.ndarray) -> np.ndarray:
                # Shortest-arc angular midpoint safe across +/-180 and 0/360 branch cuts
                diff = ((b - a + 180.0) % 360.0) - 180.0
                mid = a + 0.5 * diff
                if float(np.nanmin(a)) >= 0.0 and float(np.nanmax(a)) > 180.0:
                    mid = mid % 360.0
                return mid

            if "eta_rho" in ds_dims and "xi_rho" in ds_dims:
                rho_key = (f"__roms_{gfile}_lat_rho__", f"__roms_{gfile}_lon_rho__", False)
                rho_spec = _inspect_curvilinear_target_grid_from_arrays(
                    lat_rho, lon_rho, rho_key[0], rho_key[1],
                    transposed=False, label=f"ROMS grid ({gfile})", keep_arrays=True,
                )
                if rho_spec is not None:
                    pair_specs[rho_key] = rho_spec
                    for info in full_meta:
                        dims_i = info.get("dimensions") or []
                        if len(dims_i) >= 2 and dims_i[-2] == "eta_rho" and dims_i[-1] == "xi_rho":
                            var_map[info["name"]] = rho_key

            if "eta_rho" in ds_dims and "xi_u" in ds_dims and lat_rho.shape[1] >= 2:
                lat_u = comp.get("lat_u")
                lon_u = comp.get("lon_u")
                if lat_u is None or lon_u is None or lat_u.shape != (ds_dims["eta_rho"], ds_dims["xi_u"]):
                    if lat_rho.shape == (ds_dims["eta_rho"], ds_dims["xi_u"] + 1):
                        lat_u = 0.5 * (lat_rho[:, :-1] + lat_rho[:, 1:])
                        lon_u = _mid_lon(lon_rho[:, :-1], lon_rho[:, 1:])
                if lat_u is not None and lon_u is not None and lat_u.shape == (ds_dims["eta_rho"], ds_dims["xi_u"]):
                    u_key = (f"__roms_{gfile}_lat_u__", f"__roms_{gfile}_lon_u__", False)
                    u_spec = _inspect_curvilinear_target_grid_from_arrays(
                        lat_u, lon_u, u_key[0], u_key[1],
                        transposed=False, label=f"ROMS U-grid ({gfile})", keep_arrays=True,
                    )
                    if u_spec is not None:
                        pair_specs[u_key] = u_spec
                        for info in full_meta:
                            dims_i = info.get("dimensions") or []
                            if len(dims_i) >= 2 and dims_i[-2] == "eta_rho" and dims_i[-1] == "xi_u":
                                var_map[info["name"]] = u_key

            if "eta_v" in ds_dims and "xi_rho" in ds_dims and lat_rho.shape[0] >= 2:
                lat_v = comp.get("lat_v")
                lon_v = comp.get("lon_v")
                if lat_v is None or lon_v is None or lat_v.shape != (ds_dims["eta_v"], ds_dims["xi_rho"]):
                    if lat_rho.shape == (ds_dims["eta_v"] + 1, ds_dims["xi_rho"]):
                        lat_v = 0.5 * (lat_rho[:-1, :] + lat_rho[1:, :])
                        lon_v = _mid_lon(lon_rho[:-1, :], lon_rho[1:, :])
                if lat_v is not None and lon_v is not None and lat_v.shape == (ds_dims["eta_v"], ds_dims["xi_rho"]):
                    v_key = (f"__roms_{gfile}_lat_v__", f"__roms_{gfile}_lon_v__", False)
                    v_spec = _inspect_curvilinear_target_grid_from_arrays(
                        lat_v, lon_v, v_key[0], v_key[1],
                        transposed=False, label=f"ROMS V-grid ({gfile})", keep_arrays=True,
                    )
                    if v_spec is not None:
                        pair_specs[v_key] = v_spec
                        for info in full_meta:
                            dims_i = info.get("dimensions") or []
                            if len(dims_i) >= 2 and dims_i[-2] == "eta_v" and dims_i[-1] == "xi_rho":
                                var_map[info["name"]] = v_key

            # Boundary curtains (e.g. pacmed12_bgcbry_2019.nc): attach real 1D lon/lat boundary axes!
            def _norm_bry_lon(v: np.ndarray) -> np.ndarray:
                a = np.ascontiguousarray(v, dtype=np.float64)
                if np.any(np.isfinite(a)) and float(np.nanmin(a)) < -180.0:
                    a = a % 360.0
                return a
            bry_coords: dict[tuple[str, str], tuple[str, np.ndarray, str]] = {}
            for side, vec, unit in (
                ("south", _norm_bry_lon(lon_rho[0, :]), "degrees_east"),
                ("north", _norm_bry_lon(lon_rho[-1, :]), "degrees_east"),
                ("west", np.ascontiguousarray(lat_rho[:, 0], dtype=np.float64), "degrees_north"),
                ("east", np.ascontiguousarray(lat_rho[:, -1], dtype=np.float64), "degrees_north"),
            ):
                cname = f"pelagic_bry_{side}"
                bry_coords[(side, unit)] = (cname, np.ascontiguousarray(vec, dtype=np.float64), unit)
            used_bry: set[str] = set()
            for info in full_meta:
                if info["name"] in var_map or info.get("gridType") != "boundary_curtain":
                    continue
                vlow = info["name"].lower()
                side_hit = next((s for s in ("south", "north", "west", "east") if vlow.endswith(f"_{s}")), None)
                if not side_hit:
                    continue
                unit_hit = "degrees_east" if side_hit in ("south", "north") else "degrees_north"
                cname, vec, unit = bry_coords[(side_hit, unit_hit)]
                for d in info.get("dims") or []:
                    if d["name"] in ("xi_rho", "eta_rho") and d.get("id") is None and int(d["len"]) == int(vec.size):
                        if cname not in used_bry:
                            synthetic_coords[cname] = vec
                            used_bry.add(cname)
                        d["id"] = cname
                        d["units"] = unit

    # Synthesize s_rho / s_w sigma depth vector when missing (e.g. pacmed12_bgcbry_2019.nc)
    for sdim in ("s_rho", "s_w"):
        if sdim in ds_dims and ds_dims[sdim] >= 2 and sdim not in ds.variables:
            sc_name = f"pelagic_{sdim}"
            s_arr = np.linspace(-1.0, 0.0, ds_dims[sdim], dtype=np.float64)
            synthetic_coords[sc_name] = s_arr
            for info in full_meta:
                for d in info.get("dims") or []:
                    if d["name"] == sdim and d.get("id") is None:
                        d["id"] = sc_name
                        d["units"] = "sigma"

    if not var_map:
        return None, synthetic_coords

    # Share synthetic 1D lat/lon coord names across staggered grids (e.g. T-grid & U-grid) with identical target grid
    existing_vars = set(ds.variables.keys()) | {m["name"] for m in full_meta} | set(synthetic_coords.keys())
    target_key_to_names: dict[tuple[int, int, float, float, float, float], tuple[str, str]] = {}
    grid_idx = 0

    for pair, spec in pair_specs.items():
        if spec is None:
            continue
        t_lat = spec["tLat"]
        t_lon = spec["tLon"]
        tkey = (
            int(t_lat.size),
            int(t_lon.size),
            round(float(t_lat[0]), 4),
            round(float(t_lat[-1]), 4),
            round(float(t_lon[0]), 4),
            round(float(t_lon[-1]), 4),
        )
        if tkey not in target_key_to_names:
            if grid_idx == 0 and "lat" not in existing_vars and "lon" not in existing_vars:
                lat_nm, lon_nm = "lat", "lon"
            else:
                suffix = "" if grid_idx == 0 else f"_{grid_idx}"
                lat_nm = f"pelagic_lat{suffix}"
                lon_nm = f"pelagic_lon{suffix}"
            grid_idx += 1
            target_key_to_names[tkey] = (lat_nm, lon_nm)
            synthetic_coords[lat_nm] = t_lat
            synthetic_coords[lon_nm] = t_lon
            full_meta.append({
                "name": lat_nm,
                "dtype": "float64",
                "dtype_base": "float64",
                "shape": [int(t_lat.size)],
                "dims": [{"name": lat_nm, "len": int(t_lat.size), "id": lat_nm, "units": "degrees_north", "calendar": None, "unlimited": False}],
                "dimensions": [lat_nm],
                "size": int(t_lat.size),
                "totalSize": int(t_lat.size * 8),
                "estimatedFloat32Bytes": int(t_lat.size * 4),
                "recommendedCoarsen": 1,
                "gridType": "regular",
                "verticalType": "standard",
                "warnings": [],
                "attributes": {"long_name": "Latitude (regridded from curvilinear/projected grid)", "units": "degrees_north", "standard_name": "latitude"},
                "chunked": False,
                "chunks": [int(t_lat.size)],
            })
            full_meta.append({
                "name": lon_nm,
                "dtype": "float64",
                "dtype_base": "float64",
                "shape": [int(t_lon.size)],
                "dims": [{"name": lon_nm, "len": int(t_lon.size), "id": lon_nm, "units": "degrees_east", "calendar": None, "unlimited": False}],
                "dimensions": [lon_nm],
                "size": int(t_lon.size),
                "totalSize": int(t_lon.size * 8),
                "estimatedFloat32Bytes": int(t_lon.size * 4),
                "recommendedCoarsen": 1,
                "gridType": "regular",
                "verticalType": "standard",
                "warnings": [],
                "attributes": {"long_name": "Longitude (regridded from curvilinear/projected grid)", "units": "degrees_east", "standard_name": "longitude"},
                "chunked": False,
                "chunks": [int(t_lon.size)],
            })
        spec["synLatName"], spec["synLonName"] = target_key_to_names[tkey]

    # Rewrite metadata of all curvilinear/projected variables to expose regular (..., lat, lon)
    for info in full_meta:
        pair = var_map.get(info["name"])
        if pair is None:
            continue
        spec = pair_specs[pair]
        if spec is None:
            continue
        h, w = int(spec["tLat"].size), int(spec["tLon"].size)
        ny, nx = spec["srcShape"]
        lat_nm, lon_nm = spec["synLatName"], spec["synLonName"]
        info["shape"] = list(info["shape"][:-2]) + [h, w]
        info["dimensions"] = list(info["dimensions"][:-2]) + [lat_nm, lon_nm]
        info["dims"] = list(info["dims"][:-2]) + [
            {"name": lat_nm, "len": h, "id": lat_nm, "units": "degrees_north", "calendar": None, "unlimited": False},
            {"name": lon_nm, "len": w, "id": lon_nm, "units": "degrees_east", "calendar": None, "unlimited": False},
        ]
        sz = 1
        for s in info["shape"]:
            sz *= int(s)
        info["size"] = int(sz)
        info["totalSize"] = int(sz * 4)
        info["estimatedFloat32Bytes"] = int(sz * 4)
        info["recommendedCoarsen"] = 4 if sz * 4 > 512 * 1024 * 1024 else (2 if sz * 4 > 200 * 1024 * 1024 else 1)
        info["gridType"] = "curvilinear_regridded"
        info["warnings"] = [w_msg for w_msg in info.get("warnings", []) if "Curvilinear/2D lon-lat grid" not in w_msg]
        attrs = dict(info.get("attributes") or {})
        lbl = spec.get("label") or f"{spec['lat2dPath']}/{spec['lon2dPath']}"
        attrs["pelagic_regridded"] = f"{lbl} ({ny}x{nx}) -> Regular {spec['step']:g}° ({h}x{w})"
        info["attributes"] = attrs

    grids = {pair: spec for pair, spec in pair_specs.items() if spec is not None}
    return {"varMap": var_map, "grids": grids}, synthetic_coords


# ---------------------------------------------------------------------------
# Automatic Chunk-Aware Server-Side Spatial/Volume Overview Pyramid
# ---------------------------------------------------------------------------

_OVERVIEW_MAX_2D_DIM = 4096
_OVERVIEW_MAX_2D_PIXELS = 8_500_000
_OVERVIEW_TARGET_2D_PIXELS = 4_500_000
_OVERVIEW_MAX_3D_ELEMS = 28_000_000
_OVERVIEW_TARGET_3D_ELEMS = 22_000_000
_OVERVIEW_MAX_3D_SPATIAL = 2048
_OVERVIEW_MAX_COMPRESSED_CHUNKS = 58_000


def _compute_overview_strides(var: Any, shape: list[int], grid_type: str) -> list[int] | None:
    """Compute clean integer overview strides for huge 2D/3D/4D arrays so they open and render
    within safe VRAM/RAM/IO budgets (e.g. SRTM15V2.1 43200x86400, ROMS 42x1917x3351, MERCATOR 50x2041x4320)."""
    ndim = len(shape)
    if ndim < 2 or grid_type in ("profile_table", "unstructured"):
        return None
    non_one_axes = [i for i, s in enumerate(shape) if s > 1]
    if len(non_one_axes) < 2:
        return None

    strides = [1] * ndim
    y_ax, x_ax = non_one_axes[-2], non_one_axes[-1]
    ny, nx = shape[y_ax], shape[x_ax]

    # Detect compressed HDF5 chunk geometry along spatial axes
    chunks_raw = None
    is_compressed = False
    try:
        ch = var.chunking()
        if isinstance(ch, (list, tuple)) and len(ch) == ndim:
            chunks_raw = [int(c) for c in ch]
        fl = var.filters()
        if isinstance(fl, dict):
            is_compressed = bool(fl.get("zlib") or fl.get("zstd") or fl.get("szip") or fl.get("blosc"))
    except Exception:
        pass

    if len(non_one_axes) == 2:
        # Effectively 2D raster (including degenerate [1, ny, nx] or [1, 1, ny, nx])
        if max(ny, nx) <= _OVERVIEW_MAX_2D_DIM and ny * nx <= _OVERVIEW_MAX_2D_PIXELS:
            return None
        aspect = max(ny, nx) / max(1, min(ny, nx))
        if aspect > 8.0:
            # Tall/skinny 2D table or transect (e.g. 200160x66): stride each axis independently
            # so a small secondary dimension is never collapsed to 1!
            sy = max(1, math.ceil(ny / _OVERVIEW_MAX_2D_DIM))
            sx = max(1, math.ceil(nx / _OVERVIEW_MAX_2D_DIM))
            while math.ceil(ny / sy) * math.ceil(nx / sx) > _OVERVIEW_TARGET_2D_PIXELS:
                if math.ceil(ny / sy) >= math.ceil(nx / sx):
                    sy += 1
                else:
                    sx += 1
        else:
            sy = max(1, math.ceil(ny / 2048))
            sx = max(1, math.ceil(nx / 4096))
            s_base = max(sy, sx)
            while math.ceil(ny / s_base) * math.ceil(nx / s_base) > _OVERVIEW_TARGET_2D_PIXELS:
                s_base += 1
            sy = min(s_base, max(1, ny // 16))
            sx = min(s_base, max(1, nx // 16))
            # Chunk-skipping acceleration for ultra-high-res zlib-chunked grids (e.g. SRTM15V2.1 226k chunks)
            if is_compressed and chunks_raw is not None:
                cy = max(1, chunks_raw[y_ax])
                cx = max(1, chunks_raw[x_ax])
                n_chunks = math.ceil(ny / cy) * math.ceil(nx / cx)
                if n_chunks > _OVERVIEW_MAX_COMPRESSED_CHUNKS and cy <= 512 and cx <= 512:
                    k = 1
                    while math.ceil(ny / (k * cy)) * math.ceil(nx / (k * cx)) > _OVERVIEW_MAX_COMPRESSED_CHUNKS:
                        k += 1
                    sy = max(sy, k * cy)
                    sx = max(sx, k * cx)
        strides[y_ax] = sy
        strides[x_ax] = sx
        return strides if any(s > 1 for s in strides) else None

    # 3D or 4D+ volume: evaluate active 3D slice (last 3 non-singleton axes)
    z_ax = non_one_axes[-3]
    nz = shape[z_ax]
    active_elems = nz * ny * nx
    if active_elems <= _OVERVIEW_MAX_3D_ELEMS and max(ny, nx) <= _OVERVIEW_MAX_3D_SPATIAL:
        return None

    s_spat = max(1, math.ceil(max(ny, nx) / 1536))
    while (
        nz * math.ceil(ny / s_spat) * math.ceil(nx / s_spat) > _OVERVIEW_TARGET_3D_ELEMS
        and min(ny // max(1, s_spat), nx // max(1, s_spat)) >= 96
    ):
        s_spat += 1
    strides[y_ax] = s_spat
    strides[x_ax] = s_spat

    # If Z itself is huge (e.g. 720-step high-res ERA5 or 365x100x1842 boundary curtain), stride Z cleanly too
    ov_ny = math.ceil(ny / s_spat)
    ov_nx = math.ceil(nx / s_spat)
    s_z = 1
    while math.ceil(nz / s_z) * ov_ny * ov_nx > _OVERVIEW_MAX_3D_ELEMS and math.ceil(nz / (s_z + 1)) >= 24:
        s_z += 1
    strides[z_ax] = s_z
    return strides if any(s > 1 for s in strides) else None


def _normalize_shifted_lon_coords(
    ds: nc.Dataset, full_meta: list[dict[str, Any]], synthetic_coords: dict[str, np.ndarray]
) -> None:
    """
    Normalize monotonic 1D longitude coordinates shifted above 360° (e.g. OCMIP2 [180.5 .. 539.5])
    by subtracting 360° so they map directly onto [-179.5 .. +179.5] with zero data reordering.
    """
    for info in full_meta:
        vpath = info["name"]
        if vpath in synthetic_coords:
            continue
        if len(info.get("shape") or []) != 1 or int(info["shape"][0]) < 2:
            continue
        leaf = vpath.split("/")[-1].lower()
        units = str((info.get("attributes") or {}).get("units", "")).lower()
        std_name = str((info.get("attributes") or {}).get("standard_name", "")).lower()
        is_lon = (
            leaf in ("lon", "longitude", "long", "xlon")
            or "degrees_east" in units
            or "degree_east" in units
            or std_name == "longitude"
        )
        if not is_lon:
            continue
        try:
            arr, _ = _read_single_ds_var(ds, vpath, None, None, True)
            vals = np.asarray(arr, dtype=np.float64)
            fin = vals[np.isfinite(vals)]
            if fin.size < 2:
                continue
            vmin, vmax = float(fin.min()), float(fin.max())
            if vmin >= 179.0 and vmax > 360.5 and vmax <= 721.0 and (vmax - vmin) <= 365.0:
                synthetic_coords[vpath] = np.ascontiguousarray(vals - 360.0, dtype=np.float64)
        except Exception:
            continue


def _apply_overview_metadata(
    ds: nc.Dataset,
    full_meta: list[dict[str, Any]],
    curvilinear: dict[str, Any] | None,
    synthetic_coords: dict[str, np.ndarray],
) -> dict[str, dict[str, Any]]:
    """
    Detect oversized regular 2D/3D/4D variables and register transparent strided overview specs
    plus downsampled 1D coordinate arrays in `synthetic_coords`.
    """
    overview_map: dict[str, dict[str, Any]] = {}
    curv_vars = set(curvilinear["varMap"].keys()) if curvilinear else set()
    ov_coord_cache: dict[tuple[str, int, int], str] = {}
    raw_coord_1d_cache: dict[str, np.ndarray] = {}

    for info in full_meta:
        vname = info["name"]
        if vname in curv_vars:
            continue
        shape = [int(s) for s in info.get("shape", [])]
        if len(shape) < 2:
            continue
        try:
            _, var = resolve_group_and_var(ds, vname)
        except Exception:
            continue
        dt = getattr(var, "dtype", None)
        if dt is str or not isinstance(dt, np.dtype) or not np.issubdtype(dt, np.number):
            continue
        strides = _compute_overview_strides(var, shape, str(info.get("gridType", "regular")))
        if not strides:
            continue

        ov_shape = [int(math.ceil(s / st)) for s, st in zip(shape, strides)]
        overview_map[vname] = {
            "strides": strides,
            "origShape": list(shape),
            "ovShape": list(ov_shape),
        }

        new_dims_meta = []
        for ax, (dmeta, orig_len, st, ov_len) in enumerate(zip(info.get("dims", []), shape, strides, ov_shape)):
            dm = dict(dmeta)
            dm["len"] = ov_len
            if st > 1:
                orig_cid = dm.get("id")
                if orig_cid:
                    ckey = (str(orig_cid), orig_len, st)
                    if ckey not in ov_coord_cache:
                        if orig_cid in synthetic_coords:
                            base_c = np.asarray(synthetic_coords[orig_cid], dtype=np.float64)
                        elif orig_cid in raw_coord_1d_cache:
                            base_c = raw_coord_1d_cache[orig_cid]
                        else:
                            try:
                                c_arr, _ = _read_single_ds_var(ds, str(orig_cid), None, None, True)
                                base_c = np.asarray(c_arr, dtype=np.float64).ravel()
                            except Exception:
                                base_c = np.arange(orig_len, dtype=np.float64)
                            raw_coord_1d_cache[orig_cid] = base_c
                        sub_c = np.ascontiguousarray(base_c[::st], dtype=np.float64)
                        syn_name = f"pelagic_ov_{str(orig_cid).replace('/', '_')}_s{st}"
                        synthetic_coords[syn_name] = sub_c
                        ov_coord_cache[ckey] = syn_name
                    dm["id"] = ov_coord_cache[ckey]
                else:
                    ckey = (f"__idx_{dm['name']}", orig_len, st)
                    if ckey not in ov_coord_cache:
                        syn_name = f"pelagic_ov_idx_{dm['name']}_s{st}"
                        synthetic_coords[syn_name] = np.arange(0, orig_len, st, dtype=np.float64)
                        ov_coord_cache[ckey] = syn_name
                    dm["id"] = ov_coord_cache[ckey]
            new_dims_meta.append(dm)

        info["originalShape"] = list(shape)
        info["overviewStrides"] = list(strides)
        info["shape"] = ov_shape
        info["dims"] = new_dims_meta
        sz = 1
        for s in ov_shape:
            sz *= int(s)
        info["size"] = int(sz)
        info["totalSize"] = int(sz * 4)
        info["estimatedFloat32Bytes"] = int(sz * 4)
        info["recommendedCoarsen"] = 1
        info["chunks"] = ov_shape
        info["warnings"] = [w for w in info.get("warnings", []) if "Very large 2D raster" not in w]
        attrs = dict(info.get("attributes") or {})
        stride_txt = "x".join(str(s) for s in strides if s > 1)
        attrs["pelagic_overview"] = (
            f"Auto-overview stride {strides} ({'x'.join(map(str, shape))} -> {'x'.join(map(str, ov_shape))}, {stride_txt}x)"
        )
        info["attributes"] = attrs

    return overview_map


def _normalize_wrapped_lon_1d(arr: np.ndarray) -> np.ndarray:
    """Normalize +180.0 placed at index 0 after dateline-wrap sort into -180.0 so lon is strictly monotonic."""
    if arr.ndim == 1 and arr.size >= 2:
        if np.isfinite(arr[0]) and np.isfinite(arr[1]) and arr[0] >= 179.9999 and arr[1] < 0.0:
            arr = arr.copy()
            arr[0] = -180.0
    return arr


def _read_entry_ds_var(
    entry: dict[str, Any],
    ds_or_idx: nc.Dataset | int,
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
) -> tuple[np.ndarray, Any]:
    """Read a variable from ds/file_idx, serving synthetic coords, auto-regridding curvilinear grids
    via minimal source bounding boxes, and applying lonWrap consistently across full & partial slices."""
    var_path = _normalize_var_path(var_path)
    syn = entry.get("syntheticCoords")
    if syn and var_path in syn:
        arr = np.asarray(syn[var_path], dtype=np.float64)
        if starts is not None and counts is not None and len(starts) == 1:
            arr = arr[int(starts[0]) : int(starts[0]) + int(counts[0])]
        return np.ascontiguousarray(arr, dtype=np.float64), np.float64

    sentinel_set = entry.setdefault("sentinelCache", {}).setdefault(var_path, set())

    curv = entry.get("curvilinear")
    if curv and var_path in curv["varMap"]:
        with NC_GLOBAL_LOCK:
            ds = _get_entry_dataset(entry, ds_or_idx) if isinstance(ds_or_idx, int) else ds_or_idx
            pair = curv["varMap"][var_path]
            spec = curv["grids"][pair]
            map_data = spec.get("mapData")
            if map_data is None:
                # Prefer already-open ds when it carries the 2D lat/lon vars (safe for uniqueInodes==False on file_idx!=0)
                if "lat2dArray" in spec and "lon2dArray" in spec:
                    map_data = _build_curvilinear_lookup(ds, spec)
                    spec.pop("lat2dArray", None)
                    spec.pop("lon2dArray", None)
                else:
                    has_coords = False
                    try:
                        resolve_group_and_var(ds, spec["lat2dPath"])
                        resolve_group_and_var(ds, spec["lon2dPath"])
                        has_coords = True
                    except Exception:
                        has_coords = False
                    if has_coords:
                        map_data = _build_curvilinear_lookup(ds, spec)
                    else:
                        ds0 = _get_entry_dataset(entry, 0)
                        map_data = _build_curvilinear_lookup(ds0, spec)
                        if isinstance(ds_or_idx, int):
                            ds = _get_entry_dataset(entry, ds_or_idx)
                spec["mapData"] = map_data
            src_iy, src_ix, valid_mask = map_data
            h, w = src_iy.shape
            ny, nx = spec["srcShape"]

            _, raw_var = resolve_group_and_var(ds, var_path)
            raw_shape = [int(s) for s in raw_var.shape]

            if starts is None or counts is None:
                prefix_s = [0] * max(0, len(raw_shape) - 2)
                prefix_c = list(raw_shape[:-2])
                lat_s, lat_e = 0, h
                lon_s, lon_e = 0, w
            else:
                prefix_s = [int(v) for v in starts[:-2]]
                prefix_c = [int(v) for v in counts[:-2]]
                lat_s = max(0, min(h, int(starts[-2])))
                lat_e = max(lat_s, min(h, lat_s + int(counts[-2])))
                lon_s = max(0, min(w, int(starts[-1])))
                lon_e = max(lon_s, min(w, lon_s + int(counts[-1])))

            iy_sub = src_iy[lat_s:lat_e, lon_s:lon_e]
            ix_sub = src_ix[lat_s:lat_e, lon_s:lon_e]
            vm_sub = valid_mask[lat_s:lat_e, lon_s:lon_e]
            if iy_sub.size == 0 or not np.any(vm_sub) or any(c <= 0 for c in prefix_c):
                return np.full(tuple(prefix_c) + (lat_e - lat_s, lon_e - lon_s), np.nan, dtype=np.float32), np.float32

            # Minimal source bounding box [y0:y1, x0:x1] (1x1 for a single point!)
            y0 = max(0, min(ny - 1, int(iy_sub[vm_sub].min())))
            y1 = max(y0 + 1, min(ny, int(iy_sub[vm_sub].max()) + 1))
            x0 = max(0, min(nx - 1, int(ix_sub[vm_sub].min())))
            x1 = max(x0 + 1, min(nx, int(ix_sub[vm_sub].max()) + 1))
            rel_iy = np.where(vm_sub, iy_sub - y0, 0)
            rel_ix = np.where(vm_sub, ix_sub - x0, 0)

            raw_starts = prefix_s + [y0, x0]
            raw_counts = prefix_c + [y1 - y0, x1 - x0]
            out_shape = tuple(prefix_c) + (lat_e - lat_s, lon_e - lon_s)
            out_total = 1
            for oc in out_shape:
                out_total *= max(1, int(oc))
            if out_total * 4 > MAX_SLICE_BYTES:
                raise ValueError(
                    f"Requested curvilinear output slice (~{out_total * 4 // (1024 * 1024)} MB) exceeds {MAX_SLICE_BYTES // (1024 * 1024)} MB limit"
                )
            raw_total = 1
            for rc in raw_counts:
                raw_total *= max(1, int(rc))
            # Stream in bounded batches along leading axis when raw source box > 96 MB so huge
            # curvilinear grids (e.g. ROMS 119x962x1842 = 804 MB) regrid cleanly at low peak RAM!
            batch_limit_bytes = 96 * 1024 * 1024
            if raw_total * 4 > batch_limit_bytes and len(prefix_c) >= 1 and prefix_c[0] > 1:
                per_step_elems = max(1, raw_total // prefix_c[0])
                batch_k = max(1, min(prefix_c[0], batch_limit_bytes // max(4, per_step_elems * 4)))
                out_buf = np.empty(out_shape, dtype=np.float32)
                target_dtype: Any = np.float32
                for off in range(0, prefix_c[0], batch_k):
                    cnt = min(batch_k, prefix_c[0] - off)
                    b_starts = [prefix_s[0] + off] + prefix_s[1:] + [y0, x0]
                    b_counts = [cnt] + prefix_c[1:] + [y1 - y0, x1 - x0]
                    raw_b, target_dtype = _read_single_ds_var(ds, var_path, b_starts, b_counts, False, sentinel_set)
                    part_b = raw_b[..., rel_iy, rel_ix]
                    if part_b.dtype.kind == "f" and not np.all(vm_sub):
                        part_b[..., ~vm_sub] = np.nan
                    out_buf[off : off + cnt] = part_b
                return out_buf, target_dtype

            if raw_total * 4 > MAX_SLICE_BYTES:
                raise ValueError(
                    f"Requested curvilinear source slice (~{raw_total * 4 // (1024 * 1024)} MB) exceeds {MAX_SLICE_BYTES // (1024 * 1024)} MB limit"
                )

            raw, target_dtype = _read_single_ds_var(ds, var_path, raw_starts, raw_counts, False, sentinel_set)
            out = raw[..., rel_iy, rel_ix]
            if out.dtype.kind == "f" and not np.all(vm_sub):
                out[..., ~vm_sub] = np.nan
            return out, target_dtype

    ov_map = entry.get("overview")
    ov_spec = ov_map.get(var_path) if ov_map else None
    if ov_spec is not None:
        strides_ov: list[int] = ov_spec["strides"]
        orig_shape: list[int] = ov_spec["origShape"]
        if starts is None or counts is None:
            raw_starts = [0] * len(orig_shape)
            raw_stops = list(orig_shape)
        else:
            raw_starts = [int(s) * int(st) for s, st in zip(starts, strides_ov)]
            raw_stops = [
                min(int(olen), (int(s) + int(c)) * int(st))
                for s, c, st, olen in zip(starts, counts, strides_ov, orig_shape)
            ]
        raw_counts = [max(0, stop - st0) for st0, stop in zip(raw_starts, raw_stops)]
        return _read_entry_var_raw(
            entry, ds_or_idx, var_path, raw_starts, raw_counts, is_coord_full, sentinel_set, strides=strides_ov
        )

    lon_wrap = entry.get("lonWrap")
    info_m = entry["metaByName"].get(var_path)
    if lon_wrap is not None and info_m is not None:
        lw_dim, lw_perm = lon_wrap
        if lw_dim in info_m["dimensions"]:
            lw_ax = info_m["dimensions"].index(lw_dim)
            if lw_ax < len(info_m["shape"]) and info_m["shape"][lw_ax] == len(lw_perm):
                # 1D wrapped longitude coordinate variable itself
                if len(info_m["dimensions"]) == 1 and info_m["dimensions"][0] == lw_dim:
                    full_lon = _get_cached_coord_1d(entry, var_path, len(lw_perm))
                    if starts is not None and counts is not None and len(starts) == 1:
                        s0, c0 = int(starts[0]), int(counts[0])
                        out_lon = full_lon[s0 : s0 + c0]
                    else:
                        out_lon = full_lon
                    return np.ascontiguousarray(out_lon, dtype=np.float64), np.float64

                # Full longitude axis slice -> read normally & reorder via lw_perm
                if starts is None or counts is None or (int(starts[lw_ax]) == 0 and int(counts[lw_ax]) == len(lw_perm)):
                    arr, target_dtype = _read_entry_var_raw(
                        entry, ds_or_idx, var_path, starts, counts, is_coord_full, sentinel_set
                    )
                    if lw_ax < arr.ndim and arr.shape[lw_ax] == len(lw_perm):
                        arr = np.take(arr, lw_perm, axis=lw_ax)
                    return arr, target_dtype

                # Partial longitude axis slice -> map [req_s : req_s + req_c) through lw_perm
                req_s = int(starts[lw_ax])
                req_c = int(counts[lw_ax])
                if req_c <= 0:
                    return _read_entry_var_raw(
                        entry, ds_or_idx, var_path, starts, counts, is_coord_full, sentinel_set
                    )
                raw_idx = lw_perm[req_s : req_s + req_c]
                breaks = np.flatnonzero(np.diff(raw_idx) != 1) + 1
                runs = np.split(raw_idx, breaks)
                if len(runs) <= 4:
                    parts = []
                    target_dtype: Any = np.float32
                    for run in runs:
                        r_s = list(starts)
                        r_c = list(counts)
                        r_s[lw_ax] = int(run[0])
                        r_c[lw_ax] = int(run.size)
                        part, target_dtype = _read_entry_var_raw(
                            entry, ds_or_idx, var_path, r_s, r_c, is_coord_full, sentinel_set
                        )
                        parts.append(part)
                    arr = np.concatenate(parts, axis=lw_ax) if len(parts) > 1 else parts[0]
                    return arr, target_dtype
                r0 = int(raw_idx.min())
                r1 = int(raw_idx.max()) + 1
                r_s = list(starts)
                r_c = list(counts)
                r_s[lw_ax] = r0
                r_c[lw_ax] = r1 - r0
                raw_box, target_dtype = _read_entry_var_raw(
                    entry, ds_or_idx, var_path, r_s, r_c, is_coord_full, sentinel_set
                )
                return np.take(raw_box, raw_idx - r0, axis=lw_ax), target_dtype

    return _read_entry_var_raw(entry, ds_or_idx, var_path, starts, counts, is_coord_full, sentinel_set)


def _get_cached_coord_1d(entry: dict[str, Any], coord_name: str, fallback_len: int) -> np.ndarray:
    with entry["lock"]:
        _ensure_entry_open(entry)
        coord_norm = _normalize_var_path(coord_name) if isinstance(coord_name, str) and coord_name.strip() else ""
        if not coord_norm:
            return np.arange(fallback_len, dtype=np.float64)
        syn = entry.get("syntheticCoords")
        if syn and coord_norm in syn:
            return np.asarray(syn[coord_norm], dtype=np.float64).ravel()
        ccache: dict[str, np.ndarray] = entry.setdefault("coordCache", {})
        if coord_norm in ccache:
            return ccache[coord_norm]
        with NC_GLOBAL_LOCK:
            ds0 = _get_entry_dataset(entry, 0)
            arr: np.ndarray
            try:
                resolve_group_and_var(ds0, coord_norm)
                raw_arr, _ = _read_single_ds_var(ds0, coord_norm, None, None, True)
                arr = np.asarray(raw_arr, dtype=np.float64).ravel()
            except Exception:
                arr = np.arange(fallback_len, dtype=np.float64)
        lon_wrap = entry.get("lonWrap")
        if lon_wrap is not None:
            lw_dim, lw_perm = lon_wrap
            if (coord_norm == lw_dim or coord_norm.split("/")[-1] == lw_dim) and arr.size == len(lw_perm):
                arr = _normalize_wrapped_lon_1d(np.take(arr, lw_perm))
        ccache[coord_norm] = arr
        return arr


def _cancel_session_temporal_jobs(entry: dict[str, Any]) -> None:
    sid = entry.get("sessionId")
    with _TEMPORAL_JOBS_LOCK:
        for jid, j in list(_TEMPORAL_JOBS.items()):
            if (sid is not None and j.get("sessionId") == sid) or j.get("_entry") is entry:
                if j.get("status") == "running":
                    j["cancel"] = True
                else:
                    _TEMPORAL_JOBS.pop(jid, None)
        _prune_temporal_jobs_locked()


def _cleanup_entry_resources(entry: dict[str, Any]) -> None:
    entry["closed"] = True
    _cancel_session_temporal_jobs(entry)
    pf_lock = entry.get("prefetchLock")
    if pf_lock is not None:
        with pf_lock:
            entry["prefetchGen"] = int(entry.get("prefetchGen", 0)) + 1
            q = entry.get("prefetchQueue")
            if q is not None:
                q.clear()
            cond = entry.get("prefetchCond")
            if cond is not None:
                cond.notify_all()
    with NC_GLOBAL_LOCK:
        h5_cache = entry.get("h5Cache")
        if isinstance(h5_cache, dict):
            for h5_f in list(h5_cache.values()):
                try:
                    h5_f.close()
                except Exception:
                    pass
            h5_cache.clear()
        st_dev = entry.get("stDev")
        if st_dev is not None and _ZERO_INO_ACTIVE_BY_DEV.get(st_dev) is entry:
            _ZERO_INO_ACTIVE_BY_DEV.pop(st_dev, None)
        cache = entry.get("multiCache")
        if cache is not None:
            for handle in list(cache.values()):
                _close_cached_handle(handle)
            cache.clear()
            entry["ds"] = None
        else:
            ds = entry.get("ds")
            if ds is not None:
                try:
                    ds.close()
                except Exception:
                    pass
                entry["ds"] = None
    entry["memBuf"] = None
    link_path = entry.get("linkPath")
    if link_path:
        try:
            if os.path.exists(link_path):
                os.unlink(link_path)
            parent = os.path.dirname(link_path)
            if os.path.isdir(parent) and not os.listdir(parent):
                os.rmdir(parent)
        except OSError:
            pass
        entry["linkPath"] = None
    for ck in ("binSliceCache", "temporalCache", "climCache", "tsCache", "regionTsCache", "profileCache", "coordCache", "sentinelCache", "timeRecordsByDim", "h5UnsupportedFiles"):
        c = entry.get(ck)
        if isinstance(c, (dict, set)):
            c.clear()
    inflight = entry.get("inFlightSlices")
    if isinstance(inflight, dict):
        for ev in list(inflight.values()):
            try:
                ev.set()
            except Exception:
                pass
        inflight.clear()
    entry["binSliceCacheBytes"] = 0
    entry["temporalCacheBytes"] = 0
    entry["climCacheBytes"] = 0
    entry["timeRecords"] = None
    curv = entry.get("curvilinear")
    if isinstance(curv, dict):
        grids = curv.get("grids")
        if isinstance(grids, dict):
            for spec in grids.values():
                if isinstance(spec, dict):
                    spec["mapData"] = None
        curv.clear()


_TIME_DIM_NAMES = frozenset({
    "time", "valid_time", "time_counter", "tmnth", "t_mnth",
    "t", "times", "date", "date_time", "juld",
})


def _is_time_dim(name: str, units: str | None = None) -> bool:
    low = (name or "").strip().lower()
    if low in _TIME_DIM_NAMES:
        return True
    if low.startswith("time") and not low.endswith(("_bnds", "_bounds")):
        return True
    if units and "since" in units.lower():
        return True
    return False


def _is_leap_year(y: int) -> bool:
    return (y % 4 == 0 and y % 100 != 0) or (y % 400 == 0)


def _ymd_to_frac_year(y: int, mo: int, day: int, day_frac: float | None = None) -> float:
    mo = max(1, min(12, int(mo)))
    leap = _is_leap_year(y)
    mdays = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
    d = max(1, min(mdays[mo - 1], int(day)))
    doy = sum(mdays[: mo - 1]) + d
    days_in_yr = 366.0 if leap else 365.0
    if day_frac is not None:
        return float(y) + (doy - 1.0 + max(0.0, min(1.0, float(day_frac)))) / days_in_yr
    return float(y) + (doy - 0.5) / days_in_yr


def _decode_time_values_with_subday(
    values: list[float], units: str, calendar: str | None
) -> tuple[list[str], list[tuple[int, int, int, float] | None]]:
    """Decode CF time values into ISO labels and (year, month, day, day_frac) tuples."""
    if not values:
        return [], []
    u_raw = (units or "").strip()
    u_norm = re.sub(r"\bsince\s+year\s+", "since ", u_raw, flags=re.IGNORECASE)
    cal = (calendar or "standard").strip().lower() or "standard"
    arr = np.asarray(values, dtype=np.float64)
    finite_mask = np.isfinite(arr)
    out = [""] * len(values)
    parts_out: list[tuple[int, int, int, float] | None] = [None] * len(values)

    # 1) Packed YYYYMM or YYYYMMDD with empty / unitless units (e.g. IAPv4_Temp time=194001.0)
    if (not u_norm or u_norm.lower() in ("unitless", "none", "1")) and finite_mask.any():
        fin = arr[finite_mask]
        if np.all(fin == np.floor(fin)):
            if np.all((fin >= 180001) & (fin <= 219912) & ((fin % 100) >= 1) & ((fin % 100) <= 12)):
                for i, ok in enumerate(finite_mask.tolist()):
                    if ok:
                        iv = int(arr[i])
                        y, mo = iv // 100, iv % 100
                        out[i] = f"{y:04d}-{mo:02d}-15"
                        parts_out[i] = (y, mo, 15, 0.0)
                return out, parts_out
            if np.all((fin >= 18000101) & (fin <= 21991231)):
                for i, ok in enumerate(finite_mask.tolist()):
                    if ok:
                        iv = int(arr[i])
                        y, rem = divmod(iv, 10000)
                        mo, d = divmod(rem, 100)
                        if 1 <= mo <= 12 and 1 <= d <= 31:
                            out[i] = f"{y:04d}-{mo:02d}-{d:02d}"
                            parts_out[i] = (y, mo, d, 0.0)
                        else:
                            out[i] = str(iv)
                return out, parts_out

    # 1b) Climatological month-of-year (e.g. MEGAN DSW.nc units='Month of year', values 1..12)
    if re.search(r"month\s+of\s+year", u_norm, flags=re.IGNORECASE) and finite_mask.any():
        m_names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        for i, ok in enumerate(finite_mask.tolist()):
            if ok:
                mi = int(round(arr[i]))
                if 1 <= mi <= 12:
                    out[i] = m_names[mi - 1]
                    parts_out[i] = (0, mi, 15, 0.0)
                else:
                    out[i] = str(arr[i])
        return out, parts_out

    # Normalize non-standard calendar & short epoch strings
    if cal == "360":
        cal = "360_day"
    u_norm = re.sub(
        r"\bsince\s+(\d{1,3})-(\d{1,2})-(\d{1,2})\s+0\s*$",
        lambda m: f"since {int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d} 00:00:00",
        u_norm,
        flags=re.IGNORECASE,
    )
    u_norm = re.sub(
        r"\bsince\s+(\d{1,3})-(\d{1,2})-(\d{1,2})\b",
        lambda m: f"since {int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}",
        u_norm,
        flags=re.IGNORECASE,
    )

    # 2) Calendar-exact "months since YYYY-MM-DD" & "years since YYYY-MM-DD" (JMA-MLR, WOA23, TRENBERTH)
    m_my = re.match(
        r"^\s*(months?|years?)\s+since\s+(\d{1,4})-(\d{1,2})-(\d{1,2})",
        u_norm,
        flags=re.IGNORECASE,
    )
    if m_my and finite_mask.any():
        mult = 12.0 if m_my.group(1).lower().startswith("year") else 1.0
        by, bm, bd = int(m_my.group(2)), int(m_my.group(3)), int(m_my.group(4))
        base_m = by * 12 + (bm - 1)
        for i, ok in enumerate(finite_mask.tolist()):
            if ok:
                tot_f = base_m + float(arr[i]) * mult
                total = int(math.floor(tot_f + 1e-9))
                frac_m = max(0.0, tot_f - total)
                y, mo0 = divmod(total, 12)
                mo = mo0 + 1
                leap = _is_leap_year(y)
                mdays = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
                mlen = mdays[mo - 1]
                base_d = max(1, min(mlen, bd))
                if frac_m > 1e-6:
                    extra_d = int(math.floor(frac_m * mlen))
                    day = base_d + extra_d
                    if day > mlen:
                        day -= mlen
                        mo += 1
                        if mo > 12:
                            mo = 1
                            y += 1
                            leap = _is_leap_year(y)
                            mdays = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
                        day = max(1, min(mdays[mo - 1], day))
                else:
                    day = max(1, min(28, bd)) if bd <= 28 else base_d
                out[i] = f"{y:04d}-{mo:02d}-{day:02d}"
                parts_out[i] = (y, mo, day, 0.0)
        return out, parts_out

    # 3) Year-0 epoch "days since 0000-01-01": handle noleap/365_day, 360_day, all_leap, & MATLAB datenum
    m_zero = re.match(r"^\s*days?\s+since\s+0{1,4}-0?1-0?1\b", u_norm, flags=re.IGNORECASE)
    if m_zero and finite_mask.any():
        if cal in ("noleap", "365_day"):
            month_days = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
            for i, ok in enumerate(finite_mask.tolist()):
                if ok:
                    val_f = float(arr[i])
                    yr = int(math.floor(val_f / 365.0))
                    rem_f = val_f - yr * 365.0
                    rem = int(math.floor(rem_f))
                    day_f = max(0.0, min(1.0, rem_f - rem))
                    if rem < 0:
                        rem = 0
                        day_f = 0.0
                    elif rem >= 365:
                        yr += rem // 365
                        rem %= 365
                    mo = 1
                    for md in month_days:
                        if rem < md:
                            break
                        rem -= md
                        mo += 1
                    d = rem + 1
                    out[i] = f"{yr:04d}-{mo:02d}-{d:02d}"
                    parts_out[i] = (yr, mo, d, day_f)
            return out, parts_out
        if cal in ("360_day", "360"):
            for i, ok in enumerate(finite_mask.tolist()):
                if ok:
                    val_f = float(arr[i])
                    yr = int(math.floor(val_f / 360.0))
                    rem_f = val_f - yr * 360.0
                    rem = int(math.floor(rem_f))
                    day_f = max(0.0, min(1.0, rem_f - rem))
                    if rem < 0:
                        rem = 0
                        day_f = 0.0
                    elif rem >= 360:
                        yr += rem // 360
                        rem %= 360
                    mo = (rem // 30) + 1
                    d = (rem % 30) + 1
                    out[i] = f"{yr:04d}-{mo:02d}-{d:02d}"
                    parts_out[i] = (yr, mo, d, day_f)
            return out, parts_out
        if cal in ("all_leap", "366_day"):
            month_days_leap = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
            for i, ok in enumerate(finite_mask.tolist()):
                if ok:
                    val_f = float(arr[i])
                    yr = int(math.floor(val_f / 366.0))
                    rem_f = val_f - yr * 366.0
                    rem = int(math.floor(rem_f))
                    day_f = max(0.0, min(1.0, rem_f - rem))
                    if rem < 0:
                        rem = 0
                        day_f = 0.0
                    elif rem >= 366:
                        yr += rem // 366
                        rem %= 366
                    mo = 1
                    for md in month_days_leap:
                        if rem < md:
                            break
                        rem -= md
                        mo += 1
                    d = rem + 1
                    out[i] = f"{yr:04d}-{mo:02d}-{d:02d}"
                    parts_out[i] = (yr, mo, d, day_f)
            return out, parts_out
        epoch = datetime(1, 1, 1)
        any_ok = False
        for i, ok in enumerate(finite_mask.tolist()):
            if ok:
                try:
                    dt = epoch + timedelta(days=float(arr[i]) - 366.0)
                    out[i] = f"{dt.year:04d}-{dt.month:02d}-{dt.day:02d}"
                    df = (dt.hour * 3600.0 + dt.minute * 60.0 + dt.second) / 86400.0
                    parts_out[i] = (dt.year, dt.month, dt.day, df)
                    any_ok = True
                except (OverflowError, ValueError):
                    out[i] = ""
        if any_ok:
            return out, parts_out

    # 4) Standard cftime decode
    if cftime is not None and u_norm and "since" in u_norm.lower():
        try:
            if finite_mask.any():
                dates = cftime.num2date(arr[finite_mask], units=u_norm, calendar=cal)
                idx = 0
                for i, ok in enumerate(finite_mask.tolist()):
                    if ok:
                        d = dates[idx]
                        out[i] = f"{d.year:04d}-{d.month:02d}-{d.day:02d}"
                        df = (int(getattr(d, "hour", 0)) * 3600.0 + int(getattr(d, "minute", 0)) * 60.0 + int(getattr(d, "second", 0))) / 86400.0
                        parts_out[i] = (int(d.year), int(d.month), int(d.day), df)
                        idx += 1
            return out, parts_out
        except Exception:
            pass
    return [str(v) for v in values], parts_out


def _decode_time_values(values: list[float], units: str, calendar: str | None) -> list[str]:
    """Decode CF time values including months/years since, 'days since year YYYY-MM-DD',
    MATLAB datenum epoch 'days since 0000-1-1', and packed YYYYMM/YYYYMMDD coordinates."""
    labels, _ = _decode_time_values_with_subday(values, units, calendar)
    return labels


_DATE_PATTERNS = [
    # YYYYMMDD (skip production timestamps prefixed by P/p like P20201106)
    (re.compile(r"(?<![pPvV\d])((?:18|19|20|21)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)"), "day"),
    # YYYY-MM-DD or YYYY_MM_DD
    (re.compile(r"(?<!\d)((?:18|19|20|21)\d{2})[-_](0[1-9]|1[0-2])[-_](0[1-9]|[12]\d|3[01])(?!\d)"), "day"),
    # year_YYYY_month_MM (e.g. IAPv4_Temp_monthly_1_6000m_year_1940_month_01.nc)
    (re.compile(r"year[-_]?((?:18|19|20|21)\d{2})[-_]?month[-_]?(0[1-9]|1[0-2]|[1-9])(?!\d)", re.IGNORECASE), "month"),
    # yYYYY_mMM (e.g. dt_global_allsat_eke_y1993_m01.nc)
    (re.compile(r"(?<![a-zA-Z\d])y((?:18|19|20|21)\d{2})[-_]?m(0[1-9]|1[0-2]|[1-9])(?!\d)", re.IGNORECASE), "month"),
    # YYYY-MM or YYYY_MM (two-digit month)
    (re.compile(r"(?<!\d)((?:18|19|20|21)\d{2})[-_](0[1-9]|1[0-2])(?!\d)"), "month"),
    # YYYY_M (single-digit month, e.g. WOD_CAS_T_S_1940_1.nc, avoiding year ranges like 1993_2018)
    (re.compile(r"(?<!\d)((?:18|19|20|21)\d{2})[-_]([1-9])(?=[_\-.]|$)"), "month"),
    # YYYYMM (e.g. EN.4.2.2.f.analysis.c14.190001.nc)
    (re.compile(r"(?<![pPvV\d])((?:18|19|20|21)\d{2})(0[1-9]|1[0-2])(?!\d)"), "month"),
    # Standalone 4-digit year fallback (e.g. IOCAS_pCO2_180x360x12_1992.nc, JMA_co2map_1990_v2024.nc)
    (re.compile(r"(?<![pPvV\d])((?:18|19|20|21)\d{2})(?=[_\-.]|$)"), "year"),
]


def _extract_date_and_pattern(file_path: str) -> tuple[tuple[int, int, int] | None, str]:
    date_tuple, pattern_key, _prec = _extract_date_detail(file_path)
    return date_tuple, pattern_key


def _extract_date_detail(file_path: str) -> tuple[tuple[int, int, int] | None, str, str]:
    name = os.path.basename(file_path)
    for pat, precision in _DATE_PATTERNS:
        m = pat.search(name)
        if m:
            y = int(m.group(1))
            mo = int(m.group(2)) if m.lastindex and m.lastindex >= 2 else 1
            d = int(m.group(3)) if m.lastindex and m.lastindex >= 3 else 15
            pattern_key = name[: m.start()] + "<DATE>" + name[m.end() :]
            return (y, mo, d), pattern_key, precision
    return None, name, "none"


def _detect_single_file_time(ds: nc.Dataset, file_path: str, full_meta: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Detect timestamp for a single NetCDF file from its time variable (if length 1 and valid)
    or cleanly from its filename (covers 0-time satellite files & broken-units files)."""
    def _meta_units(m: dict[str, Any]) -> str:
        attrs = m.get("attributes") or {}
        u_val = attrs.get("units", "")
        if isinstance(u_val, list):
            u_val = u_val[0] if u_val else ""
        return str(u_val or "")

    # Skip filename date fallback when the file already has a multi-step time axis (avoids matching product years like SOCATv2025)
    for m in full_meta:
        nm = str(m.get("name") or "").split("/")[-1]
        if _is_time_dim(nm, _meta_units(m)) and m.get("shape") and len(m["shape"]) == 1 and int(m["shape"][0]) > 1:
            return None
    for m in full_meta:
        nm = str(m.get("name") or "").split("/")[-1]
        u_str = _meta_units(m)
        if _is_time_dim(nm, u_str) and m.get("shape") and len(m["shape"]) == 1 and m["shape"][0] == 1:
            try:
                _, tv = resolve_group_and_var(ds, m["name"])
                raw = np.asarray(tv[:1], dtype=np.float64).ravel()
                attrs = m.get("attributes") or {}
                cal_val = attrs.get("calendar", "standard")
                if isinstance(cal_val, list):
                    cal_val = cal_val[0] if cal_val else "standard"
                dec = _decode_time_values(raw.tolist(), u_str, str(cal_val))
                if dec and len(dec[0]) >= 7 and dec[0][:4].isdigit():
                    parts = dec[0].split("-")
                    y, mo = int(parts[0]), int(parts[1])
                    d = int(parts[2]) if len(parts) >= 3 else 15
                    return {
                        "label": dec[0][:10],
                        "source": "time_var",
                        "year": y,
                        "month": mo,
                        "day": d,
                        "precision": "day",
                    }
            except Exception:
                pass
    dt, _pk, prec = _extract_date_detail(file_path)
    if dt is not None:
        y, mo, d = dt
        if prec == "year":
            lbl = f"{y:04d}"
        elif prec == "month":
            lbl = f"{y:04d}-{mo:02d}"
        else:
            lbl = f"{y:04d}-{mo:02d}-{d:02d}"
        return {
            "label": lbl,
            "source": "filename",
            "year": y,
            "month": mo,
            "day": d,
            "precision": prec,
        }
    return None


def _group_consistent_multi_files(paths: list[str]) -> tuple[list[str], list[str], list[tuple[int, int, int] | None]]:
    """
    Keep only files matching the dominant series filename pattern (e.g. keep all 1,512
    EN.4.2.2.f.analysis.c14.<DATE>.nc files while cleanly skipping derived summary files
    such as en4_monthly_sss_anom_1990_2020clim.nc sitting in the same folder).
    """
    if len(paths) <= 2:
        dates = [_extract_date_and_pattern(p)[0] for p in paths]
        return paths, [], dates

    parsed = [_extract_date_and_pattern(p) for p in paths]
    dated_keys = [k for d, k in parsed if d is not None]
    if not dated_keys:
        return paths, [], [None] * len(paths)

    top_key, top_count = Counter(dated_keys).most_common(1)[0]
    if top_count >= 2 and top_count < len(paths):
        kept_paths: list[str] = []
        kept_dates: list[tuple[int, int, int] | None] = []
        skipped: list[str] = []
        for p, (d, k) in zip(paths, parsed):
            if d is not None and k == top_key:
                kept_paths.append(p)
                kept_dates.append(d)
            else:
                skipped.append(os.path.basename(p))
        return kept_paths, skipped, kept_dates

    return paths, [], [d for d, _ in parsed]


def _dates_to_cf_nums(dates: list[tuple[int, int, int]], units: str, calendar: str | None) -> list[float] | None:
    if not units or "since" not in units.lower():
        return None
    u_norm = re.sub(r"\bsince\s+year\s+", "since ", units.strip(), flags=re.IGNORECASE)
    cal = (calendar or "standard").strip().lower() or "standard"
    if cal == "360":
        cal = "360_day"

    # 1) "months since YYYY-MM-DD" / "years since YYYY-MM-DD" (supported on standard & all calendars)
    m_my = re.match(
        r"^\s*(months?|years?)\s+since\s+(\d{1,4})-(\d{1,2})-(\d{1,2})",
        u_norm,
        flags=re.IGNORECASE,
    )
    if m_my:
        is_yr = m_my.group(1).lower().startswith("year")
        by, bm, bd = int(m_my.group(2)), int(m_my.group(3)), int(m_my.group(4))
        base_m = by * 12 + (bm - 1)
        out_nums: list[float] = []
        for y, mo, d in dates:
            diff_m = (y * 12 + (mo - 1) - base_m) + (d - bd) / 30.4375
            out_nums.append(diff_m / 12.0 if is_yr else diff_m)
        return out_nums

    # 2) Year-0 epoch "days since 0000-01-01" (noleap, 360_day, all_leap, MATLAB datenum)
    m_zero = re.match(r"^\s*days?\s+since\s+0{1,4}-0?1-0?1\b", u_norm, flags=re.IGNORECASE)
    if m_zero:
        if cal in ("noleap", "365_day"):
            mdays = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
            return [
                float(y * 365 + sum(mdays[: max(0, min(11, mo - 1))]) + max(1, min(mdays[max(0, min(11, mo - 1))], d)) - 1)
                for (y, mo, d) in dates
            ]
        if cal in ("360_day", "360"):
            return [
                float(y * 360 + (max(1, min(12, mo)) - 1) * 30 + max(1, min(30, d)) - 1)
                for (y, mo, d) in dates
            ]
        if cal in ("all_leap", "366_day"):
            mdays_l = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
            return [
                float(y * 366 + sum(mdays_l[: max(0, min(11, mo - 1))]) + max(1, min(mdays_l[max(0, min(11, mo - 1))], d)) - 1)
                for (y, mo, d) in dates
            ]
        try:
            epoch = datetime(1, 1, 1)
            return [float((datetime(y, mo, d) - epoch).days + 366) for (y, mo, d) in dates]
        except Exception:
            pass

    if cftime is not None:
        try:
            objs = [cftime.datetime(y, mo, d, calendar=cal) for (y, mo, d) in dates]
            nums = cftime.date2num(objs, u_norm, calendar=cal)
            return [float(x) for x in np.asarray(nums).ravel().tolist()]
        except Exception:
            pass
    # Fallback for standard Gregorian "days since YYYY-MM-DD"
    m = re.search(r"days\s+since\s+(\d{4})-(\d{1,2})-(\d{1,2})", u_norm, re.IGNORECASE)
    if m:
        try:
            epoch = datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)))
            return [float((datetime(y, mo, d) - epoch).days) for (y, mo, d) in dates]
        except Exception:
            pass
    return None


def _norm_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))


def _approx_two_tailed_p(t_abs: float, df: int) -> float:
    if df <= 0:
        return 1.0
    if math.isinf(t_abs) and t_abs > 0:
        return 0.0
    if not math.isfinite(t_abs):
        return 1.0
    ta = abs(t_abs)
    if df == 1:
        return max(0.0, min(1.0, 1.0 - (2.0 / math.pi) * math.atan(ta)))
    if df == 2:
        return max(0.0, min(1.0, 1.0 - ta / math.sqrt(ta * ta + 2.0)))
    # Smooth Cornish-Fisher / Hill approximation for all df >= 3 (no discontinuity jump at df=30)
    x = ta * (1.0 - 1.0 / (4.0 * df)) / math.sqrt(1.0 + (ta * ta) / (2.0 * df))
    return max(0.0, min(1.0, 2.0 * (1.0 - _norm_cdf(x))))


def _t_crit_95(df: int) -> float:
    # Accurate two-tailed alpha=0.05 Student-t critical value lookup / approximation
    table = {
        1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571,
        6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228,
        12: 2.179, 15: 2.131, 20: 2.086, 25: 2.060, 30: 2.042,
        40: 2.021, 60: 2.000, 120: 1.980,
    }
    if df in table:
        return table[df]
    if df > 120:
        return 1.960
    keys = sorted(table.keys())
    for a, b in zip(keys, keys[1:]):
        if a <= df <= b:
            return table[a] + (table[b] - table[a]) * (df - a) / (b - a)
    return 1.960


def _decode_single_year_month(val: float, units: str, calendar: str | None) -> tuple[int, int, int] | None:
    if not math.isfinite(val):
        return None
    _, parts = _decode_time_values_with_subday([float(val)], units or "", calendar)
    if parts and parts[0] is not None and parts[0][0] > 0:
        y, mo, day, _ = parts[0]
        return int(y), int(mo), int(day)
    return None


def _advance_calendar_days(y: int, mo: int, day: int, delta_days: int) -> tuple[int, int, int]:
    try:
        dt = datetime(max(1, y), max(1, min(12, mo)), max(1, min(28, day))) + timedelta(days=int(delta_days))
        return dt.year, dt.month, dt.day
    except Exception:
        total_d = max(0, (mo - 1) * 30 + (day - 1) + int(delta_days))
        yr_add, rem = divmod(total_d, 365)
        return y + yr_add, min(12, (rem // 30) + 1), min(28, (rem % 30) + 1)


def _get_session_time_records(entry: dict[str, Any], time_dim: str | None = None) -> list[dict[str, Any]]:
    """
    Returns exact per-step records [{fileIdx, localT, year, month, day, label, fracYear, cfNum}]
    for BOTH single-file and multi-file sessions, using day-precision fracYear (and sub-daily
    precision when sub-daily timestamps are present).
    """
    with entry["lock"]:
        _ensure_entry_open(entry)
        multi = entry.get("multi")
        if not multi:
            cache_by_dim: dict[str, list[dict[str, Any]]] = entry.setdefault("timeRecordsByDim", {})
            # Locate target 1D time coordinate in single-file session
            tdim = _normalize_var_path(time_dim) if (isinstance(time_dim, str) and time_dim.strip()) else None
            if tdim is None:
                for mname, minfo in entry["metaByName"].items():
                    if len(minfo.get("shape", [])) == 1 and int(minfo["shape"][0]) >= 1:
                        u_attr = (minfo.get("attributes") or {}).get("units", "")
                        if isinstance(u_attr, list):
                            u_attr = u_attr[0] if u_attr else ""
                        if _is_time_dim(mname.split("/")[-1], str(u_attr or "")):
                            tdim = mname
                            break
            if not tdim:
                return []
            if tdim in cache_by_dim:
                return cache_by_dim[tdim]
            t_meta = entry["metaByName"].get(tdim) or {}
            t_len = int(t_meta["shape"][0]) if (t_meta.get("shape") and len(t_meta["shape"]) >= 1) else 0
            t_vals = _get_cached_coord_1d(entry, tdim, t_len)
            if t_vals.size == 0:
                cache_by_dim[tdim] = []
                return []
            attrs = t_meta.get("attributes") or {}
            u_val = attrs.get("units", "")
            if isinstance(u_val, list):
                u_val = u_val[0] if u_val else ""
            cal_val = attrs.get("calendar")
            if isinstance(cal_val, list):
                cal_val = cal_val[0] if cal_val else None
            labels, parts = _decode_time_values_with_subday(
                t_vals.tolist(), str(u_val or ""), str(cal_val) if cal_val else None
            )
            has_subdaily = any(p is not None and 1e-4 < p[3] < 0.9999 for p in parts)
            records: list[dict[str, Any]] = []
            for i in range(int(t_vals.size)):
                fv = float(t_vals[i])
                p = parts[i] if i < len(parts) else None
                lbl = labels[i] if i < len(labels) and labels[i] else f"t={i}"
                if p is not None and p[0] > 0:
                    y, mo, day, df = p
                    fy = _ymd_to_frac_year(y, mo, day, df if has_subdaily else None)
                    records.append({
                        "fileIdx": 0,
                        "localT": i,
                        "year": y,
                        "month": mo,
                        "day": day,
                        "label": lbl[:10] if len(lbl) >= 10 else lbl,
                        "fracYear": fy,
                        "cfNum": fv,
                    })
                elif p is not None and p[0] == 0 and 1 <= p[1] <= 12:
                    y, mo, day, _ = p
                    records.append({
                        "fileIdx": 0,
                        "localT": i,
                        "year": 0,
                        "month": mo,
                        "day": day,
                        "label": lbl,
                        "fracYear": (mo - 0.5) / 12.0,
                        "cfNum": fv,
                    })
                else:
                    records.append({
                        "fileIdx": 0,
                        "localT": i,
                        "year": 0,
                        "month": (i % 12) + 1,
                        "day": 15,
                        "label": lbl,
                        "fracYear": float(i) / 12.0,
                        "cfNum": fv,
                    })
            cache_by_dim[tdim] = records
            if entry.get("timeRecords") is None:
                entry["timeRecords"] = records
            return records

        cached = entry.get("timeRecords")
        if cached is not None:
            return cached

        tdim = multi.get("timeDim")
        if not tdim:
            return []
        t_per_file = int(multi.get("tPerFile", 1))
        paths = entry["paths"]
        file_lengths: list[int] = list(multi.get("fileLengths") or [t_per_file] * len(paths))
        uniform_single = len(file_lengths) == len(paths) and all(ln == 1 for ln in file_lengths)
        dates: list[tuple[int, int, int] | None] = multi.get("fileDates") or []
        t_units = str(multi.get("timeUnits") or "")
        t_cal = multi.get("timeCalendar")

        records = []
        if uniform_single and len(dates) == len(paths) and all(d is not None for d in dates):
            typed_dates = [d for d in dates if d is not None]
            cf_nums = _dates_to_cf_nums(typed_dates, t_units, t_cal)
            for idx, (y, mo, day) in enumerate(typed_dates):
                cfv = cf_nums[idx] if (cf_nums is not None and idx < len(cf_nums)) else float(idx)
                records.append({
                    "fileIdx": idx,
                    "localT": 0,
                    "year": y,
                    "month": mo,
                    "day": day,
                    "label": f"{y:04d}-{mo:02d}" if (day == 1 or day == 15) else f"{y:04d}-{mo:02d}-{day:02d}",
                    "fracYear": _ymd_to_frac_year(y, mo, day),
                    "cfNum": cfv,
                })
        else:
            total_files = len(paths)
            if total_files <= 120:
                raw_chunks: list[tuple[int, list[float]]] = []
                all_raw_vals: list[float] = []
                for idx in range(total_files):
                    with NC_GLOBAL_LOCK:
                        ds_i = _get_multi_dataset(entry, idx)
                        try:
                            vals, _ = _read_single_ds_var(ds_i, tdim, None, None, True)
                            vlist = [float(x) for x in np.asarray(vals).ravel().tolist()]
                        except Exception:
                            ln = file_lengths[idx] if idx < len(file_lengths) else t_per_file
                            vlist = [float(i) for i in range(ln)]
                    raw_chunks.append((idx, vlist))
                    all_raw_vals.extend(vlist)
                labels_all, parts_all = _decode_time_values_with_subday(all_raw_vals, t_units, t_cal)
                has_subdaily = any(p is not None and 1e-4 < p[3] < 0.9999 for p in parts_all)
                cursor = 0
                for idx, vlist in raw_chunks:
                    for lt, fv in enumerate(vlist):
                        p = parts_all[cursor] if cursor < len(parts_all) else None
                        lbl_dec = labels_all[cursor] if cursor < len(labels_all) else ""
                        if p is not None and p[0] > 0:
                            y, mo, day, df = p
                            lbl = lbl_dec[:10] if len(lbl_dec) >= 10 else f"{y:04d}-{mo:02d}-{day:02d}"
                            fy = _ymd_to_frac_year(y, mo, day, df if has_subdaily else None)
                        else:
                            y, mo, day = 0, ((cursor % 12) + 1), 15
                            lbl = f"#{cursor + 1}"
                            fy = float(cursor) / 12.0
                        records.append({
                            "fileIdx": idx,
                            "localT": lt,
                            "year": y,
                            "month": mo,
                            "day": day,
                            "label": lbl,
                            "fracYear": fy,
                            "cfNum": fv,
                        })
                        cursor += 1
            else:
                # Large multi-file series (>120 files): advance months/days across lt instead of duplicating YYYY-01
                gen_dates: list[tuple[int, int, int]] = []
                has_all_dates = True
                step_global = 0
                for idx in range(total_files):
                    d = dates[idx] if idx < len(dates) else None
                    n_lt = file_lengths[idx] if idx < len(file_lengths) else t_per_file
                    for lt in range(n_lt):
                        if d is not None:
                            y0, mo0, day0 = d
                            if n_lt == 1:
                                y, mo, day = y0, mo0, day0
                                lbl = f"{y:04d}-{mo:02d}" if (day == 1 or day == 15) else f"{y:04d}-{mo:02d}-{day:02d}"
                            elif n_lt == 12:
                                tot_m = y0 * 12 + (mo0 - 1) + lt
                                y, rmo0 = divmod(tot_m, 12)
                                mo, day = rmo0 + 1, 15
                                lbl = f"{y:04d}-{mo:02d}"
                            elif 28 <= n_lt <= 31:
                                y, mo, day = _advance_calendar_days(y0, mo0, 1, lt)
                                lbl = f"{y:04d}-{mo:02d}-{day:02d}"
                            elif 360 <= n_lt <= 366:
                                y, mo, day = _advance_calendar_days(y0, 1, 1, lt)
                                lbl = f"{y:04d}-{mo:02d}-{day:02d}"
                            else:
                                # Advance proportionally toward next file date or by 1 day per step
                                d_next = dates[idx + 1] if (idx + 1 < len(dates)) else None
                                if d_next is not None:
                                    span_days = max(1, (datetime(d_next[0], d_next[1], min(28, d_next[2])) - datetime(y0, mo0, min(28, day0))).days)
                                    off_d = int(round(span_days * lt / max(1, n_lt)))
                                else:
                                    off_d = lt
                                y, mo, day = _advance_calendar_days(y0, mo0, day0, off_d)
                                lbl = f"{y:04d}-{mo:02d}-{day:02d}"
                            fy = _ymd_to_frac_year(y, mo, day)
                            gen_dates.append((y, mo, day))
                        else:
                            has_all_dates = False
                            y, mo, day = 0, (step_global % 12) + 1, 15
                            lbl = f"#{step_global + 1}"
                            fy = float(step_global) / 12.0
                        records.append({
                            "fileIdx": idx,
                            "localT": lt,
                            "year": y,
                            "month": mo,
                            "day": day,
                            "label": lbl,
                            "fracYear": fy,
                            "cfNum": float(step_global),
                        })
                        step_global += 1
                if has_all_dates and len(gen_dates) == len(records):
                    cf_nums = _dates_to_cf_nums(gen_dates, t_units, t_cal)
                    if cf_nums is not None and len(cf_nums) == len(records):
                        for rec_i, cfv in zip(records, cf_nums):
                            rec_i["cfNum"] = cfv

        entry["timeRecords"] = records
        return records


def _compute_ols_trend(valid_x: list[float], valid_y: list[float]) -> dict[str, Any] | None:
    if len(valid_x) < 4:
        return None
    xa = np.asarray(valid_x, dtype=np.float64)
    ya = np.asarray(valid_y, dtype=np.float64)
    xm = float(xa.mean())
    ym = float(ya.mean())
    dx = xa - xm
    dy = ya - ym
    sxx = float(np.dot(dx, dx))
    if sxx <= 1e-12:
        return None
    slope = float(np.dot(dx, dy) / sxx)
    intercept = ym - slope * xm
    resid = ya - (intercept + slope * xa)
    sse = float(np.dot(resid, resid))
    sst = float(np.dot(dy, dy))
    r2 = max(0.0, min(1.0, 1.0 - sse / sst)) if sst > 1e-12 else 0.0
    df = len(xa) - 2
    se = math.sqrt((sse / df) / sxx) if (df > 0 and sxx > 0) else 0.0
    if se > 1e-15:
        t_stat = abs(slope / se)
        p_val = _approx_two_tailed_p(t_stat, df)
    elif abs(slope) > 1e-15:
        p_val = 0.0
    else:
        p_val = 1.0
    return {
        "slopePerYear": slope,
        "slopePerDecade": slope * 10.0,
        "intercept": intercept,
        "r2": r2,
        "pValue": p_val,
        "n": len(xa),
    }


def _extract_multi_point_h5_batch(
    entry: dict[str, Any],
    var_name: str,
    selected: list[dict[str, Any]],
    dims: list[str],
    t_ax: int,
    lat_ax: int,
    lon_ax: int,
    dep_ax: int,
    li: int,
    lo: int,
    di: int | None,
    sentinel_set: set[Any] | None,
) -> list[float] | None:
    """Fast parallel single-chunk HDF5 extraction for multi-file point_timeseries."""
    if not H5PY_AVAILABLE or entry.get("zeroInode") or entry.get("memBuf") is not None:
        return None
    curv = entry.get("curvilinear")
    if curv and var_name in curv.get("varMap", {}):
        return None

    # Map exposed (li, lo, di) to raw HDF5 indices (handling lonWrap & overview strides)
    raw_li, raw_lo, raw_di = li, lo, di
    lon_wrap = entry.get("lonWrap")
    if lon_wrap is not None:
        lw_dim, lw_perm = lon_wrap
        if 0 <= lon_ax < len(dims) and dims[lon_ax] == lw_dim and 0 <= lo < len(lw_perm):
            raw_lo = int(lw_perm[lo])
    ov_spec = (entry.get("overview") or {}).get(var_name)
    if ov_spec is not None:
        st_ov = ov_spec["strides"]
        raw_li = raw_li * int(st_ov[lat_ax])
        raw_lo = raw_lo * int(st_ov[lon_ax])
        if dep_ax >= 0 and raw_di is not None:
            raw_di = raw_di * int(st_ov[dep_ax])

    ndim = len(dims)
    out_vals: list[float] = [float("nan")] * len(selected)
    batch_size = 64

    def _decode_one_point(job: tuple[int, int, bytes | None, list[tuple[int, tuple[int, ...]]], np.dtype, tuple[int, ...], tuple[int, ...], dict[str, Any], Any]) -> tuple[int, float]:
        pos, fm, raw_bytes, filters, raw_dtype, chunks, local_pt, attrs_snap, fill_v = job
        spec = _prepare_mask_scale_spec(attrs_snap, raw_dtype, np.float32, sentinel_set)
        if raw_bytes is None:
            raw_scalar = np.asarray([fill_v], dtype=raw_dtype)
        else:
            chunk_arr = _decode_h5_chunk_bytes(raw_bytes, fm, filters, raw_dtype, chunks)
            raw_scalar = np.asarray([chunk_arr[local_pt]], dtype=raw_dtype)
        arr_out = _apply_mask_scale_spec(spec, raw_scalar, np.float32)
        if not spec["canSkipSentinels"]:
            arr_out = _apply_undocumented_sentinels(arr_out, attrs_snap, sentinel_set)
        return pos, float(arr_out[0])

    for b0 in range(0, len(selected), batch_size):
        if entry.get("closed"):
            raise KeyError("Session closed")
        batch_recs = selected[b0 : b0 + batch_size]
        jobs: list[tuple[int, int, bytes | None, list[tuple[int, tuple[int, ...]]], np.dtype, tuple[int, ...], tuple[int, ...], dict[str, Any], Any]] = []
        fallback_positions: list[int] = []

        with NC_GLOBAL_LOCK:
            _ensure_entry_open(entry)
            for rel_i, r in enumerate(batch_recs):
                pos = b0 + rel_i
                h5f = _open_h5_for_entry_locked(entry, r["fileIdx"])
                if h5f is None:
                    fallback_positions.append(pos)
                    continue
                try:
                    dset = h5f[var_name]
                    if not isinstance(dset, h5py.Dataset) or dset.ndim != ndim or dset.chunks is None:
                        fallback_positions.append(pos)
                        continue
                    raw_dtype = np.dtype(dset.dtype)
                    if not _is_h5_fast_dtype(raw_dtype):
                        fallback_positions.append(pos)
                        continue
                    filters = _get_h5_dataset_filters(dset)
                    if filters is None:
                        fallback_positions.append(pos)
                        continue
                    chunks = tuple(int(c) for c in dset.chunks)
                    pt = [0] * ndim
                    pt[t_ax] = int(r["localT"])
                    pt[lat_ax] = raw_li
                    pt[lon_ax] = raw_lo
                    if dep_ax >= 0 and raw_di is not None:
                        pt[dep_ax] = raw_di
                    if ov_spec is not None:
                        pt[t_ax] = pt[t_ax] * int(ov_spec["strides"][t_ax])
                    origin = tuple((pt[ax] // chunks[ax]) * chunks[ax] for ax in range(ndim))
                    local_pt = tuple(pt[ax] - origin[ax] for ax in range(ndim))
                    attrs_snap = _snapshot_h5_scale_attrs(dset, var_name)
                    try:
                        fm, raw_bytes = dset.id.read_direct_chunk(origin)
                    except (OSError, RuntimeError):
                        fm, raw_bytes = 0, None
                    jobs.append((pos, int(fm), raw_bytes, filters, raw_dtype, chunks, local_pt, attrs_snap, dset.fillvalue))
                except Exception:
                    fallback_positions.append(pos)

        if jobs:
            if len(jobs) == 1:
                pos_r, val_r = _decode_one_point(jobs[0])
                out_vals[pos_r] = val_r
            else:
                for pos_r, val_r in _get_h5_executor().map(_decode_one_point, jobs):
                    out_vals[pos_r] = val_r

        for pos in fallback_positions:
            r = selected[pos]
            starts = [0] * ndim
            counts = [1] * ndim
            starts[t_ax] = r["localT"]
            starts[lat_ax] = li
            starts[lon_ax] = lo
            if dep_ax >= 0 and di is not None:
                starts[dep_ax] = di
            arr, _ = _read_entry_ds_var(entry, r["fileIdx"], var_name, starts, counts, False)
            out_vals[pos] = float(np.asarray(arr).ravel()[0]) if arr.size else float("nan")

    return out_vals


def compute_point_timeseries(
    entry: dict[str, Any],
    var_name: str,
    lat_idx: int,
    lon_idx: int,
    depth_idx: int | None = None,
    year_start: int | None = None,
    year_end: int | None = None,
    stride: int = 1,
) -> dict[str, Any]:
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    stride = max(1, int(stride))
    cache_key = (var_name, int(lat_idx), int(lon_idx), int(depth_idx) if depth_idx is not None else -1, year_start, year_end, stride)
    with entry["lock"]:
        _ensure_entry_open(entry)
        ts_cache: OrderedDict[Any, dict[str, Any]] = entry.setdefault("tsCache", OrderedDict())
        if cache_key in ts_cache:
            ts_cache.move_to_end(cache_key)
            return ts_cache[cache_key]

        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = list(info["dimensions"])
        shape: list[int] = list(info["shape"])
        lat_ax, lon_ax, t_ax_s, dep_ax_opt, lat_arr, lon_arr, _ = _find_spatial_axes(entry, var_name)
        dep_ax = dep_ax_opt if dep_ax_opt is not None else -1
        multi = entry.get("multi")
        tdim = multi.get("timeDim") if (multi and multi.get("timeDim") in dims) else (dims[t_ax_s] if t_ax_s is not None else None)
        if not tdim or tdim not in dims:
            raise ValueError(f"Variable {var_name} has no time dimension")
        t_ax = dims.index(tdim)

        li = max(0, min(shape[lat_ax] - 1, int(lat_idx)))
        lo = max(0, min(shape[lon_ax] - 1, int(lon_idx)))
        di = max(0, min(shape[dep_ax] - 1, int(depth_idx or 0))) if dep_ax >= 0 else None

        records = _get_session_time_records(entry, time_dim=tdim)
        if not records:
            raise ValueError("No time records available for this variable")
        selected = [
            r for r in records
            if (year_start is None or r["year"] == 0 or r["year"] >= year_start)
            and (year_end is None or r["year"] == 0 or r["year"] <= year_end)
        ]
        selected = selected[::stride]
        if not selected:
            raise ValueError("No timesteps match the selected year range")

        sentinel_set = entry.setdefault("sentinelCache", {}).setdefault(var_name, set())
        lat_v = _finite_or_none(lat_arr[li]) if li < lat_arr.size else float(li)
        lon_v = _finite_or_none(lon_arr[lo]) if lo < lon_arr.size else float(lo)
        if dep_ax >= 0 and di is not None:
            dep_cid = _dim_coord_id(info, dep_ax)
            dep_arr = _get_cached_coord_1d(entry, dep_cid, shape[dep_ax])
            dep_v = _finite_or_none(dep_arr[di]) if di < dep_arr.size else float(di)
            dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax], {})
            dep_u = str(dep_meta.get("attributes", {}).get("units", ""))
        else:
            dep_v = None
            dep_u = ""
        var_u = str(info.get("attributes", {}).get("units", ""))
        total_rec_count = len(records)

    out_labels: list[str] = []
    out_years: list[float] = []
    out_values: list[float | None] = []
    valid_x: list[float] = []
    valid_y: list[float] = []

    if multi is None:
        # Fast single-slab read for single-file 3D/4D datasets (1 HDF5 read instead of N!)
        starts = [0] * len(dims)
        counts = [1] * len(dims)
        starts[t_ax] = 0
        counts[t_ax] = int(shape[t_ax])
        starts[lat_ax] = li
        starts[lon_ax] = lo
        if dep_ax >= 0 and di is not None:
            starts[dep_ax] = di
        arr_full, _ = _read_entry_ds_var(entry, 0, var_name, starts, counts, False)
        flat_t = np.asarray(arr_full, dtype=np.float64).ravel()
        for r in selected:
            lt = int(r["localT"])
            v = float(flat_t[lt]) if 0 <= lt < flat_t.size else float("nan")
            out_labels.append(r["label"])
            out_years.append(float(r["fracYear"]))
            if math.isfinite(v):
                out_values.append(round(v, 5))
                valid_x.append(float(r["fracYear"]))
                valid_y.append(v)
            else:
                out_values.append(None)
    else:
        fast_vals = _extract_multi_point_h5_batch(
            entry, var_name, selected, dims, t_ax, lat_ax, lon_ax, dep_ax, li, lo, di, sentinel_set
        )
        if fast_vals is not None:
            for r, v in zip(selected, fast_vals):
                out_labels.append(r["label"])
                out_years.append(float(r["fracYear"]))
                if math.isfinite(v):
                    out_values.append(round(v, 5))
                    valid_x.append(float(r["fracYear"]))
                    valid_y.append(v)
                else:
                    out_values.append(None)
        else:
            # Fallback: read strictly 1 scalar per timestep (_read_entry_ds_var handles curvilinear & zeroInode)
            for r in selected:
                starts = [0] * len(dims)
                counts = [1] * len(dims)
                starts[t_ax] = r["localT"]
                starts[lat_ax] = li
                starts[lon_ax] = lo
                if dep_ax >= 0 and di is not None:
                    starts[dep_ax] = di
                arr, _ = _read_entry_ds_var(entry, r["fileIdx"], var_name, starts, counts, False)
                v = float(np.asarray(arr).ravel()[0]) if arr.size else float("nan")
                out_labels.append(r["label"])
                out_years.append(float(r["fracYear"]))
                if math.isfinite(v):
                    out_values.append(round(v, 5))
                    valid_x.append(float(r["fracYear"]))
                    valid_y.append(v)
                else:
                    out_values.append(None)

    trend_info = _compute_ols_trend(valid_x, valid_y)
    res = {
        "variable": var_name,
        "lat": lat_v,
        "lon": lon_v,
        "latIdx": li,
        "lonIdx": lo,
        "depth": dep_v,
        "depthIdx": di,
        "depthUnit": dep_u,
        "unit": var_u,
        "labels": out_labels,
        "xValues": out_years,
        "values": out_values,
        "validCount": len(valid_x),
        "sampledCount": len(selected),
        "totalCount": total_rec_count,
        "trend": trend_info,
        "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
    }
    with entry["lock"]:
        if not entry.get("closed"):
            ts_cache = entry.setdefault("tsCache", OrderedDict())
            ts_cache[cache_key] = res
            while len(ts_cache) > 64:
                ts_cache.popitem(last=False)
    return res


# Exact Fay & McKinley (2014) ocean basin definitions matching src/lib/oceanBasins.ts (oceanBasins1deg.json)
_BASIN_NAMES_EN: dict[int, str] = {
    0: "Global Ocean",
    1: "Arctic Ocean",
    2: "North Pacific",
    3: "North Atlantic",
    4: "Indian Ocean",
    5: "Southern Ocean",
    6: "South Pacific",
    7: "South Atlantic",
}
_BASIN_MASK_LOCK = threading.Lock()
_BASIN_MASK_CACHE: dict[str, Any] | None = None


def _get_ocean_basin_mask_1deg() -> dict[str, Any]:
    global _BASIN_MASK_CACHE
    if _BASIN_MASK_CACHE is not None:
        return _BASIN_MASK_CACHE
    with _BASIN_MASK_LOCK:
        if _BASIN_MASK_CACHE is not None:
            return _BASIN_MASK_CACHE
        here = Path(__file__).resolve().parent
        meipass = Path(getattr(sys, "_MEIPASS", "")) if getattr(sys, "_MEIPASS", None) else None
        candidates = [
            here.parent.parent / "src" / "data" / "geo" / "oceanBasins1deg.json",
            here / "oceanBasins1deg.json",
        ]
        if meipass is not None:
            candidates.insert(0, meipass / "oceanBasins1deg.json")
            candidates.insert(1, meipass / "data" / "geo" / "oceanBasins1deg.json")
        raw_obj: dict[str, Any] | None = None
        for cand in candidates:
            try:
                if cand.is_file():
                    raw_obj = json.loads(cand.read_text(encoding="utf-8"))
                    break
            except Exception:
                continue
        if raw_obj is None:
            raise FileNotFoundError("oceanBasins1deg.json mask file not found")
        ny = int(raw_obj["ny"])
        nx = int(raw_obj["nx"])
        rle = raw_obj["rle"]
        flat = np.zeros(ny * nx, dtype=np.uint8)
        pos = 0
        for i in range(0, len(rle), 2):
            val = int(rle[i])
            cnt = int(rle[i + 1])
            flat[pos : pos + cnt] = val
            pos += cnt
        _BASIN_MASK_CACHE = {
            "mask": flat.reshape(ny, nx),
            "ny": ny,
            "nx": nx,
            "latMin": float(raw_obj["latMin"]),
            "latMax": float(raw_obj["latMax"]),
            "lonMin": float(raw_obj["lonMin"]),
            "lonMax": float(raw_obj["lonMax"]),
        }
        return _BASIN_MASK_CACHE


def _build_grid_basin_mask(basin_id: int, lats: np.ndarray, lons: np.ndarray) -> np.ndarray:
    """Project 1° Fay & McKinley ocean basin mask onto dataset (ny, nx) grid (handles 0..360, -180..180, flipY)."""
    ny = int(lats.size)
    nx = int(lons.size)
    if basin_id == 0:
        return np.ones((ny, nx), dtype=bool)
    bdata = _get_ocean_basin_mask_1deg()
    src: np.ndarray = bdata["mask"]
    s_ny, s_nx = int(bdata["ny"]), int(bdata["nx"])
    lat_min, lat_max = float(bdata["latMin"]), float(bdata["latMax"])
    lon_min, lon_max = float(bdata["lonMin"]), float(bdata["lonMax"])
    lons_f = np.asarray(lons, dtype=np.float64)
    lo_w = ((lons_f + 180.0) % 360.0) - 180.0
    lo_w = np.where((lo_w == -180.0) & (lons_f > 0.0), 180.0, lo_w)
    fx = np.clip(np.rint(((lo_w - lon_min) / (lon_max - lon_min)) * (s_nx - 1)).astype(np.int32), 0, s_nx - 1)
    lats_f = np.asarray(lats, dtype=np.float64)
    fy = np.clip(np.rint(((lats_f - lat_min) / (lat_max - lat_min)) * (s_ny - 1)).astype(np.int32), 0, s_ny - 1)
    return src[np.ix_(fy, fx)] == int(basin_id)


def _extract_multi_region_h5_batch(
    entry: dict[str, Any],
    var_name: str,
    selected: list[dict[str, Any]],
    dims: list[str],
    t_ax: int,
    lat_ax: int,
    lon_ax: int,
    dep_ax: int,
    di: int | None,
    weights_2d: np.ndarray,
    sentinel_set: set[Any] | None,
) -> list[float] | None:
    """Ultra-fast parallel batched HDF5 chunk reduction for multi-file region_timeseries (cos(lat) weighted)."""
    if not H5PY_AVAILABLE or entry.get("zeroInode") or entry.get("memBuf") is not None:
        return None
    curv = entry.get("curvilinear")
    if curv and var_name in curv.get("varMap", {}):
        return None
    ov_spec = (entry.get("overview") or {}).get(var_name)
    if ov_spec is not None:
        return None  # overview strides fall back cleanly to _read_entry_ds_var (which itself uses h5py!)

    # Align weights_2d to raw HDF5 longitude order if lonWrap is active (zero np.take per file!)
    w_raw = weights_2d
    lon_wrap = entry.get("lonWrap")
    if lon_wrap is not None:
        lw_dim, lw_perm = lon_wrap
        if 0 <= lon_ax < len(dims) and dims[lon_ax] == lw_dim and w_raw.shape[1] == len(lw_perm):
            w_inv = np.zeros_like(w_raw)
            w_inv[:, lw_perm] = w_raw
            w_raw = w_inv

    nz_rows = np.flatnonzero(np.any(w_raw > 0.0, axis=1))
    nz_cols = np.flatnonzero(np.any(w_raw > 0.0, axis=0))
    if nz_rows.size == 0 or nz_cols.size == 0:
        return [float("nan")] * len(selected)
    y0, y1 = int(nz_rows[0]), int(nz_rows[-1]) + 1
    x0, x1 = int(nz_cols[0]), int(nz_cols[-1]) + 1
    w_sub = np.ascontiguousarray(w_raw[y0:y1, x0:x1], dtype=np.float64)
    w_pos = w_sub > 0.0
    transposed_spatial = lat_ax > lon_ax

    ndim = len(dims)
    out_vals: list[float] = [float("nan")] * len(selected)
    batch_size = 16

    def _reduce_one_file(job: tuple[int, list[tuple[tuple[int, ...], int, bytes | None]], list[tuple[int, tuple[int, ...]]], np.dtype, tuple[int, ...], list[int], list[int], dict[str, Any], Any]) -> tuple[int, float]:
        pos, chunk_jobs, filters, raw_dtype, chunks, req_s, req_e, attrs_snap, fill_v = job
        spec = _prepare_mask_scale_spec(attrs_snap, raw_dtype, np.float32, sentinel_set)
        out_shape = tuple(req_e[ax] - req_s[ax] for ax in range(ndim))
        slab = np.empty(out_shape, dtype=np.float32)
        unalloc_val: float | None = None
        for org, fm, raw_bytes in chunk_jobs:
            src_sl: list[slice] = []
            dst_sl: list[slice] = []
            for ax in range(ndim):
                s_a = req_s[ax]
                e_a = req_e[ax]
                org_a = org[ax]
                ch_a = chunks[ax]
                g0 = max(s_a, org_a)
                g1 = min(e_a, org_a + ch_a)
                src_sl.append(slice(g0 - org_a, g1 - org_a))
                dst_sl.append(slice(g0 - s_a, g1 - s_a))
            if raw_bytes is None:
                if unalloc_val is None:
                    u_arr = _apply_mask_scale_spec(spec, np.asarray([fill_v], dtype=raw_dtype), np.float32)
                    unalloc_val = float(u_arr[0])
                slab[tuple(dst_sl)] = unalloc_val
            else:
                chunk_arr = _decode_h5_chunk_bytes(raw_bytes, fm, filters, raw_dtype, chunks)
                sub_raw = chunk_arr[tuple(src_sl)]
                _apply_mask_scale_spec(spec, sub_raw, np.float32, out_slice=slab[tuple(dst_sl)])
        if not spec["canSkipSentinels"]:
            slab = _apply_undocumented_sentinels(slab, attrs_snap, sentinel_set)
        arr2d = np.squeeze(slab)
        if arr2d.ndim == 1:
            arr2d = arr2d.reshape((x1 - x0, y1 - y0) if transposed_spatial else (y1 - y0, x1 - x0))
        if transposed_spatial:
            arr2d = arr2d.T
        fin = np.isfinite(arr2d) & w_pos
        if not np.any(fin):
            return pos, float("nan")
        wf = w_sub[fin]
        ws = float(wf.sum())
        if ws <= 0.0:
            return pos, float("nan")
        return pos, float(np.dot(arr2d[fin].astype(np.float64, copy=False), wf) / ws)

    for b0 in range(0, len(selected), batch_size):
        if entry.get("closed"):
            raise KeyError("Session closed")
        batch_recs = selected[b0 : b0 + batch_size]
        jobs = []
        fallback_positions: list[int] = []

        with NC_GLOBAL_LOCK:
            _ensure_entry_open(entry)
            for rel_i, r in enumerate(batch_recs):
                pos = b0 + rel_i
                h5f = _open_h5_for_entry_locked(entry, r["fileIdx"])
                if h5f is None:
                    fallback_positions.append(pos)
                    continue
                try:
                    dset = h5f[var_name]
                    if not isinstance(dset, h5py.Dataset) or dset.ndim != ndim or dset.chunks is None:
                        fallback_positions.append(pos)
                        continue
                    raw_dtype = np.dtype(dset.dtype)
                    if not _is_h5_fast_dtype(raw_dtype):
                        fallback_positions.append(pos)
                        continue
                    filters = _get_h5_dataset_filters(dset)
                    if filters is None:
                        fallback_positions.append(pos)
                        continue
                    chunks = tuple(int(c) for c in dset.chunks)
                    req_s = [0] * ndim
                    req_e = [1] * ndim
                    req_s[t_ax] = int(r["localT"])
                    req_e[t_ax] = int(r["localT"]) + 1
                    req_s[lat_ax] = y0
                    req_e[lat_ax] = y1
                    req_s[lon_ax] = x0
                    req_e[lon_ax] = x1
                    if dep_ax >= 0 and di is not None:
                        req_s[dep_ax] = di
                        req_e[dep_ax] = di + 1
                    attrs_snap = _snapshot_h5_scale_attrs(dset, var_name)
                    ax_ranges = [
                        range((req_s[ax] // chunks[ax]) * chunks[ax], ((req_e[ax] - 1) // chunks[ax] + 1) * chunks[ax], chunks[ax])
                        for ax in range(ndim)
                    ]
                    chunk_jobs: list[tuple[tuple[int, ...], int, bytes | None]] = []
                    for org in itertools.product(*ax_ranges):
                        try:
                            fm, raw_bytes = dset.id.read_direct_chunk(org)
                        except (OSError, RuntimeError):
                            fm, raw_bytes = 0, None
                        chunk_jobs.append((org, int(fm), raw_bytes))
                    jobs.append((pos, chunk_jobs, filters, raw_dtype, chunks, req_s, req_e, attrs_snap, dset.fillvalue))
                except Exception:
                    fallback_positions.append(pos)

        if jobs:
            if len(jobs) == 1:
                pos_r, val_r = _reduce_one_file(jobs[0])
                out_vals[pos_r] = val_r
            else:
                for pos_r, val_r in _get_h5_executor().map(_reduce_one_file, jobs):
                    out_vals[pos_r] = val_r

        for pos in fallback_positions:
            r = selected[pos]
            starts = [0] * ndim
            counts = [1] * ndim
            starts[t_ax] = int(r["localT"])
            starts[lat_ax] = 0
            counts[lat_ax] = weights_2d.shape[0]
            starts[lon_ax] = 0
            counts[lon_ax] = weights_2d.shape[1]
            if dep_ax >= 0 and di is not None:
                starts[dep_ax] = di
            arr, _ = _read_entry_ds_var(entry, r["fileIdx"], var_name, starts, counts, False)
            a2 = np.squeeze(arr)
            if a2.ndim == 1:
                a2 = a2.reshape((weights_2d.shape[1], weights_2d.shape[0]) if transposed_spatial else weights_2d.shape)
            if transposed_spatial:
                a2 = a2.T
            fin = np.isfinite(a2) & (weights_2d > 0.0)
            if np.any(fin):
                wf = weights_2d[fin]
                ws = float(wf.sum())
                out_vals[pos] = float(np.dot(a2[fin].astype(np.float64, copy=False), wf) / ws) if ws > 0.0 else float("nan")

    return out_vals


def compute_region_timeseries(
    entry: dict[str, Any],
    var_name: str,
    mode: str = "global",
    basin_id: int | None = None,
    bbox: list[float] | tuple[float, float, float, float] | None = None,
    depth_idx: int | None = None,
    year_start: int | None = None,
    year_end: int | None = None,
    stride: int = 1,
) -> dict[str, Any]:
    """
    Compute cosine-latitude (cos(lat)) area-weighted regional / ocean-basin / global mean
    time series + OLS linear trend across single-file or multi-file datasets.
    Uses parallel batched HDF5 direct-chunk reads so 774-file 4D datasets finish in seconds.
    """
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    mode_norm = str(mode or "global").strip().lower()
    if mode_norm not in ("global", "basin", "bbox"):
        raise ValueError(f"Unsupported mode: {mode}. Expected 'global', 'basin', or 'bbox'.")
    stride = max(1, int(stride))

    norm_basin = int(basin_id) if (mode_norm == "basin" and basin_id is not None) else None
    norm_bbox: tuple[float, float, float, float] | None = None
    if mode_norm == "bbox":
        if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
            raise ValueError("bbox mode requires [latMin, latMax, lonMin, lonMax]")
        lat_a, lat_b = float(bbox[0]), float(bbox[1])
        if lat_a > lat_b:
            lat_a, lat_b = lat_b, lat_a
        norm_bbox = (lat_a, lat_b, float(bbox[2]), float(bbox[3]))
    elif mode_norm == "basin":
        if norm_basin is None:
            norm_basin = 0
        if norm_basin not in _BASIN_NAMES_EN:
            raise ValueError(f"Unsupported basinId: {norm_basin}. Valid IDs are 0..7.")

    cache_key = (
        var_name,
        mode_norm,
        norm_basin,
        norm_bbox,
        int(depth_idx) if depth_idx is not None else -1,
        year_start,
        year_end,
        stride,
    )

    with entry["lock"]:
        _ensure_entry_open(entry)
        rts_cache: OrderedDict[Any, dict[str, Any]] = entry.setdefault("regionTsCache", OrderedDict())
        if cache_key in rts_cache:
            rts_cache.move_to_end(cache_key)
            return rts_cache[cache_key]

        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = list(info["dimensions"])
        shape: list[int] = list(info["shape"])
        lat_ax, lon_ax, t_ax_s, dep_ax_opt, lat_arr, lon_arr, _ = _find_spatial_axes(entry, var_name)
        dep_ax = dep_ax_opt if dep_ax_opt is not None else -1
        multi = entry.get("multi")
        tdim = multi.get("timeDim") if (multi and multi.get("timeDim") in dims) else (dims[t_ax_s] if t_ax_s is not None else None)
        if not tdim or tdim not in dims:
            raise ValueError(f"Variable {var_name} has no time dimension")
        t_ax = dims.index(tdim)
        di = max(0, min(shape[dep_ax] - 1, int(depth_idx or 0))) if dep_ax >= 0 else None

        records = _get_session_time_records(entry, time_dim=tdim)
        if not records:
            raise ValueError("No time records available for this variable")
        selected = [
            r for r in records
            if (year_start is None or r["year"] == 0 or r["year"] >= year_start)
            and (year_end is None or r["year"] == 0 or r["year"] <= year_end)
        ]
        selected = selected[::stride]
        if not selected:
            raise ValueError("No timesteps match the selected year range")

        ny, nx = int(shape[lat_ax]), int(shape[lon_ax])
        lats = np.asarray(lat_arr[:ny], dtype=np.float64)
        lons = np.asarray(lon_arr[:nx], dtype=np.float64)
        if mode_norm == "global":
            region_mask = np.ones((ny, nx), dtype=bool)
            region_label = "Global Ocean"
        elif mode_norm == "basin":
            bid = int(norm_basin or 0)
            region_mask = _build_grid_basin_mask(bid, lats, lons)
            region_label = _BASIN_NAMES_EN.get(bid, f"Basin #{bid}")
        else:
            assert norm_bbox is not None
            lat_min, lat_max, lon_min, lon_max = norm_bbox
            lat_mask = (lats >= lat_min) & (lats <= lat_max)
            lon_mask = _normalize_lon_mask(lons, lon_min, lon_max)
            region_mask = lat_mask[:, None] & lon_mask[None, :]
            region_label = f"Box [{lat_min:g}°, {lat_max:g}°] × [{lon_min:g}°, {lon_max:g}°]"

        cell_count = int(region_mask.sum())
        if cell_count == 0:
            raise ValueError("Selected region contains no grid points")

        w_lat = np.maximum(0.0, np.cos(np.deg2rad(lats)))
        weights_2d = np.where(region_mask, w_lat[:, None], 0.0).astype(np.float64)
        sentinel_set = entry.setdefault("sentinelCache", {}).setdefault(var_name, set())

        if dep_ax >= 0 and di is not None:
            dep_cid = _dim_coord_id(info, dep_ax)
            dep_arr = _get_cached_coord_1d(entry, dep_cid, shape[dep_ax])
            dep_v = _finite_or_none(dep_arr[di]) if di < dep_arr.size else float(di)
            dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax], {})
            dep_u = str(dep_meta.get("attributes", {}).get("units", ""))
        else:
            dep_v = None
            dep_u = ""
        var_u = str(info.get("attributes", {}).get("units", ""))

    out_labels: list[str] = []
    out_years: list[float] = []
    out_values: list[float | None] = []
    valid_x: list[float] = []
    valid_y: list[float] = []
    transposed_spatial = lat_ax > lon_ax

    if multi is not None:
        fast_vals = _extract_multi_region_h5_batch(
            entry, var_name, selected, dims, t_ax, lat_ax, lon_ax, dep_ax, di, weights_2d, sentinel_set
        )
        if fast_vals is not None:
            for r, v in zip(selected, fast_vals):
                out_labels.append(r["label"])
                out_years.append(float(r["fracYear"]))
                if math.isfinite(v):
                    out_values.append(round(v, 5))
                    valid_x.append(float(r["fracYear"]))
                    valid_y.append(v)
                else:
                    out_values.append(None)
        else:
            w_pos = weights_2d > 0.0
            for r in selected:
                if entry.get("closed"):
                    raise KeyError("Session closed")
                starts = [0] * len(dims)
                counts = [1] * len(dims)
                starts[t_ax] = int(r["localT"])
                starts[lat_ax] = 0
                counts[lat_ax] = ny
                starts[lon_ax] = 0
                counts[lon_ax] = nx
                if dep_ax >= 0 and di is not None:
                    starts[dep_ax] = di
                arr, _ = _read_entry_ds_var(entry, r["fileIdx"], var_name, starts, counts, False)
                a2 = np.squeeze(arr)
                if a2.ndim == 1:
                    a2 = a2.reshape((nx, ny) if transposed_spatial else (ny, nx))
                if transposed_spatial:
                    a2 = a2.T
                fin = np.isfinite(a2) & w_pos
                out_labels.append(r["label"])
                out_years.append(float(r["fracYear"]))
                if np.any(fin):
                    wf = weights_2d[fin]
                    ws = float(wf.sum())
                    mv = float(np.dot(a2[fin].astype(np.float64, copy=False), wf) / ws) if ws > 0.0 else float("nan")
                    if math.isfinite(mv):
                        out_values.append(round(mv, 5))
                        valid_x.append(float(r["fracYear"]))
                        valid_y.append(mv)
                    else:
                        out_values.append(None)
                else:
                    out_values.append(None)
    else:
        # Single-file 3D/4D dataset: stream in bounded time batches (<=64 MB per batch)
        nz_rows = np.flatnonzero(np.any(weights_2d > 0.0, axis=1))
        nz_cols = np.flatnonzero(np.any(weights_2d > 0.0, axis=0))
        y0, y1 = int(nz_rows[0]), int(nz_rows[-1]) + 1
        x0, x1 = int(nz_cols[0]), int(nz_cols[-1]) + 1
        w_sub = np.ascontiguousarray(weights_2d[y0:y1, x0:x1], dtype=np.float64)
        w_pos = w_sub > 0.0
        slice_bytes = max(4, (y1 - y0) * (x1 - x0) * 4)
        batch_t = max(1, min(int(shape[t_ax]), (64 * 1024 * 1024) // slice_bytes))

        # Group selected timesteps by contiguous chunks of batch_t for minimal HDF5 reads
        sel_by_local: dict[int, list[tuple[int, dict[str, Any]]]] = {}
        for out_i, r in enumerate(selected):
            sel_by_local.setdefault(int(r["localT"]), []).append((out_i, r))
        vals_buf: list[float] = [float("nan")] * len(selected)

        min_lt = min(sel_by_local.keys())
        max_lt = max(sel_by_local.keys())
        for t0 in range(min_lt, max_lt + 1, batch_t):
            if entry.get("closed"):
                raise KeyError("Session closed")
            t1 = min(max_lt + 1, t0 + batch_t)
            needed = [lt for lt in range(t0, t1) if lt in sel_by_local]
            if not needed:
                continue
            starts = [0] * len(dims)
            counts = [1] * len(dims)
            starts[t_ax] = t0
            counts[t_ax] = t1 - t0
            starts[lat_ax] = y0
            counts[lat_ax] = y1 - y0
            starts[lon_ax] = x0
            counts[lon_ax] = x1 - x0
            if dep_ax >= 0 and di is not None:
                starts[dep_ax] = di
            slab, _ = _read_entry_ds_var(entry, 0, var_name, starts, counts, False)
            # Reorder axes to (t, lat, lon)
            kept = [t_ax, lat_ax, lon_ax]
            idx_t = tuple(slice(None) if ax in kept else 0 for ax in range(slab.ndim))
            sub3 = slab[idx_t]
            sorted_kept = sorted(kept)
            perm = [sorted_kept.index(ax) for ax in kept]
            if perm != [0, 1, 2]:
                sub3 = np.transpose(sub3, perm)
            for lt in needed:
                a2 = sub3[lt - t0]
                fin = np.isfinite(a2) & w_pos
                mv = float("nan")
                if np.any(fin):
                    wf = w_sub[fin]
                    ws = float(wf.sum())
                    if ws > 0.0:
                        mv = float(np.dot(a2[fin].astype(np.float64, copy=False), wf) / ws)
                for out_i, _r in sel_by_local[lt]:
                    vals_buf[out_i] = mv

        for r, mv in zip(selected, vals_buf):
            out_labels.append(r["label"])
            out_years.append(float(r["fracYear"]))
            if math.isfinite(mv):
                out_values.append(round(mv, 5))
                valid_x.append(float(r["fracYear"]))
                valid_y.append(mv)
            else:
                out_values.append(None)

    trend_info = _compute_ols_trend(valid_x, valid_y)
    res = {
        "mode": mode_norm,
        "label": region_label,
        "depth": dep_v,
        "depthUnit": dep_u,
        "unit": var_u,
        "labels": out_labels,
        "xValues": out_years,
        "values": out_values,
        "validCount": len(valid_x),
        "cellCount": cell_count,
        "trend": trend_info,
        "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
    }
    with entry["lock"]:
        if not entry.get("closed"):
            rts_cache = entry.setdefault("regionTsCache", OrderedDict())
            rts_cache[cache_key] = res
            while len(rts_cache) > 32:
                rts_cache.popitem(last=False)
    return res


def compute_point_profile(
    entry: dict[str, Any],
    var_name: str,
    lat_idx: int,
    lon_idx: int,
    time_idx: int = 0,
) -> dict[str, Any]:
    """
    Extract a single grid-cell vertical depth profile (depth[0..D-1], value[0..D-1])
    at a chosen timestep. Opens strictly 1 file on multi-file merged datasets and caches
    results (LRU 64) for instant depth/time inspection.
    """
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    cache_key = (var_name, int(lat_idx), int(lon_idx), int(time_idx))
    with entry["lock"]:
        _ensure_entry_open(entry)
        prof_cache: OrderedDict[Any, dict[str, Any]] = entry.setdefault("profileCache", OrderedDict())
        if cache_key in prof_cache:
            prof_cache.move_to_end(cache_key)
            return prof_cache[cache_key]

        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = info["dimensions"]
        shape: list[int] = info["shape"]

        lat_ax, lon_ax, t_ax_opt, dep_ax_opt, lat_arr, lon_arr, _ = _find_spatial_axes(entry, var_name)
        dep_ax = dep_ax_opt if dep_ax_opt is not None else -1
        t_ax = t_ax_opt if t_ax_opt is not None else -1

        if dep_ax < 0:
            raise ValueError(f"Variable {var_name} has no depth dimension: {dims}")

        li = max(0, min(shape[lat_ax] - 1, int(lat_idx)))
        lo = max(0, min(shape[lon_ax] - 1, int(lon_idx)))
        n_dep = int(shape[dep_ax])

        multi = entry.get("multi")
        tdim = multi.get("timeDim") if multi else None
        t_label = f"#{int(time_idx) + 1}"
        clamped_t = 0

        if multi and tdim and tdim in dims:
            records = _get_session_time_records(entry)
            if not records:
                raise ValueError("No time records available for multi-file dataset")
            clamped_t = max(0, min(len(records) - 1, int(time_idx)))
            rec = records[clamped_t]
            t_label = rec["label"]
            starts = [0] * len(dims)
            counts = [1] * len(dims)
            starts[lat_ax] = li
            starts[lon_ax] = lo
            starts[dep_ax] = 0
            counts[dep_ax] = n_dep
            t_ax_multi = dims.index(tdim)
            starts[t_ax_multi] = rec["localT"]
            arr, _ = _read_entry_ds_var(entry, rec["fileIdx"], var_name, starts, counts, False)
        else:
            starts = [0] * len(dims)
            counts = [1] * len(dims)
            starts[lat_ax] = li
            starts[lon_ax] = lo
            starts[dep_ax] = 0
            counts[dep_ax] = n_dep
            if t_ax >= 0:
                clamped_t = max(0, min(shape[t_ax] - 1, int(time_idx)))
                starts[t_ax] = clamped_t
                t_cid = _dim_coord_id(info, t_ax)
                t_arr = _get_cached_coord_1d(entry, t_cid, shape[t_ax])
                t_meta = entry["metaByName"].get(t_cid) or entry["metaByName"].get(dims[t_ax], {})
                t_units = str(t_meta.get("attributes", {}).get("units", ""))
                t_cal = t_meta.get("attributes", {}).get("calendar")
                if clamped_t < t_arr.size:
                    parsed = _decode_single_year_month(float(t_arr[clamped_t]), t_units, str(t_cal) if t_cal else None)
                    t_label = f"{parsed[0]:04d}-{parsed[1]:02d}" if parsed else f"{float(t_arr[clamped_t]):g}"
            arr, _ = _read_entry_ds_var(entry, 0, var_name, starts, counts, False)

        vals_np = np.asarray(arr, dtype=np.float64).ravel()
        dep_cid = _dim_coord_id(info, dep_ax)
        dep_arr = _get_cached_coord_1d(entry, dep_cid, n_dep)

        depths_out: list[float | None] = []
        values_out: list[float | None] = []
        valid_vals: list[float] = []
        for k in range(n_dep):
            dv = float(dep_arr[k]) if k < dep_arr.size else float(k)
            depths_out.append(_finite_or_none(dv, 3))
            vv = float(vals_np[k]) if k < vals_np.size else float("nan")
            if math.isfinite(vv):
                rv = round(vv, 5)
                values_out.append(rv)
                valid_vals.append(vv)
            else:
                values_out.append(None)

        dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax], {})
        dep_u = str(dep_meta.get("attributes", {}).get("units", ""))
        var_u = str(info.get("attributes", {}).get("units", ""))

        surface_val = valid_vals[0] if valid_vals else None
        bottom_val = valid_vals[-1] if valid_vals else None
        res = {
            "variable": var_name,
            "lat": _finite_or_none(lat_arr[li]) if li < lat_arr.size else float(li),
            "lon": _finite_or_none(lon_arr[lo]) if lo < lon_arr.size else float(lo),
            "latIdx": li,
            "lonIdx": lo,
            "timeIdx": clamped_t,
            "timeLabel": t_label,
            "depthUnit": dep_u,
            "unit": var_u,
            "depths": depths_out,
            "values": values_out,
            "validCount": len(valid_vals),
            "totalCount": n_dep,
            "min": round(min(valid_vals), 5) if valid_vals else None,
            "max": round(max(valid_vals), 5) if valid_vals else None,
            "mean": round(sum(valid_vals) / len(valid_vals), 5) if valid_vals else None,
            "surfaceVal": round(surface_val, 5) if surface_val is not None else None,
            "bottomVal": round(bottom_val, 5) if bottom_val is not None else None,
            "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
        }
        prof_cache[cache_key] = res
        while len(prof_cache) > 64:
            prof_cache.popitem(last=False)
        return res


_TEMPORAL_JOBS_LOCK = threading.Lock()
_TEMPORAL_JOBS: "OrderedDict[str, dict[str, Any]]" = OrderedDict()
_TEMPORAL_JOB_MAX = 16


def _prune_temporal_jobs_locked() -> None:
    now = _time.perf_counter()
    dead = [
        jid for jid, j in _TEMPORAL_JOBS.items()
        if j.get("status") != "running" and (now - j.get("updatedAt", now)) > 300.0
    ]
    for jid in dead:
        _TEMPORAL_JOBS.pop(jid, None)
    if len(_TEMPORAL_JOBS) > _TEMPORAL_JOB_MAX:
        excess = len(_TEMPORAL_JOBS) - _TEMPORAL_JOB_MAX
        to_remove: list[str] = []
        for jid, j in _TEMPORAL_JOBS.items():
            if excess <= 0:
                break
            if j.get("status") != "running":
                to_remove.append(jid)
                excess -= 1
        for jid in to_remove:
            _TEMPORAL_JOBS.pop(jid, None)


def _bounded_cache_get(entry: dict[str, Any], cache_name: str, key: Any) -> Any:
    cache: OrderedDict[Any, tuple[Any, int]] | None = entry.get(cache_name)
    if not cache or key not in cache:
        return None
    cache.move_to_end(key)
    return cache[key][0]


def _bounded_cache_put(
    entry: dict[str, Any],
    cache_name: str,
    bytes_key: str,
    key: Any,
    val: Any,
    nbytes: int,
    max_items: int,
    max_bytes: int,
    max_entry_bytes: int,
) -> None:
    if nbytes <= 0 or nbytes > max_entry_bytes:
        return
    cache: OrderedDict[Any, tuple[Any, int]] | None = entry.get(cache_name)
    if cache is None:
        cache = OrderedDict()
        entry[cache_name] = cache
        entry[bytes_key] = 0
    if key in cache:
        _, old_bytes = cache.pop(key)
        entry[bytes_key] = max(0, int(entry.get(bytes_key, 0)) - old_bytes)
    cache[key] = (val, nbytes)
    cache.move_to_end(key)
    total = int(entry.get(bytes_key, 0)) + nbytes
    while cache and (len(cache) > max_items or total > max_bytes):
        _, (_, evicted_bytes) = cache.popitem(last=False)
        total = max(0, total - evicted_bytes)
    entry[bytes_key] = total


class _TemporalCancelledError(RuntimeError):
    pass


def _infer_time_cadence(records: list[dict[str, Any]]) -> str:
    """Classify a time series cadence ('annual' | 'monthly' | 'daily' | 'irregular') from fracYear deltas."""
    if len(records) < 2:
        return "irregular"
    fracs = [float(r.get("fracYear", 0.0)) for r in records if r.get("fracYear") is not None]
    diffs = [fracs[i + 1] - fracs[i] for i in range(len(fracs) - 1) if fracs[i + 1] > fracs[i]]
    if not diffs:
        return "irregular"
    med = float(np.median(diffs))
    if med >= 0.85:
        return "annual"
    if med >= 0.06:
        return "monthly"
    if med >= 0.001:
        return "daily"
    return "irregular"


TEMPORAL_ACC_MAX_BYTES = 96 * 1024 * 1024  # Adaptive 3D depth-slab RAM cap for streaming stats


def _fmt_depth_span(d_start: float | None, d_end: float | None, unit: str = "") -> str:
    if d_start is None or d_end is None:
        return ""
    def _f(v: float) -> str:
        return f"{v:.0f}" if abs(v) >= 100 else (f"{v:.1f}" if abs(v - round(v)) >= 0.05 else f"{v:.0f}")
    u = unit.strip()
    low = u.lower()
    short_u = "" if (not u or "since" in low) else ("m" if low in ("m", "meter", "meters", "metre", "metres") else ("cm" if low in ("cm", "centimeter", "centimeters", "centimetre", "centimetres") else u))
    suffix = short_u if short_u else "m"
    return f"{_f(d_start)}–{_f(d_end)}{suffix}"


def compute_temporal_field(
    entry: dict[str, Any],
    var_name: str,
    mode: str,
    depth_idx: int | None = None,
    target_month: int | None = None,
    target_time_idx: int | None = None,
    year_start: int | None = None,
    year_end: int | None = None,
    stride: int = 1,
    progress_cb: Any = None,
    cancel_check: Any = None,
    depth_start: int | None = None,
    depth_end: int | None = None,
) -> tuple[np.ndarray, np.ndarray | None, dict[str, Any]]:
    """
    RAM-bounded streaming temporal statistics across arbitrary multi-file NetCDF datasets
    (e.g. 774 GLOBAL_DO files / 49 GB or 1,512 EN4 files / 45 GB) for either a single depth
    layer (2D output [ny, nx]) or a user-selected depth layer range [depth_start..depth_end]
    computed per voxel via adaptive contiguous depth-slab batching (3D output [nz, ny, nx]).
    Uses centered x & y OLS accumulators (full float64 precision), byte-bounded per-session LRU
    caches, progress callbacks, and cancellation.
    """
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    stride = max(1, int(stride))
    mode = mode.lower().strip()
    season_months = {
        "djf": {12, 1, 2},
        "mam": {3, 4, 5},
        "jja": {6, 7, 8},
        "son": {9, 10, 11},
    }

    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = info["dimensions"]
        shape: list[int] = info["shape"]
        multi = entry.get("multi")
        tdim = multi.get("timeDim") if multi else None
        if not tdim or tdim not in dims:
            raise ValueError(f"Variable {var_name} has no merged time dimension")

        lat_ax, lon_ax, _t_ax_s, dep_ax_opt, _lats, _lons, _ = _find_spatial_axes(entry, var_name)
        dep_ax = dep_ax_opt if dep_ax_opt is not None else -1
        t_ax = dims.index(tdim)

        ny = shape[lat_ax] if lat_ax >= 0 else 1
        nx = shape[lon_ax] if lon_ax >= 0 else 1
        if dep_ax >= 0:
            max_d = max(0, shape[dep_ax] - 1)
            raw_d0 = depth_start if depth_start is not None else (depth_idx if depth_idx is not None else 0)
            raw_d1 = depth_end if depth_end is not None else (depth_idx if depth_idx is not None else raw_d0)
            d0 = max(0, min(max_d, int(raw_d0)))
            d1 = max(0, min(max_d, int(raw_d1)))
            if d0 > d1:
                d0, d1 = d1, d0
            nz_sub = d1 - d0 + 1
        else:
            d0 = None
            d1 = None
            nz_sub = 1
        is_3d_out = nz_sub >= 2

        records = _get_session_time_records(entry)
        if not records:
            raise ValueError("No time records available for temporal computation")

        # Infer cadence from consecutive fracYear intervals
        cadence = _infer_time_cadence(records)
        if cadence == "annual" and (mode in season_months or mode == "climatology"):
            raise ValueError("Annual dataset does not support seasonal or monthly climatology; use Annual Mean, Anomaly, Detrended, or Trend.")

        base_records = [
            r for r in records
            if (year_start is None or r["year"] == 0 or r["year"] >= year_start)
            and (year_end is None or r["year"] == 0 or r["year"] <= year_end)
        ]

        # Determine target record for anomaly / detrended modes
        target_rec = None
        anomaly_period_fallback = False
        if mode in ("anomaly", "detrended"):
            tidx = max(0, min(len(records) - 1, int(target_time_idx or 0)))
            target_rec = records[tidx]
            if mode == "anomaly":
                target_month = target_rec["month"]

        if mode in season_months:
            wanted = season_months[mode]
            selected = [r for r in base_records if r["month"] in wanted][::stride]
        elif mode == "climatology":
            if target_month is not None and 1 <= int(target_month) <= 12:
                tm = int(target_month)
                selected = [r for r in base_records if r["month"] == tm][::stride]
            else:
                selected = base_records[::stride]
        elif mode == "anomaly":
            if cadence != "annual" and target_month is not None and 1 <= int(target_month) <= 12:
                tm = int(target_month)
                month_recs = [r for r in base_records if r["month"] == tm][::stride]
                if len(month_recs) >= 2:
                    selected = month_recs
                elif len(base_records) >= 2:
                    # Single-year multi-month selection (e.g. 10 months in 1900): subtracting 1-sample month
                    # climatology yields identically 0.0 everywhere; fall back cleanly to period-mean anomaly!
                    selected = base_records[::stride]
                    anomaly_period_fallback = True
                else:
                    selected = month_recs
            else:
                selected = base_records[::stride]
                if cadence == "annual":
                    anomaly_period_fallback = True
        else:
            selected = base_records[::stride]

        if not selected:
            raise ValueError("No timesteps match the selected mode / year range")

        norm_month = None if anomaly_period_fallback else (int(target_month) if (target_month is not None and 1 <= int(target_month) <= 12) else None)
        norm_tidx = int(target_time_idx or 0) if mode in ("anomaly", "detrended") else None
        depth_key = (d0, d1)
        result_key = (var_name, mode, depth_key, norm_month, norm_tidx, year_start, year_end, stride, anomaly_period_fallback)
        cached_res = _bounded_cache_get(entry, "temporalCache", result_key)
        if cached_res is not None:
            c_arr, c_sig, c_meta = cached_res
            hit_meta = dict(c_meta)
            hit_meta["cached"] = True
            hit_meta["elapsedMs"] = round((_time.perf_counter() - t0_wall) * 1000.0, 1)
            if progress_cb:
                progress_cb(len(selected), len(selected), "cache hit", True)
            return c_arr, c_sig, hit_meta

        def read_slab(rec: dict[str, Any], b_start: int | None, b_cnt: int) -> np.ndarray:
            starts = [0] * len(dims)
            counts = list(shape)
            starts[t_ax] = rec["localT"]
            counts[t_ax] = 1
            if dep_ax >= 0 and b_start is not None:
                starts[dep_ax] = b_start
                counts[dep_ax] = b_cnt
            # _read_entry_ds_var automatically handles lonWrap, curvilinear regrid, and zeroInode!
            arr, _ = _read_entry_ds_var(entry, rec["fileIdx"], var_name, starts, counts, False)
            arr = np.asarray(arr)
            if arr.ndim == len(dims):
                kept: list[int] = []
                if dep_ax >= 0:
                    kept.append(dep_ax)
                if lat_ax >= 0:
                    kept.append(lat_ax)
                if lon_ax >= 0:
                    kept.append(lon_ax)
                if len(kept) == (3 if dep_ax >= 0 else 2):
                    idx_tuple = tuple(slice(None) if ax in kept else 0 for ax in range(arr.ndim))
                    sub = arr[idx_tuple]
                    sorted_kept = sorted(kept)
                    perm = [sorted_kept.index(ax) for ax in kept]
                    if perm != list(range(len(perm))):
                        sub = np.transpose(sub, perm)
                    if dep_ax < 0:
                        sub = sub[np.newaxis, :, :]
                    if sub.shape == (b_cnt, ny, nx):
                        return sub
            if arr.size != b_cnt * ny * nx:
                raise ValueError(f"Cannot reshape temporal slab of size {arr.size} into ({b_cnt}, {ny}, {nx})")
            return arr.reshape(b_cnt, ny, nx)

        # Depth coordinate values for metadata & unambiguous 3D labels
        dep_start_v: float | None = None
        dep_end_v: float | None = None
        dep_unit = ""
        if dep_ax >= 0 and d0 is not None and d1 is not None:
            dep_cid = _dim_coord_id(info, dep_ax)
            dep_arr = _get_cached_coord_1d(entry, dep_cid, shape[dep_ax])
            if d0 < dep_arr.size:
                dep_start_v = _finite_or_none(dep_arr[d0])
            if d1 < dep_arr.size:
                dep_end_v = _finite_or_none(dep_arr[d1])
            dep_info = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax])
            if dep_info:
                dep_unit = str(dep_info.get("units") or (dep_info.get("attributes") or {}).get("units") or "")
        span_str = _fmt_depth_span(dep_start_v, dep_end_v, dep_unit) if is_3d_out else ""

        # Adaptive RAM-bounded depth batching (reads contiguous HDF5 depth slabs per file!)
        bytes_per_voxel = 64 if mode in ("trend", "detrended") else 20
        batch_layers = max(1, min(nz_sub, int(TEMPORAL_ACC_MAX_BYTES // max(1, ny * nx * bytes_per_voxel))))
        batches: list[tuple[int, int]] = []
        off = 0
        while off < nz_sub:
            cnt = min(batch_layers, nz_sub - off)
            batches.append((off, cnt))
            off += cnt

        total_steps = len(selected)
        total_work = len(batches) * total_steps
        sig_mask_3d: np.ndarray | None = None
        sig_pct: float | None = None
        _used_cache = False

        if mode in ("trend", "detrended"):
            out_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
            sig_mask_3d = np.zeros((nz_sub, ny, nx), dtype=np.uint8) if mode == "trend" else None
            x0 = float(selected[0]["fracYear"])
            target_file = target_rec["fileIdx"] if target_rec is not None else -1
            target_lt = target_rec["localT"] if target_rec is not None else -1
            dx_target = (float(target_rec["fracYear"]) - x0) if target_rec is not None else 0.0

            work_done = 0
            for b_off, b_cnt in batches:
                b_dep_start = (d0 + b_off) if d0 is not None else None
                n_acc = np.zeros((b_cnt, ny, nx), dtype=np.int32)
                sx = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                sxx = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                sy = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                sxy = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                syy = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                y0 = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                has_y0 = np.zeros((b_cnt, ny, nx), dtype=bool)
                cached_target_slab: np.ndarray | None = None
                batch_tag = f" (L{b_off + 1}–{b_off + b_cnt}/{nz_sub})" if len(batches) > 1 else ""

                for r in selected:
                    if entry.get("closed") or (cancel_check and cancel_check()):
                        raise _TemporalCancelledError("Cancelled by user")
                    sl_raw = read_slab(r, b_dep_start, b_cnt)
                    if mode == "detrended" and target_rec is not None and r["fileIdx"] == target_file and r["localT"] == target_lt:
                        cached_target_slab = np.asarray(sl_raw, dtype=np.float64)
                    sl = np.asarray(sl_raw, dtype=np.float64)
                    fin = np.isfinite(sl)
                    new_y0 = fin & (~has_y0)
                    if np.any(new_y0):
                        y0[new_y0] = sl[new_y0]
                        has_y0[new_y0] = True
                    dx = float(r["fracYear"]) - x0
                    n_acc[fin] += 1
                    v = sl[fin] - y0[fin]
                    sx[fin] += dx
                    sxx[fin] += dx * dx
                    sy[fin] += v
                    sxy[fin] += dx * v
                    syy[fin] += v * v
                    work_done += 1
                    if progress_cb:
                        progress_cb(work_done, total_work, f"{r.get('label', '')}{batch_tag}", False)

                out_b = np.full((b_cnt, ny, nx), np.nan, dtype=np.float32)
                valid = n_acc >= 6
                if np.any(valid):
                    nf = n_acc[valid].astype(np.float64)
                    sxx_c = sxx[valid] - (sx[valid] * sx[valid]) / nf
                    sxy_c = sxy[valid] - (sx[valid] * sy[valid]) / nf
                    syy_c = syy[valid] - (sy[valid] * sy[valid]) / nf
                    good = sxx_c > 1e-12
                    slope = np.zeros_like(nf)
                    slope[good] = sxy_c[good] / sxx_c[good]

                    if mode == "trend":
                        sse = np.maximum(0.0, syy_c - slope * sxy_c)
                        df = np.maximum(1.0, nf - 2.0)
                        se = np.sqrt((sse / df) / np.maximum(sxx_c, 1e-12))
                        t_abs = np.where(
                            se > 1e-15,
                            np.abs(slope) / np.maximum(se, 1e-15),
                            np.where(np.abs(slope) > 1e-15, np.inf, 0.0),
                        )
                        sig_local = np.zeros(nf.shape, dtype=np.uint8)
                        df_int = df.astype(np.int32)
                        for k_df in np.unique(df_int):
                            crit = _t_crit_95(int(k_df))
                            mask_df = (df_int == k_df) & good & (t_abs >= crit)
                            sig_local[mask_df] = 1
                        vals_out = np.full_like(nf, np.nan, dtype=np.float64)
                        vals_out[good] = slope[good] * 10.0  # per decade!
                        out_b[valid] = vals_out.astype(np.float32)
                        if sig_mask_3d is not None:
                            sig_b = np.zeros((b_cnt, ny, nx), dtype=np.uint8)
                            sig_b[valid] = sig_local
                            sig_mask_3d[b_off : b_off + b_cnt] = sig_b
                    else:
                        if entry.get("closed") or (cancel_check and cancel_check()):
                            raise _TemporalCancelledError("Cancelled by user")
                        cur_slab = (
                            cached_target_slab
                            if cached_target_slab is not None
                            else np.asarray(read_slab(target_rec, b_dep_start, b_cnt), dtype=np.float64)
                        )
                        x_bar = sx[valid] / nf
                        y_bar = sy[valid] / nf
                        fitted = y0[valid] + y_bar + slope * (dx_target - x_bar)
                        vals_out = np.full_like(nf, np.nan, dtype=np.float64)
                        cur_v = cur_slab[valid]
                        ok_det = good & np.isfinite(cur_v)
                        vals_out[ok_det] = cur_v[ok_det] - fitted[ok_det]
                        out_b[valid] = vals_out.astype(np.float32)
                out_3d[b_off : b_off + b_cnt] = out_b

            if mode == "trend":
                fin_count = int(np.sum(np.isfinite(out_3d)))
                sig_pct = float(np.sum(sig_mask_3d == 1) / fin_count * 100.0) if (sig_mask_3d is not None and fin_count) else 0.0
                label_zh = f"三维线性趋势/10yr ({span_str})" if is_3d_out and span_str else ("三维线性趋势 (/10yr)" if is_3d_out else "多文件线性趋势 (/10yr)")
                label_en = f"3D Trend/10yr ({span_str})" if is_3d_out and span_str else ("3D Multi-file Trend (/10yr)" if is_3d_out else "Multi-file Trend (/10yr)")
            else:
                t_lbl = target_rec["label"] if target_rec is not None else ""
                label_zh = f"三维 {t_lbl} 去趋势 ({span_str})" if is_3d_out and span_str else (f"{t_lbl} 去趋势残差" if t_lbl else "去趋势残差")
                label_en = f"3D {t_lbl} Detrended ({span_str})" if is_3d_out and span_str else (f"{t_lbl} Detrended" if t_lbl else "Detrended")
        else:
            clim_key = (var_name, depth_key, norm_month if mode in ("climatology", "anomaly") else mode, year_start, year_end, stride)
            mean_3d = _bounded_cache_get(entry, "climCache", clim_key) if mode in ("climatology", "anomaly") else None
            used_clim_cache = mean_3d is not None
            cached_target_3d: np.ndarray | None = None

            if mean_3d is None:
                mean_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
                target_file = target_rec["fileIdx"] if target_rec is not None else -1
                target_lt = target_rec["localT"] if target_rec is not None else -1
                if mode == "anomaly" and target_rec is not None:
                    cached_target_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
                hit_target_batches = 0

                work_done = 0
                for b_off, b_cnt in batches:
                    b_dep_start = (d0 + b_off) if d0 is not None else None
                    sum_acc = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                    cnt_acc = np.zeros((b_cnt, ny, nx), dtype=np.int32)
                    batch_tag = f" (L{b_off + 1}–{b_off + b_cnt}/{nz_sub})" if len(batches) > 1 else ""
                    for r in selected:
                        if entry.get("closed") or (cancel_check and cancel_check()):
                            raise _TemporalCancelledError("Cancelled by user")
                        sl_raw = read_slab(r, b_dep_start, b_cnt)
                        if cached_target_3d is not None and r["fileIdx"] == target_file and r["localT"] == target_lt:
                            cached_target_3d[b_off : b_off + b_cnt] = np.asarray(sl_raw, dtype=np.float32)
                            hit_target_batches += 1
                        sl = np.asarray(sl_raw, dtype=np.float64)
                        fin = np.isfinite(sl)
                        sum_acc[fin] += sl[fin]
                        cnt_acc[fin] += 1
                        work_done += 1
                        if progress_cb:
                            progress_cb(work_done, total_work, f"{r.get('label', '')}{batch_tag}", False)
                    mb = np.full((b_cnt, ny, nx), np.nan, dtype=np.float32)
                    ok = cnt_acc > 0
                    mb[ok] = (sum_acc[ok] / cnt_acc[ok]).astype(np.float32)
                    mean_3d[b_off : b_off + b_cnt] = mb
                if hit_target_batches < len(batches):
                    cached_target_3d = None
                if mode in ("climatology", "anomaly"):
                    _bounded_cache_put(
                        entry,
                        "climCache",
                        "climCacheBytes",
                        clim_key,
                        mean_3d,
                        int(mean_3d.nbytes),
                        24,
                        CLIM_CACHE_MAX_BYTES,
                        CLIM_CACHE_MAX_ENTRY_BYTES,
                    )
            elif progress_cb:
                progress_cb(total_work, total_work, "climatology cache", True)

            if mode == "anomaly" and target_rec is not None:
                if entry.get("closed") or (cancel_check and cancel_check()):
                    raise _TemporalCancelledError("Cancelled by user")
                if cached_target_3d is not None:
                    cur_3d = cached_target_3d
                else:
                    cur_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
                    for b_off, b_cnt in batches:
                        if entry.get("closed") or (cancel_check and cancel_check()):
                            raise _TemporalCancelledError("Cancelled by user")
                        b_dep_start = (d0 + b_off) if d0 is not None else None
                        cur_3d[b_off : b_off + b_cnt] = np.asarray(read_slab(target_rec, b_dep_start, b_cnt), dtype=np.float32)
                out_3d = (cur_3d - mean_3d).astype(np.float32)
                anom_tag_zh = "全期距平" if anomaly_period_fallback else "距平"
                anom_tag_en = "Period Anomaly" if anomaly_period_fallback else "Anomaly"
                label_zh = f"三维 {target_rec['label']} {anom_tag_zh} ({span_str})" if is_3d_out and span_str else f"{target_rec['label']} {anom_tag_zh}"
                label_en = f"3D {target_rec['label']} {anom_tag_en} ({span_str})" if is_3d_out and span_str else f"{target_rec['label']} {anom_tag_en}"
            elif mode == "climatology":
                out_3d = mean_3d
                mlbl = f"{int(target_month)}月" if (target_month is not None and 1 <= int(target_month) <= 12) else "全期"
                label_zh = f"三维 {mlbl}气候态 ({span_str})" if is_3d_out and span_str else f"{mlbl}气候态"
                label_en = f"3D Climatology {mlbl} ({span_str})" if is_3d_out and span_str else f"Climatology ({mlbl})"
            elif mode in season_months:
                out_3d = mean_3d
                label_zh = f"三维 {mode.upper()} 平均 ({span_str})" if is_3d_out and span_str else f"{mode.upper()} 季节平均"
                label_en = f"3D {mode.upper()} Mean ({span_str})" if is_3d_out and span_str else f"{mode.upper()} Seasonal Mean"
            else:
                out_3d = mean_3d
                label_zh = f"三维多年平均 ({span_str})" if is_3d_out and span_str else "多年平均"
                label_en = f"3D Annual Mean ({span_str})" if is_3d_out and span_str else "Annual Mean"
            _used_cache = used_clim_cache

        out = out_3d if is_3d_out else out_3d[0]
        sig_mask = (sig_mask_3d if is_3d_out else sig_mask_3d[0]) if sig_mask_3d is not None else None

        finite = out[np.isfinite(out)]
        min_v = _finite_or_none(np.nanmin(finite)) if finite.size else 0.0
        max_v = _finite_or_none(np.nanmax(finite)) if finite.size else 1.0

        meta = {
            "mode": mode,
            "shape": [int(nz_sub), int(ny), int(nx)] if is_3d_out else [int(ny), int(nx)],
            "is3D": bool(is_3d_out),
            "minVal": min_v if min_v is not None else 0.0,
            "maxVal": max_v if max_v is not None else 1.0,
            "sigPct": _finite_or_none(sig_pct, 2) if sig_pct is not None else None,
            "sampledCount": len(selected),
            "yearStart": int(selected[0]["year"]) if selected[0]["year"] else None,
            "yearEnd": int(selected[-1]["year"]) if selected[-1]["year"] else None,
            "depth": dep_start_v,
            "depthStart": dep_start_v,
            "depthEnd": dep_end_v,
            "depthIdx": d0,
            "depthStartIdx": d0,
            "depthEndIdx": d1,
            "depthCount": int(nz_sub),
            "depthUnit": dep_unit,
            "labelZh": label_zh,
            "labelEn": label_en,
            "cached": False if mode in ("trend", "detrended") else bool(_used_cache),
            "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
        }
        out_c = np.ascontiguousarray(out, dtype=np.float32)
        sig_c = np.ascontiguousarray(sig_mask, dtype=np.uint8) if sig_mask is not None else None
        entry_bytes = int(out_c.nbytes) + (int(sig_c.nbytes) if sig_c is not None else 0)
        _bounded_cache_put(
            entry,
            "temporalCache",
            "temporalCacheBytes",
            result_key,
            (out_c, sig_c, meta),
            entry_bytes,
            16,
            TEMPORAL_CACHE_MAX_BYTES,
            TEMPORAL_CACHE_MAX_ENTRY_BYTES,
        )
        return out_c, sig_c, meta


def _start_temporal_job(entry: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    job_id = secrets.token_hex(12)
    kwargs = {
        "var_name": _normalize_var_path(body["variable"]),
        "mode": str(body.get("mode", "annual")),
        "depth_idx": int(body["depthIdx"]) if body.get("depthIdx") is not None else None,
        "depth_start": int(body["depthStart"]) if body.get("depthStart") is not None else None,
        "depth_end": int(body["depthEnd"]) if body.get("depthEnd") is not None else None,
        "target_month": int(body["targetMonth"]) if body.get("targetMonth") is not None else None,
        "target_time_idx": int(body["targetTimeIdx"]) if body.get("targetTimeIdx") is not None else None,
        "year_start": int(body["yearStart"]) if body.get("yearStart") is not None else None,
        "year_end": int(body["yearEnd"]) if body.get("yearEnd") is not None else None,
        "stride": int(body.get("stride", 1)),
    }
    job: dict[str, Any] = {
        "jobId": job_id,
        "sessionId": entry.get("sessionId"),
        "_entry": entry,
        "status": "running",
        "done": 0,
        "total": 0,
        "pct": 0,
        "currentLabel": "",
        "elapsedMs": 0.0,
        "etaMs": None,
        "cached": False,
        "cancel": False,
        "error": None,
        "result": None,
        "startedAt": _time.perf_counter(),
        "updatedAt": _time.perf_counter(),
    }
    with _TEMPORAL_JOBS_LOCK:
        _prune_temporal_jobs_locked()
        _TEMPORAL_JOBS[job_id] = job

    def progress_cb(done: int, total: int, label: str, cached: bool) -> None:
        now = _time.perf_counter()
        elapsed = (now - job["startedAt"]) * 1000.0
        pct = int(round((done / max(1, total)) * 100))
        eta = None
        if not cached and done > 0 and total > done:
            eta = round((elapsed / done) * (total - done), 0)
        with _TEMPORAL_JOBS_LOCK:
            job["done"] = int(done)
            job["total"] = int(total)
            job["pct"] = max(0, min(100, pct))
            job["currentLabel"] = label
            job["elapsedMs"] = round(elapsed, 1)
            job["etaMs"] = eta
            job["cached"] = bool(cached)
            job["updatedAt"] = now

    def cancel_check() -> bool:
        if entry.get("closed"):
            return True
        with _TEMPORAL_JOBS_LOCK:
            return bool(job["cancel"])

    def worker() -> None:
        try:
            if entry.get("closed"):
                raise _TemporalCancelledError("Session closed")
            arr, sig_mask, meta = compute_temporal_field(
                entry,
                progress_cb=progress_cb,
                cancel_check=cancel_check,
                **kwargs,
            )
            now = _time.perf_counter()
            with _TEMPORAL_JOBS_LOCK:
                job["result"] = (arr, sig_mask, meta)
                job["status"] = "done"
                job["pct"] = 100
                job["done"] = job["total"] or int(meta.get("sampledCount", 1))
                job["total"] = job["total"] or job["done"]
                job["elapsedMs"] = round((now - job["startedAt"]) * 1000.0, 1)
                job["etaMs"] = 0
                job["cached"] = bool(meta.get("cached", False))
                job["updatedAt"] = now
                _prune_temporal_jobs_locked()
        except _TemporalCancelledError:
            with _TEMPORAL_JOBS_LOCK:
                job["status"] = "cancelled"
                job["updatedAt"] = _time.perf_counter()
                _prune_temporal_jobs_locked()
        except Exception as exc:
            with _TEMPORAL_JOBS_LOCK:
                job["status"] = "error"
                job["error"] = str(exc)
                job["updatedAt"] = _time.perf_counter()
                _prune_temporal_jobs_locked()

    threading.Thread(target=worker, daemon=True).start()
    return {"jobId": job_id}


class SessionStore:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, dict[str, Any]] = {}

    def _has_running_job(self, sid: str) -> bool:
        with _TEMPORAL_JOBS_LOCK:
            return any(j.get("sessionId") == sid and j.get("status") == "running" for j in _TEMPORAL_JOBS.values())

    def _collect_evictions_locked(self, reserve_slots: int = 1) -> list[dict[str, Any]]:
        now = _time.monotonic()
        evicted: list[dict[str, Any]] = []
        # 1) Evict idle TTL-expired sessions
        for sid, entry in list(self._sessions.items()):
            last_acc = float(entry.get("lastAccess", now))
            if (now - last_acc) > SESSION_IDLE_TTL_SEC and not self._has_running_job(sid):
                evicted.append(self._sessions.pop(sid))
        # 2) Evict least-recently-used sessions if above cap
        max_keep = max(1, SESSION_MAX_COUNT - reserve_slots)
        if len(self._sessions) > max_keep:
            by_age = sorted(self._sessions.items(), key=lambda kv: float(kv[1].get("lastAccess", 0.0)))
            for sid, _entry in by_age:
                if len(self._sessions) <= max_keep:
                    break
                if not self._has_running_job(sid):
                    evicted.append(self._sessions.pop(sid))
        return evicted

    def _close_entries(self, entries: list[dict[str, Any]]) -> None:
        for entry in entries:
            entry["closed"] = True
            _cancel_session_temporal_jobs(entry)
        for entry in entries:
            with entry["lock"]:
                _cleanup_entry_resources(entry)

    def open_file(self, file_path: str, replace_session_id: str | None = None) -> dict[str, Any]:
        if replace_session_id:
            self.close(replace_session_id)
            gc.collect()
        resolved = str(Path(file_path).resolve())
        if not os.path.isfile(resolved):
            raise FileNotFoundError(f"File not found: {resolved}")

        zero_inode, st_dev = _detect_path_inode_info(resolved)
        sid = secrets.token_hex(16)
        session_lock = threading.RLock()
        entry_obj: dict[str, Any] = {
            "sessionId": sid,
            "path": resolved,
            "paths": [resolved],
            "fileName": os.path.basename(resolved),
            "ds": None,
            "memBuf": None,
            "linkPath": None,
            "zeroInode": zero_inode,
            "stDev": st_dev,
            "multi": None,
            "lonWrap": None,
            "curvilinear": None,
            "overview": {},
            "syntheticCoords": {},
            "lock": session_lock,
            "metaByName": {},
            "closed": False,
            "lastAccess": _time.monotonic(),
        }

        with NC_GLOBAL_LOCK:
            ds, mem_buf, link_path = _open_nc_unicode_safe(resolved)
            try:
                ds.set_auto_maskandscale(True)
                global_attrs, variables, full_meta = collect_dataset_summary(ds)
                curvilinear, synthetic_coords = _apply_curvilinear_metadata(ds, full_meta, file_path=resolved)
                _normalize_shifted_lon_coords(ds, full_meta, synthetic_coords)
                overview = _apply_overview_metadata(ds, full_meta, curvilinear, synthetic_coords)
                meta_by_name = {m["name"]: m for m in full_meta}
                detected_time = _detect_single_file_time(ds, resolved, full_meta)
                lon_wrap = _detect_lon_wrap_perm(ds)
                entry_obj["ds"] = ds
                entry_obj["memBuf"] = mem_buf
                entry_obj["linkPath"] = link_path
                entry_obj["lonWrap"] = lon_wrap
                entry_obj["curvilinear"] = curvilinear
                entry_obj["overview"] = overview
                entry_obj["syntheticCoords"] = synthetic_coords
                entry_obj["metaByName"] = meta_by_name
                if zero_inode and st_dev is not None and mem_buf is None:
                    _ZERO_INO_ACTIVE_BY_DEV[st_dev] = entry_obj
            except Exception:
                _close_cached_handle((ds, mem_buf, link_path))
                raise

        with self._lock:
            evicted = self._collect_evictions_locked(reserve_slots=1)
            self._sessions[sid] = entry_obj
        if evicted:
            self._close_entries(evicted)

        return {
            "sessionId": sid,
            "path": resolved,
            "paths": [resolved],
            "fileName": os.path.basename(resolved),
            "variables": variables,
            "globalAttributes": global_attrs,
            "fullMetadata": full_meta,
            "detectedTime": detected_time,
        }

    def open_multi(self, file_paths: list[str], replace_session_id: str | None = None) -> dict[str, Any]:
        """
        Ultra-fast lazy virtual concatenation along time (~100x faster than eager opening).
        1. Natural filename sort (zero disk/network I/O per file).
        2. Opens paths[0] to inspect schema/dims/variables/attributes (and probes variable
           per-file time lengths when file counts are moderate or t_per_file > 1).
        3. Slices lazily via an LRU handle cache (and strict process-global per-st_dev
           single-handle isolation on zero-inode WinFsp/SSHFS mounts).
        """
        if replace_session_id:
            self.close(replace_session_id)
            gc.collect()
        cleaned = [os.path.abspath(p) for p in file_paths if isinstance(p, str) and p.strip()]
        if len(cleaned) == 1:
            return self.open_file(cleaned[0])
        if not cleaned:
            raise ValueError("No files provided")

        # Natural sort by filename (handles EN.4.2.2.*.190003.nc, GLOBAL_DO_19600115_0p5deg_v1.nc, etc.)
        sorted_paths = sorted(cleaned, key=_natural_sort_key)
        paths, skipped_files, file_dates = _group_consistent_multi_files(sorted_paths)
        if not paths:
            raise ValueError("No consistent NetCDF files found")
        if len(paths) == 1:
            single = self.open_file(paths[0])
            single["skippedFiles"] = skipped_files
            return single
        if not os.path.isfile(paths[0]):
            raise FileNotFoundError(f"File not found: {paths[0]}")

        unique_inodes = _detect_unique_inodes(paths)
        p0_zero, st_dev = _detect_path_inode_info(paths[0])
        zero_inode = bool(p0_zero or (not unique_inodes))
        sid = secrets.token_hex(16)
        cache: OrderedDict[int, tuple[nc.Dataset, bytes | None, str | None]] = OrderedDict()

        with NC_GLOBAL_LOCK:
            ref_ds, ref_mem, ref_link = _open_nc_unicode_safe(paths[0])
            try:
                ref_ds.set_auto_maskandscale(True)

                time_dim_name: str | None = None
                # Priority 1: exact known time dimension names (including ERA5 valid_time, NEMO time_counter, tmnth)
                for d in ref_ds.dimensions.keys():
                    if d.lower() in _TIME_DIM_NAMES:
                        time_dim_name = d
                        break
                # Priority 2: any dimension whose coordinate has CF "since" units or starts with "time"
                if time_dim_name is None:
                    for d in ref_ds.dimensions.keys():
                        u_str = ""
                        if d in ref_ds.variables:
                            u_str = str(getattr(ref_ds.variables[d], "units", "") or "")
                        if _is_time_dim(d, u_str):
                            time_dim_name = d
                            break

                time_units = ""
                time_cal: str | None = None
                if time_dim_name and time_dim_name in ref_ds.variables:
                    tv = ref_ds.variables[time_dim_name]
                    time_units = str(getattr(tv, "units", "") or "")
                    c_attr = getattr(tv, "calendar", None)
                    time_cal = str(c_attr) if c_attr else None

                global_attrs, variables, full_meta = collect_dataset_summary(ref_ds)
                curvilinear, synthetic_coords = _apply_curvilinear_metadata(ref_ds, full_meta, file_path=paths[0])
                _normalize_shifted_lon_coords(ref_ds, full_meta, synthetic_coords)
                lon_wrap = _detect_lon_wrap_perm(ref_ds)
                t_per_file = len(ref_ds.dimensions[time_dim_name]) if (time_dim_name and time_dim_name in ref_ds.dimensions) else 1
                if time_dim_name and t_per_file <= 0:
                    raise ValueError(f"Reference file has empty time dimension '{time_dim_name}'")

                # Pre-cache 1D non-time coordinates (lat, lon, depth, subgroup coords) from paths[0] while open
                coord_cache: dict[str, np.ndarray] = {}
                for m in full_meta:
                    vname = m["name"]
                    if len(m["shape"]) == 1 and vname != time_dim_name:
                        try:
                            resolve_group_and_var(ref_ds, vname)
                            c_arr, _ = _read_single_ds_var(ref_ds, vname, None, None, True)
                            c_1d = np.asarray(c_arr, dtype=np.float64).ravel()
                            if lon_wrap is not None and m["dimensions"] == [lon_wrap[0]] and c_1d.size == len(lon_wrap[1]):
                                c_1d = _normalize_wrapped_lon_1d(np.take(c_1d, lon_wrap[1]))
                            coord_cache[vname] = c_1d
                        except Exception:
                            pass

                # Support variable t_per_file (e.g. 365 vs 366 days/year or 28..31 days/month)
                file_lengths: list[int] = [t_per_file] * len(paths)
                should_probe_lengths = bool(
                    time_dim_name
                    and len(paths) <= 120
                    and (t_per_file > 1 or len(paths) <= 32)
                )
                ref_still_open = True
                if should_probe_lengths and time_dim_name:
                    if zero_inode:
                        _close_cached_handle((ref_ds, ref_mem, ref_link))
                        ref_still_open = False
                    for pi in range(1, len(paths)):
                        h_i = _open_nc_unicode_safe(paths[pi])
                        try:
                            ds_i = h_i[0]
                            if time_dim_name in ds_i.dimensions:
                                ln_i = int(len(ds_i.dimensions[time_dim_name]))
                                if ln_i > 0:
                                    file_lengths[pi] = ln_i
                        finally:
                            _close_cached_handle(h_i)

                time_offsets: list[int] = [0]
                for ln in file_lengths:
                    time_offsets.append(time_offsets[-1] + int(ln))
                total_time = int(time_offsets[-1])
                uniform_t = all(ln == t_per_file for ln in file_lengths)

                if time_dim_name:
                    for m in full_meta:
                        if time_dim_name in m["dimensions"]:
                            ax = m["dimensions"].index(time_dim_name)
                            m["shape"][ax] = int(total_time)
                            m["dims"][ax]["len"] = int(total_time)
                            sz = 1
                            for s in m["shape"]:
                                sz *= int(s)
                            m["size"] = int(sz)
                            m["estimatedFloat32Bytes"] = int(sz * 4)
                            if sz * 4 > 512 * 1024 * 1024:
                                m["recommendedCoarsen"] = 4
                            elif sz * 4 > 200 * 1024 * 1024:
                                m["recommendedCoarsen"] = 2

                meta_by_name = {m["name"]: m for m in full_meta}
                global_attrs["_multi_file_count"] = len(paths)
                combined_name = f"{os.path.basename(paths[0])} (+{len(paths) - 1} files)"

                if ref_still_open:
                    cache[0] = (ref_ds, ref_mem, ref_link)

                entry_obj: dict[str, Any] = {
                    "sessionId": sid,
                    "path": paths[0],
                    "paths": paths,
                    "fileName": combined_name,
                    "ds": ref_ds if ref_still_open else None,
                    "memBuf": None,
                    "linkPath": None,
                    "multiCache": cache,
                    "uniqueInodes": unique_inodes,
                    "zeroInode": zero_inode,
                    "stDev": st_dev,
                    "coordCache": coord_cache,
                    "lonWrap": lon_wrap,
                    "curvilinear": curvilinear,
                    "syntheticCoords": synthetic_coords,
                    "multi": {
                        "timeDim": time_dim_name,
                        "offsets": time_offsets,
                        "fileLengths": file_lengths,
                        "uniformT": uniform_t,
                        "tPerFile": t_per_file,
                        "totalTime": total_time,
                        "fileDates": file_dates,
                        "timeUnits": time_units,
                        "timeCalendar": time_cal,
                        "skippedFiles": skipped_files,
                    } if time_dim_name else None,
                    "lock": threading.RLock(),
                    "metaByName": meta_by_name,
                    "closed": False,
                    "lastAccess": _time.monotonic(),
                }
                if ref_still_open and zero_inode and st_dev is not None and ref_mem is None:
                    _ZERO_INO_ACTIVE_BY_DEV[st_dev] = entry_obj
            except Exception:
                if cache:
                    for h_old in list(cache.values()):
                        _close_cached_handle(h_old)
                    cache.clear()
                else:
                    _close_cached_handle((ref_ds, ref_mem, ref_link))
                raise

        # Precompute exact calendar metadata & cadence (uses fast filename dates when complete,
        # or decodes session time records cleanly when filenames omit month/year like CESM pop.h.2201.nc)
        valid_dates = [d for d in file_dates if d is not None]
        cadence = "monthly"
        available_months: list[int] = []
        if len(valid_dates) == len(paths) and len(paths) > 48:
            valid_years = sorted({d[0] for d in valid_dates})
            year_min = int(valid_years[0]) if valid_years else None
            year_max = int(valid_years[-1]) if valid_years else None
            date_start = f"{valid_dates[0][0]:04d}-{valid_dates[0][1]:02d}"
            date_end = f"{valid_dates[-1][0]:04d}-{valid_dates[-1][1]:02d}"
            available_months = sorted({int(d[1]) for d in valid_dates if 1 <= int(d[1]) <= 12})
            frac_s = [d[0] + (d[1] - 0.5) / 12.0 for d in valid_dates]
            diffs = [frac_s[i + 1] - frac_s[i] for i in range(len(frac_s) - 1) if frac_s[i + 1] > frac_s[i]]
            if diffs and float(np.median(diffs)) >= 0.85:
                cadence = "annual"
        else:
            recs = _get_session_time_records(entry_obj) if time_dim_name else []
            rec_years = sorted({int(r["year"]) for r in recs if r.get("year")})
            year_min = rec_years[0] if rec_years else None
            year_max = rec_years[-1] if rec_years else None
            cadence = _infer_time_cadence(recs)
            available_months = sorted({int(r["month"]) for r in recs if 1 <= int(r.get("month", 0)) <= 12})
            if recs:
                date_start = str(recs[0]["year"]) if (cadence == "annual" and recs[0].get("year")) else str(recs[0].get("label", ""))
                date_end = str(recs[-1]["year"]) if (cadence == "annual" and recs[-1].get("year")) else str(recs[-1].get("label", ""))
            else:
                date_start = f"{file_dates[0][0]:04d}-{file_dates[0][1]:02d}" if (file_dates and file_dates[0]) else None
                date_end = f"{file_dates[-1][0]:04d}-{file_dates[-1][1]:02d}" if (file_dates and file_dates[-1]) else None

        with self._lock:
            evicted = self._collect_evictions_locked(reserve_slots=1)
            self._sessions[sid] = entry_obj
        if evicted:
            self._close_entries(evicted)

        return {
            "sessionId": sid,
            "path": paths[0],
            "paths": paths,
            "fileName": combined_name,
            "variables": variables,
            "globalAttributes": global_attrs,
            "fullMetadata": full_meta,
            "multiFileCount": len(paths),
            "skippedFiles": skipped_files,
            "timeDim": time_dim_name,
            "dateStart": date_start,
            "dateEnd": date_end,
            "yearMin": year_min,
            "yearMax": year_max,
            "tPerFile": t_per_file,
            "cadence": cadence,
            "availableMonths": available_months,
        }

    def get(self, sid: str) -> dict[str, Any]:
        with self._lock:
            entry = self._sessions.get(sid)
            if entry is not None:
                entry["lastAccess"] = _time.monotonic()
        if entry is None or entry.get("closed"):
            raise KeyError(f"Invalid or closed session: {sid}")
        return entry

    def close(self, sid: str) -> None:
        with self._lock:
            entry = self._sessions.pop(sid, None)
        if entry is not None:
            self._close_entries([entry])

    def close_all(self) -> None:
        with self._lock:
            entries = list(self._sessions.values())
            self._sessions.clear()
        self._close_entries(entries)


def _to_scalar_float(val: Any) -> float | None:
    try:
        arr = np.asarray(val)
        if arr.size != 1:
            return None
        f = float(arr.item())
        return f if np.isfinite(f) else None
    except Exception:
        return None


def _match_raw_fill(raw: np.ndarray, val: Any) -> np.ndarray | None:
    raw_dtype = raw.dtype
    try:
        arr_v = np.asarray(val)
    except Exception:
        return None
    cond: np.ndarray | None = None
    for item in arr_v.ravel().tolist():
        if isinstance(item, float) and not math.isfinite(item):
            continue
        if raw_dtype.kind in ("i", "u"):
            try:
                fv = float(item)
            except Exception:
                continue
            if not math.isfinite(fv) or fv != math.floor(fv):
                continue
            ii = np.iinfo(raw_dtype)
            iv = int(fv)
            if iv < ii.min or iv > ii.max:
                continue
            c = raw == np.asarray(iv, dtype=raw_dtype).item()
        else:
            try:
                fv = float(item)
            except Exception:
                continue
            if not math.isfinite(fv):
                continue
            fi = np.finfo(raw_dtype)
            if fv < float(fi.min) or fv > float(fi.max):
                continue
            c = raw == np.asarray(fv, dtype=raw_dtype).item()
        cond = c if cond is None else (cond | c)
    return cond


def _raw_bound_mask(raw: np.ndarray, bound: float, is_min: bool) -> np.ndarray | None:
    if not math.isfinite(bound):
        return None
    raw_dtype = raw.dtype
    if raw_dtype.kind in ("i", "u"):
        ii = np.iinfo(raw_dtype)
        if is_min:
            if bound > ii.max:
                return np.ones(raw.shape, dtype=bool)
            if bound <= ii.min:
                return None
            thresh = int(math.ceil(bound))
            return raw < np.asarray(thresh, dtype=raw_dtype).item()
        if bound < ii.min:
            return np.ones(raw.shape, dtype=bool)
        if bound >= ii.max:
            return None
        thresh = int(math.floor(bound))
        return raw > np.asarray(thresh, dtype=raw_dtype).item()
    fi = np.finfo(raw_dtype)
    if is_min:
        if bound > float(fi.max):
            return np.ones(raw.shape, dtype=bool)
        if bound < float(fi.min):
            return None
        return raw < np.asarray(bound, dtype=raw_dtype).item()
    if bound < float(fi.min):
        return np.ones(raw.shape, dtype=bool)
    if bound > float(fi.max):
        return None
    return raw > np.asarray(bound, dtype=raw_dtype).item()


def _snapshot_var_scale_attrs(var: Any) -> dict[str, Any]:
    """Snapshot compact scalar mask/scale metadata from a NetCDF variable while holding NC_GLOBAL_LOCK
    so pure-NumPy scaling can run lock-free outside the HDF5 C mutex."""
    ncattrs = set(var.ncattrs())
    snap: dict[str, Any] = {
        "_ncattrs": ncattrs,
        "_name": str(getattr(var, "name", "") or ""),
        "_units": str(getattr(var, "units", "") or ""),
    }
    for key in ("scale_factor", "add_offset", "_FillValue", "missing_value", "valid_range", "valid_min", "valid_max"):
        if key in ncattrs:
            try:
                snap[key] = var.getncattr(key)
            except Exception:
                pass
    return snap


def _apply_undocumented_sentinels(
    arr: np.ndarray,
    var_or_attrs: Any,
    sentinel_set: set[Any] | None = None,
) -> np.ndarray:
    """Guard undocumented float sentinels (HadISST -1000, IFREMER 1e+9, MPI_SOM-FFN 1e+20, NC_FILL_FLOAT)."""
    if arr.dtype.kind != "f":
        return arr
    if isinstance(var_or_attrs, dict):
        ncattrs = var_or_attrs.get("_ncattrs", set())
    else:
        ncattrs = set(var_or_attrs.ncattrs())
    has_explicit_fill = ("_FillValue" in ncattrs) or ("missing_value" in ncattrs)

    # Always catch the unmistakable default NetCDF fill value (9.96921e36) regardless of slice size
    nc_def = np.isclose(arr, 9.969209968386869e36, rtol=1e-5, atol=0.0)
    if np.any(nc_def):
        if not arr.flags.writeable:
            arr = arr.copy()
        arr[nc_def] = np.nan
    # Apply sentinels previously discovered on larger slices of this variable (covers point_timeseries / shallow profile)
    if sentinel_set:
        for s_item in list(sentinel_set):
            if s_item == "huge_1e20":
                hm = np.abs(arr) >= 9.99e19
                if np.any(hm):
                    if not arr.flags.writeable:
                        arr = arr.copy()
                    arr[hm] = np.nan
            else:
                sm = arr == s_item
                if np.any(sm):
                    if not arr.flags.writeable:
                        arr = arr.copy()
                    arr[sm] = np.nan
    if arr.size >= 16:
        huge = np.abs(arr) >= 9.99e19
        if np.any(huge):
            moderate = np.isfinite(arr) & (~huge) & (np.abs(arr) < 1e12)
            if np.any(moderate):
                if not arr.flags.writeable:
                    arr = arr.copy()
                arr[huge] = np.nan
                if sentinel_set is not None:
                    sentinel_set.add("huge_1e20")
        # Classic IFREMER / LPO 1e+9 / -1e+9 mask when moderate physical data coexist
        for big_s in (1e9, -1e9):
            bm = arr == big_s
            if np.any(bm):
                normal = np.isfinite(arr) & (~bm) & (np.abs(arr) < 1e6)
                if np.any(normal):
                    if not arr.flags.writeable:
                        arr = arr.copy()
                    arr[bm] = np.nan
                    if sentinel_set is not None:
                        sentinel_set.add(big_s)
        # HadISST sea-ice sentinel: -1000.0 in SST/Celsius temperature fields only
        m1000 = arr == -1000.0
        if np.any(m1000):
            if isinstance(var_or_attrs, dict):
                v_name = str(var_or_attrs.get("_name", "") or "").lower()
                v_units = str(var_or_attrs.get("_units", "") or "").lower()
            else:
                v_name = str(getattr(var_or_attrs, "name", "") or "").lower()
                v_units = str(getattr(var_or_attrs, "units", "") or "").lower()
            is_temp = bool(re.search(r"(^|_)(sst|tos|temp|temperature)($|_)", v_name)) or v_units in (
                "c", "degc", "degree_c", "degree_celsius", "degrees_c", "celsius", "°c",
            )
            if is_temp:
                other = np.isfinite(arr) & (~m1000)
                if np.any(other):
                    o_min = float(np.nanmin(arr[other]))
                    o_max = float(np.nanmax(arr[other]))
                    if o_min >= -10.0 and o_max <= 60.0:
                        if not arr.flags.writeable:
                            arr = arr.copy()
                        arr[m1000] = np.nan
                        if sentinel_set is not None:
                            sentinel_set.add(-1000.0)
        if not has_explicit_fill:
            # Exact classic negative/positive sentinels only when _FillValue/missing_value are absent
            for sentinel in (-9999.0, -9999.9, -99999.0, 99999.0):
                s_mask = arr == sentinel
                if np.any(s_mask):
                    normal = np.isfinite(arr) & (~s_mask) & (np.abs(arr) < 5000.0)
                    if np.any(normal):
                        if not arr.flags.writeable:
                            arr = arr.copy()
                        arr[s_mask] = np.nan
                        if sentinel_set is not None:
                            sentinel_set.add(sentinel)
    return arr


def _prepare_mask_scale_spec(
    var_or_attrs: Any,
    raw_dtype: np.dtype,
    target_dtype: Any,
    sentinel_set: set[Any] | None = None,
) -> dict[str, Any]:
    if isinstance(var_or_attrs, dict):
        ncattrs = var_or_attrs.get("_ncattrs", set())
        get_attr = var_or_attrs.__getitem__
    else:
        ncattrs = set(var_or_attrs.ncattrs())
        get_attr = var_or_attrs.getncattr

    scale_val = _to_scalar_float(get_attr("scale_factor")) if "scale_factor" in ncattrs else None
    offset_val = _to_scalar_float(get_attr("add_offset")) if "add_offset" in ncattrs else None
    need_scale = scale_val is not None or offset_val is not None

    fill_vals: list[Any] = []
    for fk in ("_FillValue", "missing_value"):
        if fk in ncattrs:
            try:
                fill_vals.append(get_attr(fk))
            except Exception:
                pass

    raw_vmin: float | None = None
    raw_vmax: float | None = None
    unpacked_vmin: float | None = None
    unpacked_vmax: float | None = None
    if "valid_range" in ncattrs:
        try:
            vr = np.asarray(get_attr("valid_range")).ravel()
            if vr.size == 2:
                v0, v1 = float(vr[0]), float(vr[1])
                if math.isfinite(v0) and math.isfinite(v1) and v0 <= v1:
                    if need_scale and raw_dtype.kind in ("i", "u") and vr.dtype.kind == "f":
                        unpacked_vmin, unpacked_vmax = v0, v1
                    else:
                        raw_vmin, raw_vmax = v0, v1
        except Exception:
            pass
    else:
        if "valid_min" in ncattrs:
            try:
                vm_arr = np.asarray(get_attr("valid_min")).ravel()
                if vm_arr.size >= 1:
                    v0 = float(vm_arr[0])
                    if math.isfinite(v0):
                        if need_scale and raw_dtype.kind in ("i", "u") and vm_arr.dtype.kind == "f":
                            unpacked_vmin = v0
                        else:
                            raw_vmin = v0
            except Exception:
                pass
        if "valid_max" in ncattrs:
            try:
                vm_arr = np.asarray(get_attr("valid_max")).ravel()
                if vm_arr.size >= 1:
                    v1 = float(vm_arr[0])
                    if math.isfinite(v1):
                        if need_scale and raw_dtype.kind in ("i", "u") and vm_arr.dtype.kind == "f":
                            unpacked_vmax = v1
                        else:
                            raw_vmax = v1
            except Exception:
                pass

    can_skip_sentinels = False
    if not sentinel_set and raw_dtype.kind in ("i", "u") and raw_dtype.itemsize <= 2:
        ii = np.iinfo(raw_dtype)
        s = 1.0 if scale_val is None else float(scale_val)
        o = 0.0 if offset_val is None else float(offset_val)
        v_lo = min(ii.min * s + o, ii.max * s + o)
        v_hi = max(ii.min * s + o, ii.max * s + o)
        if v_lo > -950.0 and v_hi < 950.0:
            can_skip_sentinels = True

    return {
        "scale": scale_val,
        "offset": offset_val,
        "needScale": need_scale,
        "needF64": bool(need_scale and (raw_dtype.itemsize >= 4 or target_dtype == np.float64)),
        "fillVals": fill_vals,
        "rawVmin": raw_vmin,
        "rawVmax": raw_vmax,
        "unpackedVmin": unpacked_vmin,
        "unpackedVmax": unpacked_vmax,
        "canSkipSentinels": can_skip_sentinels,
    }


def _apply_mask_scale_spec(
    spec: dict[str, Any],
    raw: np.ndarray,
    target_dtype: Any,
    out_slice: np.ndarray | None = None,
) -> np.ndarray:
    bad: np.ndarray | None = None

    def _add_bad(cond: np.ndarray | None) -> None:
        nonlocal bad
        if cond is None:
            return
        if bad is None:
            bad = cond
        else:
            np.logical_or(bad, cond, out=bad)

    for fv in spec["fillVals"]:
        _add_bad(_match_raw_fill(raw, fv))
    if spec["rawVmin"] is not None:
        _add_bad(_raw_bound_mask(raw, spec["rawVmin"], True))
    if spec["rawVmax"] is not None:
        _add_bad(_raw_bound_mask(raw, spec["rawVmax"], False))

    scale_val = spec["scale"]
    offset_val = spec["offset"]
    unpacked_vmin = spec["unpackedVmin"]
    unpacked_vmax = spec["unpackedVmax"]

    if spec["needF64"]:
        work = raw.astype(np.float64, copy=True)
        if scale_val is not None and scale_val != 1.0:
            work *= scale_val
        if offset_val is not None and offset_val != 0.0:
            work += offset_val
        if bad is not None:
            work[bad] = np.nan
        if unpacked_vmin is not None:
            work[work < unpacked_vmin] = np.nan
        if unpacked_vmax is not None:
            work[work > unpacked_vmax] = np.nan
        arr = work if target_dtype == np.float64 else work.astype(target_dtype, copy=False)
        if out_slice is not None:
            out_slice[...] = arr
            return out_slice
        return arr

    if out_slice is not None:
        if scale_val is not None and scale_val != 1.0:
            np.multiply(raw, target_dtype(scale_val), out=out_slice, casting="unsafe")
        else:
            out_slice[...] = raw
        if offset_val is not None and offset_val != 0.0:
            out_slice += target_dtype(offset_val)
        if bad is not None:
            out_slice[bad] = np.nan
        if unpacked_vmin is not None:
            out_slice[out_slice < target_dtype(unpacked_vmin)] = np.nan
        if unpacked_vmax is not None:
            out_slice[out_slice > target_dtype(unpacked_vmax)] = np.nan
        return out_slice

    need_copy = (
        spec["needScale"]
        or (bad is not None)
        or (unpacked_vmin is not None)
        or (unpacked_vmax is not None)
        or (raw.dtype != target_dtype)
    )
    arr = raw.astype(target_dtype, copy=need_copy)
    if scale_val is not None and scale_val != 1.0:
        arr *= target_dtype(scale_val)
    if offset_val is not None and offset_val != 0.0:
        arr += target_dtype(offset_val)
    if bad is not None:
        arr[bad] = np.nan
    if unpacked_vmin is not None:
        arr[arr < target_dtype(unpacked_vmin)] = np.nan
    if unpacked_vmax is not None:
        arr[arr > target_dtype(unpacked_vmax)] = np.nan
    return arr


def _is_h5_fast_dtype(dt: np.dtype) -> bool:
    return (
        dt.kind in ("i", "u", "f")
        and dt.itemsize <= 8
        and (dt.kind != "u" or dt.itemsize <= 4)
        and (dt.kind != "i" or dt.itemsize <= 4)
    )


def _get_h5_dataset_filters(dset: Any) -> list[tuple[int, tuple[int, ...]]] | None:
    try:
        plist = dset.id.get_create_plist()
        nfilt = plist.get_nfilters()
        filters: list[tuple[int, tuple[int, ...]]] = []
        for i in range(nfilt):
            fid, _flags, cd_vals, _name = plist.get_filter(i)
            if fid not in _H5_ALLOWED_FILTERS:
                return None
            filters.append((int(fid), tuple(int(v) for v in (cd_vals or ()))))
        return filters
    except Exception:
        return None


def _snapshot_h5_scale_attrs(dset: Any, var_path: str) -> dict[str, Any]:
    attrs = dset.attrs
    keys = set(attrs.keys())
    units_raw = attrs.get("units", "") if "units" in keys else ""
    if isinstance(units_raw, (bytes, np.bytes_)):
        units_str = units_raw.decode("utf-8", errors="replace")
    elif isinstance(units_raw, np.ndarray) and units_raw.size == 1:
        item = units_raw.item()
        units_str = item.decode("utf-8", errors="replace") if isinstance(item, (bytes, np.bytes_)) else str(item)
    else:
        units_str = str(units_raw or "")
    snap: dict[str, Any] = {
        "_ncattrs": keys,
        "_name": var_path.split("/")[-1],
        "_units": units_str,
    }
    for key in ("scale_factor", "add_offset", "_FillValue", "missing_value", "valid_range", "valid_min", "valid_max"):
        if key in keys:
            try:
                snap[key] = attrs[key]
            except Exception:
                pass
    return snap


def _decode_h5_chunk_bytes(
    raw_bytes: bytes,
    filter_mask: int,
    filters: list[tuple[int, tuple[int, ...]]],
    raw_dtype: np.dtype,
    chunks: tuple[int, ...],
) -> np.ndarray:
    buf: Any = raw_bytes
    for idx in range(len(filters) - 1, -1, -1):
        if (filter_mask >> idx) & 1:
            continue
        fid, cd_vals = filters[idx]
        if fid == _H5Z_FILTER_DEFLATE:
            buf = zlib.decompress(buf)
        elif fid == _H5Z_FILTER_SHUFFLE:
            esize = int(cd_vals[0]) if (cd_vals and int(cd_vals[0]) > 0) else int(raw_dtype.itemsize)
            if esize > 1:
                u8 = np.frombuffer(buf, dtype=np.uint8).reshape(esize, -1)
                buf = np.ascontiguousarray(u8.T)
    if isinstance(buf, np.ndarray):
        return buf.view(raw_dtype).reshape(chunks)
    return np.frombuffer(buf, dtype=raw_dtype).reshape(chunks)


def _open_h5_for_entry_locked(entry: dict[str, Any], file_idx: int) -> Any | None:
    """Open or retrieve cached h5py.File handle for entry[file_idx]. Caller MUST hold NC_GLOBAL_LOCK."""
    if not H5PY_AVAILABLE or entry.get("closed"):
        return None
    if entry.get("zeroInode") or entry.get("memBuf") is not None:
        return None
    unsupported: set[int] = entry.setdefault("h5UnsupportedFiles", set())
    if file_idx in unsupported:
        return None
    h5_cache: OrderedDict[int, Any] = entry.setdefault("h5Cache", OrderedDict())
    if file_idx in h5_cache:
        h5_cache.move_to_end(file_idx)
        return h5_cache[file_idx]
    paths = entry.get("paths") or []
    if not (0 <= file_idx < len(paths)):
        return None
    path = paths[file_idx]
    if mat_reader.is_mat_file(path):
        unsupported.add(file_idx)
        return None
    h5f = None
    try:
        h5f = h5py.File(path, "r")
    except Exception:
        short_p = _win_short_path(path)
        if short_p:
            try:
                h5f = h5py.File(short_p, "r")
            except Exception:
                h5f = None
    if h5f is None:
        unsupported.add(file_idx)
        return None
    h5_cache[file_idx] = h5f
    h5_cache.move_to_end(file_idx)
    while len(h5_cache) > MULTI_LRU_MAX_OPEN:
        _old_idx, old_f = h5_cache.popitem(last=False)
        try:
            old_f.close()
        except Exception:
            pass
    return h5f


def _read_h5py_direct_chunks(
    entry: dict[str, Any],
    file_idx: int,
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
    sentinel_set: set[Any] | None = None,
    strides: list[int] | None = None,
) -> tuple[np.ndarray, Any] | None:
    """
    Ultra-fast parallel HDF5 direct-chunk reader:
      1) Under NC_GLOBAL_LOCK (~1-25 ms): reads ONLY intersecting raw compressed chunks via
         `dset.id.read_direct_chunk(origin)` and snapshots dataset filters & attributes.
      2) Completely OUTSIDE NC_GLOBAL_LOCK: decompresses zlib + byte-unshuffles + masks/scales
         directly into a single preallocated float32/float64 array in parallel across CPU threads
         (zlib releases the GIL -> 10x-20x speedup on 3D/4D NetCDF4 datasets).
      Returns None on any ineligible dataset/filter so caller seamlessly falls back to netCDF4.
    """
    if not H5PY_AVAILABLE or entry.get("zeroInode") or entry.get("memBuf") is not None:
        return None

    with NC_GLOBAL_LOCK:
        if entry.get("closed"):
            raise KeyError("Session closed")
        h5f = _open_h5_for_entry_locked(entry, file_idx)
        if h5f is None:
            return None
        try:
            if var_path not in h5f:
                return None
            dset = h5f[var_path]
            if not isinstance(dset, h5py.Dataset) or dset.ndim < 1 or dset.chunks is None:
                return None
            raw_dtype = np.dtype(dset.dtype)
            if not _is_h5_fast_dtype(raw_dtype):
                return None
            filters = _get_h5_dataset_filters(dset)
            if filters is None:
                return None
            dshape = tuple(int(s) for s in dset.shape)
            chunks = tuple(int(c) for c in dset.chunks)
            ndim = len(dshape)
            if len(chunks) != ndim:
                return None

            use_f64 = bool(
                is_coord_full
                and (
                    raw_dtype == np.float64
                    or (raw_dtype.kind in ("i", "u") and raw_dtype.itemsize >= 4)
                )
            )
            target_dtype: Any = np.float64 if use_f64 else np.float32

            if starts is None or counts is None:
                req_starts = [0] * ndim
                req_stops = list(dshape)
            else:
                if len(starts) != ndim or len(counts) != ndim:
                    return None
                req_starts = [int(s) for s in starts]
                req_stops = [min(dshape[ax], int(s) + int(c)) for ax, (s, c) in enumerate(zip(starts, counts))]
            req_strides = (
                [max(1, int(st)) for st in strides]
                if (strides is not None and len(strides) == ndim)
                else [1] * ndim
            )

            out_shape = tuple(
                max(0, (req_stops[ax] - req_starts[ax] + req_strides[ax] - 1) // req_strides[ax])
                for ax in range(ndim)
            )
            if any(dim_len == 0 for dim_len in out_shape):
                return np.empty(out_shape, dtype=target_dtype), target_dtype

            # Enumerate ONLY intersecting chunks (skipping untouched chunks on strided reads!)
            ax_origins: list[list[int]] = []
            for ax in range(ndim):
                s_a, e_a, st_a, ch_a = req_starts[ax], req_stops[ax], req_strides[ax], chunks[ax]
                c_lo = (s_a // ch_a) * ch_a
                c_hi = ((e_a - 1) // ch_a + 1) * ch_a
                if st_a < ch_a:
                    ax_origins.append(list(range(c_lo, c_hi, ch_a)))
                else:
                    hits: list[int] = []
                    for org_a in range(c_lo, c_hi, ch_a):
                        k0 = 0 if org_a <= s_a else (org_a - s_a + st_a - 1) // st_a
                        if s_a + k0 * st_a < min(e_a, org_a + ch_a):
                            hits.append(org_a)
                    ax_origins.append(hits)

            attrs_snap = _snapshot_h5_scale_attrs(dset, var_path)
            fill_v = dset.fillvalue
            chunk_jobs: list[tuple[tuple[int, ...], int, bytes | None]] = []
            for org in itertools.product(*ax_origins):
                try:
                    fm, raw_bytes = dset.id.read_direct_chunk(org)
                except (OSError, RuntimeError):
                    fm, raw_bytes = 0, None
                chunk_jobs.append((org, int(fm), raw_bytes))
        except Exception:
            return None

    # Step 2: Parallel GIL-free decompression + byte-unshuffle + mask/scale OUTSIDE NC_GLOBAL_LOCK
    spec = _prepare_mask_scale_spec(attrs_snap, raw_dtype, target_dtype, sentinel_set)
    out = np.empty(out_shape, dtype=target_dtype)
    unalloc_scalar = float(_apply_mask_scale_spec(spec, np.asarray([fill_v], dtype=raw_dtype), target_dtype)[0])

    def _process_chunk(job: tuple[tuple[int, ...], int, bytes | None]) -> None:
        org, fm, raw_bytes = job
        src_sl: list[slice] = []
        dst_sl: list[slice] = []
        for ax in range(ndim):
            org_a = org[ax]
            ch_a = chunks[ax]
            s_a = req_starts[ax]
            e_a = req_stops[ax]
            st_a = req_strides[ax]
            k0 = 0 if org_a <= s_a else (org_a - s_a + st_a - 1) // st_a
            g0 = s_a + k0 * st_a
            chunk_end = min(e_a, org_a + ch_a)
            if g0 >= chunk_end:
                return
            k1 = (chunk_end - 1 - s_a) // st_a + 1
            g_last = s_a + (k1 - 1) * st_a
            src_sl.append(slice(g0 - org_a, g_last - org_a + 1, st_a))
            dst_sl.append(slice(k0, k1))

        dst_view = out[tuple(dst_sl)]
        if raw_bytes is None:
            dst_view[...] = unalloc_scalar
            return
        chunk_arr = _decode_h5_chunk_bytes(raw_bytes, fm, filters, raw_dtype, chunks)
        sub_raw = chunk_arr[tuple(src_sl)]
        _apply_mask_scale_spec(spec, sub_raw, target_dtype, out_slice=dst_view)

    if len(chunk_jobs) <= 1:
        for job in chunk_jobs:
            _process_chunk(job)
    else:
        # Consume iterator fully so any worker exception propagates cleanly
        for _ in _get_h5_executor().map(_process_chunk, chunk_jobs):
            pass

    if not spec["canSkipSentinels"]:
        out = _apply_undocumented_sentinels(out, attrs_snap, sentinel_set)
    return out, target_dtype


def _read_entry_var_raw(
    entry: dict[str, Any],
    ds_or_idx: nc.Dataset | int,
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
    sentinel_set: set[Any] | None = None,
    strides: list[int] | None = None,
) -> tuple[np.ndarray, Any]:
    """Read raw regular/strided slice preferring parallel h5py direct-chunk path with seamless netCDF4 fallback."""
    if isinstance(ds_or_idx, int) and H5PY_AVAILABLE:
        fast_res = _read_h5py_direct_chunks(
            entry, ds_or_idx, var_path, starts, counts, is_coord_full, sentinel_set, strides=strides
        )
        if fast_res is not None:
            return fast_res
    ds = _get_entry_dataset(entry, ds_or_idx) if isinstance(ds_or_idx, int) else ds_or_idx
    return _read_single_ds_var(ds, var_path, starts, counts, is_coord_full, sentinel_set, strides=strides)


def _fast_mask_and_scale(
    var_or_attrs: Any,
    raw: np.ndarray,
    target_dtype: Any,
    sentinel_set: set[Any] | None = None,
) -> np.ndarray:
    """
    Fused unmasked NumPy mask+scale fast path.
    Accepts either a NetCDF variable or a pre-snapshotted attrs dict from `_snapshot_var_scale_attrs`
    so callers can execute all NumPy work outside `NC_GLOBAL_LOCK`.
    """
    spec = _prepare_mask_scale_spec(var_or_attrs, raw.dtype, target_dtype, sentinel_set=sentinel_set)
    arr = _apply_mask_scale_spec(spec, raw, target_dtype)
    if not spec["canSkipSentinels"]:
        arr = _apply_undocumented_sentinels(arr, var_or_attrs, sentinel_set=sentinel_set)
    return arr


def _read_single_ds_var(
    ds: nc.Dataset,
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
    sentinel_set: set[Any] | None = None,
    strides: list[int] | None = None,
) -> tuple[np.ndarray, Any]:
    if starts is None or counts is None:
        slices: Any = (
            tuple(slice(None, None, int(st)) for st in strides)
            if strides and any(int(st) > 1 for st in strides)
            else slice(None)
        )
    else:
        if strides and len(strides) == len(starts):
            slices = tuple(
                slice(int(s), int(s) + int(c), max(1, int(st)))
                for s, c, st in zip(starts, counts, strides)
            )
        else:
            slices = tuple(slice(int(s), int(s) + int(c)) for s, c in zip(starts, counts))

    raw_fast: np.ndarray | None = None
    var_attrs_snap: dict[str, Any] | None = None
    target_dtype: Any = np.float32
    fallback_arr: np.ndarray | None = None

    with NC_GLOBAL_LOCK:
        _, var = resolve_group_and_var(ds, var_path)
        var_dtype = np.dtype(var.dtype) if getattr(var.dtype, "kind", None) is not None else None
        # Preserve full float64 precision for >=4-byte integer (int32/uint32/int64/uint64) and float64 coordinates
        use_f64 = bool(
            is_coord_full
            and var_dtype is not None
            and (
                var_dtype == np.float64
                or (var_dtype.kind in ("i", "u") and var_dtype.itemsize >= 4)
            )
        )
        target_dtype = np.float64 if use_f64 else np.float32
        can_fast = (
            var_dtype is not None
            and var_dtype.kind in ("i", "u", "f")
            and var_dtype.itemsize <= 8
            and (var_dtype.kind != "u" or var_dtype.itemsize <= 4)
            and (var_dtype.kind != "i" or var_dtype.itemsize <= 4)
        )
        if can_fast:
            try:
                var.set_auto_maskandscale(False)
                raw_fast = np.asarray(var[slices])
                var_attrs_snap = _snapshot_var_scale_attrs(var)
            except Exception:
                raw_fast = None
                var_attrs_snap = None
                var.set_auto_maskandscale(True)
                raw_fallback = var[slices]
                if np.ma.isMaskedArray(raw_fallback):
                    mask_fb = np.ma.getmaskarray(raw_fallback)
                    fallback_arr = np.asarray(raw_fallback.data, dtype=target_dtype).copy()
                    fallback_arr[mask_fb] = np.nan
                else:
                    fallback_arr = np.asarray(raw_fallback, dtype=target_dtype)
            finally:
                try:
                    var.set_auto_maskandscale(True)
                except Exception:
                    pass
        else:
            raw = var[slices]
            if not use_f64 and is_coord_full and np.asarray(raw).dtype == np.float64:
                target_dtype = np.float64
            if np.ma.isMaskedArray(raw):
                mask_fb = np.ma.getmaskarray(raw)
                fallback_arr = np.asarray(raw.data, dtype=target_dtype).copy()
                fallback_arr[mask_fb] = np.nan
            else:
                arr_tmp = np.asarray(raw)
                if arr_tmp.dtype.kind in ("U", "S", "O"):
                    fallback_arr = np.arange(arr_tmp.size, dtype=np.float64).reshape(arr_tmp.shape)
                    target_dtype = np.float64
                else:
                    fallback_arr = arr_tmp.astype(target_dtype, copy=False)
            if fallback_arr.dtype.kind == "f":
                nc_def = np.isclose(fallback_arr, 9.969209968386869e36, rtol=1e-5, atol=0.0)
                if np.any(nc_def):
                    fallback_arr = fallback_arr.copy()
                    fallback_arr[nc_def] = np.nan

    # Run pure-NumPy mask & scale completely OUTSIDE the HDF5 C mutex for true multi-request concurrency!
    if raw_fast is not None and var_attrs_snap is not None:
        arr = _fast_mask_and_scale(var_attrs_snap, raw_fast, target_dtype, sentinel_set=sentinel_set)
        return arr, target_dtype
    return fallback_arr, target_dtype  # type: ignore[return-value]


def _apply_lon_wrap(entry: dict[str, Any], var_path: str, arr: np.ndarray) -> np.ndarray:
    lon_wrap = entry.get("lonWrap")
    if lon_wrap is None:
        return arr
    lw_dim, lw_perm = lon_wrap
    var_norm = _normalize_var_path(var_path)
    info_m = entry["metaByName"].get(var_norm)
    if info_m and lw_dim in info_m["dimensions"]:
        lw_ax = info_m["dimensions"].index(lw_dim)
        if lw_ax < arr.ndim and arr.shape[lw_ax] == len(lw_perm):
            out = np.take(arr, lw_perm, axis=lw_ax)
            if out.ndim == 1 and (var_norm == lw_dim or var_norm.split("/")[-1] == lw_dim):
                out = _normalize_wrapped_lon_1d(out)
            return out
    return arr


def _read_var_array_binary_ex(
    entry: dict[str, Any],
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
) -> tuple[np.ndarray, str, list[int], bool]:
    """
    Read binary slice with RAM LRU caching, sub-slice cache hits, in-flight deduplication,
    and lock-free parallel HDF5 decompression (releases entry['lock'] during heavy chunk I/O
    so foreground slices never stall behind background lookahead prefetches).
    Returns (arr, dtype_name, shape, cache_hit).
    """
    var_path = _normalize_var_path(var_path)
    is_coord_full = starts is None or counts is None

    # Wait loop for in-flight deduplication when prefetch and foreground request the same slice
    while True:
        wait_event: threading.Event | None = None
        own_event: threading.Event | None = None
        slice_key: tuple[Any, ...] | None = None
        with entry["lock"]:
            _ensure_entry_open(entry)
            syn = entry.get("syntheticCoords")
            ref_info = entry["metaByName"].get(var_path)
            if ref_info is None and not (syn and var_path in syn):
                raise KeyError(f"Unknown variable: {var_path}")
            starts, counts = _validate_slice_bounds(ref_info, starts, counts, is_coord_full)

            # Fast cached return for synthetic 1D coordinates & non-time 1D coordinates
            if syn and var_path in syn:
                arr = np.asarray(syn[var_path], dtype=np.float64)
                if not is_coord_full and starts is not None and counts is not None and len(starts) == 1:
                    arr = arr[int(starts[0]) : int(starts[0]) + int(counts[0])]
                arr = np.ascontiguousarray(arr, dtype=np.float64)
                return arr, "float64", [int(s) for s in arr.shape], True

            multi = entry.get("multi")
            has_cache = entry.get("multiCache") is not None
            is_multi_time = bool(
                multi and has_cache and multi.get("timeDim") and ref_info and multi["timeDim"] in ref_info["dimensions"]
            )

            if is_multi_time:
                tdim = multi["timeDim"]
                ax = ref_info["dimensions"].index(tdim)
                offsets = list(multi["offsets"])
                file_lengths = list(multi.get("fileLengths") or [int(multi.get("tPerFile", 1))] * len(entry["paths"]))
                uniform_single = all(int(ln) == 1 for ln in file_lengths)
                t_per_file = int(multi.get("tPerFile", 1))
                total_t = int(multi["totalTime"])
                n_files = len(entry["paths"])
                t_start = 0 if is_coord_full else int(starts[ax])  # type: ignore[index]
                t_end = total_t if is_coord_full else min(total_t, t_start + int(counts[ax]))  # type: ignore[index]
                # Fast exact time coordinate for filename-dated uniform single-step or large >120-file series
                if is_coord_full and var_path == tdim:
                    dates_list = multi.get("fileDates") or []
                    if uniform_single and len(dates_list) == n_files and all(d is not None for d in dates_list):
                        recs = _get_session_time_records(entry)
                        if len(recs) == total_t:
                            arr = np.asarray([r["cfNum"] for r in recs], dtype=np.float64)
                            return np.ascontiguousarray(arr, dtype=np.float64), "float64", [int(s) for s in arr.shape], True
                    if n_files > 120:
                        recs = _get_session_time_records(entry)
                        if len(recs) == total_t:
                            arr = np.asarray([r["cfNum"] for r in recs], dtype=np.float64)
                            return np.ascontiguousarray(arr, dtype=np.float64), "float64", [int(s) for s in arr.shape], True
                    if uniform_single and n_files > 64:
                        with NC_GLOBAL_LOCK:
                            ds0 = _get_multi_dataset(entry, 0)
                            t0, _ = _read_single_ds_var(ds0, var_path, None, None, True)
                        with NC_GLOBAL_LOCK:
                            ds1 = _get_multi_dataset(entry, 1)
                            t1, _ = _read_single_ds_var(ds1, var_path, None, None, True)
                        if t0.size:
                            step = float(t1[0] - t0[0]) if t1.size else 30.0
                            arr = float(t0[0]) + np.arange(total_t, dtype=np.float64) * (step / max(1, t_per_file))
                            return np.ascontiguousarray(arr, dtype=np.float64), "float64", [int(s) for s in arr.shape], True
            elif is_coord_full and entry.get("coordCache") and var_path in entry["coordCache"]:
                arr = np.ascontiguousarray(entry["coordCache"][var_path], dtype=np.float64)
                return arr, "float64", [int(s) for s in arr.shape], True

            slice_key = (
                var_path,
                None if starts is None else tuple(int(v) for v in starts),
                None if counts is None else tuple(int(v) for v in counts),
            )
            hit = _bin_cache_get(entry, slice_key)
            if hit is not None:
                return hit[0], hit[1], hit[2], True

            inflight: dict[tuple[Any, ...], threading.Event] = entry.setdefault("inFlightSlices", {})
            existing_ev = inflight.get(slice_key)
            if existing_ev is not None:
                wait_event = existing_ev
            else:
                own_event = threading.Event()
                inflight[slice_key] = own_event
                ref_shape = list(ref_info["shape"])

        if wait_event is not None:
            wait_event.wait(timeout=60.0)
            if entry.get("closed"):
                raise KeyError("Session closed")
            continue

        # Perform heavy HDF5 / parallel decompression OUTSIDE entry["lock"]!
        try:
            if is_multi_time:
                i_lo = max(0, min(n_files - 1, bisect.bisect_right(offsets, t_start) - 1))
                i_hi = max(i_lo, min(n_files - 1, bisect.bisect_right(offsets, max(0, t_end - 1)) - 1))
                total_out_t = max(0, t_end - t_start)
                out_arr: np.ndarray | None = None
                out_dtype: Any = np.float32
                write_off = 0
                single_file_read = (i_lo == i_hi)
                for i in range(i_lo, i_hi + 1):
                    f0, f1 = offsets[i], offsets[i + 1]
                    ov0, ov1 = max(t_start, f0), min(t_end, f1)
                    if ov1 <= ov0:
                        continue
                    local_s = list(starts) if starts is not None else [0] * len(ref_shape)
                    local_c = list(counts) if counts is not None else list(ref_shape)
                    local_s[ax] = ov0 - f0
                    local_c[ax] = ov1 - ov0
                    part, dt = _read_entry_ds_var(entry, i, var_path, local_s, local_c, is_coord_full)
                    out_dtype = dt
                    if single_file_read:
                        out_arr = np.ascontiguousarray(part, dtype=dt)
                        break
                    if out_arr is None:
                        out_shape = list(part.shape)
                        out_shape[ax] = total_out_t
                        out_arr = np.empty(out_shape, dtype=dt)
                    n_step = int(part.shape[ax])
                    dst_sl: list[Any] = [slice(None)] * out_arr.ndim
                    dst_sl[ax] = slice(write_off, write_off + n_step)
                    out_arr[tuple(dst_sl)] = part
                    write_off += n_step
                if out_arr is None:
                    out_arr = np.empty((0,), dtype=np.float32)
                arr = np.ascontiguousarray(out_arr, dtype=out_dtype)
                dtype_name = "float64" if out_dtype == np.float64 else "float32"
                shape = [int(s) for s in arr.shape]
            else:
                arr, target_dtype = _read_entry_ds_var(entry, 0, var_path, starts, counts, is_coord_full)
                arr = np.ascontiguousarray(arr)
                shape = [int(s) for s in arr.shape]
                dtype_name = "float64" if target_dtype == np.float64 else "float32"

            with entry["lock"]:
                if entry.get("closed"):
                    raise KeyError("Session closed")
                _bin_cache_put(entry, slice_key, arr, dtype_name, shape)
            return arr, dtype_name, shape, False
        finally:
            with entry["lock"]:
                inflight_now = entry.get("inFlightSlices")
                if isinstance(inflight_now, dict) and slice_key is not None and inflight_now.get(slice_key) is own_event:
                    inflight_now.pop(slice_key, None)
            if own_event is not None:
                own_event.set()


def read_var_array_binary(entry: dict[str, Any], var_path: str, starts: list[int] | None, counts: list[int] | None) -> tuple[np.ndarray, str, list[int]]:
    arr, dtype_name, shape, _hit = _read_var_array_binary_ex(entry, var_path, starts, counts)
    return arr, dtype_name, shape


def _ensure_prefetch_worker(entry: dict[str, Any]) -> None:
    if entry.get("prefetchThread") is not None:
        return
    pf_lock = threading.Lock()
    pf_cond = threading.Condition(pf_lock)
    pf_queue: deque[tuple[int, str, list[int] | None, list[int] | None]] = deque()
    entry["prefetchLock"] = pf_lock
    entry["prefetchCond"] = pf_cond
    entry["prefetchQueue"] = pf_queue
    entry["prefetchGen"] = 0

    def _worker() -> None:
        while True:
            with pf_cond:
                while not entry.get("closed") and not pf_queue:
                    pf_cond.wait(timeout=1.0)
                if entry.get("closed"):
                    return
                if not pf_queue:
                    continue
                item_gen, vname, st, cnt = pf_queue.popleft()
                cur_gen = int(entry.get("prefetchGen", 0))
            if item_gen != cur_gen or entry.get("closed"):
                continue
            try:
                _read_var_array_binary_ex(entry, vname, st, cnt)
            except Exception:
                # Best-effort background prefetch
                pass

    t = threading.Thread(target=_worker, daemon=True, name="pelagic-prefetch")
    entry["prefetchThread"] = t
    t.start()


def enqueue_prefetch_slices(
    entry: dict[str, Any],
    var_name: str,
    slices_req: list[dict[str, Any]],
    replace_queue: bool = False,
) -> dict[str, Any]:
    """Queue up to 16 lookahead slices for non-blocking background RAM pre-warming."""
    var_norm = _normalize_var_path(var_name)
    with entry["lock"]:
        _ensure_entry_open(entry)
        ref_info = entry["metaByName"].get(var_norm)
        if ref_info is None:
            raise KeyError(f"Unknown variable: {var_norm}")
        _ensure_prefetch_worker(entry)
        validated: list[tuple[list[int] | None, list[int] | None]] = []
        already_cached = 0
        for item in slices_req[:16]:
            if not isinstance(item, dict):
                continue
            st = item.get("starts")
            cnt = item.get("counts")
            st_c, cnt_c = _validate_slice_bounds(ref_info, st, cnt, st is None or cnt is None)
            skey = (
                var_norm,
                None if st_c is None else tuple(int(v) for v in st_c),
                None if cnt_c is None else tuple(int(v) for v in cnt_c),
            )
            if _bin_cache_get(entry, skey) is not None:
                already_cached += 1
            else:
                validated.append((st_c, cnt_c))
        cached_count = len(entry.get("binSliceCache") or {})

    pf_cond: threading.Condition = entry["prefetchCond"]
    pf_queue: deque[Any] = entry["prefetchQueue"]
    with pf_cond:
        if replace_queue:
            entry["prefetchGen"] = int(entry.get("prefetchGen", 0)) + 1
            pf_queue.clear()
        gen = int(entry.get("prefetchGen", 0))
        for st_c, cnt_c in validated:
            if len(pf_queue) < 24:
                pf_queue.append((gen, var_norm, st_c, cnt_c))
        if validated:
            pf_cond.notify_all()
    return {
        "queued": len(validated),
        "alreadyCached": already_cached,
        "cachedCount": cached_count,
    }


def _detect_lon_wrap_perm(ds: nc.Dataset) -> tuple[str, np.ndarray] | None:
    """Detect non-monotonic longitude coordinate crossing ±180° (e.g. [0.5..179.5, -179.5..-0.5]
    or [0..180, -170..-10]) and return (dim_name, argsort_perm) to restore monotonic [-180..180] order."""
    for dname in ds.dimensions.keys():
        if dname.lower() not in ("lon", "longitude", "long", "xlon"):
            continue
        if dname not in ds.variables:
            continue
        v = ds.variables[dname]
        if v.ndim != 1 or len(v) < 20:
            continue
        try:
            vals = np.asarray(v[:], dtype=np.float64)
            if not np.all(np.isfinite(vals)):
                continue
            diffs = np.diff(vals)
            # Trigger strictly on a wrap jump crossing ±180°
            if np.any(diffs < -180.0) and float(vals.min()) >= -185.0 and float(vals.max()) <= 185.0:
                has_neg180 = bool(np.any(np.isclose(vals, -180.0, atol=1e-6)))
                wrapped = ((vals + 180.0) % 360.0) - 180.0
                if has_neg180:
                    # Keep +180.0 at eastern end when -180.0 already exists
                    wrapped = np.where(np.isclose(vals, 180.0, atol=1e-6), 180.0, wrapped)
                perm = np.argsort(wrapped, kind="stable")
                return dname, perm
        except Exception:
            continue
    return None


def _find_profile_axes(dims: list[str]) -> tuple[int, int]:
    low = [d.lower() for d in dims]
    prof_ax = next((i for i, d in enumerate(low) if d in ("n_prof", "n_stations", "station", "profile", "n_casts")), -1)
    lev_ax = next((i for i, d in enumerate(low) if d in ("n_levels", "n_level", "n_samples", "depth", "z", "pres", "lev")), -1)
    return prof_ax, lev_ax


def _find_1d_coord_var(ds: nc.Dataset, prof_dim: str, candidates: tuple[str, ...]) -> str | None:
    low_map = {k.lower(): k for k in ds.variables.keys()}
    for c in candidates:
        vn = low_map.get(c.lower())
        if vn is not None:
            v = ds.variables[vn]
            if v.ndim == 1 and prof_dim in v.dimensions:
                return vn
    return None


def _find_depth_matrix_var(ds: nc.Dataset, prof_dim: str, lev_dim: str, var_name: str) -> str | None:
    low_map = {k.lower(): k for k in ds.variables.keys()}
    prefer_adj = var_name.upper().endswith("_ADJUSTED")
    cands = (
        ("pres_adjusted", "pres", "deph_corrected", "deph", "depth_adjusted", "depth", "pressure")
        if prefer_adj
        else ("pres", "pres_adjusted", "deph_corrected", "deph", "depth", "pressure")
    )
    for c in cands:
        vn = low_map.get(c)
        if vn is not None:
            v = ds.variables[vn]
            if prof_dim in v.dimensions and lev_dim in v.dimensions and v.ndim == 2:
                return vn
    # Priority 2: 1D depth/pressure variable indexed by lev_dim (e.g. EN4/WOD DEPTH(N_LEVELS))
    for c in cands:
        vn = low_map.get(c)
        if vn is not None:
            v = ds.variables[vn]
            if v.ndim == 1 and tuple(v.dimensions) == (lev_dim,):
                return vn
    # Fallback 1D level array matching dimension name
    if lev_dim in ds.variables and ds.variables[lev_dim].ndim == 1:
        return lev_dim
    return None


def _read_profile_row(ds: nc.Dataset, vname: str, prof_ax: int, lev_ax: int, pi: int) -> np.ndarray:
    v = ds.variables[vname]
    if v.ndim == 1:
        arr, _ = _read_single_ds_var(ds, vname, None, None, False)
        return np.asarray(arr, dtype=np.float32).ravel()
    sl = [0, 0]
    counts = [1, 1]
    sl[prof_ax] = pi
    counts[prof_ax] = 1
    sl[lev_ax] = 0
    counts[lev_ax] = v.shape[lev_ax]
    arr, _ = _read_single_ds_var(ds, vname, sl, counts, False)
    return np.asarray(arr, dtype=np.float32).ravel()


def _read_char_label(ds: nc.Dataset, vname: str | None, pi: int) -> str:
    if not vname or vname not in ds.variables:
        return ""
    try:
        v = ds.variables[vname]
        raw = v[pi]
        if hasattr(raw, "tobytes"):
            return raw.tobytes().decode("utf-8", errors="ignore").replace("\x00", "").strip()
        if isinstance(raw, (np.ndarray, list, tuple)):
            return "".join(
                (x.decode("utf-8", errors="ignore") if isinstance(x, (bytes, np.bytes_)) else str(x))
                for x in np.asarray(raw).ravel().tolist()
            ).strip()
        return str(raw).strip()
    except Exception:
        return ""


_GOOD_QC_STRS = frozenset({"1", "2", "5", "8"})
_GOOD_QC_BYTES = (b"1", b"2", b"5", b"8")
_GOOD_QC_INTS = (1, 2, 5, 8)


def _parse_qc_good_mask(raw_qc: Any) -> np.ndarray:
    """Return boolean mask True where Argo/EN4/WOD QC flags are in {'1','2','5','8'} (good/probably good/changed/estimated)."""
    masked_bad: np.ndarray | None = None
    if np.ma.isMaskedArray(raw_qc):
        masked_bad = np.ma.getmaskarray(raw_qc)
        arr = np.asarray(raw_qc.data)
    else:
        arr = np.asarray(raw_qc)

    if arr.dtype.kind in ("i", "u"):
        good = np.isin(arr, _GOOD_QC_INTS)
    elif arr.dtype.kind == "f":
        good = np.isfinite(arr) & np.isin(np.round(arr).astype(np.int64, copy=False), _GOOD_QC_INTS)
    elif arr.dtype.kind == "S" and arr.dtype.itemsize == 1:
        good = np.isin(arr, _GOOD_QC_BYTES)
    elif arr.dtype.kind == "U" and arr.dtype.itemsize == 4:
        good = np.isin(arr, list(_GOOD_QC_STRS))
    else:
        flat = arr.ravel().tolist()
        out_flags = []
        for x in flat:
            if isinstance(x, (bytes, np.bytes_)):
                s = x.decode("utf-8", errors="ignore").replace("\x00", "").strip()
            else:
                s = str(x).replace("\x00", "").strip()
            out_flags.append(s in _GOOD_QC_STRS)
        good = np.asarray(out_flags, dtype=bool).reshape(arr.shape)

    if masked_bad is not None and masked_bad.shape == good.shape:
        good = good & (~masked_bad)
    return good


def _find_qc_var_2d(ds: nc.Dataset, var_name: str, prof_dim: str, lev_dim: str) -> str | None:
    low_map = {k.lower(): k for k in ds.variables.keys()}
    cand = low_map.get(f"{var_name.lower()}_qc")
    if cand is not None:
        v = ds.variables[cand]
        if v.ndim == 2 and prof_dim in v.dimensions and lev_dim in v.dimensions:
            return cand
    return None


def _read_qc_row(ds: nc.Dataset, qc_var: str, prof_ax: int, lev_ax: int, pi: int) -> np.ndarray:
    v = ds.variables[qc_var]
    sl = [slice(None), slice(None)]
    sl[prof_ax] = pi
    raw = v[tuple(sl)]
    return _parse_qc_good_mask(raw).ravel()


def _pick_shallowest_surface_val(vals_row: np.ndarray, depths_row: np.ndarray | None) -> float | None:
    """Pick surface value at shallowest finite depth (argmin of PRES/DEPTH) instead of index 0."""
    fin_v = np.isfinite(vals_row)
    if not np.any(fin_v):
        return None
    if depths_row is not None and depths_row.size == vals_row.size:
        both = fin_v & np.isfinite(depths_row)
        if np.any(both):
            idx_both = np.flatnonzero(both)
            shallow_pos = idx_both[int(np.argmin(depths_row[idx_both]))]
            return round(float(vals_row[shallow_pos]), 4)
    first_idx = int(np.flatnonzero(fin_v)[0])
    return round(float(vals_row[first_idx]), 4)


def query_profile_table(entry: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    """Adaptive query engine for Argo / BGC-Argo (DOXY_ADJUSTED) / EN4 / GTSPP profile_table files.
    Releases NC_GLOBAL_LOCK after HDF5 reads so statistical/interpolation loops don't block other sessions."""
    action = str(body.get("action", "summary")).lower()
    req_var = str(body.get("variable", "")).strip()
    filter_qc = bool(body.get("filterQc", True))

    with entry["lock"]:
        _ensure_entry_open(entry)

        # Phase 1: Read required HDF5 metadata & raw slices under NC_GLOBAL_LOCK, then release it
        with NC_GLOBAL_LOCK:
            ds = _get_entry_dataset(entry, 0)
            profile_vars: list[dict[str, Any]] = []
            chosen_info = None
            for vn, var in ds.variables.items():
                if var.ndim != 2 or var.dtype is str or not isinstance(var.dtype, np.dtype) or not np.issubdtype(var.dtype, np.number):
                    continue
                p_ax, l_ax = _find_profile_axes(list(var.dimensions))
                if p_ax < 0 or l_ax < 0:
                    continue
                up = vn.upper()
                if up.endswith(("_QC", "_ERROR", "_DPRES", "_FLAG")):
                    continue
                if up in ("PRES", "PRES_ADJUSTED", "DEPH", "DEPH_CORRECTED", "DEPTH", "DEPTH_ADJUSTED", "PRESSURE"):
                    continue
                entry_info = {
                    "name": vn,
                    "units": str(getattr(var, "units", "") or ""),
                    "longName": str(getattr(var, "long_name", "") or vn),
                    "shape": [int(s) for s in var.shape],
                    "dimensions": list(var.dimensions),
                    "profAx": p_ax,
                    "levAx": l_ax,
                }
                profile_vars.append(entry_info)
                if vn == req_var:
                    chosen_info = entry_info

            if not profile_vars:
                raise ValueError("No plottable profile variables found in dataset")
            if chosen_info is None:
                for pref in ("DOXY_ADJUSTED", "TEMP_ADJUSTED", "PSAL_ADJUSTED", "DOXY", "TEMP", "PSAL"):
                    hit = next((x for x in profile_vars if x["name"].upper() == pref), None)
                    if hit:
                        chosen_info = hit
                        break
                if chosen_info is None:
                    chosen_info = profile_vars[0]

            var_name = chosen_info["name"]
            prof_ax = chosen_info["profAx"]
            lev_ax = chosen_info["levAx"]
            prof_dim = chosen_info["dimensions"][prof_ax]
            lev_dim = chosen_info["dimensions"][lev_ax]
            n_prof = int(chosen_info["shape"][prof_ax])
            n_lev = int(chosen_info["shape"][lev_ax])

            lon_var = _find_1d_coord_var(ds, prof_dim, ("LONGITUDE", "LON", "XLON"))
            lat_var = _find_1d_coord_var(ds, prof_dim, ("LATITUDE", "LAT", "XLAT"))
            time_var = _find_1d_coord_var(ds, prof_dim, ("JULD", "JULD_LOCATION", "TIME", "DATE_TIME"))
            cyc_var = _find_1d_coord_var(ds, prof_dim, ("CYCLE_NUMBER", "STATION_ID"))
            plat_var = next((k for k in ds.variables if k.lower() in ("platform_number", "wmo_inst_type") and prof_dim in ds.variables[k].dimensions), None)
            depth_var = _find_depth_matrix_var(ds, prof_dim, lev_dim, var_name)
            depth_unit = str(getattr(ds.variables[depth_var], "units", "") or "dbar") if depth_var else "index"
            depth_ndim = int(ds.variables[depth_var].ndim) if depth_var else 0
            depth_p_ax, depth_l_ax = (-1, -1)
            if depth_var and depth_ndim == 2:
                depth_p_ax, depth_l_ax = _find_profile_axes(list(ds.variables[depth_var].dimensions))

            var_qc_var = _find_qc_var_2d(ds, var_name, prof_dim, lev_dim) if filter_qc else None
            var_qc_p_ax, var_qc_l_ax = (-1, -1)
            if var_qc_var:
                var_qc_p_ax, var_qc_l_ax = _find_profile_axes(list(ds.variables[var_qc_var].dimensions))
            pos_qc_var = _find_1d_coord_var(ds, prof_dim, ("POSITION_QC",)) if filter_qc else None

            lons = np.asarray(_read_single_ds_var(ds, lon_var, None, None, True)[0], dtype=np.float64).ravel().copy() if lon_var else np.full(n_prof, np.nan)
            lats = np.asarray(_read_single_ds_var(ds, lat_var, None, None, True)[0], dtype=np.float64).ravel().copy() if lat_var else np.full(n_prof, np.nan)
            cycs = np.asarray(_read_single_ds_var(ds, cyc_var, None, None, True)[0], dtype=np.float64).ravel() if cyc_var else None

            if pos_qc_var:
                pos_good = _parse_qc_good_mask(ds.variables[pos_qc_var][:]).ravel()
                if pos_good.size == lons.size:
                    lons[~pos_good] = np.nan
                    lats[~pos_good] = np.nan

            t_raw: np.ndarray | None = None
            t_units = ""
            t_cal = "standard"
            if time_var:
                tv = ds.variables[time_var]
                t_raw = np.asarray(_read_single_ds_var(ds, time_var, None, None, True)[0], dtype=np.float64).ravel()
                t_units = str(getattr(tv, "units", "") or "")
                t_cal = str(getattr(tv, "calendar", "") or "standard")

            depth_1d: np.ndarray | None = None
            if depth_var and depth_ndim == 1:
                depth_1d = np.asarray(_read_single_ds_var(ds, depth_var, None, None, False)[0], dtype=np.float32).ravel()

            if action == "profile":
                pi = max(0, min(n_prof - 1, int(body.get("profIdx", 0))))
                val_row = _read_profile_row(ds, var_name, prof_ax, lev_ax, pi)
                qc_row = _read_qc_row(ds, var_qc_var, var_qc_p_ax, var_qc_l_ax, pi) if (var_qc_var and var_qc_p_ax >= 0) else None
                if depth_var and depth_ndim == 2 and depth_p_ax >= 0 and depth_l_ax >= 0:
                    dep_row = _read_profile_row(ds, depth_var, depth_p_ax, depth_l_ax, pi)
                elif depth_1d is not None:
                    dep_row = depth_1d
                else:
                    dep_row = np.arange(n_lev, dtype=np.float32)
                plat_str = _read_char_label(ds, plat_var, pi)
            elif action == "section":
                sort_by = str(body.get("sortBy", "index")).lower()
                max_p = 160
                idx_all = np.arange(n_prof, dtype=np.int32)
                if sort_by == "lat" and lat_var:
                    valid = np.isfinite(lats)
                    order = np.argsort(np.where(valid, lats, 1e9))
                    idx_all = order[valid[order]]
                elif sort_by == "lon" and lon_var:
                    valid = np.isfinite(lons)
                    order = np.argsort(np.where(valid, lons, 1e9))
                    idx_all = order[valid[order]]
                elif pos_qc_var:
                    valid = np.isfinite(lats) & np.isfinite(lons)
                    idx_all = idx_all[valid]
                if idx_all.size > max_p:
                    pick_pos = np.linspace(0, idx_all.size - 1, max_p).round().astype(int)
                    idx_all = idx_all[pick_pos]
                sec_vals: list[np.ndarray] = []
                sec_qcs: list[np.ndarray | None] = []
                sec_deps: list[np.ndarray] = []
                for pi_i in idx_all.tolist():
                    sec_vals.append(_read_profile_row(ds, var_name, prof_ax, lev_ax, int(pi_i)))
                    sec_qcs.append(
                        _read_qc_row(ds, var_qc_var, var_qc_p_ax, var_qc_l_ax, int(pi_i))
                        if (var_qc_var and var_qc_p_ax >= 0)
                        else None
                    )
                    if depth_var and depth_ndim == 2 and depth_p_ax >= 0 and depth_l_ax >= 0:
                        sec_deps.append(_read_profile_row(ds, depth_var, depth_p_ax, depth_l_ax, int(pi_i)))
                    elif depth_1d is not None:
                        sec_deps.append(depth_1d)
                    else:
                        sec_deps.append(np.arange(n_lev, dtype=np.float32))
            else:
                max_stations = 1200
                if n_prof <= max_stations:
                    s_idx = np.arange(n_prof, dtype=np.int32)
                else:
                    s_idx = np.linspace(0, n_prof - 1, max_stations).round().astype(np.int32)
                batch_full = bool(n_prof <= 2000 and len(s_idx) == n_prof)
                sum_vals_rows: list[np.ndarray] = []
                sum_qc_rows: list[np.ndarray | None] = []
                sum_dep_rows: list[np.ndarray | None] = []
                if batch_full:
                    arr_all, _ = _read_single_ds_var(ds, var_name, None, None, False)
                    val_mat = np.asarray(arr_all if prof_ax == 0 else arr_all.T, dtype=np.float32)
                    qc_mat: np.ndarray | None = None
                    if var_qc_var and var_qc_p_ax >= 0:
                        raw_qc_all = ds.variables[var_qc_var][:]
                        qm = _parse_qc_good_mask(raw_qc_all)
                        qc_mat = qm if var_qc_p_ax == 0 else qm.T
                    dep_mat: np.ndarray | None = None
                    if depth_var and depth_ndim == 2 and depth_p_ax >= 0:
                        d_all, _ = _read_single_ds_var(ds, depth_var, None, None, False)
                        dep_mat = np.asarray(d_all if depth_p_ax == 0 else d_all.T, dtype=np.float32)
                    for k_i in range(n_prof):
                        sum_vals_rows.append(val_mat[k_i])
                        sum_qc_rows.append(qc_mat[k_i] if qc_mat is not None else None)
                        sum_dep_rows.append(dep_mat[k_i] if dep_mat is not None else depth_1d)
                else:
                    for pi_i in s_idx.tolist():
                        sum_vals_rows.append(_read_profile_row(ds, var_name, prof_ax, lev_ax, int(pi_i)))
                        sum_qc_rows.append(
                            _read_qc_row(ds, var_qc_var, var_qc_p_ax, var_qc_l_ax, int(pi_i))
                            if (var_qc_var and var_qc_p_ax >= 0)
                            else None
                        )
                        if depth_var and depth_ndim == 2 and depth_p_ax >= 0 and depth_l_ax >= 0:
                            sum_dep_rows.append(_read_profile_row(ds, depth_var, depth_p_ax, depth_l_ax, int(pi_i)))
                        else:
                            sum_dep_rows.append(depth_1d)

        # Phase 2: Pure Python / NumPy QC masking, date decoding, stats & interpolation (NC_GLOBAL_LOCK released!)
        def _apply_qc_to_row(vals: np.ndarray, qc_mask: np.ndarray | None) -> np.ndarray:
            if qc_mask is None or qc_mask.size != vals.size:
                return vals
            out = vals.astype(np.float32, copy=True)
            out[~qc_mask] = np.nan
            return out

        def _decode_indices_dates(indices: list[int]) -> dict[int, str]:
            if t_raw is None or not indices:
                return {idx: f"#{idx + 1}" for idx in indices}
            raw_vals = [float(t_raw[idx]) if idx < t_raw.size else float("nan") for idx in indices]
            decs = _decode_time_values(raw_vals, t_units, t_cal)
            return {idx: (decs[k] if k < len(decs) else "") for k, idx in enumerate(indices)}

        def _build_curve_from_arrays(
            pi_i: int, vals_raw: np.ndarray, qc_mask: np.ndarray | None, dep_arr: np.ndarray, date_str: str, plat_label: str
        ) -> dict[str, Any]:
            vals = _apply_qc_to_row(vals_raw, qc_mask)
            pts_d: list[float] = []
            pts_v: list[float] = []
            for dd, vv in zip(dep_arr.tolist(), vals.tolist()):
                if math.isfinite(dd) and math.isfinite(vv):
                    pts_d.append(round(float(dd), 3))
                    pts_v.append(round(float(vv), 5))
            order = sorted(range(len(pts_d)), key=lambda idx_k: pts_d[idx_k])
            pts_d = [pts_d[idx_k] for idx_k in order]
            pts_v = [pts_v[idx_k] for idx_k in order]
            return {
                "profIdx": int(pi_i),
                "lon": round(float(lons[pi_i]), 4) if pi_i < lons.size and math.isfinite(lons[pi_i]) else None,
                "lat": round(float(lats[pi_i]), 4) if pi_i < lats.size and math.isfinite(lats[pi_i]) else None,
                "date": date_str,
                "cycle": int(cycs[pi_i]) if cycs is not None and pi_i < cycs.size and math.isfinite(cycs[pi_i]) else int(pi_i) + 1,
                "platform": plat_label,
                "depths": pts_d,
                "values": pts_v,
                "min": round(min(pts_v), 4) if pts_v else None,
                "max": round(max(pts_v), 4) if pts_v else None,
                "mean": round(sum(pts_v) / len(pts_v), 4) if pts_v else None,
                "count": len(pts_v),
            }

        if action == "profile":
            date_map = _decode_indices_dates([pi])
            return {
                "variable": var_name,
                "units": chosen_info["units"],
                "depthVar": depth_var,
                "depthUnit": depth_unit,
                "profile": _build_curve_from_arrays(pi, val_row, qc_row, dep_row, date_map.get(pi, ""), plat_str),
            }

        if action == "section":
            max_z = 80
            idx_list = [int(x) for x in idx_all.tolist()]
            date_map = _decode_indices_dates(idx_list)

            # Build all profile curves & scan ALL selected stations (including 1D depth_var!) for z_min/z_max
            curves: list[dict[str, Any]] = []
            z_mins: list[float] = []
            z_maxs: list[float] = []
            if depth_1d is not None:
                d1_fin = depth_1d[np.isfinite(depth_1d)]
                if d1_fin.size:
                    z_mins.append(float(d1_fin.min()))
                    z_maxs.append(float(d1_fin.max()))
            for k_i, pi_i in enumerate(idx_list):
                pc = _build_curve_from_arrays(pi_i, sec_vals[k_i], sec_qcs[k_i], sec_deps[k_i], date_map.get(pi_i, ""), "")
                curves.append(pc)
                if depth_1d is None:
                    d_fin = sec_deps[k_i][np.isfinite(sec_deps[k_i])]
                    if d_fin.size:
                        z_mins.append(float(d_fin.min()))
                        z_maxs.append(float(d_fin.max()))
            if z_mins and z_maxs:
                z_min = min(z_mins)
                z_max = max(z_maxs)
                if z_max <= z_min:
                    z_max = z_min + 1.0
            else:
                z_min, z_max = 0.0, float(max(1, n_lev - 1))

            z_grid = np.linspace(z_min, z_max, max_z)
            grid_vals: list[list[float | None]] = []
            x_labels: list[str] = []
            x_indices: list[int] = []
            all_vals: list[float] = []
            for pi_i, pc in zip(idx_list, curves):
                x_indices.append(pi_i)
                if sort_by == "lat" and pc["lat"] is not None:
                    x_labels.append(f"{pc['lat']:.1f}°")
                elif sort_by == "lon" and pc["lon"] is not None:
                    x_labels.append(f"{pc['lon']:.1f}°")
                else:
                    x_labels.append(pc["date"][:10] if pc["date"] else f"#{pi_i + 1}")
                if len(pc["depths"]) >= 2:
                    interp = np.interp(z_grid, pc["depths"], pc["values"], left=np.nan, right=np.nan)
                    row_out = [None if not math.isfinite(float(x)) else round(float(x), 3) for x in interp.tolist()]
                    all_vals.extend(float(x) for x in interp.tolist() if math.isfinite(float(x)))
                else:
                    row_out = [None] * max_z
                grid_vals.append(row_out)
            v_min = round(min(all_vals), 3) if all_vals else 0.0
            v_max = round(max(all_vals), 3) if all_vals else 1.0
            return {
                "variable": var_name,
                "units": chosen_info["units"],
                "depthUnit": depth_unit,
                "sortBy": sort_by,
                "zGrid": [round(float(z), 2) for z in z_grid.tolist()],
                "xLabels": x_labels,
                "xIndices": x_indices,
                "grid": grid_vals,
                "minVal": v_min,
                "maxVal": v_max,
            }

        # Default: summary (decode dates for ALL sampled stations even when n_prof > 2000!)
        s_list = [int(x) for x in s_idx.tolist()]
        date_map = _decode_indices_dates(s_list)
        surf_vals: list[float | None] = []
        all_fin_chunks: list[np.ndarray] = []
        filtered_rows: list[np.ndarray] = []
        for k_i in range(len(s_list)):
            clean_row = _apply_qc_to_row(sum_vals_rows[k_i], sum_qc_rows[k_i])
            filtered_rows.append(clean_row)
            surf_vals.append(_pick_shallowest_surface_val(clean_row, sum_dep_rows[k_i]))
            fin = clean_row[np.isfinite(clean_row)]
            if fin.size:
                all_fin_chunks.append(fin)
        if all_fin_chunks:
            cat = np.concatenate(all_fin_chunks)
            v_min = round(float(np.min(cat)), 4)
            v_p2 = round(float(np.percentile(cat, 2)), 4)
            v_p98 = round(float(np.percentile(cat, 98)), 4)
            v_max = round(float(np.max(cat)), 4)
        else:
            v_min = v_p2 = v_p98 = v_max = None

        stations: list[dict[str, Any]] = []
        s_idx_to_pos = {pi_i: k_i for k_i, pi_i in enumerate(s_list)}
        for k_i, pi_i in enumerate(s_list):
            lo = float(lons[pi_i]) if pi_i < lons.size and math.isfinite(lons[pi_i]) else None
            la = float(lats[pi_i]) if pi_i < lats.size and math.isfinite(lats[pi_i]) else None
            if lo is None or la is None:
                continue
            stations.append({
                "idx": pi_i,
                "lon": round(lo, 4),
                "lat": round(la, 4),
                "val": surf_vals[k_i],
                "date": date_map.get(pi_i, "")[:10],
                "cycle": int(cycs[pi_i]) if cycs is not None and pi_i < cycs.size and math.isfinite(cycs[pi_i]) else pi_i + 1,
            })

        init_idx = max(0, min(n_prof - 1, int(body.get("profIdx", 0))))
        if stations and init_idx == 0 and stations[0]["val"] is None:
            first_valid = next((s["idx"] for s in stations if s["val"] is not None), stations[0]["idx"])
            init_idx = first_valid

        init_plat = ""
        if init_idx in s_idx_to_pos:
            pos_k = s_idx_to_pos[init_idx]
            init_vals = sum_vals_rows[pos_k]
            init_qc = sum_qc_rows[pos_k]
            init_dep = sum_dep_rows[pos_k] if sum_dep_rows[pos_k] is not None else np.arange(n_lev, dtype=np.float32)
            init_date = date_map.get(init_idx, "")
            if plat_var:
                with NC_GLOBAL_LOCK:
                    ds_p = _get_entry_dataset(entry, 0)
                    init_plat = _read_char_label(ds_p, plat_var, init_idx)
        else:
            with NC_GLOBAL_LOCK:
                ds_p = _get_entry_dataset(entry, 0)
                init_vals = _read_profile_row(ds_p, var_name, prof_ax, lev_ax, init_idx)
                init_qc = _read_qc_row(ds_p, var_qc_var, var_qc_p_ax, var_qc_l_ax, init_idx) if (var_qc_var and var_qc_p_ax >= 0) else None
                if depth_var and depth_ndim == 2 and depth_p_ax >= 0 and depth_l_ax >= 0:
                    init_dep = _read_profile_row(ds_p, depth_var, depth_p_ax, depth_l_ax, init_idx)
                elif depth_1d is not None:
                    init_dep = depth_1d
                else:
                    init_dep = np.arange(n_lev, dtype=np.float32)
                init_plat = _read_char_label(ds_p, plat_var, init_idx)
            init_date = _decode_indices_dates([init_idx]).get(init_idx, "")

        return {
            "variable": var_name,
            "units": chosen_info["units"],
            "longName": chosen_info["longName"],
            "depthVar": depth_var,
            "depthUnit": depth_unit,
            "nProf": n_prof,
            "nLevels": n_lev,
            "downsampled": n_prof > max_stations,
            "variables": profile_vars,
            "stations": stations,
            "stats": {"min": v_min, "p2": v_p2, "p98": v_p98, "max": v_max},
            "initialProfile": _build_curve_from_arrays(init_idx, init_vals, init_qc, init_dep, init_date, init_plat),
        }


class FastTCPServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], handler_class: Any, out_dir: Path, token: str, store: SessionStore) -> None:
        self.out_dir = out_dir.resolve()
        self.token = token
        self.store = store
        super().__init__(server_address, handler_class)

    def get_request(self) -> tuple[socket.socket, Any]:
        sock, addr = super().get_request()
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        return sock, addr

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def _normalize_lon_mask(lons: np.ndarray, lon_min: float, lon_max: float) -> np.ndarray:
    """Boolean mask on 1D longitudes supporting both -180..180 and 0..360 and antimeridian wrap (lon_min > lon_max)."""
    def _wrap180(a: np.ndarray) -> np.ndarray:
        return ((a + 180.0) % 360.0) - 180.0
    l180 = _wrap180(np.asarray(lons, dtype=np.float64))
    lo = float(((lon_min + 180.0) % 360.0) - 180.0)
    hi = float(((lon_max + 180.0) % 360.0) - 180.0)
    # Only treat as full globe when (lon_max - lon_min) >= 359.5 (NOT abs, so narrow antimeridian bands like 179.8..-179.8 stay narrow!)
    if (lon_max - lon_min) >= 359.5:
        return np.ones(l180.shape, dtype=bool)
    if lo <= hi:
        return (l180 >= lo) & (l180 <= hi)
    return (l180 >= lo) | (l180 <= hi)


def inspect_multi_files(file_paths: list[str]) -> dict[str, Any]:
    """Fast pre-merge metadata preview: file count, variable intersection, time span, missing months, grid consistency."""
    resolved = sorted([os.path.abspath(p) for p in file_paths if isinstance(p, str) and p.strip()], key=_natural_sort_key)
    resolved = [p for p in resolved if os.path.isfile(p)]
    if not resolved:
        raise ValueError("No readable NetCDF files found")
    kept, skipped, dates = _group_consistent_multi_files(resolved)
    missing_months: list[str] = []
    valid_dates = [d for d in dates if d is not None]
    time_start = None
    time_end = None
    if valid_dates:
        ym_sorted = sorted({(y, m) for (y, m, _d) in valid_dates})
        time_start = f"{ym_sorted[0][0]:04d}-{ym_sorted[0][1]:02d}"
        time_end = f"{ym_sorted[-1][0]:04d}-{ym_sorted[-1][1]:02d}"
        if len(ym_sorted) >= 2:
            ym_set = set(ym_sorted)
            y0, m0 = ym_sorted[0]
            y1, m1 = ym_sorted[-1]
            span_months = (y1 - y0) * 12 + (m1 - m0)
            if 0 < span_months <= 2400:
                cur_y, cur_m = y0, m0
                while (cur_y, cur_m) <= (y1, m1) and len(missing_months) < 100:
                    if (cur_y, cur_m) not in ym_set:
                        missing_months.append(f"{cur_y:04d}-{cur_m:02d}")
                    cur_m += 1
                    if cur_m > 12:
                        cur_m = 1
                        cur_y += 1

    # Check header consistency on first, middle, and last kept file
    probe_indices = sorted({0, len(kept) // 2, len(kept) - 1})
    common_vars: set[str] | None = None
    grid_shapes: list[dict[str, list[int]]] = []
    grid_consistent = True
    warnings: list[str] = []
    first_meta: dict[str, Any] = {}
    for idx in probe_indices:
        handle = _open_nc_unicode_safe(kept[idx])
        try:
            ds = handle[0]
            with NC_GLOBAL_LOCK:
                vars_now: dict[str, list[int]] = {}
                for vname, vobj in ds.variables.items():
                    if len(vobj.dimensions) >= 2:
                        vars_now[vname] = [int(s) for s in vobj.shape]
                if common_vars is None:
                    common_vars = set(vars_now.keys())
                    first_meta = vars_now
                else:
                    common_vars &= set(vars_now.keys())
                    for k in list(common_vars):
                        # Allow differing length only on time dimension (index 0)
                        s0 = first_meta.get(k, [])
                        s1 = vars_now.get(k, [])
                        if len(s0) != len(s1) or s0[1:] != s1[1:]:
                            grid_consistent = False
                grid_shapes.append(vars_now)
        finally:
            _close_cached_handle(handle)
    if skipped:
        warnings.append(f"Auto-skipped {len(skipped)} file(s) with different naming pattern")
    if not grid_consistent:
        warnings.append("Detected differing spatial grid shapes across sampled files")
    if missing_months:
        warnings.append(f"Detected {len(missing_months)} missing month(s) in sequence")

    sample_var = sorted(common_vars)[0] if common_vars else None
    return {
        "totalInput": len(resolved),
        "keptCount": len(kept),
        "skippedFiles": skipped[:20],
        "keptPaths": kept,
        "timeStart": time_start,
        "timeEnd": time_end,
        "missingMonths": missing_months,
        "missingCount": len(missing_months),
        "commonVars": sorted(common_vars)[:60] if common_vars else [],
        "sampleShape": first_meta.get(sample_var) if sample_var else None,
        "gridConsistent": grid_consistent,
        "warnings": warnings,
    }


_LAT_DIM_NAMES = frozenset({
    "lat", "latitude", "y", "nav_lat", "pelagic_lat",
    "yt_ocean", "yu_ocean", "yh", "yq", "lat_u", "lat_v", "lat_rho", "y_t", "y_u", "nj", "nlat", "rlat", "grid_latitude",
})
_LON_DIM_NAMES = frozenset({
    "lon", "longitude", "long", "x", "nav_lon", "pelagic_lon",
    "xt_ocean", "xu_ocean", "xh", "xq", "lon_u", "lon_v", "lon_rho", "x_t", "x_u", "ni", "nlon", "rlon", "grid_longitude",
})


def _find_spatial_axes(entry: dict[str, Any], var_name: str) -> tuple[int, int, int | None, int | None, np.ndarray, np.ndarray, list[str]]:
    var_name = _normalize_var_path(var_name)
    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if not info:
            raise KeyError(f"Variable not found: {var_name}")
        dims = info["dimensions"]
        dims_meta = info.get("dims") or []
        lat_ax = -1
        lon_ax = -1
        time_ax: int | None = None
        depth_ax: int | None = None
        for i, d in enumerate(dims):
            dl = d.lower()
            dunit = dims_meta[i].get("units") if i < len(dims_meta) else None
            du_low = str(dunit or "").lower()
            if dl in _LAT_DIM_NAMES or dl.startswith("pelagic_lat_") or "degrees_north" in du_low or "degree_north" in du_low:
                lat_ax = i
            elif dl in _LON_DIM_NAMES or dl.startswith("pelagic_lon_") or "degrees_east" in du_low or "degree_east" in du_low:
                lon_ax = i
            elif _is_time_dim(d, dunit):
                time_ax = i
            elif _is_depth_dim(d, dunit):
                depth_ax = i
        if lat_ax < 0 or lon_ax < 0:
            spatial_cands = [i for i in range(len(dims)) if i != time_ax and i != depth_ax]
            if len(spatial_cands) >= 2:
                lat_ax = spatial_cands[-2]
                lon_ax = spatial_cands[-1]
            elif len(dims) >= 2:
                lat_ax = len(dims) - 2
                lon_ax = len(dims) - 1
            else:
                raise ValueError(f"Variable {var_name} does not have 2D spatial axes")
        lat_cid = _dim_coord_id(info, lat_ax)
        lon_cid = _dim_coord_id(info, lon_ax)
        lats = _get_cached_coord_1d(entry, lat_cid, info["shape"][lat_ax])
        lons = _get_cached_coord_1d(entry, lon_cid, info["shape"][lon_ax])
        return lat_ax, lon_ax, time_ax, depth_ax, np.asarray(lats, dtype=np.float64), np.asarray(lons, dtype=np.float64), dims


def compute_region_stats(entry: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    var_name = _normalize_var_path(body["variable"])
    lat_min = float(body.get("latMin", -90.0))
    lat_max = float(body.get("latMax", 90.0))
    lon_min = float(body.get("lonMin", -180.0))
    lon_max = float(body.get("lonMax", 180.0))
    if lat_min > lat_max:
        lat_min, lat_max = lat_max, lat_min
    depth_idx = int(body["depthIdx"]) if body.get("depthIdx") is not None else 0
    time_idx = int(body["timeIdx"]) if body.get("timeIdx") is not None else 0

    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if not info:
            raise KeyError(f"Variable not found: {var_name}")
        lat_ax, lon_ax, time_ax, depth_ax, lats, lons, dims = _find_spatial_axes(entry, var_name)
        shape = list(info["shape"])
        unit_val = str(info.get("attributes", {}).get("units", "") or "")
        time_cid = _dim_coord_id(info, time_ax) if time_ax is not None else None

    lat_mask = (lats >= lat_min) & (lats <= lat_max)
    lon_mask = _normalize_lon_mask(lons, lon_min, lon_max)
    lat_indices = np.nonzero(lat_mask)[0]
    lon_indices = np.nonzero(lon_mask)[0]
    if lat_indices.size == 0 or lon_indices.size == 0:
        raise ValueError("Selected bounding box contains no grid points")

    # Read 2D active slice for instantaneous summary stats
    starts = [0] * len(shape)
    counts = [1] * len(shape)
    starts[lat_ax] = 0
    counts[lat_ax] = shape[lat_ax]
    starts[lon_ax] = 0
    counts[lon_ax] = shape[lon_ax]
    if depth_ax is not None:
        starts[depth_ax] = max(0, min(shape[depth_ax] - 1, depth_idx))
    if time_ax is not None:
        starts[time_ax] = max(0, min(shape[time_ax] - 1, time_idx))
    arr, _, _ = read_var_array_binary(entry, var_name, starts, counts)
    arr2d = np.squeeze(arr)
    if arr2d.ndim != 2:
        raise ValueError(f"Expected 2D slice, got shape {arr.shape}")
    if lat_ax > lon_ax:
        arr2d = arr2d.T
    sub = np.asarray(arr2d[np.ix_(lat_indices, lon_indices)], dtype=np.float64)
    w_lat = np.maximum(0.0, np.cos(np.deg2rad(lats[lat_indices])))
    w2d = np.broadcast_to(w_lat[:, None], sub.shape)
    fin = np.isfinite(sub)
    valid_count = int(fin.sum())
    if valid_count == 0:
        return {
            "variable": var_name,
            "latMin": lat_min, "latMax": lat_max, "lonMin": lon_min, "lonMax": lon_max,
            "validCount": 0, "totalCount": int(sub.size),
            "mean": None, "std": None, "min": None, "max": None,
            "seriesLabels": [], "seriesValues": [], "seasonalCycle": None, "trendPerDecade": None, "pValue": None,
        }
    fv = sub[fin]
    fw = w2d[fin]
    wsum = float(fw.sum())
    wmean = float((fv * fw).sum() / wsum) if wsum > 0 else float(fv.mean())
    wvar = float(((fv - wmean) ** 2 * fw).sum() / wsum) if wsum > 0 else float(fv.var())
    wstd = math.sqrt(max(0.0, wvar))

    # Optional time series & trend across up to 120 evenly sampled steps (real dates for both single- and multi-file!)
    labels: list[str] = []
    series_vals: list[float | None] = []
    seasonal: list[float | None] | None = None
    trend_dec: float | None = None
    p_val: float | None = None
    if time_ax is not None and shape[time_ax] >= 2:
        nt = shape[time_ax]
        max_steps = int(body.get("maxSteps", 120))
        stride = max(1, math.ceil(nt / max(12, max_steps)))
        t_indices = list(range(0, nt, stride))
        recs = _get_session_time_records(entry, time_dim=time_cid)
        months_seen: list[int] = []
        frac_years: list[float] = []
        for ti in t_indices:
            st = list(starts)
            st[time_ax] = ti
            a_t, _, _ = read_var_array_binary(entry, var_name, st, counts)
            a2 = np.squeeze(a_t)
            if lat_ax > lon_ax and a2.ndim == 2:
                a2 = a2.T
            sb = np.asarray(a2[np.ix_(lat_indices, lon_indices)], dtype=np.float64)
            fn = np.isfinite(sb)
            if fn.any():
                wf = w2d[fn]
                ws = float(wf.sum())
                mv = float((sb[fn] * wf).sum() / ws) if ws > 0 else float(sb[fn].mean())
                series_vals.append(_finite_or_none(mv, 6))
            else:
                series_vals.append(None)
            if ti < len(recs):
                labels.append(str(recs[ti].get("label", ti)))
                months_seen.append(int(recs[ti].get("month", (ti % 12) + 1)))
                frac_years.append(float(recs[ti].get("fracYear", ti / 12.0)))
            else:
                labels.append(f"t={ti}")
                months_seen.append((ti % 12) + 1)
                frac_years.append(ti / 12.0)

        # Seasonal cycle (12 months)
        if len(series_vals) >= 12:
            msums = [0.0] * 12
            mcnts = [0] * 12
            for m, v in zip(months_seen, series_vals):
                if v is not None and 1 <= m <= 12:
                    msums[m - 1] += v
                    mcnts[m - 1] += 1
            seasonal = [_finite_or_none(msums[i] / mcnts[i], 6) if mcnts[i] > 0 else None for i in range(12)]

        # OLS linear trend per decade
        pts = [(x, y) for x, y in zip(frac_years, series_vals) if y is not None and math.isfinite(x)]
        if len(pts) >= 4:
            xs = np.asarray([p[0] for p in pts], dtype=np.float64)
            ys = np.asarray([p[1] for p in pts], dtype=np.float64)
            mx, my = float(xs.mean()), float(ys.mean())
            sxx = float(((xs - mx) ** 2).sum())
            if sxx > 1e-12:
                sxy = float(((xs - mx) * (ys - my)).sum())
                slope = sxy / sxx
                trend_dec = _finite_or_none(slope * 10.0, 6)
                sse = float(((ys - (my + slope * (xs - mx))) ** 2).sum())
                df = len(pts) - 2
                se = math.sqrt(max(0.0, sse) / max(1, df) / sxx)
                if se > 1e-15:
                    p_val = _finite_or_none(_approx_two_tailed_p(abs(slope) / se, df), 6)
                elif abs(slope) > 1e-15:
                    p_val = 0.0
                else:
                    p_val = 1.0

    return {
        "variable": var_name,
        "unit": unit_val,
        "latMin": lat_min, "latMax": lat_max, "lonMin": lon_min, "lonMax": lon_max,
        "validCount": valid_count,
        "totalCount": int(sub.size),
        "gridRows": int(lat_indices.size),
        "gridCols": int(lon_indices.size),
        "mean": _finite_or_none(wmean, 6),
        "std": _finite_or_none(wstd, 6),
        "min": _finite_or_none(float(fv.min()), 6),
        "max": _finite_or_none(float(fv.max()), 6),
        "seriesLabels": labels,
        "seriesValues": series_vals,
        "seasonalCycle": seasonal,
        "trendPerDecade": trend_dec,
        "pValue": p_val,
    }


def _validate_safe_nc_path(raw_path: str, must_exist: bool = True) -> str:
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise ValueError("Missing file path")
    if "\x00" in raw_path:
        raise ValueError("Invalid null byte in path")
    if raw_path.startswith(("\\\\.\\", "\\\\?\\GLOBALROOT")):
        raise ValueError("Device paths are not allowed")
    resolved = os.path.abspath(raw_path)
    base = os.path.basename(resolved).split(".")[0].upper()
    if os.name == "nt" and base in {"CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "LPT1", "LPT2", "LPT3"}:
        raise ValueError("Reserved device name is not allowed")
    if must_exist and not os.path.isfile(resolved):
        raise FileNotFoundError(f"File not found: {os.path.basename(resolved)}")
    return resolved


def _choose_ascii_export_temp_path(resolved_out: str) -> str:
    """Choose an ASCII temp .nc path on the same drive as resolved_out for non-ASCII Windows paths."""
    parent = os.path.dirname(resolved_out)
    fname = f"pid{os.getpid()}_{secrets.token_hex(8)}_crop.nc"
    short_parent = _win_short_path(parent)
    if short_parent and short_parent.isascii() and os.path.isdir(short_parent):
        return os.path.join(short_parent, fname)
    drive = os.path.splitdrive(resolved_out)[0]
    link_dir = _get_ascii_link_dir(drive)
    if link_dir:
        try:
            os.makedirs(link_dir, exist_ok=True)
            return os.path.join(link_dir, fname)
        except OSError:
            pass
    for env_k in ("TEMP", "TMP"):
        tdir = os.environ.get(env_k, "").strip()
        if tdir and tdir.isascii():
            sub = os.path.join(tdir, "pelagic_tmp_links")
            os.makedirs(sub, exist_ok=True)
            return os.path.join(sub, fname)
    return resolved_out


def crop_export_netcdf(entry: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    """Crop variable to lat/lon box (streaming outer dims, CF-monotonic antimeridian wrap,
    deadlock-free lock order, and Windows non-ASCII safe write) into a CF-1.8 NetCDF4 file."""
    var_name = _normalize_var_path(body["variable"])
    out_path = str(body.get("outPath", "")).strip()
    resolved_out = _validate_safe_nc_path(out_path, must_exist=False)
    if not resolved_out.lower().endswith((".nc", ".nc4", ".netcdf")):
        raise ValueError("Output file must have a .nc, .nc4, or .netcdf extension")
    if os.path.islink(resolved_out):
        raise ValueError("Refusing to overwrite a symbolic link")
    if os.name == "nt":
        low_out = resolved_out.lower()
        for blocked in (os.environ.get("WINDIR", "C:\\Windows").lower(), "c:\\program files"):
            if blocked and low_out.startswith(blocked):
                raise ValueError("Refusing to write inside system directory")
    parent = os.path.dirname(resolved_out)
    if not os.path.isdir(parent):
        raise ValueError(f"Output directory does not exist: {os.path.basename(parent)}")

    lat_min = float(body.get("latMin", -90.0))
    lat_max = float(body.get("latMax", 90.0))
    lon_min = float(body.get("lonMin", -180.0))
    lon_max = float(body.get("lonMax", 180.0))
    if lat_min > lat_max:
        lat_min, lat_max = lat_max, lat_min

    # Phase 1: Read metadata, spatial axes & ALL coordinate arrays under entry["lock"] BEFORE touching dst/NC_GLOBAL_LOCK
    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if not info:
            raise KeyError(f"Variable not found: {var_name}")
        lat_ax, lon_ax, time_ax, depth_ax, lats, lons, dims = _find_spatial_axes(entry, var_name)
        shape = list(info["shape"])
        lat_indices = np.nonzero((lats >= lat_min) & (lats <= lat_max))[0]
        lon_mask = _normalize_lon_mask(lons, lon_min, lon_max)
        lon_indices = np.nonzero(lon_mask)[0]
        if lat_indices.size == 0 or lon_indices.size == 0:
            raise ValueError("Selected bounding box contains no grid points")

        # Monotonic antimeridian reordering on [-180, 180] grids: put >= lo BEFORE <= hi and add +360 to eastern-wrapped segment
        lo180 = float(((lon_min + 180.0) % 360.0) - 180.0)
        hi180 = float(((lon_max + 180.0) % 360.0) - 180.0)
        is_full_globe = (lon_max - lon_min) >= 359.5
        wraps_dateline = (not is_full_globe) and (lo180 > hi180)
        sel_lons = lons[lon_indices]
        if wraps_dateline and bool(np.any(sel_lons < 0.0)):
            l180 = ((lons + 180.0) % 360.0) - 180.0
            east_mask = l180 >= lo180
            west_mask = (~east_mask) & (l180 <= hi180)
            east_idx = np.nonzero(east_mask)[0]
            west_idx = np.nonzero(west_mask)[0]
            if east_idx.size > 1:
                east_idx = east_idx[np.argsort(lons[east_idx], kind="stable")]
            if west_idx.size > 1:
                west_idx = west_idx[np.argsort(lons[west_idx], kind="stable")]
            lon_indices = np.concatenate([east_idx, west_idx])
            out_lons = np.concatenate([lons[east_idx], lons[west_idx] + 360.0])
        else:
            out_lons = lons[lon_indices]

        starts = [0] * len(shape)
        counts = list(shape)
        if body.get("timeIdx") is not None and time_ax is not None:
            starts[time_ax] = max(0, min(shape[time_ax] - 1, int(body["timeIdx"])))
            counts[time_ax] = 1
        if body.get("depthIdx") is not None and depth_ax is not None:
            starts[depth_ax] = max(0, min(shape[depth_ax] - 1, int(body["depthIdx"])))
            counts[depth_ax] = 1

        out_shape = list(counts)
        out_shape[lat_ax] = int(lat_indices.size)
        out_shape[lon_ax] = int(lon_indices.size)

        # Pre-read ALL non-spatial coordinate arrays BEFORE opening destination NetCDF (prevents AB-BA deadlock!)
        coord_slices: dict[int, np.ndarray] = {}
        dim_metas: list[dict[str, Any]] = []
        for i, dname in enumerate(dims):
            dmeta = dict(info["dims"][i]) if i < len(info.get("dims", [])) else {}
            dim_metas.append(dmeta)
            if i == lat_ax:
                coord_slices[i] = np.asarray(lats[lat_indices], dtype=np.float64)
            elif i == lon_ax:
                coord_slices[i] = np.asarray(out_lons, dtype=np.float64)
            else:
                cid = _dim_coord_id(info, i)
                if i == time_ax and entry.get("multi") is not None:
                    try:
                        coord_arr, _, _ = read_var_array_binary(entry, cid, None, None)
                        coord_full = np.asarray(coord_arr, dtype=np.float64).ravel()
                    except Exception:
                        recs = _get_session_time_records(entry, time_dim=cid)
                        if len(recs) == shape[i]:
                            coord_full = np.asarray([float(r.get("cfNum", idx)) for idx, r in enumerate(recs)], dtype=np.float64)
                        else:
                            coord_full = np.arange(shape[i], dtype=np.float64)
                else:
                    coord_full = _get_cached_coord_1d(entry, cid, shape[i])
                if coord_full.size != shape[i]:
                    coord_full = np.arange(shape[i], dtype=np.float64)
                coord_slices[i] = np.asarray(coord_full[starts[i] : starts[i] + counts[i]], dtype=np.float64)

        var_attrs = dict(info.get("attributes") or {})

    # Phase 2: Choose write path (same-drive ASCII temp file on Windows for non-ASCII paths,
    # or local %TEMP% when writing to the same zero-inode WinFsp/SSHFS st_dev as the open source)
    dst_zero_inode, dst_st_dev = _detect_path_inode_info(parent)
    same_zero_dev = bool(
        dst_zero_inode
        and entry.get("zeroInode")
        and dst_st_dev is not None
        and dst_st_dev == entry.get("stDev")
    )
    use_temp_file = bool(same_zero_dev or (os.name == "nt" and not resolved_out.isascii()))
    if same_zero_dev:
        tbase = os.environ.get("TEMP") or os.environ.get("TMP") or parent
        sub_t = os.path.join(tbase, "pelagic_tmp_links")
        os.makedirs(sub_t, exist_ok=True)
        write_path = os.path.join(sub_t, f"pid{os.getpid()}_{secrets.token_hex(8)}_crop.nc")
    elif use_temp_file:
        write_path = _choose_ascii_export_temp_path(resolved_out)
    else:
        write_path = resolved_out
    if write_path == resolved_out:
        use_temp_file = False

    out_var_name = re.sub(r"[^a-zA-Z0-9_]", "_", os.path.basename(var_name)) or "data"
    safe_dims = tuple(re.sub(r"[^a-zA-Z0-9_]", "_", d) or f"dim{i}" for i, d in enumerate(dims))

    # Open destination NetCDF and write header + coords under NC_GLOBAL_LOCK ONLY (never holding entry["lock"])
    dst: nc.Dataset | None = None
    try:
        with NC_GLOBAL_LOCK:
            dst = nc.Dataset(write_path, "w", format="NETCDF4")
            dst.Conventions = "CF-1.8"
            dst.title = f"Pelagic cropped subset of {var_name}"
            dst.history = f"Cropped lat [{lat_min}, {lat_max}], lon [{lon_min}, {lon_max}] by Pelagic"
            for i, safe_d in enumerate(safe_dims):
                dst.createDimension(safe_d, int(out_shape[i]))
                cvar = dst.createVariable(safe_d, "f8", (safe_d,))
                cvar[:] = coord_slices[i]
                if i == lat_ax:
                    cvar.units = "degrees_north"
                elif i == lon_ax:
                    cvar.units = "degrees_east"
                else:
                    dmeta = dim_metas[i]
                    if dmeta.get("units"):
                        cvar.units = str(dmeta["units"])
                    if dmeta.get("calendar"):
                        cvar.calendar = str(dmeta["calendar"])
            vout = dst.createVariable(out_var_name, "f4", safe_dims, zlib=True, complevel=2, fill_value=np.float32(np.nan))
            for k in ("long_name", "standard_name", "units", "comment"):
                if k in var_attrs and var_attrs[k] is not None:
                    vout.setncattr(k, str(var_attrs[k]))

        # Phase 3: Stream chunks across outer dimensions (read via entry["lock"] OUTSIDE NC_GLOBAL_LOCK, write under NC_GLOBAL_LOCK)
        lat_i0, lat_i1 = int(lat_indices.min()), int(lat_indices.max()) + 1
        rel_lat = lat_indices - lat_i0
        lat_is_identity = bool(rel_lat.size == (lat_i1 - lat_i0) and np.array_equal(rel_lat, np.arange(rel_lat.size)))

        lon_is_contig = bool(
            lon_indices.size >= 1
            and np.array_equal(lon_indices, np.arange(int(lon_indices[0]), int(lon_indices[0]) + lon_indices.size))
        )
        if lon_is_contig:
            lon_i0, lon_i1 = int(lon_indices[0]), int(lon_indices[-1]) + 1
            rel_lon: np.ndarray | None = None
        else:
            lon_i0, lon_i1 = 0, shape[lon_ax]
            rel_lon = lon_indices

        spatial_bytes = max(1, (lat_i1 - lat_i0) * (lon_i1 - lon_i0) * 4)
        outer_axes = [i for i in range(len(shape)) if i not in (lat_ax, lon_ax)]

        if not outer_axes:
            c_starts = [0] * len(shape)
            c_counts = list(shape)
            c_starts[lat_ax], c_counts[lat_ax] = lat_i0, lat_i1 - lat_i0
            c_starts[lon_ax], c_counts[lon_ax] = lon_i0, lon_i1 - lon_i0
            chunk, _, _ = read_var_array_binary(entry, var_name, c_starts, c_counts)
            if not lat_is_identity:
                chunk = np.take(chunk, rel_lat, axis=lat_ax)
            if rel_lon is not None:
                chunk = np.take(chunk, rel_lon, axis=lon_ax)
            with NC_GLOBAL_LOCK:
                vout[:] = np.asarray(chunk, dtype=np.float32)
        else:
            batch_ax = outer_axes[-1]
            loop_axes = outer_axes[:-1]
            batch_size = max(1, min(counts[batch_ax], (32 * 1024 * 1024) // spatial_bytes))
            loop_ranges = [range(counts[ax]) for ax in loop_axes]
            for outer_pos in itertools.product(*loop_ranges):
                for b0 in range(0, counts[batch_ax], batch_size):
                    bc = min(batch_size, counts[batch_ax] - b0)
                    c_starts = list(starts)
                    c_counts = list(counts)
                    c_starts[lat_ax], c_counts[lat_ax] = lat_i0, lat_i1 - lat_i0
                    c_starts[lon_ax], c_counts[lon_ax] = lon_i0, lon_i1 - lon_i0
                    dst_sl: list[Any] = [slice(None)] * len(shape)
                    for ax, off in zip(loop_axes, outer_pos):
                        c_starts[ax] = starts[ax] + off
                        c_counts[ax] = 1
                        dst_sl[ax] = slice(off, off + 1)
                    c_starts[batch_ax] = starts[batch_ax] + b0
                    c_counts[batch_ax] = bc
                    dst_sl[batch_ax] = slice(b0, b0 + bc)

                    chunk, _, _ = read_var_array_binary(entry, var_name, c_starts, c_counts)
                    if not lat_is_identity:
                        chunk = np.take(chunk, rel_lat, axis=lat_ax)
                    if rel_lon is not None:
                        chunk = np.take(chunk, rel_lon, axis=lon_ax)
                    with NC_GLOBAL_LOCK:
                        vout[tuple(dst_sl)] = np.asarray(chunk, dtype=np.float32)

        with NC_GLOBAL_LOCK:
            dst.close()
            dst = None

        if use_temp_file:
            try:
                os.replace(write_path, resolved_out)
            except OSError:
                shutil.move(write_path, resolved_out)
    except Exception:
        if dst is not None:
            with NC_GLOBAL_LOCK:
                try:
                    dst.close()
                except Exception:
                    pass
        try:
            if os.path.exists(write_path):
                os.unlink(write_path)
        except OSError:
            pass
        raise

    return {
        "outPath": resolved_out,
        "bytesWritten": int(os.path.getsize(resolved_out)),
        "shape": [int(s) for s in out_shape],
    }


_VALID_HOST_RE = re.compile(r"^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$")


class BrowzarrHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress noisy per-request logging
        return

    def _send_json(self, status: int, obj: Any) -> None:
        data = json.dumps(obj, ensure_ascii=False, allow_nan=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True

    def _check_host(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        if host and not _VALID_HOST_RE.match(host):
            self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Invalid Host header"})
            return False
        origin = (self.headers.get("Origin") or "").strip().lower()
        if origin and origin != "null":
            try:
                po = urllib.parse.urlparse(origin)
                if po.scheme not in ("http", "https") or (po.hostname or "").lower() not in ("127.0.0.1", "localhost", "::1"):
                    self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Invalid Origin header"})
                    return False
            except Exception:
                self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Invalid Origin header"})
                return False
        return True

    def _read_json(self) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header") from exc
        if length < 0 or length > 4 * 1024 * 1024:
            raise ValueError("Request body size out of allowed range")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ValueError("Invalid JSON request body") from exc
        if not isinstance(parsed, dict):
            raise ValueError("JSON request body must be an object")
        return parsed

    def _check_token(self) -> bool:
        expected = self.server.token  # type: ignore[attr-defined]
        provided = self.headers.get("X-Browzarr-Token", "")
        if not provided or not secrets.compare_digest(provided, expected):
            self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Forbidden"})
            return False
        return True

    def do_POST(self) -> None:
        if not self._check_host():
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if not path.startswith("/api/nc/"):
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})
            return

        if not self._check_token():
            return

        store: SessionStore = self.server.store  # type: ignore[attr-defined]
        try:
            body = self._read_json()

            if path == "/api/nc/open":
                file_path = body.get("path", "")
                if not isinstance(file_path, str) or not file_path.strip():
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing path"})
                    return
                replace_sid = body.get("replaceSessionId")
                res = store.open_file(file_path, replace_session_id=str(replace_sid) if replace_sid else None)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/open_multi":
                paths = body.get("paths", [])
                if not isinstance(paths, list) or not paths:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing paths list"})
                    return
                replace_sid = body.get("replaceSessionId")
                res = store.open_multi(paths, replace_session_id=str(replace_sid) if replace_sid else None)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/inspect_multi":
                paths = body.get("paths", [])
                if not isinstance(paths, list) or not paths:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing paths list"})
                    return
                res = inspect_multi_files(paths)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/region_stats":
                entry = store.get(body["sessionId"])
                res = compute_region_stats(entry, body)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/crop_export":
                entry = store.get(body["sessionId"])
                res = crop_export_netcdf(entry, body)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/decode_time":
                vals = body.get("values", [])
                units = str(body.get("units", ""))
                cal = body.get("calendar")
                labels = _decode_time_values(vals, units, str(cal) if cal else None)
                self._send_json(HTTPStatus.OK, {"ok": True, "labels": labels})
                return

            if path == "/api/nc/grid_slice":
                entry = store.get(body["sessionId"])
                var_name = _normalize_var_path(body["variable"])
                starts = body.get("starts")
                counts = body.get("counts")
                arr, _, shape = read_var_array_binary(entry, var_name, starts, counts)
                arr2d = np.squeeze(arr)
                if arr2d.ndim == 1:
                    arr2d = arr2d[None, :]
                elif arr2d.ndim == 0:
                    arr2d = arr2d.reshape(1, 1)
                elif arr2d.ndim > 2:
                    arr2d = arr2d.reshape(-1, arr2d.shape[-1])
                rows, cols = int(arr2d.shape[0]), int(arr2d.shape[1])
                r0 = min(rows, max(0, int(body.get("rowStart", 0))))
                c0 = min(cols, max(0, int(body.get("colStart", 0))))
                rc = max(0, min(rows - r0, max(1, int(body.get("rowCount", 50)))))
                cc = max(0, min(cols - c0, max(1, int(body.get("colCount", 25)))))
                if rc * cc > 25000:
                    raise ValueError(f"Requested grid_slice page ({rc}x{cc} = {rc * cc} cells) exceeds 25000 cell limit")
                page = arr2d[r0 : r0 + rc, c0 : c0 + cc]
                vals_out = [
                    [None if (not np.isfinite(float(x))) else round(float(x), 6) for x in row]
                    for row in page.tolist()
                ]
                finite = arr2d[np.isfinite(arr2d)]
                stats = {
                    "rows": rows,
                    "cols": cols,
                    "nanCount": int(arr2d.size - finite.size),
                    "min": _finite_or_none(finite.min()) if finite.size else None,
                    "max": _finite_or_none(finite.max()) if finite.size else None,
                    "mean": _finite_or_none(np.mean(finite, dtype=np.float64)) if finite.size else None,
                }
                self._send_json(HTTPStatus.OK, {"ok": True, "values": vals_out, "rowStart": r0, "colStart": c0, "stats": stats})
                return

            if path == "/api/nc/varinfo":
                entry = store.get(body["sessionId"])
                var_name = _normalize_var_path(body["variable"])
                with entry["lock"]:
                    _ensure_entry_open(entry)
                    cached = entry["metaByName"].get(var_name)
                    if cached is None:
                        with NC_GLOBAL_LOCK:
                            cached = collect_var_info(_get_entry_dataset(entry, 0), var_name)
                        entry["metaByName"][var_name] = cached
                self._send_json(HTTPStatus.OK, {"ok": True, "info": cached})
                return

            if path == "/api/nc/slice":
                entry = store.get(body["sessionId"])
                var_name = _normalize_var_path(body["variable"])
                starts = body.get("starts")
                counts = body.get("counts")
                arr, dtype, shape, cache_hit = _read_var_array_binary_ex(entry, var_name, starts, counts)
                mv = memoryview(arr).cast("B")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(mv)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Dtype", dtype)
                self.send_header("X-Shape", json.dumps(shape))
                self.send_header("X-Cache", "HIT" if cache_hit else "MISS")
                self.end_headers()
                # Stream via zero-copy memoryview slices to avoid allocating a duplicate 64 MB bytes object
                step = 8 * 1024 * 1024
                try:
                    if len(mv) <= step:
                        self.wfile.write(mv)
                    else:
                        for off in range(0, len(mv), step):
                            self.wfile.write(mv[off : off + step])
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True
                return

            if path == "/api/nc/prefetch":
                entry = store.get(body["sessionId"])
                var_name = _normalize_var_path(body["variable"])
                slices_req = body.get("slices")
                if not isinstance(slices_req, list):
                    raise ValueError("slices must be a list of {starts, counts} objects")
                res = enqueue_prefetch_slices(
                    entry,
                    var_name,
                    slices_req,
                    replace_queue=bool(body.get("replaceQueue", False)),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/point_timeseries":
                entry = store.get(body["sessionId"])
                res = compute_point_timeseries(
                    entry,
                    str(body["variable"]),
                    int(body.get("latIdx", 0)),
                    int(body.get("lonIdx", 0)),
                    int(body["depthIdx"]) if body.get("depthIdx") is not None else None,
                    int(body["yearStart"]) if body.get("yearStart") is not None else None,
                    int(body["yearEnd"]) if body.get("yearEnd") is not None else None,
                    int(body.get("stride", 1)),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/region_timeseries":
                entry = store.get(body["sessionId"])
                res = compute_region_timeseries(
                    entry,
                    str(body["variable"]),
                    str(body.get("mode", "global")),
                    int(body["basinId"]) if body.get("basinId") is not None else None,
                    body.get("bbox"),
                    int(body["depthIdx"]) if body.get("depthIdx") is not None else None,
                    int(body["yearStart"]) if body.get("yearStart") is not None else None,
                    int(body["yearEnd"]) if body.get("yearEnd") is not None else None,
                    int(body.get("stride", 1)),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/point_profile":
                entry = store.get(body["sessionId"])
                res = compute_point_profile(
                    entry,
                    str(body["variable"]),
                    int(body.get("latIdx", 0)),
                    int(body.get("lonIdx", 0)),
                    int(body.get("timeIdx", 0)),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/temporal_field_start":
                entry = store.get(body["sessionId"])
                res = _start_temporal_job(entry, body)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/temporal_field_status":
                jid = str(body.get("jobId", ""))
                with _TEMPORAL_JOBS_LOCK:
                    job = _TEMPORAL_JOBS.get(jid)
                    if job is None:
                        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Job not found"})
                        return
                    snap = {
                        "ok": True,
                        "status": job["status"],
                        "done": job["done"],
                        "total": job["total"],
                        "pct": job["pct"],
                        "currentLabel": job["currentLabel"],
                        "elapsedMs": job["elapsedMs"],
                        "etaMs": job["etaMs"],
                        "cached": job["cached"],
                        "error": job["error"],
                    }
                self._send_json(HTTPStatus.OK, snap)
                return

            if path == "/api/nc/temporal_field_cancel":
                jid = str(body.get("jobId", ""))
                with _TEMPORAL_JOBS_LOCK:
                    job = _TEMPORAL_JOBS.get(jid)
                    if job is not None and job["status"] == "running":
                        job["cancel"] = True
                self._send_json(HTTPStatus.OK, {"ok": True})
                return

            if path == "/api/nc/temporal_field_result":
                jid = str(body.get("jobId", ""))
                with _TEMPORAL_JOBS_LOCK:
                    job = _TEMPORAL_JOBS.get(jid)
                    if job is None or job.get("status") != "done" or job.get("result") is None:
                        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Result not ready"})
                        return
                    arr, sig_mask, meta = job["result"]
                    _TEMPORAL_JOBS.pop(jid, None)
                data_bytes = memoryview(arr).cast("B")
                sig_bytes = memoryview(sig_mask).cast("B") if sig_mask is not None else b""
                total_len = len(data_bytes) + len(sig_bytes)
                meta_out = dict(meta)
                meta_out["sigBytes"] = len(sig_bytes)
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(total_len))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Meta", json.dumps(meta_out, ensure_ascii=True, allow_nan=False))
                self.end_headers()
                step = 8 * 1024 * 1024
                try:
                    for buf in (data_bytes, sig_bytes):
                        if not buf:
                            continue
                        if len(buf) <= step:
                            self.wfile.write(buf)
                        else:
                            for off in range(0, len(buf), step):
                                self.wfile.write(buf[off : off + step])
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True
                return

            if path == "/api/nc/temporal_field":
                entry = store.get(body["sessionId"])
                arr, sig_mask, meta = compute_temporal_field(
                    entry,
                    str(body["variable"]),
                    str(body.get("mode", "annual")),
                    int(body["depthIdx"]) if body.get("depthIdx") is not None else None,
                    int(body["targetMonth"]) if body.get("targetMonth") is not None else None,
                    int(body["targetTimeIdx"]) if body.get("targetTimeIdx") is not None else None,
                    int(body["yearStart"]) if body.get("yearStart") is not None else None,
                    int(body["yearEnd"]) if body.get("yearEnd") is not None else None,
                    int(body.get("stride", 1)),
                    depth_start=int(body["depthStart"]) if body.get("depthStart") is not None else None,
                    depth_end=int(body["depthEnd"]) if body.get("depthEnd") is not None else None,
                )
                data_bytes = memoryview(arr).cast("B")
                sig_bytes = memoryview(sig_mask).cast("B") if sig_mask is not None else b""
                total_len = len(data_bytes) + len(sig_bytes)
                meta_out = dict(meta)
                meta_out["sigBytes"] = len(sig_bytes)
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(total_len))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Meta", json.dumps(meta_out, ensure_ascii=True, allow_nan=False))
                self.end_headers()
                step = 8 * 1024 * 1024
                try:
                    for buf in (data_bytes, sig_bytes):
                        if not buf:
                            continue
                        if len(buf) <= step:
                            self.wfile.write(buf)
                        else:
                            for off in range(0, len(buf), step):
                                self.wfile.write(buf[off : off + step])
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True
                return

            if path == "/api/nc/profile_table":
                entry = store.get(body["sessionId"])
                res = query_profile_table(entry, body)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/close":
                store.close(body.get("sessionId", ""))
                self._send_json(HTTPStatus.OK, {"ok": True})
                return

            if path == "/api/nc/shutdown":
                self._send_json(HTTPStatus.OK, {"ok": True})
                try:
                    self.wfile.flush()
                except Exception:
                    pass
                srv = self.server

                def _graceful_stop() -> None:
                    _time.sleep(0.05)
                    store.close_all()
                    try:
                        srv.shutdown()
                    except Exception:
                        pass

                threading.Thread(target=_graceful_stop, daemon=True).start()
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown endpoint: {path}"})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
        except FileNotFoundError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": str(exc)})
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": str(exc)})
        except Exception as exc:
            sys.stderr.write(f"[nc_server] internal error on {path}: {exc}\n")
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": "Internal server error"})

    def do_HEAD(self) -> None:
        if not self._check_host():
            return
        self._serve_static(head_only=True)

    def do_GET(self) -> None:
        if not self._check_host():
            return
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/__health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "engine": "native-netcdf4",
                    "netcdf4": nc.__version__,
                    "h5py": getattr(h5py, "__version__", None) if H5PY_AVAILABLE else None,
                },
            )
            return
        if parsed.path == "/versions.json":
            self._send_json(HTTPStatus.NOT_FOUND, {})
            return
        self._serve_static(head_only=False)

    def _serve_static(self, head_only: bool) -> None:
        out_dir: Path = self.server.out_dir  # type: ignore[attr-defined]
        parsed = urllib.parse.urlparse(self.path)
        rel_path = urllib.parse.unquote(parsed.path)
        # Reject null bytes, backslashes (Windows UNC SMB triggers), and colons (drive/ADS) BEFORE .resolve()
        if "\x00" in rel_path or "\\" in rel_path or ":" in rel_path:
            self.send_response(HTTPStatus.BAD_REQUEST)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        is_html_entry = rel_path in ("/", "/index.html")
        if rel_path.endswith("/"):
            rel_path += "index.html"

        # Path traversal & OS error guard
        try:
            target = (out_dir / rel_path.lstrip("/")).resolve()
            target.relative_to(out_dir)
        except ValueError:
            self.send_response(HTTPStatus.FORBIDDEN)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        except OSError:
            self.send_response(HTTPStatus.BAD_REQUEST)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        fallback = False
        try:
            is_file = target.is_file()
        except OSError:
            self.send_response(HTTPStatus.BAD_REQUEST)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if not is_file:
            target = out_dir / "index.html"
            fallback = True
            if not target.is_file():
                self.send_response(HTTPStatus.NOT_FOUND)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

        ext = target.suffix.lower()
        content_type = "text/html; charset=utf-8" if fallback else EXTRA_MIME.get(ext, mimetypes.guess_type(str(target))[0] or "application/octet-stream")
        if fallback or is_html_entry or ext == ".html":
            cache_ctrl = "no-cache"
        elif parsed.path.startswith("/_next/static/") or parsed.path == "/netcdf4-wasm.wasm":
            cache_ctrl = "public, max-age=31536000, immutable"
        else:
            cache_ctrl = "public, max-age=3600"

        try:
            size = target.stat().st_size
        except OSError:
            self.send_response(HTTPStatus.NOT_FOUND)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", cache_ctrl)
        if is_html_entry:
            self.send_header("Set-Cookie", "hideSplash=true; Path=/; Max-Age=31536000; SameSite=Lax")
        self.end_headers()
        if not head_only:
            try:
                with open(target, "rb") as f:
                    while True:
                        chunk = f.read(1024 * 1024)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--token", default=os.environ.get("PELAGIC_API_TOKEN", ""))
    return parser


def main() -> None:
    parser = _build_arg_parser()
    args = parser.parse_args()
    token = (args.token or "").strip()
    if not token:
        print("ERROR=missing API token (--token or PELAGIC_API_TOKEN)", flush=True)
        sys.exit(1)

    out_dir = Path(args.out_dir).resolve()
    if not out_dir.is_dir():
        print(f"ERROR=out_dir not found: {out_dir}", flush=True)
        sys.exit(1)

    _sweep_stale_temp_links()
    store = SessionStore()
    atexit.register(store.close_all)
    try:
        server = FastTCPServer(("127.0.0.1", args.port), BrowzarrHandler, out_dir, token, store)
    except OSError:
        # Preferred fixed port is already occupied; fall back cleanly to an ephemeral port
        server = FastTCPServer(("127.0.0.1", 0), BrowzarrHandler, out_dir, token, store)
    port = server.server_address[1]
    print(f"READY port={port}", flush=True)

    def _handle_sig(_sig: int, _frame: Any) -> None:
        # Never acquire session locks inside a signal handler (avoids deadlock); cancel jobs & shut down via daemon thread.
        def _stop_async() -> None:
            with _TEMPORAL_JOBS_LOCK:
                for j in _TEMPORAL_JOBS.values():
                    if j.get("status") == "running":
                        j["cancel"] = True
            try:
                server.shutdown()
            except Exception:
                pass
        threading.Thread(target=_stop_async, daemon=True).start()

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    try:
        server.serve_forever()
    finally:
        store.close_all()


if __name__ == "__main__":
    main()
