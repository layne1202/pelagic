#!/usr/bin/env python3
"""
Browzarr Desktop native NetCDF4 / HDF5 backend server.
Serves both Browzarr's static UI (`out/`) and high-speed native NetCDF slicing
endpoints on a single localhost origin (127.0.0.1) with zero CORS overhead.
"""

from __future__ import annotations

import argparse
import atexit
import base64
import bisect
import concurrent.futures
import contextlib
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
import struct
import sys
import threading
import time as _time
import urllib.parse
import zlib
from collections import Counter, OrderedDict, deque
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

HDF5PLUGIN_VERSION: str | None = None
try:
    import hdf5plugin  # type: ignore  # Must be imported BEFORE h5py & netCDF4
    HDF5PLUGIN_VERSION = str(
        getattr(hdf5plugin, "version", None) or getattr(hdf5plugin, "__version__", None) or "unknown"
    )
    _h5p_dir = getattr(hdf5plugin, "PLUGINS_PATH", None) or getattr(hdf5plugin, "PLUGIN_PATH", None)
    if isinstance(_h5p_dir, str) and _h5p_dir and os.path.isdir(_h5p_dir):
        _cur_pp = os.environ.get("HDF5_PLUGIN_PATH", "")
        _pp_parts = [p for p in _cur_pp.split(os.pathsep) if p]
        if _h5p_dir not in _pp_parts:
            os.environ["HDF5_PLUGIN_PATH"] = f"{_h5p_dir}{os.pathsep}{_cur_pp}" if _cur_pp else _h5p_dir
except ImportError:
    hdf5plugin = None  # type: ignore
except Exception:
    hdf5plugin = None  # type: ignore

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
_H5_BG_EXECUTOR: concurrent.futures.ThreadPoolExecutor | None = concurrent.futures.ThreadPoolExecutor(
    max_workers=2,
    thread_name_prefix="pelagic-h5-bg",
)

# Interactive-first priority preemption state:
# Foreground user slices/opens/probes preempt background prefetch & background preload jobs.
_FG_LOCK = threading.Lock()
_FG_ACTIVE = 0
_FG_IDLE_EVENT = threading.Event()
_FG_IDLE_EVENT.set()
_BG_TLS = threading.local()


class _PrefetchPreempted(Exception):
    """Raised internally when a background decode yields immediately to an interactive foreground request."""


class _InFlightSlot:
    """Shared deduplication slot so waiters receive leader result/exception even if slice exceeds cache limit."""
    __slots__ = ("event", "result", "exc")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: tuple[np.ndarray, str, list[int]] | None = None
        self.exc: BaseException | None = None


@contextlib.contextmanager
def _foreground_request():
    global _FG_ACTIVE
    with _FG_LOCK:
        _FG_ACTIVE += 1
        _FG_IDLE_EVENT.clear()
    try:
        yield
    finally:
        with _FG_LOCK:
            _FG_ACTIVE = max(0, _FG_ACTIVE - 1)
            if _FG_ACTIVE == 0:
                _FG_IDLE_EVENT.set()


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
        return _H5_EXECUTOR


def _get_h5_bg_executor() -> concurrent.futures.ThreadPoolExecutor:
    global _H5_BG_EXECUTOR
    ex = _H5_BG_EXECUTOR
    if ex is not None:
        return ex
    with _H5_EXECUTOR_LOCK:
        if _H5_BG_EXECUTOR is None:
            _H5_BG_EXECUTOR = concurrent.futures.ThreadPoolExecutor(
                max_workers=2,
                thread_name_prefix="pelagic-h5-bg",
            )
        return _H5_BG_EXECUTOR


def _shutdown_h5_executor() -> None:
    global _H5_EXECUTOR, _H5_BG_EXECUTOR
    ex = _H5_EXECUTOR
    bg = _H5_BG_EXECUTOR
    _H5_EXECUTOR = None
    _H5_BG_EXECUTOR = None
    for pool in (ex, bg):
        if pool is not None:
            try:
                pool.shutdown(wait=False, cancel_futures=True)
            except Exception:
                pass


atexit.register(_shutdown_h5_executor)

_BACKEND_DIR = str(Path(__file__).resolve().parent)
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)
import geo_proj  # noqa: E402
import mat_reader  # noqa: E402
import disk_cache  # noqa: E402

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


_TOTAL_RAM_BYTES = _detect_total_ram_bytes()


def _init_disk_l2_cache() -> disk_cache.DiskL2Cache:
    raw_enabled = os.environ.get("PELAGIC_DISK_CACHE_ENABLED", "1").strip().lower()
    enabled = raw_enabled not in ("0", "false", "no", "off")
    raw_dir = os.environ.get("PELAGIC_DISK_CACHE_DIR", "").strip()
    raw_gb = os.environ.get("PELAGIC_DISK_CACHE_MAX_GB", "").strip()
    try:
        max_gb = float(raw_gb) if raw_gb else disk_cache.DEFAULT_MAX_GB
    except ValueError:
        max_gb = disk_cache.DEFAULT_MAX_GB
    if not raw_dir:
        # Standalone CLI/test invocations without explicit PELAGIC_DISK_CACHE_DIR stay disabled by default
        return disk_cache.DiskL2Cache(cache_dir=None, max_gb=max_gb, enabled=False)
    auto_ssd = os.environ.get("PELAGIC_DISK_CACHE_AUTO_SSD", "0").strip().lower() in ("1", "true", "yes")
    if auto_ssd and disk_cache.is_path_on_ssd(Path(raw_dir)) is False:
        better_ssd = disk_cache.find_best_ssd_cache_dir(min_free_gb=15.0, current_dir=Path(raw_dir))
        if better_ssd:
            raw_dir = better_ssd
    return disk_cache.DiskL2Cache(cache_dir=raw_dir, max_gb=max_gb, enabled=enabled)


DISK_L2_CACHE = _init_disk_l2_cache()


def _pick_bin_slice_cache_bytes_no_l2() -> int:
    env_mb = os.environ.get("PELAGIC_SLICE_CACHE_MB", "").strip()
    if env_mb.isdigit() and int(env_mb) >= 128:
        return int(env_mb) * 1024 * 1024
    ram_gb = _TOTAL_RAM_BYTES / (1024 ** 3)
    if ram_gb >= 24.0:
        return 1280 * 1024 * 1024
    if ram_gb >= 15.5:
        return 1024 * 1024 * 1024
    if ram_gb >= 11.5:
        return 768 * 1024 * 1024
    return 512 * 1024 * 1024


def _pick_bin_slice_cache_bytes() -> int:
    env_mb = os.environ.get("PELAGIC_SLICE_CACHE_MB", "").strip()
    if env_mb.isdigit() and int(env_mb) >= 128:
        return int(env_mb) * 1024 * 1024
    ram_gb = _TOTAL_RAM_BYTES / (1024 ** 3)
    if DISK_L2_CACHE.is_enabled():
        return (384 if ram_gb >= 15.5 else 256) * 1024 * 1024
    return _pick_bin_slice_cache_bytes_no_l2()


def _active_bin_slice_cache_max_bytes() -> int:
    env_mb = os.environ.get("PELAGIC_SLICE_CACHE_MB", "").strip()
    if env_mb.isdigit() and int(env_mb) >= 128:
        return int(env_mb) * 1024 * 1024
    if DISK_L2_CACHE.is_enabled():
        ram_gb = _TOTAL_RAM_BYTES / (1024 ** 3)
        return (384 if ram_gb >= 15.5 else 256) * 1024 * 1024
    return BIN_SLICE_CACHE_MAX_BYTES_NO_L2


_NUM_TOKEN_RE = re.compile(r"(\d+)")
MULTI_LRU_MAX_OPEN = 32
H5_LRU_MAX_OPEN = 128
BIN_SLICE_CACHE_MAX_BYTES_NO_L2 = _pick_bin_slice_cache_bytes_no_l2()
BIN_SLICE_CACHE_MAX_BYTES = _pick_bin_slice_cache_bytes()
BIN_SLICE_MAX_ENTRY_BYTES = 384 * 1024 * 1024


def _slice_contains(
    outer_starts: tuple[int, ...],
    outer_counts: tuple[int, ...],
    inner_starts: tuple[int, ...],
    inner_counts: tuple[int, ...],
) -> bool:
    if len(outer_starts) != len(inner_starts):
        return False
    for ax in range(len(outer_starts)):
        if inner_starts[ax] < outer_starts[ax] or (inner_starts[ax] + inner_counts[ax]) > (outer_starts[ax] + outer_counts[ax]):
            return False
    return True


def _find_contiguous_slab_tiling(
    cache: OrderedDict[tuple[Any, ...], tuple[np.ndarray, str, list[int], int]],
    req_var: str,
    req_starts: tuple[int, ...],
    req_counts: tuple[int, ...],
) -> tuple[int, list[tuple[int, int, tuple[Any, ...]]]] | None:
    """
    Check whether cached contiguous slabs along a single axis (e.g. Z-slabs [0..40], [40..80], ...)
    completely cover the requested range with identical starts/counts on all other axes.
    Returns (split_axis, [(slab_start, slab_end, cache_key), ...]) in ascending order, or None.
    """
    ndim = len(req_starts)
    candidates_by_axis: dict[int, list[tuple[int, int, tuple[Any, ...]]]] = {}
    for c_key, (c_arr, _dt, _sh, _nb) in cache.items():
        c_var, c_starts, c_counts = c_key
        if c_var != req_var or c_starts is None or c_counts is None or len(c_starts) != ndim or c_arr.ndim != ndim:
            continue
        diff_ax = -1
        compatible = True
        for ax in range(ndim):
            if c_starts[ax] == req_starts[ax] and c_counts[ax] == req_counts[ax]:
                continue
            if diff_ax != -1:
                compatible = False
                break
            # Allow slabs that overlap [req_starts[ax], req_starts[ax] + req_counts[ax])
            if c_starts[ax] + c_counts[ax] <= req_starts[ax] or c_starts[ax] >= req_starts[ax] + req_counts[ax]:
                compatible = False
                break
            diff_ax = ax
        if compatible and diff_ax >= 0:
            c_lo = c_starts[diff_ax]
            c_hi = c_lo + c_counts[diff_ax]
            candidates_by_axis.setdefault(diff_ax, []).append((c_lo, c_hi, c_key))

    for split_ax, slabs in candidates_by_axis.items():
        if len(slabs) < 2:
            continue
        req_lo = req_starts[split_ax]
        req_hi = req_lo + req_counts[split_ax]
        slabs.sort(key=lambda item: (item[0], -item[1]))
        chosen: list[tuple[int, int, tuple[Any, ...]]] = []
        cursor = req_lo
        for lo, hi, c_key in slabs:
            if hi <= cursor:
                continue
            if lo > cursor:
                break
            chosen.append((lo, hi, c_key))
            cursor = hi
            if cursor >= req_hi:
                return split_ax, chosen
    return None


def _bin_cache_has(entry: dict[str, Any], key: tuple[Any, ...]) -> bool:
    """Fast zero-copy check whether key (or a containing parent cube / tiling slabs) is already in binSliceCache."""
    cache: OrderedDict[tuple[Any, ...], tuple[np.ndarray, str, list[int], int]] | None = entry.get("binSliceCache")
    if not cache:
        return False
    if key in cache:
        return True
    req_var, req_starts, req_counts = key
    if req_starts is not None and req_counts is not None:
        ndim = len(req_starts)
        for c_key in reversed(list(cache.keys())):
            c_var, c_starts, c_counts = c_key
            if c_var != req_var or c_starts is None or c_counts is None or len(c_starts) != ndim:
                continue
            if _slice_contains(c_starts, c_counts, req_starts, req_counts):
                c_arr = cache[c_key][0]
                if c_arr.ndim == ndim:
                    return True
        if _find_contiguous_slab_tiling(cache, req_var, req_starts, req_counts) is not None:
            return True
    return False


def _bin_cache_get(entry: dict[str, Any], key: tuple[Any, ...]) -> tuple[np.ndarray, str, list[int]] | None:
    cache: OrderedDict[tuple[Any, ...], tuple[np.ndarray, str, list[int], int]] | None = entry.get("binSliceCache")
    if not cache:
        return None
    if key in cache:
        cache.move_to_end(key)
        arr, dtype_name, shape, _nbytes = cache[key]
        return arr, dtype_name, shape
    # Sub-slice fast hit: e.g. a single depth layer or Z-slab requested when the full 3D timestep is cached in RAM!
    req_var, req_starts, req_counts = key
    if req_starts is not None and req_counts is not None:
        ndim = len(req_starts)
        for c_key in reversed(list(cache.keys())):
            c_var, c_starts, c_counts = c_key
            if c_var != req_var or c_starts is None or c_counts is None or len(c_starts) != ndim:
                continue
            if _slice_contains(c_starts, c_counts, req_starts, req_counts):
                c_arr, c_dtype, _c_shape, _nb = cache[c_key]
                if c_arr.ndim == ndim:
                    cache.move_to_end(c_key)
                    sl = tuple(
                        slice(req_starts[ax] - c_starts[ax], req_starts[ax] - c_starts[ax] + req_counts[ax])
                        for ax in range(ndim)
                    )
                    sub = np.ascontiguousarray(c_arr[sl])
                    return sub, c_dtype, [int(s) for s in sub.shape]
        # Contiguous slab-tiling hit: assemble full range from cached Z-slabs in RAM without re-reading HDF5!
        tiling = _find_contiguous_slab_tiling(cache, req_var, req_starts, req_counts)
        if tiling is not None:
            split_ax, chosen = tiling
            req_lo = req_starts[split_ax]
            req_hi = req_lo + req_counts[split_ax]
            parts: list[np.ndarray] = []
            cursor = req_lo
            dtype_name = "float32"
            for lo, hi, c_key in chosen:
                c_arr, c_dtype, _c_shape, _nb = cache[c_key]
                cache.move_to_end(c_key)
                dtype_name = c_dtype
                take_lo = max(cursor, lo) - lo
                take_hi = min(req_hi, hi) - lo
                if take_hi > take_lo:
                    sl = [slice(None)] * ndim
                    sl[split_ax] = slice(take_lo, take_hi)
                    parts.append(c_arr[tuple(sl)])
                    cursor = min(req_hi, hi)
            if parts and cursor >= req_hi:
                stitched = np.ascontiguousarray(np.concatenate(parts, axis=split_ax))
                return stitched, dtype_name, [int(s) for s in stitched.shape]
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

    req_var, req_starts, req_counts = key
    if req_starts is not None and req_counts is not None:
        ndim = len(req_starts)
        # Skip storing a redundant sub-slab when a strictly larger parent cube is already cached
        for c_key in list(cache.keys()):
            if c_key == key:
                continue
            c_var, c_starts, c_counts = c_key
            if c_var != req_var or c_starts is None or c_counts is None or len(c_starts) != ndim:
                continue
            if _slice_contains(c_starts, c_counts, req_starts, req_counts) and cache[c_key][0].ndim == ndim:
                cache.move_to_end(c_key)
                return
        # Evict smaller redundant child sub-slabs when inserting a strictly larger parent cube
        subsumed = [
            c_key
            for c_key in list(cache.keys())
            if c_key != key
            and c_key[0] == req_var
            and c_key[1] is not None
            and c_key[2] is not None
            and len(c_key[1]) == ndim
            and _slice_contains(req_starts, req_counts, c_key[1], c_key[2])
        ]
        for c_key in subsumed:
            _, _, _, old_bytes = cache.pop(c_key)
            entry["binSliceCacheBytes"] = max(0, int(entry.get("binSliceCacheBytes", 0)) - old_bytes)

    if key in cache:
        _, _, _, old_bytes = cache.pop(key)
        entry["binSliceCacheBytes"] = max(0, int(entry.get("binSliceCacheBytes", 0)) - old_bytes)
    cache[key] = (arr, dtype_name, shape, nbytes)
    cache.move_to_end(key)
    total = int(entry.get("binSliceCacheBytes", 0)) + nbytes
    cap_bytes = _active_bin_slice_cache_max_bytes()
    while total > cap_bytes and cache:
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
    r"^(m|meters?|metres?|cm|centimeters?|centimetres?|mm|millimeters?|millimetres?|km|dbar|decibars?|hpa|hectopascals?|kpa|kilopascals?|pa|pascals?|mbar|millibars?|bar|bars)$",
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
    ("gphit", "glamt"),
    ("gphiu", "glamu"),
    ("gphiv", "glamv"),
    ("gphif", "glamf"),
    ("geolat", "geolon"),
    ("geolat_t", "geolon_t"),
    ("geolat_u", "geolon_u"),
    ("geolat_v", "geolon_v"),
    ("geolat_c", "geolon_c"),
    ("lat_rho", "lon_rho"),
    ("lat_u", "lon_u"),
    ("lat_v", "lon_v"),
    ("lat_psi", "lon_psi"),
    ("lat_r", "lon_r"),
    ("lats", "lons"),
    ("xlat", "xlong"),
    ("xlat_m", "xlong_m"),
    ("xlat_u", "xlong_u"),
    ("xlat_v", "xlong_v"),
    ("yc", "xc"),
    ("yg", "xg"),
    ("clat", "clon"),
    ("latitude", "longitude"),
    ("lat", "lon"),
)

_RADIAN_EXPLICIT_RE = re.compile(r"(?<![a-z])(rad|radian|radians)(?![a-z])", re.IGNORECASE)
_DEGREE_EXPLICIT_RE = re.compile(r"deg", re.IGNORECASE)
_RADIAN_KNOWN_NAMES = frozenset({
    "clon", "clat", "vlon", "vlat", "elon", "elat",
    "loncell", "latcell", "lonvertex", "latvertex",
})
_ROTATED_OR_PROJ_STD_NAMES = frozenset({
    "grid_latitude", "grid_longitude",
    "projection_x_coordinate", "projection_y_coordinate",
})
_ROTATED_DIM_NAMES = frozenset({"rlat", "rlon", "grid_lat", "grid_lon", "rot_lat", "rot_lon"})
_GEO_LAT_1D_NAMES = frozenset({
    "lat", "latitude", "ylat", "clat", "vlat", "elat", "latcell", "latvertex", "yc", "yg",
})
_GEO_LON_1D_NAMES = frozenset({
    "lon", "longitude", "long", "xlon", "clon", "vlon", "elon", "loncell", "lonvertex", "xc", "xg",
})
_SIBLING_GEO_HINTS = ("geo", "nav", "coord", "loc", "grid")


def _is_radian_geo_coord(arr: np.ndarray, units: str | None, var_name: str = "") -> bool:
    """Return True when coordinate values are in radians and must be converted to degrees."""
    u = str(units or "").strip().lower()
    if _DEGREE_EXPLICIT_RE.search(u):
        return False
    if u and ("irradiance" not in u and "radiance" not in u) and _RADIAN_EXPLICIT_RE.search(u):
        return True
    leaf = str(var_name or "").split("/")[-1].strip().lower()
    if leaf in _RADIAN_KNOWN_NAMES:
        vals = np.asarray(arr, dtype=np.float64)
        fin = vals[np.isfinite(vals)]
        if fin.size > 0 and float(np.max(np.abs(fin))) <= (2.0 * math.pi + 0.05):
            return True
    return False


def _maybe_radians_to_degrees(arr: np.ndarray, units: str | None, var_name: str = "") -> np.ndarray:
    """Safely convert radian geographic coordinates to degrees without corrupting degree-based regional grids."""
    a = np.asarray(arr, dtype=np.float64)
    if _is_radian_geo_coord(a, units, var_name):
        return np.rad2deg(a)
    return a


def _get_grid_mapping_name(grp: nc.Dataset, var: nc.Variable) -> str:
    """Resolve CF `grid_mapping` variable and return its lowercase `grid_mapping_name` (or '')."""
    gm_ref = str(getattr(var, "grid_mapping", "") or "").strip()
    if not gm_ref:
        return ""
    # Handle CF-1.7+ extended syntax `grid_mapping = "crs_name: coord1 coord2"`
    gm_var_name = gm_ref.split(":")[0].strip().split()[0]
    if not gm_var_name:
        return ""
    cur: nc.Dataset | None = grp
    while cur is not None:
        if gm_var_name in cur.variables:
            return str(getattr(cur.variables[gm_var_name], "grid_mapping_name", "") or "").strip().lower()
        cur = cur.parent
    return ""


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
    std = str(getattr(cvar, "standard_name", "") or "").strip().lower()
    low = dim_name.lower()
    # Never misclassify rotated-pole or projected 1D axes (e.g. rlat/rlon with units="degrees") as regular geographic lat/lon
    if std in _ROTATED_OR_PROJ_STD_NAMES:
        return False
    if low in _ROTATED_DIM_NAMES and not any(
        k in units for k in ("degrees_north", "degree_north", "degrees_east", "degree_east")
    ):
        return False
    if any(k in units for k in ("degree", "deg_", "north", "south", "east", "west")):
        return True
    if low in _GEO_LAT_1D_NAMES or low in _GEO_LON_1D_NAMES or std in ("latitude", "longitude"):
        try:
            vals = np.asarray(cvar[:], dtype=np.float64)
            if _is_radian_geo_coord(vals, units, dim_name):
                return True
            if low in ("lat", "latitude", "lon", "longitude", "long"):
                v0 = float(vals[0])
                v1 = float(vals[-1])
                if math.isfinite(v0) and math.isfinite(v1) and -185.0 <= min(v0, v1) and max(v0, v1) <= 365.0:
                    return True
        except Exception:
            pass
    return False


def _classify_2d_geo_var(vname: str, vobj: nc.Variable) -> str | None:
    units = str(getattr(vobj, "units", "") or "").lower()
    std = str(getattr(vobj, "standard_name", "") or "").lower()
    low = vname.split("/")[-1].lower()
    if "degrees_north" in units or "degree_north" in units or "radians_north" in units or std == "latitude":
        return "lat"
    if "degrees_east" in units or "degree_east" in units or "radians_east" in units or std == "longitude":
        return "lon"
    if low in ("yc", "yg") or low.startswith("gphi"):
        return "lat"
    if low in ("xc", "xg") or low.startswith("glam"):
        return "lon"
    if ("lat" in low) and ("lon" not in low) and not low.endswith(("_bnds", "_bounds", "_area")):
        return "lat"
    if ("lon" in low) and ("lat" not in low) and not low.endswith(("_bnds", "_bounds", "_area")):
        return "lon"
    return None


def _resolve_var_ref(ds: nc.Dataset, grp: nc.Dataset, ref: str) -> tuple[str, nc.Variable] | None:
    """Resolve an absolute (`/geo/lat`), relative (`../geo/lat`), or local/ancestor variable reference."""
    tok = (ref or "").strip()
    if not tok:
        return None
    if tok.startswith("/"):
        norm = "/".join(p for p in tok.split("/") if p)
        if not norm:
            return None
        try:
            g_hit, v_hit = resolve_group_and_var(ds, norm)
            gp = g_hit.path.strip("/")
            vp = f"{gp}/{v_hit.name}" if gp else v_hit.name
            return vp, v_hit
        except Exception:
            return None
    if "/" in tok:
        parts = [p for p in tok.split("/") if p]
        if parts:
            cur: nc.Dataset | None = grp
            ok = True
            for seg in parts[:-1]:
                if seg == ".":
                    continue
                if seg == "..":
                    cur = cur.parent if cur is not None else None
                elif cur is not None and seg in cur.groups:
                    cur = cur.groups[seg]
                else:
                    ok = False
                    break
                if cur is None:
                    ok = False
                    break
            if ok and cur is not None and parts[-1] in cur.variables:
                gp = cur.path.strip("/")
                vp = f"{gp}/{parts[-1]}" if gp else parts[-1]
                return vp, cur.variables[parts[-1]]
            # Fallback: try as root-relative path (e.g. "geolocation_data/latitude")
            try:
                norm = "/".join(p for p in parts if p not in (".", ".."))
                if norm:
                    g_hit, v_hit = resolve_group_and_var(ds, norm)
                    gp = g_hit.path.strip("/")
                    vp = f"{gp}/{v_hit.name}" if gp else v_hit.name
                    return vp, v_hit
            except Exception:
                pass
        return None
    cur_u: nc.Dataset | None = grp
    while cur_u is not None:
        if tok in cur_u.variables:
            gp = cur_u.path.strip("/")
            vp = f"{gp}/{tok}" if gp else tok
            return vp, cur_u.variables[tok]
        cur_u = cur_u.parent
    return None


def _is_curv_leading_time_dim(cv: nc.Variable) -> bool:
    if cv.ndim != 3 or int(cv.shape[0]) < 1:
        return False
    d0 = str(cv.dimensions[0]).strip().lower()
    if d0 in ("time", "t", "times", "tstep", "n_time", "valid_time", "time_counter"):
        return True
    return int(cv.shape[0]) == 1


def _match_curv_coord_dims(
    cv: nc.Variable, dy: str, dx: str, ny: int, nx: int, allow_shape_fallback: bool = False
) -> bool | None:
    """Return transposed bool (False/True) if 2D or 3D(time,y,x) coord matches (dy,dx), else None."""
    ndim = getattr(cv, "ndim", 0)
    if ndim == 2:
        tail_dims = (cv.dimensions[0], cv.dimensions[1])
        tail_shape = (int(cv.shape[0]), int(cv.shape[1]))
    elif _is_curv_leading_time_dim(cv):
        tail_dims = (cv.dimensions[1], cv.dimensions[2])
        tail_shape = (int(cv.shape[1]), int(cv.shape[2]))
    else:
        return None
    if tail_dims == (dy, dx):
        return False
    if tail_dims == (dx, dy):
        return True
    if allow_shape_fallback and tail_shape == (ny, nx):
        return False
    return None


def _ordered_sibling_groups(grp: nc.Dataset) -> list[nc.Dataset]:
    """Return NetCDF-4 sibling groups (and ancestor siblings), prioritizing geo/nav/coord/loc/grid names."""
    seen_ids: set[int] = {id(grp)}
    out: list[nc.Dataset] = []
    cur = grp
    while cur.parent is not None:
        parent = cur.parent
        siblings = [
            (gname, sg)
            for gname, sg in parent.groups.items()
            if id(sg) not in seen_ids
        ]
        siblings.sort(
            key=lambda item: (
                0 if any(h in item[0].lower() for h in _SIBLING_GEO_HINTS) else 1,
                item[0].lower(),
            )
        )
        for _gn, sg in siblings:
            seen_ids.add(id(sg))
            out.append(sg)
        cur = parent
    return out


def _find_curvilinear_pair_in_group(
    cur_g: nc.Dataset, var_path: str, dy: str, dx: str, ny: int, nx: int, allow_shape_fallback: bool = False
) -> tuple[str, str, bool] | None:
    low_map = {k.lower(): k for k in cur_g.variables.keys()}
    gp = cur_g.path.strip("/")

    def _scan(use_shape_fb: bool) -> tuple[str, str, bool] | None:
        for lat_k, lon_k in _CURV_KNOWN_PAIRS:
            if lat_k in low_map and lon_k in low_map:
                lv_name = low_map[lat_k]
                lov_name = low_map[lon_k]
                lv = cur_g.variables[lv_name]
                lov = cur_g.variables[lov_name]
                lt = _match_curv_coord_dims(lv, dy, dx, ny, nx, allow_shape_fallback=use_shape_fb)
                lot = _match_curv_coord_dims(lov, dy, dx, ny, nx, allow_shape_fallback=use_shape_fb)
                if lt is not None and lot is not None and lt == lot:
                    lp = f"{gp}/{lv_name}" if gp else lv_name
                    lop = f"{gp}/{lov_name}" if gp else lov_name
                    if var_path in (lp, lop):
                        return None
                    return lp, lop, lt

        lat_cands: list[tuple[str, bool]] = []
        lon_cands: list[tuple[str, bool]] = []
        for vn, vv in cur_g.variables.items():
            dt = getattr(vv, "dtype", None)
            if dt is str or not isinstance(dt, np.dtype) or not np.issubdtype(dt, np.number):
                continue
            trans = _match_curv_coord_dims(vv, dy, dx, ny, nx, allow_shape_fallback=use_shape_fb)
            if trans is None:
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
        return None

    hit = _scan(False)
    if hit is not None or not allow_shape_fallback:
        return hit
    return _scan(True)


def _find_curvilinear_pair_for_var(
    ds: nc.Dataset, var_path: str, var: nc.Variable, grp: nc.Dataset
) -> tuple[str, str, bool] | None:
    """Return (lat2d_path, lon2d_path, transposed) when var's last 2 dims are curvilinear 2D/3D lon/lat."""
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
    if ny < 4 or nx < 4 or dy == dx:
        return None
    gm_type = _get_grid_mapping_name(grp, var)
    has_non_geo_gm = bool(gm_type and gm_type != "latitude_longitude")
    if (not has_non_geo_gm) and _has_valid_1d_geo_coord(ds, grp, dy, ny) and _has_valid_1d_geo_coord(ds, grp, dx, nx):
        return None

    # Priority 1: explicit CF 'coordinates' attribute (supports local, ancestor, absolute `/geo/lat`, relative `../geo/lat`, and 3D XLAT(Time,y,x))
    coord_attr = str(getattr(var, "coordinates", "") or "")
    if coord_attr:
        lat_hit: tuple[str, bool] | None = None
        lon_hit: tuple[str, bool] | None = None
        for tok in coord_attr.replace(",", " ").split():
            tok = tok.strip()
            if not tok:
                continue
            found = _resolve_var_ref(ds, grp, tok)
            if not found:
                continue
            vp, cv = found
            trans = _match_curv_coord_dims(cv, dy, dx, ny, nx, allow_shape_fallback=("/" in tok))
            if trans is None:
                continue
            kind = _classify_2d_geo_var(vp, cv)
            if kind == "lat" and lat_hit is None:
                lat_hit = (vp, trans)
            elif kind == "lon" and lon_hit is None:
                lon_hit = (vp, trans)
        if lat_hit and lon_hit and lat_hit[1] == lon_hit[1]:
            if var_path in (lat_hit[0], lon_hit[0]):
                return None
            return lat_hit[0], lon_hit[0], lat_hit[1]

    # Priority 2 & 3: well-known & generalized 2D/3D curvilinear pairs in same or ancestor groups
    cur_g: nc.Dataset | None = grp
    while cur_g is not None:
        hit = _find_curvilinear_pair_in_group(cur_g, var_path, dy, dx, ny, nx, allow_shape_fallback=False)
        if hit is not None:
            return hit
        cur_g = cur_g.parent

    # Priority 4: NetCDF-4 sibling group coordinate discovery (NASA/ESA L2/L3: PACE, SWOT, VIIRS, Sentinel-5P, SMAP)
    if grp.parent is not None:
        for sg in _ordered_sibling_groups(grp):
            hit = _find_curvilinear_pair_in_group(sg, var_path, dy, dx, ny, nx, allow_shape_fallback=True)
            if hit is not None:
                return hit
    return None


def _read_curv_2d_coord(ds: nc.Dataset, coord_path: str) -> np.ndarray:
    """Read a 2D or 3D(time,y,x) curvilinear coordinate array at t=0 and convert radians -> degrees if needed."""
    _, cvar = resolve_group_and_var(ds, coord_path)
    units = str(getattr(cvar, "units", "") or "")
    if cvar.ndim == 3:
        arr, _ = _read_single_ds_var(
            ds, coord_path, [0, 0, 0], [1, int(cvar.shape[1]), int(cvar.shape[2])], True
        )
        arr2d = np.asarray(arr, dtype=np.float64)[0]
    else:
        arr, _ = _read_single_ds_var(ds, coord_path, None, None, True)
        arr2d = np.asarray(arr, dtype=np.float64)
    return _maybe_radians_to_degrees(arr2d, units, coord_path)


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
    """Inspect 2D (or 3D time-leading) curvilinear coordinates once (~5 ms) and define the target regular 1D lat/lon grid."""
    lat_arr = _read_curv_2d_coord(ds, lat2d_path)
    lon_arr = _read_curv_2d_coord(ds, lon2d_path)
    return _inspect_curvilinear_target_grid_from_arrays(
        lat_arr, lon_arr, lat2d_path, lon2d_path, transposed=transposed
    )


def _build_curvilinear_lookup(ds: nc.Dataset, spec: dict[str, Any]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Pure-NumPy 3D unit-sphere Voronoi nearest-cell lookup table (src_iy, src_ix, valid_mask)
    using spherical-distance Jump Flooding Algorithm (JFA+1).
    Reads 2D/3D lat/lon under NC_GLOBAL_LOCK only, then runs JFA+1 completely lock-free.
    """
    if "lat2dArray" in spec and "lon2dArray" in spec:
        lat2d = np.asarray(spec["lat2dArray"], dtype=np.float64)
        lon2d = np.asarray(spec["lon2dArray"], dtype=np.float64)
    else:
        with NC_GLOBAL_LOCK:
            lat2d = _read_curv_2d_coord(ds, spec["lat2dPath"])
            lon2d = _read_curv_2d_coord(ds, spec["lon2dPath"])
        if spec["transposed"]:
            lat2d = lat2d.T
            lon2d = lon2d.T
    return _build_curvilinear_lookup_from_arrays(lat2d, lon2d, spec)


def _build_curvilinear_lookup_from_arrays(
    lat2d: np.ndarray, lon2d: np.ndarray, spec: dict[str, Any]
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Lock-free pure-NumPy JFA+1 spherical Voronoi lookup table builder."""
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


_WRF_TIME_VAR_NAMES = frozenset({
    "times", "time_str", "date_str", "time_string", "date_string", "timestamp", "timestamps",
})
_WRF_ISO_RE = re.compile(
    r"^(\d{4})[-_/](\d{1,2})[-_/](\d{1,2})(?:[T_\s](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?)?"
)
_WRF_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _parse_wrf_times_var(ds: nc.Dataset) -> tuple[str, str, np.ndarray, str] | None:
    """
    Detect WRF 2D char array `Times(Time, DateStrLen)` (or 1D string `Times`/`time_str`/`date_str`)
    containing ISO/WRF timestamps like `b'2023-07-01_00:00:00'` and decode into synthetic CF numeric
    timestamps (`hours since 1970-01-01 00:00:00`).
    Returns `(time_dim, src_var_name, hours_f64, units_str)` or None.
    """
    for vname, var in ds.variables.items():
        if vname.lower() not in _WRF_TIME_VAR_NAMES:
            continue
        ndim = getattr(var, "ndim", 0)
        if ndim not in (1, 2):
            continue
        shape = tuple(int(s) for s in var.shape)
        if shape[0] < 1:
            continue
        dt = getattr(var, "dtype", None)
        if ndim == 2:
            if shape[1] < 10:
                continue
            is_char = (
                dt is str
                or (isinstance(dt, np.dtype) and (dt.kind in ("S", "U", "O") or (dt.kind in ("i", "u") and dt.itemsize == 1)))
            )
            if not is_char:
                continue
        else:
            is_str = dt is str or (isinstance(dt, np.dtype) and dt.kind in ("S", "U", "O"))
            if not is_str:
                continue

        try:
            raw = var[:]
            if np.ma.isMaskedArray(raw):
                raw = raw.filled(b"" if raw.dtype.kind == "S" else "")
            arr = np.asarray(raw)
        except Exception:
            continue

        hours: list[float] = []
        valid_count = 0
        for i in range(shape[0]):
            if ndim == 2:
                row = arr[i]
                if arr.dtype.kind == "S" or (arr.dtype.kind in ("i", "u") and arr.dtype.itemsize == 1):
                    s = row.tobytes().decode("utf-8", errors="ignore")
                elif arr.dtype.kind == "U":
                    s = "".join(str(ch) for ch in row.tolist())
                else:
                    s = "".join(
                        x.decode("utf-8", errors="ignore") if isinstance(x, (bytes, bytearray)) else str(x)
                        for x in row.tolist()
                    )
            else:
                item = arr[i]
                s = item.decode("utf-8", errors="ignore") if isinstance(item, (bytes, bytearray)) else str(item)
            s = s.replace("\x00", "").strip()
            m = _WRF_ISO_RE.match(s)
            if not m:
                hours.append(float("nan"))
                continue
            try:
                yr, mo, day = int(m.group(1)), int(m.group(2)), int(m.group(3))
                hh = int(m.group(4) or 0)
                mm = int(m.group(5) or 0)
                ss = int(m.group(6) or 0)
                frac_str = m.group(7) or ""
                us = int((frac_str + "000000")[:6]) if frac_str else 0
                dt_obj = datetime(yr, mo, day, hh, mm, ss, us, tzinfo=timezone.utc)
                hours.append((dt_obj - _WRF_EPOCH).total_seconds() / 3600.0)
                valid_count += 1
            except ValueError:
                hours.append(float("nan"))

        if valid_count > 0:
            time_dim = str(var.dimensions[0])
            return (
                time_dim,
                vname,
                np.ascontiguousarray(hours, dtype=np.float64),
                "hours since 1970-01-01 00:00:00",
            )
    return None


def _link_sibling_1d_coords(
    ds: nc.Dataset,
    full_meta: list[dict[str, Any]],
    var_map: dict[str, tuple[str, str, bool]],
) -> None:
    """Link 1D lat/lon coordinates from explicit CF `coordinates` paths or NetCDF-4 sibling groups."""
    for info in full_meta:
        vpath = info["name"]
        if vpath in var_map or len(info.get("shape") or []) < 2:
            continue
        try:
            grp, var = resolve_group_and_var(ds, vpath)
        except Exception:
            continue
        dims_meta = info.get("dims") or []
        if len(dims_meta) < 2:
            continue

        # 1) Honor explicit 1D paths in CF `coordinates` (e.g. "/geolocation_data/lat ../geolocation_data/lon")
        coord_attr = str(getattr(var, "coordinates", "") or "")
        if coord_attr and "/" in coord_attr:
            for tok in coord_attr.replace(",", " ").split():
                tok = tok.strip()
                if not tok or "/" not in tok:
                    continue
                found = _resolve_var_ref(ds, grp, tok)
                if not found:
                    continue
                vp, cv = found
                if getattr(cv, "ndim", 0) != 1:
                    continue
                cv_len = int(cv.shape[0])
                kind = _classify_2d_geo_var(vp, cv)
                u_cv = str(getattr(cv, "units", "") or "").strip() or (
                    "degrees_north" if kind == "lat" else ("degrees_east" if kind == "lon" else "")
                )
                for idx_ax in (len(dims_meta) - 2, len(dims_meta) - 1):
                    dm = dims_meta[idx_ax]
                    if dm.get("id") is not None:
                        continue
                    if int(dm.get("len", 0)) == cv_len and (
                        dm["name"] == cv.dimensions[0]
                        or (idx_ax == len(dims_meta) - 2 and kind == "lat")
                        or (idx_ax == len(dims_meta) - 1 and kind == "lon")
                    ):
                        dm["id"] = vp
                        if u_cv and not dm.get("units"):
                            dm["units"] = u_cv
                        break

        # 2) Search prioritized sibling groups for 1D lat/lon axes when trailing dims lack coord_id
        if grp.parent is None:
            continue
        dy_meta, dx_meta = dims_meta[-2], dims_meta[-1]
        if dy_meta.get("id") is not None and dx_meta.get("id") is not None:
            continue
        dy, ny = str(dy_meta["name"]), int(dy_meta.get("len", 0))
        dx, nx = str(dx_meta["name"]), int(dx_meta.get("len", 0))
        if ny < 2 or nx < 2:
            continue
        for sg in _ordered_sibling_groups(grp):
            sg_prefix = sg.path.strip("/")
            lat_hit: tuple[str, str] | None = None
            lon_hit: tuple[str, str] | None = None
            for vn, vv in sg.variables.items():
                if getattr(vv, "ndim", 0) != 1:
                    continue
                dt = getattr(vv, "dtype", None)
                if dt is str or not isinstance(dt, np.dtype) or not np.issubdtype(dt, np.number):
                    continue
                vp = f"{sg_prefix}/{vn}" if sg_prefix else vn
                kind = _classify_2d_geo_var(vn, vv)
                u_str = str(getattr(vv, "units", "") or "").strip()
                vlen = int(vv.shape[0])
                vdim = str(vv.dimensions[0])
                if kind == "lat" and lat_hit is None and vlen == ny and (vdim == dy or ny != nx or dy_meta.get("id") is None):
                    lat_hit = (vp, u_str or "degrees_north")
                elif kind == "lon" and lon_hit is None and vlen == nx and (vdim == dx or ny != nx or dx_meta.get("id") is None):
                    lon_hit = (vp, u_str or "degrees_east")
            if lat_hit and lon_hit:
                if dy_meta.get("id") is None:
                    dy_meta["id"] = lat_hit[0]
                    if not dy_meta.get("units"):
                        dy_meta["units"] = lat_hit[1]
                if dx_meta.get("id") is None:
                    dx_meta["id"] = lon_hit[0]
                    if not dx_meta.get("units"):
                        dx_meta["units"] = lon_hit[1]
                break


_COMPANION_GRID_PAIRS = (
    # (lat_key, lon_key, stagger_tag, model_label)
    ("lat_rho", "lon_rho", "rho", "ROMS"),
    ("lat_u", "lon_u", "u", "ROMS U"),
    ("lat_v", "lon_v", "v", "ROMS V"),
    ("lat_psi", "lon_psi", "psi", "ROMS PSI"),
    ("gphit", "glamt", "t", "NEMO T"),
    ("nav_lat", "nav_lon", "t", "NEMO"),
    ("gphiu", "glamu", "u", "NEMO U"),
    ("gphiv", "glamv", "v", "NEMO V"),
    ("gphif", "glamf", "f", "NEMO F"),
    ("geolat", "geolon", "t", "MOM6"),
    ("geolat_t", "geolon_t", "t", "MOM6 T"),
    ("geolat_u", "geolon_u", "u", "MOM6 U"),
    ("geolat_v", "geolon_v", "v", "MOM6 V"),
    ("geolat_c", "geolon_c", "c", "MOM6 C"),
    ("yc", "xc", "c", "MITgcm"),
    ("yg", "xg", "g", "MITgcm G"),
    ("tlat", "tlong", "t", "POP2 T"),
    ("tlat", "tlon", "t", "POP2 T"),
    ("ulat", "ulong", "u", "POP2 U"),
    ("ulat", "ulon", "u", "POP2 U"),
    ("xlat", "xlong", "m", "WRF"),
    ("xlat_u", "xlong_u", "u", "WRF U"),
    ("xlat_v", "xlong_v", "v", "WRF V"),
    ("clat", "clon", "c", "Companion"),
    ("latitude", "longitude", "g", "Companion"),
    ("lat", "lon", "g", "Companion"),
)

_COMPANION_FILE_TOKENS = (
    ("mesh_mask", 0),
    ("ocean_static", 0),
    ("_grd", 1),
    ("grd.", 1),
    ("hgrid", 1),
    ("grid", 2),
    ("coordinates", 3),
    ("static", 4),
    ("init", 5),
)


def _companion_stagger_hint(dy: str, dx: str) -> str:
    dyl, dxl = dy.lower(), dx.lower()
    if any(t in dxl for t in ("xi_u", "_u", "xu", "xq")) or dxl.endswith("u"):
        return "u"
    if any(t in dyl for t in ("eta_v", "_v", "yv", "yq")) or dyl.endswith("v"):
        return "v"
    if "psi" in dyl or "psi" in dxl:
        return "psi"
    if "rho" in dyl or "rho" in dxl:
        return "rho"
    if dyl in ("yg", "y_g") or dxl in ("xg", "x_g"):
        return "g"
    return "t"


def _read_companion_array(gds: nc.Dataset, vname: str) -> np.ndarray:
    v = gds.variables[vname]
    units = str(getattr(v, "units", "") or "")
    if v.ndim == 3:
        raw = np.asarray(v[0, :, :], dtype=np.float64)
    else:
        raw = np.asarray(v[:], dtype=np.float64)
    return _maybe_radians_to_degrees(raw, units, vname)


def _discover_companion_grid(
    ds: nc.Dataset,
    full_meta: list[dict[str, Any]],
    file_path: str | None,
    explicit_grid_path: str | None = None,
    mapped_vars: set[str] | None = None,
) -> dict[str, Any] | None:
    """
    Universal external companion grid discovery across ROMS, NEMO, MOM6, MITgcm, POP2, WRF, and generic models.
    Auto-discovers companion files (`*grd*`, `*grid*`, `*mesh_mask*`, `*ocean_static*`, `*coordinates*`,
    `*hgrid*`, `*static*`, `*init*`) or loads an explicit user-supplied `explicit_grid_path`.
    Supports BOTH 2D (or 3D leading-singleton/time) curvilinear grids AND 1D companion coordinate axes,
    and automatically converts radian coordinates safely to degrees.
    """
    mapped = mapped_vars or set()
    ds_dims = {k: len(v) for k, v in ds.dimensions.items()}
    needed_pairs: dict[tuple[str, str], tuple[int, int]] = {}

    for info in full_meta:
        vpath = info["name"]
        if vpath in mapped and not explicit_grid_path:
            continue
        if info.get("dtype") not in TYPE_SIZE_FALLBACK:
            continue
        if info.get("gridType") in ("profile_table", "unstructured"):
            continue
        dims_i = info.get("dimensions") or []
        shape_i = info.get("shape") or []
        if len(dims_i) < 2 or len(shape_i) < 2:
            continue
        dy, dx = str(dims_i[-2]), str(dims_i[-1])
        ny, nx = int(shape_i[-2]), int(shape_i[-1])
        if ny < 4 or nx < 4 or dy == dx:
            continue
        if (dy, dx) in needed_pairs:
            continue
        if not explicit_grid_path:
            try:
                grp, _ = resolve_group_and_var(ds, vpath)
            except Exception:
                grp = ds
            if _has_valid_1d_geo_coord(ds, grp, dy, ny) and _has_valid_1d_geo_coord(ds, grp, dx, nx):
                continue
        needed_pairs[(dy, dx)] = (ny, nx)

    has_roms_bry_dims = ("eta_rho" in ds_dims or "xi_rho" in ds_dims) and not any(
        k.lower() in ("lat_rho", "lon_rho") for k in ds.variables.keys()
    )
    if not needed_pairs and not has_roms_bry_dims:
        return None

    candidates: list[str] = []
    if explicit_grid_path:
        resolved_grid = str(Path(explicit_grid_path).resolve())
        if not os.path.isfile(resolved_grid):
            raise FileNotFoundError(f"Companion grid file not found: {resolved_grid}")
        candidates = [resolved_grid]
    else:
        if not file_path:
            return None
        base_dir = os.path.dirname(os.path.abspath(file_path))
        search_dirs: list[str] = [base_dir]
        for sub in ("grid", "Grid", "grids", "mesh", "static", "INPUT", "ROMS_forcing", "ROMS_grid"):
            cand_dir = os.path.join(base_dir, sub)
            if os.path.isdir(cand_dir) and cand_dir not in search_dirs:
                search_dirs.append(cand_dir)
        parent_dir = os.path.dirname(base_dir)
        if parent_dir and parent_dir != base_dir:
            search_dirs.append(parent_dir)
            for sub in ("ROMS_forcing", "grid", "Grid", "grids", "ROMS_grid", "mesh", "static", "INPUT"):
                cand_dir = os.path.join(parent_dir, sub)
                if os.path.isdir(cand_dir) and cand_dir not in search_dirs:
                    search_dirs.append(cand_dir)
            gp = os.path.dirname(parent_dir)
            if gp and gp != parent_dir:
                for sub in ("ROMS_forcing", "grid", "ROMS_grid", "static"):
                    cand_dir = os.path.join(gp, sub)
                    if os.path.isdir(cand_dir) and cand_dir not in search_dirs:
                        search_dirs.append(cand_dir)
                ggp = os.path.dirname(gp)
                if ggp and ggp != gp:
                    for sub in ("ROMS_forcing", "grid"):
                        cand_dir = os.path.join(ggp, sub)
                        if os.path.isdir(cand_dir) and cand_dir not in search_dirs:
                            search_dirs.append(cand_dir)

        scored_cands: list[tuple[int, int, str]] = []
        self_abs = os.path.normcase(os.path.abspath(file_path))
        seen_paths: set[str] = {self_abs}
        for d_idx, d in enumerate(search_dirs):
            try:
                entries = sorted(os.listdir(d))
            except OSError:
                continue
            for fname in entries:
                fl = fname.lower()
                if not fl.endswith((".nc", ".nc4", ".nc3")):
                    continue
                best_prio: int | None = None
                for tok, prio in _COMPANION_FILE_TOKENS:
                    if tok in fl:
                        best_prio = prio
                        break
                if best_prio is None:
                    continue
                full = os.path.join(d, fname)
                norm_full = os.path.normcase(os.path.abspath(full))
                if norm_full in seen_paths or not os.path.isfile(full):
                    continue
                seen_paths.add(norm_full)
                scored_cands.append((d_idx, best_prio, full))
        scored_cands.sort(key=lambda item: (item[0], item[1], os.path.basename(item[2]).lower()))
        candidates = [c for _di, _pr, c in scored_cands[:12]]

    for cpath in candidates:
        handle = None
        try:
            handle = _open_hdf5_unicode_safe(cpath)
            gds = handle[0]
            gdims = {k: len(v) for k, v in gds.dimensions.items()}
            low_vars = {k.lower(): k for k in gds.variables.keys()}
            gfile = os.path.basename(cpath)
            gpath_norm = os.path.normcase(os.path.abspath(cpath))

            grids2d: dict[tuple[str, str], dict[str, Any]] = {}
            axes1d: dict[str, dict[str, Any]] = {}
            matched_any = False

            for (dy, dx), (ny, nx) in needed_pairs.items():
                stagger_hint = _companion_stagger_hint(dy, dx)
                best_2d: tuple[int, str, str, bool, str] | None = None

                # 1) Try known 2D (or 3D leading-singleton/time) model coordinate pairs
                for lat_k, lon_k, tag, model_lbl in _COMPANION_GRID_PAIRS:
                    if lat_k not in low_vars or lon_k not in low_vars:
                        continue
                    lv_name = low_vars[lat_k]
                    lov_name = low_vars[lon_k]
                    lv = gds.variables[lv_name]
                    lov = gds.variables[lov_name]
                    lt = _match_curv_coord_dims(lv, dy, dx, ny, nx, allow_shape_fallback=True)
                    lot = _match_curv_coord_dims(lov, dy, dx, ny, nx, allow_shape_fallback=True)
                    if lt is None or lot is None or lt != lot:
                        continue
                    score = 10
                    l_tail = tuple(lv.dimensions[-2:])
                    if l_tail == (dy, dx) or l_tail == (dx, dy):
                        score += 20
                    if tag == stagger_hint or (stagger_hint == "t" and tag in ("t", "rho", "c", "m", "g")):
                        score += 10
                    if best_2d is None or score > best_2d[0]:
                        best_2d = (score, lv_name, lov_name, lt, model_lbl)

                # 2) Fallback: generic 2D/3D geo vars in companion file
                if best_2d is None:
                    lat_cands: list[tuple[int, str, bool]] = []
                    lon_cands: list[tuple[int, str, bool]] = []
                    for vn, vv in gds.variables.items():
                        dt = getattr(vv, "dtype", None)
                        if dt is str or not isinstance(dt, np.dtype) or not np.issubdtype(dt, np.number):
                            continue
                        tr = _match_curv_coord_dims(vv, dy, dx, ny, nx, allow_shape_fallback=True)
                        if tr is None:
                            continue
                        kind = _classify_2d_geo_var(vn, vv)
                        sc = 20 if tuple(vv.dimensions[-2:]) in ((dy, dx), (dx, dy)) else 5
                        if kind == "lat":
                            lat_cands.append((sc, vn, tr))
                        elif kind == "lon":
                            lon_cands.append((sc, vn, tr))
                    lat_cands.sort(key=lambda x: -x[0])
                    lon_cands.sort(key=lambda x: -x[0])
                    for sc1, ln, ltr in lat_cands:
                        for sc2, lonn, lotr in lon_cands:
                            if ltr == lotr:
                                best_2d = (sc1 + sc2, ln, lonn, ltr, "Companion")
                                break
                        if best_2d is not None:
                            break

                if best_2d is not None:
                    _, lv_name, lov_name, trans, model_lbl = best_2d
                    lat_arr = _read_companion_array(gds, lv_name)
                    lon_arr = _read_companion_array(gds, lov_name)
                    if trans:
                        lat_arr = lat_arr.T
                        lon_arr = lon_arr.T
                    if lat_arr.ndim == 2 and lat_arr.shape == (ny, nx) and lon_arr.shape == (ny, nx):
                        grids2d[(dy, dx)] = {
                            "lat2d": lat_arr,
                            "lon2d": lon_arr,
                            "latName": lv_name,
                            "lonName": lov_name,
                            "label": f"{model_lbl} grid ({gfile})",
                        }
                        matched_any = True
                        continue

                # 3) Try 1D companion coordinate axes (e.g. MITgcm `grid.nc` with 1D `YC(Y)` / `XC(X)`)
                lat1d_hit: tuple[int, str] | None = None
                lon1d_hit: tuple[int, str] | None = None
                for lat_k, lon_k, tag, _lbl in _COMPANION_GRID_PAIRS:
                    if lat_k in low_vars and lon_k in low_vars:
                        lv_name, lov_name = low_vars[lat_k], low_vars[lon_k]
                        lv, lov = gds.variables[lv_name], gds.variables[lov_name]
                        if getattr(lv, "ndim", 0) == 1 and getattr(lov, "ndim", 0) == 1:
                            if int(lv.shape[0]) == ny and int(lov.shape[0]) == nx:
                                sc = 10
                                if str(lv.dimensions[0]) == dy:
                                    sc += 15
                                if str(lov.dimensions[0]) == dx:
                                    sc += 15
                                if tag == stagger_hint or (stagger_hint == "t" and tag in ("t", "c", "g")):
                                    sc += 5
                                if lat1d_hit is None or sc > lat1d_hit[0]:
                                    lat1d_hit = (sc, lv_name)
                                    lon1d_hit = (sc, lov_name)
                if lat1d_hit is None or lon1d_hit is None:
                    for vn, vv in gds.variables.items():
                        if getattr(vv, "ndim", 0) != 1:
                            continue
                        dt = getattr(vv, "dtype", None)
                        if dt is str or not isinstance(dt, np.dtype) or not np.issubdtype(dt, np.number):
                            continue
                        kind = _classify_2d_geo_var(vn, vv)
                        vlen = int(vv.shape[0])
                        vdim = str(vv.dimensions[0])
                        if kind == "lat" and vlen == ny:
                            sc = 20 if vdim == dy else 5
                            if lat1d_hit is None or sc > lat1d_hit[0]:
                                lat1d_hit = (sc, vn)
                        elif kind == "lon" and vlen == nx:
                            sc = 20 if vdim == dx else 5
                            if lon1d_hit is None or sc > lon1d_hit[0]:
                                lon1d_hit = (sc, vn)
                if lat1d_hit is not None and lon1d_hit is not None:
                    lat_vec = _read_companion_array(gds, lat1d_hit[1]).ravel()
                    lon_vec = _read_companion_array(gds, lon1d_hit[1]).ravel()
                    if lat_vec.size == ny and lon_vec.size == nx:
                        axes1d[dy] = {"values": np.ascontiguousarray(lat_vec, dtype=np.float64), "units": "degrees_north", "srcName": lat1d_hit[1]}
                        axes1d[dx] = {"values": np.ascontiguousarray(lon_vec, dtype=np.float64), "units": "degrees_east", "srcName": lon1d_hit[1]}
                        matched_any = True

            # Preserve ROMS rho/u/v midpoint staggering & boundary curtain discovery
            roms_rho: tuple[np.ndarray, np.ndarray] | None = None
            if "lat_rho" in low_vars and "lon_rho" in low_vars:
                want_eta = ds_dims.get("eta_rho")
                want_xi = ds_dims.get("xi_rho")
                eta_ok = (want_eta is None) or (gdims.get("eta_rho") == want_eta)
                xi_ok = (want_xi is None) or (gdims.get("xi_rho") == want_xi)
                if eta_ok and xi_ok and (want_eta is not None or want_xi is not None):
                    lr = _read_companion_array(gds, low_vars["lat_rho"])
                    lor = _read_companion_array(gds, low_vars["lon_rho"])
                    if lr.ndim == 2 and lr.shape == lor.shape:
                        roms_rho = (lr, lor)
                        matched_any = True

            if matched_any:
                return {
                    "gridFile": gfile,
                    "gridPath": gpath_norm,
                    "grids2d": grids2d,
                    "axes1d": axes1d,
                    "romsRho": roms_rho,
                }
        except Exception:
            if explicit_grid_path:
                raise
            continue
        finally:
            if handle is not None:
                _close_cached_handle(handle)
    return None


def _discover_roms_companion_grid(
    file_path: str | None, dims: dict[str, int]
) -> dict[str, Any] | None:
    """Backward-compatible wrapper retained for legacy callers; delegates to ROMS file lookup."""
    if not file_path or not ("eta_rho" in dims or "xi_rho" in dims):
        return None
    base_dir = os.path.dirname(os.path.abspath(file_path))
    for fname in sorted(os.listdir(base_dir)):
        fl = fname.lower()
        if fl.endswith((".nc", ".nc4", ".nc3")) and any(t in fl for t in ("_grd", "grd.", "grid", "mesh_mask")):
            full = os.path.join(base_dir, fname)
            if os.path.abspath(full) == os.path.abspath(file_path):
                continue
            handle = None
            try:
                handle = _open_hdf5_unicode_safe(full)
                gds = handle[0]
                gdims = {k: len(v) for k, v in gds.dimensions.items()}
                if dims.get("eta_rho") is not None and gdims.get("eta_rho") != dims["eta_rho"]:
                    continue
                if dims.get("xi_rho") is not None and gdims.get("xi_rho") != dims["xi_rho"]:
                    continue
                low_vars = {k.lower(): k for k in gds.variables.keys()}
                if "lat_rho" in low_vars and "lon_rho" in low_vars:
                    res: dict[str, Any] = {
                        "gridFile": fname,
                        "gridPath": os.path.normcase(os.path.abspath(full)),
                        "lat_rho": _read_companion_array(gds, low_vars["lat_rho"]),
                        "lon_rho": _read_companion_array(gds, low_vars["lon_rho"]),
                    }
                    if "lat_u" in low_vars and "lon_u" in low_vars:
                        res["lat_u"] = _read_companion_array(gds, low_vars["lat_u"])
                        res["lon_u"] = _read_companion_array(gds, low_vars["lon_u"])
                    if "lat_v" in low_vars and "lon_v" in low_vars:
                        res["lat_v"] = _read_companion_array(gds, low_vars["lat_v"])
                        res["lon_v"] = _read_companion_array(gds, low_vars["lon_v"])
                    return res
            except Exception:
                continue
            finally:
                if handle is not None:
                    _close_cached_handle(handle)
    return None


def _apply_curvilinear_metadata(
    ds: nc.Dataset,
    full_meta: list[dict[str, Any]],
    file_path: str | None = None,
    explicit_grid_path: str | None = None,
) -> tuple[dict[str, Any] | None, dict[str, np.ndarray]]:
    """
    Universal geographic coordinate synthesis & curvilinear regridding:
      1) Extract 1D axes from 2D/3D rectilinear meshgrid vars (e.g. Nowicki biopump).
      2) Synthesize IOAPI-3.1 / CMAQ projected grids (GDTYP 1/2/5/6/7/9 + TFLAG time + VGLVLS)
         and WRF 2D char `Times(Time, DateStrLen)` numeric CF time coordinates.
      3) Detect embedded 2D/3D curvilinear lon/lat grids (CESM POP2, NEMO, MOM6, ROMS, WRF, Tide)
         and NetCDF-4 sibling-group satellite coordinates (PACE, SWOT, VIIRS, Sentinel-5P, SMAP).
      4) Synthesize CF `grid_mapping` projected grids (LCC, PolarStereo, Mercator, Albers, LAEA,
         TMerc, Sinusoidal, Rotated Pole, Geostationary).
      5) Universal external companion grid discovery / explicit `gridFile` attachment (ROMS, NEMO,
         MOM6, MITgcm 1D/2D, POP2, WRF, generic + safe radian auto-conversion).
    """
    synthetic_coords: dict[str, np.ndarray] = {}
    pair_specs: dict[tuple[str, str, bool], dict[str, Any] | None] = {}
    var_map: dict[str, tuple[str, str, bool]] = {}

    # 1) Extract 1D coords from 3D/2D rectilinear meshgrid variables if present
    _extract_meshgrid_1d_coords(ds, full_meta, synthetic_coords)

    # 2a) WRF 2D char `Times(Time, DateStrLen)` -> synthetic CF numeric time axis
    wrf_times = _parse_wrf_times_var(ds)
    if wrf_times is not None:
        w_tdim, w_src, w_arr, w_units = wrf_times
        w_name = w_tdim if (w_tdim not in ds.variables and w_tdim not in synthetic_coords) else "pelagic_wrf_time"
        synthetic_coords[w_name] = w_arr
        full_meta.append({
            "name": w_name,
            "dtype": "float64",
            "dtype_base": "float64",
            "shape": [int(w_arr.size)],
            "dims": [{"name": w_tdim, "len": int(w_arr.size), "id": w_name, "units": w_units, "calendar": "standard", "unlimited": False}],
            "dimensions": [w_tdim],
            "size": int(w_arr.size),
            "totalSize": int(w_arr.size * 8),
            "estimatedFloat32Bytes": int(w_arr.size * 4),
            "recommendedCoarsen": 1,
            "gridType": "regular",
            "verticalType": "standard",
            "warnings": [],
            "attributes": {"long_name": f"WRF Time ({w_src})", "units": w_units, "calendar": "standard", "axis": "T"},
            "chunked": False,
            "chunks": [int(w_arr.size)],
        })
        for info in full_meta:
            if info["name"] == w_name:
                continue
            for d in info.get("dims") or []:
                if d["name"] == w_tdim:
                    cur_u = str(d.get("units") or "").lower()
                    if d.get("id") is None or "since" not in cur_u:
                        d["id"] = w_name
                        d["units"] = w_units
                        d["calendar"] = "standard"

    # 2b) IOAPI-3.1 (CMAQ / MCIP) time, layer & projected grid synthesis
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

        # 4) CF `grid_mapping` projected/rotated grid synthesis
        gm_name_ref_raw = str(getattr(var, "grid_mapping", "") or "").strip()
        if gm_name_ref_raw and getattr(var, "ndim", 0) >= 2:
            gm_name_ref = gm_name_ref_raw.split(":")[0].strip().split()[0]
            dy, dx = var.dimensions[-2], var.dimensions[-1]
            gm_type = _get_grid_mapping_name(grp, var)
            # Never short-circuit rotated_latitude_longitude / geostationary via 1D degree-unit check!
            bypass_1d_check = gm_type in ("rotated_latitude_longitude", "geostationary")
            if bypass_1d_check or not (
                _has_valid_1d_geo_coord(ds, grp, dy, int(var.shape[-2]))
                and _has_valid_1d_geo_coord(ds, grp, dx, int(var.shape[-1]))
            ):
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

    # 4b) NetCDF-4 sibling-group 1D coordinate linking (when sibling group holds 1D lat/lon axes)
    _link_sibling_1d_coords(ds, full_meta, var_map)

    # 5) Universal external companion grid discovery / explicit `gridFile` attachment
    #    (ROMS, NEMO mesh_mask, MOM6 ocean_static, MITgcm 1D/2D grid, POP2, WRF, generic)
    ds_dims = {k: len(v) for k, v in ds.dimensions.items()}
    comp = _discover_companion_grid(
        ds,
        full_meta,
        file_path,
        explicit_grid_path=explicit_grid_path,
        mapped_vars=set(var_map.keys()),
    )
    if comp is not None:
        gfile = comp["gridFile"]
        gpath_comp = comp.get("gridPath")

        def _mid_lon(a: np.ndarray, b: np.ndarray) -> np.ndarray:
            diff = ((b - a + 180.0) % 360.0) - 180.0
            mid = a + 0.5 * diff
            if float(np.nanmin(a)) >= 0.0 and float(np.nanmax(a)) > 180.0:
                mid = mid % 360.0
            return mid

        # 5a) 2D companion curvilinear grids
        for (dy, dx), ginfo in (comp.get("grids2d") or {}).items():
            ckey_2d = (f"__comp_{gfile}_{ginfo['latName']}_{dy}__", f"__comp_{gfile}_{ginfo['lonName']}_{dx}__", False)
            spec_2d = _inspect_curvilinear_target_grid_from_arrays(
                ginfo["lat2d"],
                ginfo["lon2d"],
                ckey_2d[0],
                ckey_2d[1],
                transposed=False,
                label=ginfo.get("label") or f"Companion grid ({gfile})",
                keep_arrays=True,
            )
            if spec_2d is not None:
                if gpath_comp:
                    spec_2d["companionPath"] = gpath_comp
                pair_specs[ckey_2d] = spec_2d
                for info in full_meta:
                    if info["name"] in var_map and not explicit_grid_path:
                        continue
                    dims_i = info.get("dimensions") or []
                    if len(dims_i) >= 2 and dims_i[-2] == dy and dims_i[-1] == dx:
                        var_map[info["name"]] = ckey_2d

        # 5b) 1D companion coordinate axes (e.g. MITgcm `grid.nc` 1D `XC`/`YC`)
        existing_names_c = set(ds.variables.keys()) | {m["name"] for m in full_meta} | set(synthetic_coords.keys())
        for dname, ax_info in (comp.get("axes1d") or {}).items():
            vec = np.ascontiguousarray(ax_info["values"], dtype=np.float64)
            unit_str = str(ax_info.get("units") or "")
            src_nm = str(ax_info.get("srcName") or dname)
            cname = dname if dname not in existing_names_c else f"pelagic_comp_{dname}"
            existing_names_c.add(cname)
            synthetic_coords[cname] = vec
            full_meta.append({
                "name": cname,
                "dtype": "float64",
                "dtype_base": "float64",
                "shape": [int(vec.size)],
                "dims": [{"name": dname, "len": int(vec.size), "id": cname, "units": unit_str, "calendar": None, "unlimited": False}],
                "dimensions": [dname],
                "size": int(vec.size),
                "totalSize": int(vec.size * 8),
                "estimatedFloat32Bytes": int(vec.size * 4),
                "recommendedCoarsen": 1,
                "gridType": "regular",
                "verticalType": "standard",
                "warnings": [],
                "attributes": {
                    "long_name": f"{src_nm} (from companion grid {gfile})",
                    "units": unit_str,
                    "standard_name": "latitude" if "north" in unit_str else "longitude",
                    "pelagic_companion_grid": gfile,
                },
                "chunked": False,
                "chunks": [int(vec.size)],
            })
            for info in full_meta:
                if info["name"] == cname or info["name"] in var_map:
                    continue
                for d in info.get("dims") or []:
                    if d["name"] == dname and int(d.get("len", 0)) == int(vec.size):
                        d["id"] = cname
                        d["units"] = unit_str

        # 5c) ROMS Arakawa-C staggered midpoint fallback (xi_u / eta_v) & boundary curtains
        roms_rho = comp.get("romsRho")
        if roms_rho is not None:
            lat_rho, lon_rho = roms_rho
            if "eta_rho" in ds_dims and "xi_u" in ds_dims and ("eta_rho", "xi_u") not in (comp.get("grids2d") or {}):
                if lat_rho.shape == (ds_dims["eta_rho"], ds_dims["xi_u"] + 1):
                    lat_u = 0.5 * (lat_rho[:, :-1] + lat_rho[:, 1:])
                    lon_u = _mid_lon(lon_rho[:, :-1], lon_rho[:, 1:])
                    u_key = (f"__roms_{gfile}_lat_u__", f"__roms_{gfile}_lon_u__", False)
                    u_spec = _inspect_curvilinear_target_grid_from_arrays(
                        lat_u, lon_u, u_key[0], u_key[1],
                        transposed=False, label=f"ROMS U-grid ({gfile})", keep_arrays=True,
                    )
                    if u_spec is not None:
                        if gpath_comp:
                            u_spec["companionPath"] = gpath_comp
                        pair_specs[u_key] = u_spec
                        for info in full_meta:
                            dims_i = info.get("dimensions") or []
                            if len(dims_i) >= 2 and dims_i[-2] == "eta_rho" and dims_i[-1] == "xi_u":
                                var_map[info["name"]] = u_key

            if "eta_v" in ds_dims and "xi_rho" in ds_dims and ("eta_v", "xi_rho") not in (comp.get("grids2d") or {}):
                if lat_rho.shape == (ds_dims["eta_v"] + 1, ds_dims["xi_rho"]):
                    lat_v = 0.5 * (lat_rho[:-1, :] + lat_rho[1:, :])
                    lon_v = _mid_lon(lon_rho[:-1, :], lon_rho[1:, :])
                    v_key = (f"__roms_{gfile}_lat_v__", f"__roms_{gfile}_lon_v__", False)
                    v_spec = _inspect_curvilinear_target_grid_from_arrays(
                        lat_v, lon_v, v_key[0], v_key[1],
                        transposed=False, label=f"ROMS V-grid ({gfile})", keep_arrays=True,
                    )
                    if v_spec is not None:
                        if gpath_comp:
                            v_spec["companionPath"] = gpath_comp
                        pair_specs[v_key] = v_spec
                        for info in full_meta:
                            dims_i = info.get("dimensions") or []
                            if len(dims_i) >= 2 and dims_i[-2] == "eta_v" and dims_i[-1] == "xi_rho":
                                var_map[info["name"]] = v_key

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


def _normalize_1d_radian_coords(
    ds: nc.Dataset, full_meta: list[dict[str, Any]], synthetic_coords: dict[str, np.ndarray]
) -> None:
    """
    Safely auto-convert embedded 1D geographic latitude/longitude coordinates stored in radians
    (e.g. `units="radians"` or ICON/MPAS `clon`/`clat`) into degrees in `synthetic_coords`.
    Never converts geostationary/projected scan-angle axes (`projection_x_coordinate`/`projection_y_coordinate`)
    or small regional grids whose units mention degrees.
    """
    converted_units: dict[str, str] = {}
    for info in full_meta:
        vpath = info["name"]
        if vpath in synthetic_coords:
            continue
        if len(info.get("shape") or []) != 1 or int(info["shape"][0]) < 2:
            continue
        attrs = info.get("attributes") or {}
        std_name = str(attrs.get("standard_name", "") or "").strip().lower()
        if std_name in _ROTATED_OR_PROJ_STD_NAMES:
            continue
        units = str(attrs.get("units", "") or "").strip()
        leaf = vpath.split("/")[-1].strip().lower()
        is_lat = leaf in _GEO_LAT_1D_NAMES or std_name == "latitude" or "radians_north" in units.lower()
        is_lon = leaf in _GEO_LON_1D_NAMES or std_name == "longitude" or "radians_east" in units.lower()
        if not (is_lat or is_lon):
            continue
        try:
            arr, _ = _read_single_ds_var(ds, vpath, None, None, True)
            vals = np.asarray(arr, dtype=np.float64)
            if not _is_radian_geo_coord(vals, units, vpath):
                continue
            synthetic_coords[vpath] = np.ascontiguousarray(np.rad2deg(vals), dtype=np.float64)
            new_unit = "degrees_north" if is_lat else "degrees_east"
            converted_units[vpath] = new_unit
            new_attrs = dict(attrs)
            new_attrs["units"] = new_unit
            info["attributes"] = new_attrs
            for d in info.get("dims") or []:
                if d.get("id") == vpath:
                    d["units"] = new_unit
        except Exception:
            continue

    if converted_units:
        for info in full_meta:
            for d in info.get("dims") or []:
                cid = d.get("id")
                if cid in converted_units:
                    d["units"] = converted_units[cid]


def _normalize_shifted_lon_coords(
    ds: nc.Dataset, full_meta: list[dict[str, Any]], synthetic_coords: dict[str, np.ndarray]
) -> None:
    """
    Normalize monotonic 1D longitude coordinates shifted above 360° (e.g. OCMIP2 [180.5 .. 539.5])
    by subtracting 360° so they map directly onto [-179.5 .. +179.5] with zero data reordering.
    """
    for info in full_meta:
        vpath = info["name"]
        if len(info.get("shape") or []) != 1 or int(info["shape"][0]) < 2:
            continue
        leaf = vpath.split("/")[-1].lower()
        units = str((info.get("attributes") or {}).get("units", "")).lower()
        std_name = str((info.get("attributes") or {}).get("standard_name", "")).lower()
        is_lon = (
            leaf in ("lon", "longitude", "long", "xlon", "clon")
            or "degrees_east" in units
            or "degree_east" in units
            or std_name == "longitude"
        )
        if not is_lon:
            continue
        try:
            if vpath in synthetic_coords:
                vals = np.asarray(synthetic_coords[vpath], dtype=np.float64)
            else:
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


def _get_sentinel_snapshot(entry: dict[str, Any], var_path: str) -> frozenset[Any]:
    """Return an immutable snapshot of discovered sentinels for var_path guarded under entry['lruLock']."""
    lru_lock = entry.get("lruLock")
    if lru_lock is not None:
        with lru_lock:
            sc = entry.get("sentinelCache")
            s = sc.get(var_path) if isinstance(sc, dict) else None
            return frozenset(s) if s else frozenset()
    sc = entry.get("sentinelCache")
    s = sc.get(var_path) if isinstance(sc, dict) else None
    return frozenset(s) if s else frozenset()


def _merge_sentinels(entry: dict[str, Any], var_path: str, discovered: set[Any] | frozenset[Any] | None) -> None:
    """Thread-safely merge newly discovered sentinels into entry['sentinelCache'] under entry['lruLock']."""
    if not discovered:
        return
    lru_lock = entry.get("lruLock")
    if lru_lock is not None:
        with lru_lock:
            if not entry.get("closed"):
                entry.setdefault("sentinelCache", {}).setdefault(var_path, set()).update(discovered)
    else:
        if not entry.get("closed"):
            entry.setdefault("sentinelCache", {}).setdefault(var_path, set()).update(discovered)


def _read_entry_ds_var(
    entry: dict[str, Any],
    ds_or_idx: nc.Dataset | int,
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
    is_background: bool | None = None,
) -> tuple[np.ndarray, Any]:
    """Read a variable from ds/file_idx, serving synthetic coords, auto-regridding curvilinear grids
    via minimal source bounding boxes, and applying lonWrap consistently across full & partial slices."""
    is_bg = bool(is_background) if is_background is not None else bool(getattr(_BG_TLS, "is_bg", False))
    var_path = _normalize_var_path(var_path)
    syn = entry.get("syntheticCoords")
    if syn and var_path in syn:
        arr = np.asarray(syn[var_path], dtype=np.float64)
        if starts is not None and counts is not None and len(starts) == 1:
            arr = arr[int(starts[0]) : int(starts[0]) + int(counts[0])]
        return np.ascontiguousarray(arr, dtype=np.float64), np.float64

    # Virtual leading time axis (multi-file 2D/3D snapshots lacking an internal time dimension):
    # strip axis 0 before reading the underlying file dataset, then restore axis 0 (size 1).
    multi = entry.get("multi")
    is_virtual_var = bool(multi and multi.get("virtualTime") and var_path in multi.get("virtualVars", ()))
    if is_virtual_var:
        info_v = entry["metaByName"].get(var_path)
        exp_ndim = len(info_v["shape"]) if info_v else None
        if starts is not None and counts is not None and exp_ndim is not None and len(starts) == exp_ndim:
            starts = list(starts[1:])
            counts = list(counts[1:])

    sentinel_snap = _get_sentinel_snapshot(entry, var_path)

    curv = entry.get("curvilinear")
    if curv and var_path in curv["varMap"]:
        if is_bg and _FG_ACTIVE > 0:
            raise _PrefetchPreempted()
        pair = curv["varMap"][var_path]
        spec = curv["grids"][pair]
        map_data = spec.get("mapData")
        if map_data is None:
            # Build JFA+1 lookup completely outside NC_GLOBAL_LOCK so concurrent requests never stall 0.5-3s!
            build_lock = spec.setdefault("_buildLock", threading.Lock())
            with build_lock:
                map_data = spec.get("mapData")
                if map_data is None:
                    lat2d_arr: np.ndarray
                    lon2d_arr: np.ndarray
                    if "lat2dArray" in spec and "lon2dArray" in spec:
                        lat2d_arr = np.asarray(spec["lat2dArray"], dtype=np.float64)
                        lon2d_arr = np.asarray(spec["lon2dArray"], dtype=np.float64)
                        spec.pop("lat2dArray", None)
                        spec.pop("lon2dArray", None)
                    else:
                        with NC_GLOBAL_LOCK:
                            _ensure_entry_open(entry)
                            ds_c = _get_entry_dataset(entry, ds_or_idx) if isinstance(ds_or_idx, int) else ds_or_idx
                            has_coords = False
                            try:
                                resolve_group_and_var(ds_c, spec["lat2dPath"])
                                resolve_group_and_var(ds_c, spec["lon2dPath"])
                                has_coords = True
                            except Exception:
                                has_coords = False
                            coord_ds = ds_c if has_coords else _get_entry_dataset(entry, 0)
                            lat2d_arr = _read_curv_2d_coord(coord_ds, spec["lat2dPath"])
                            lon2d_arr = _read_curv_2d_coord(coord_ds, spec["lon2dPath"])
                        if spec["transposed"]:
                            lat2d_arr = lat2d_arr.T
                            lon2d_arr = lon2d_arr.T
                    # Lock-free JFA+1 passes!
                    map_data = _build_curvilinear_lookup_from_arrays(lat2d_arr, lon2d_arr, spec)
                    spec["mapData"] = map_data

        if is_bg and _FG_ACTIVE > 0:
            raise _PrefetchPreempted()

        local_sentinels: set[Any] = set(sentinel_snap)
        with NC_GLOBAL_LOCK:
            _ensure_entry_open(entry)
            ds = _get_entry_dataset(entry, ds_or_idx) if isinstance(ds_or_idx, int) else ds_or_idx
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
                empty_c = np.full(tuple(prefix_c) + (lat_e - lat_s, lon_e - lon_s), np.nan, dtype=np.float32)
                if is_virtual_var:
                    empty_c = np.expand_dims(empty_c, axis=0)
                return empty_c, np.float32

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
                    raw_b, target_dtype = _read_single_ds_var(ds, var_path, b_starts, b_counts, False, local_sentinels)
                    part_b = raw_b[..., rel_iy, rel_ix]
                    if part_b.dtype.kind == "f" and not np.all(vm_sub):
                        part_b[..., ~vm_sub] = np.nan
                    out_buf[off : off + cnt] = part_b
                _merge_sentinels(entry, var_path, local_sentinels - sentinel_snap)
                if is_virtual_var:
                    out_buf = np.expand_dims(out_buf, axis=0)
                return out_buf, target_dtype

            if raw_total * 4 > MAX_SLICE_BYTES:
                raise ValueError(
                    f"Requested curvilinear source slice (~{raw_total * 4 // (1024 * 1024)} MB) exceeds {MAX_SLICE_BYTES // (1024 * 1024)} MB limit"
                )

            raw, target_dtype = _read_single_ds_var(ds, var_path, raw_starts, raw_counts, False, local_sentinels)
            out = raw[..., rel_iy, rel_ix]
            if out.dtype.kind == "f" and not np.all(vm_sub):
                out[..., ~vm_sub] = np.nan
        _merge_sentinels(entry, var_path, local_sentinels - sentinel_snap)
        if is_virtual_var:
            out = np.expand_dims(out, axis=0)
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
        disc_ov: set[Any] = set()
        ov_arr, ov_dt = _read_entry_var_raw(
            entry, ds_or_idx, var_path, raw_starts, raw_counts, is_coord_full, sentinel_snap,
            strides=strides_ov, is_background=is_bg, discovered_out=disc_ov,
        )
        _merge_sentinels(entry, var_path, disc_ov)
        if is_virtual_var:
            ov_arr = np.expand_dims(ov_arr, axis=0)
        return ov_arr, ov_dt

    lon_wrap = entry.get("lonWrap")
    info_m = entry["metaByName"].get(var_path)
    if lon_wrap is not None and info_m is not None:
        lw_dim, lw_perm = lon_wrap
        if lw_dim in info_m["dimensions"]:
            lw_ax_meta = info_m["dimensions"].index(lw_dim)
            lw_ax = lw_ax_meta - 1 if is_virtual_var else lw_ax_meta
            if 0 <= lw_ax_meta < len(info_m["shape"]) and info_m["shape"][lw_ax_meta] == len(lw_perm) and lw_ax >= 0:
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
                    disc_lw: set[Any] = set()
                    arr, target_dtype = _read_entry_var_raw(
                        entry, ds_or_idx, var_path, starts, counts, is_coord_full, sentinel_snap,
                        is_background=is_bg, discovered_out=disc_lw,
                    )
                    _merge_sentinels(entry, var_path, disc_lw)
                    if lw_ax < arr.ndim and arr.shape[lw_ax] == len(lw_perm):
                        arr = np.take(arr, lw_perm, axis=lw_ax)
                    if is_virtual_var:
                        arr = np.expand_dims(arr, axis=0)
                    return arr, target_dtype

                # Partial longitude axis slice -> map [req_s : req_s + req_c) through lw_perm
                req_s = int(starts[lw_ax])
                req_c = int(counts[lw_ax])
                if req_c <= 0:
                    disc_lw0: set[Any] = set()
                    arr0, dt0 = _read_entry_var_raw(
                        entry, ds_or_idx, var_path, starts, counts, is_coord_full, sentinel_snap,
                        is_background=is_bg, discovered_out=disc_lw0,
                    )
                    _merge_sentinels(entry, var_path, disc_lw0)
                    if is_virtual_var:
                        arr0 = np.expand_dims(arr0, axis=0)
                    return arr0, dt0
                raw_idx = lw_perm[req_s : req_s + req_c]
                breaks = np.flatnonzero(np.diff(raw_idx) != 1) + 1
                runs = np.split(raw_idx, breaks)
                if len(runs) <= 4:
                    parts = []
                    target_dtype: Any = np.float32
                    disc_runs: set[Any] = set()
                    for run in runs:
                        r_s = list(starts)
                        r_c = list(counts)
                        r_s[lw_ax] = int(run[0])
                        r_c[lw_ax] = int(run.size)
                        part, target_dtype = _read_entry_var_raw(
                            entry, ds_or_idx, var_path, r_s, r_c, is_coord_full, sentinel_snap,
                            is_background=is_bg, discovered_out=disc_runs,
                        )
                        parts.append(part)
                    _merge_sentinels(entry, var_path, disc_runs)
                    arr = np.concatenate(parts, axis=lw_ax) if len(parts) > 1 else parts[0]
                    if is_virtual_var:
                        arr = np.expand_dims(arr, axis=0)
                    return arr, target_dtype
                r0 = int(raw_idx.min())
                r1 = int(raw_idx.max()) + 1
                r_s = list(starts)
                r_c = list(counts)
                r_s[lw_ax] = r0
                r_c[lw_ax] = r1 - r0
                disc_box: set[Any] = set()
                raw_box, target_dtype = _read_entry_var_raw(
                    entry, ds_or_idx, var_path, r_s, r_c, is_coord_full, sentinel_snap,
                    is_background=is_bg, discovered_out=disc_box,
                )
                _merge_sentinels(entry, var_path, disc_box)
                arr_out_lw = np.take(raw_box, raw_idx - r0, axis=lw_ax)
                if is_virtual_var:
                    arr_out_lw = np.expand_dims(arr_out_lw, axis=0)
                return arr_out_lw, target_dtype

    disc_main: set[Any] = set()
    arr_main, dt_main = _read_entry_var_raw(
        entry, ds_or_idx, var_path, starts, counts, is_coord_full, sentinel_snap,
        is_background=is_bg, discovered_out=disc_main,
    )
    _merge_sentinels(entry, var_path, disc_main)
    if is_virtual_var:
        arr_main = np.expand_dims(arr_main, axis=0)
    return arr_main, dt_main


def _get_cached_coord_1d(entry: dict[str, Any], coord_name: str, fallback_len: int) -> np.ndarray:
    with entry["lock"]:
        _ensure_entry_open(entry)
        coord_norm = _normalize_var_path(coord_name) if isinstance(coord_name, str) and coord_name.strip() else ""
        if not coord_norm:
            return np.arange(fallback_len, dtype=np.float64)
        syn = entry.get("syntheticCoords")
        if syn and coord_norm in syn:
            return np.asarray(syn[coord_norm], dtype=np.float64).ravel()
        multi = entry.get("multi")
        if multi and multi.get("virtualTime") and coord_norm == multi.get("timeDim"):
            recs = _get_session_time_records(entry)
            if recs:
                return np.asarray([float(r.get("cfNum", i)) for i, r in enumerate(recs)], dtype=np.float64)
            return np.arange(fallback_len, dtype=np.float64)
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
                j["result"] = None
                j["payload"] = None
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
            qs = entry.get("prefetchQueueSet")
            if isinstance(qs, set):
                qs.clear()
            cond = entry.get("prefetchCond")
            if cond is not None:
                cond.notify_all()
    h5_links_to_clean: list[str] = []
    with NC_GLOBAL_LOCK:
        h5_cache = entry.get("h5Cache")
        if isinstance(h5_cache, dict):
            for h5_f in list(h5_cache.values()):
                try:
                    h5_f.close()
                except Exception:
                    pass
            h5_cache.clear()
        h5_links = entry.get("h5Links")
        if isinstance(h5_links, dict):
            h5_links_to_clean.extend(lp for lp in h5_links.values() if isinstance(lp, str) and lp)
            h5_links.clear()
        h5_unsup = entry.get("h5UnsupportedFiles")
        if isinstance(h5_unsup, set):
            h5_unsup.clear()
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
    for lp_h5 in h5_links_to_clean:
        try:
            if os.path.exists(lp_h5):
                os.unlink(lp_h5)
            parent_h5 = os.path.dirname(lp_h5)
            if os.path.isdir(parent_h5) and not os.listdir(parent_h5):
                os.rmdir(parent_h5)
        except OSError:
            pass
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
    lru_lock = entry.get("lruLock")
    if lru_lock is not None:
        with lru_lock:
            for ck in ("sentinelCache", "gridStatsCache"):
                c = entry.get(ck)
                if isinstance(c, (dict, set)):
                    c.clear()
    else:
        for ck in ("sentinelCache", "gridStatsCache"):
            c = entry.get(ck)
            if isinstance(c, (dict, set)):
                c.clear()
    for ck in ("binSliceCache", "temporalCache", "climCache", "tsCache", "regionTsCache", "profileCache", "coordCache", "timeRecordsByDim"):
        c = entry.get(ck)
        if isinstance(c, (dict, set)):
            c.clear()
    inflight = entry.get("inFlightSlices")
    if isinstance(inflight, dict):
        for slot in list(inflight.values()):
            try:
                if isinstance(slot, _InFlightSlot):
                    if slot.exc is None and slot.result is None:
                        slot.exc = KeyError("Session closed")
                    slot.event.set()
                else:
                    slot.set()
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
    "t", "times", "date", "date_time", "juld", "month",
})


def _is_time_dim(name: str, units: str | None = None, attrs: dict[str, Any] | None = None) -> bool:
    low = (name or "").strip().lower()
    if low in _TIME_DIM_NAMES:
        return True
    if low.startswith("time") and not low.endswith(("_bnds", "_bounds")):
        return True
    if units:
        ul = units.lower()
        if "since" in ul or "%y%m" in ul or "yyyymm" in ul or re.search(r"year\s+as\s+%y", ul):
            return True
    if attrs:
        ax = str(attrs.get("axis") or "").strip().upper()
        sn = str(attrs.get("standard_name") or "").strip().lower()
        if ax == "T" or sn == "time":
            return True
    return False


def _is_leap_year(y: int) -> bool:
    return (y % 4 == 0 and y % 100 != 0) or (y % 400 == 0)


def _ymd_to_frac_year(
    y: int,
    mo: int,
    day: int,
    day_frac: float | str | None = None,
    calendar: str | None = "standard",
) -> float:
    """Convert (year, month, day[, day_frac]) to fractional year respecting CF calendar semantics."""
    if isinstance(day_frac, str):
        calendar = day_frac
        day_frac = None
    cal = (calendar or "standard").strip().lower() or "standard"
    mo = max(1, min(12, int(mo)))
    if cal in ("360_day", "360"):
        d = max(1, min(30, int(day)))
        doy0 = (mo - 1) * 30 + (d - 1)
        if day_frac is not None:
            return float(y) + (doy0 + max(0.0, min(1.0, float(day_frac)))) / 360.0
        return float(y) + (doy0 + 0.5) / 360.0
    if cal in ("noleap", "365_day"):
        mdays = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        days_in_yr = 365.0
    elif cal in ("all_leap", "366_day"):
        mdays = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        days_in_yr = 366.0
    else:
        leap = (int(y) % 4 == 0) if cal == "julian" else _is_leap_year(int(y))
        mdays = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        days_in_yr = 366.0 if leap else 365.0
    d = max(1, min(mdays[mo - 1], int(day)))
    doy0 = sum(mdays[: mo - 1]) + (d - 1)
    if day_frac is not None:
        return float(y) + (doy0 + max(0.0, min(1.0, float(day_frac)))) / days_in_yr
    return float(y) + (doy0 + 0.5) / days_in_yr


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

    # 1a) CDO / NCEP / ECMWF packed numeric date units:
    #     e.g. "day as %Y%m%d.%f", "month as %Y%m.%f", "year as %Y.%f", "yyyymmdd", "yyyymm"
    u_low = u_norm.lower()
    if u_low and finite_mask.any():
        if re.search(r"(%y%m%d|yyyymmdd)", u_low):
            for i, ok in enumerate(finite_mask.tolist()):
                if ok:
                    vf = float(arr[i])
                    iv = int(math.floor(vf))
                    df = max(0.0, min(1.0, vf - math.floor(vf)))
                    y, rem = divmod(iv, 10000)
                    mo, d = divmod(rem, 100)
                    if 1 <= mo <= 12 and 1 <= d <= 31:
                        out[i] = f"{y:04d}-{mo:02d}-{d:02d}"
                        parts_out[i] = (y, mo, d, df)
                    else:
                        out[i] = str(vf)
            return out, parts_out
        if re.search(r"(%y%m|yyyymm)", u_low):
            for i, ok in enumerate(finite_mask.tolist()):
                if ok:
                    vf = float(arr[i])
                    iv = int(math.floor(vf))
                    frac_m = max(0.0, vf - math.floor(vf))
                    y, mo = divmod(iv, 100)
                    if 1 <= mo <= 12:
                        if frac_m > 1e-6:
                            mdays = (31, 29 if _is_leap_year(y) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
                            df_tot = frac_m * mdays[mo - 1]
                            d = max(1, min(mdays[mo - 1], 1 + int(math.floor(df_tot))))
                            df = df_tot - math.floor(df_tot)
                        else:
                            d, df = 15, 0.0
                        out[i] = f"{y:04d}-{mo:02d}-{d:02d}"
                        parts_out[i] = (y, mo, d, df)
                    else:
                        out[i] = str(vf)
            return out, parts_out
        if re.search(r"year\s+as\s+%y", u_low):
            for i, ok in enumerate(finite_mask.tolist()):
                if ok:
                    vf = float(arr[i])
                    y = int(math.floor(vf))
                    frac_y = max(0.0, vf - y)
                    leap = _is_leap_year(y)
                    mdays = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
                    doy_f = frac_y * (366.0 if leap else 365.0)
                    rem_d = int(math.floor(doy_f))
                    df = max(0.0, min(1.0, doy_f - rem_d))
                    mo = 1
                    for md in mdays:
                        if rem_d < md:
                            break
                        rem_d -= md
                        mo += 1
                    mo = min(12, mo)
                    d = max(1, min(mdays[mo - 1], rem_d + 1))
                    out[i] = f"{y:04d}-{mo:02d}-{d:02d}"
                    parts_out[i] = (y, mo, d, df)
            return out, parts_out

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


def _detect_single_file_time(
    ds: nc.Dataset,
    file_path: str,
    full_meta: list[dict[str, Any]],
    synthetic_coords: dict[str, np.ndarray] | None = None,
) -> dict[str, Any] | None:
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
                if synthetic_coords and m["name"] in synthetic_coords:
                    raw = np.asarray(synthetic_coords[m["name"]][:1], dtype=np.float64).ravel()
                else:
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


def _clamp_calendar_ymd(y: int, mo: int, d: int, cal: str) -> tuple[int, int, int]:
    mo_c = max(1, min(12, int(mo)))
    if cal in ("360_day", "360"):
        return int(y), mo_c, max(1, min(30, int(d)))
    if cal in ("noleap", "365_day"):
        mdays = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
    elif cal in ("all_leap", "366_day"):
        mdays = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
    else:
        leap = (int(y) % 4 == 0) if cal == "julian" else _is_leap_year(int(y))
        mdays = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
    return int(y), mo_c, max(1, min(mdays[mo_c - 1], int(d)))


def _calendar_ordinal_days(y: int, mo: int, d: int, cal: str) -> int | None:
    """Exact day count from year-0 anchor for fixed-length CF calendars (zero annual drift)."""
    yc, mc, dc = _clamp_calendar_ymd(y, mo, d, cal)
    if cal in ("360_day", "360"):
        return yc * 360 + (mc - 1) * 30 + (dc - 1)
    if cal in ("noleap", "365_day"):
        mdays = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        return yc * 365 + sum(mdays[: mc - 1]) + (dc - 1)
    if cal in ("all_leap", "366_day"):
        mdays = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        return yc * 366 + sum(mdays[: mc - 1]) + (dc - 1)
    return None


def _calendar_days_between(
    d0: tuple[int, int, int], d1: tuple[int, int, int], calendar: str | None = "standard"
) -> int:
    cal = (calendar or "standard").strip().lower() or "standard"
    if cal == "360":
        cal = "360_day"
    ord0 = _calendar_ordinal_days(d0[0], d0[1], d0[2], cal)
    ord1 = _calendar_ordinal_days(d1[0], d1[1], d1[2], cal)
    if ord0 is not None and ord1 is not None:
        return int(ord1 - ord0)
    if cftime is not None and cal == "julian":
        try:
            y0, m0, dd0 = _clamp_calendar_ymd(d0[0], d0[1], d0[2], cal)
            y1, m1, dd1 = _clamp_calendar_ymd(d1[0], d1[1], d1[2], cal)
            return int((cftime.datetime(y1, m1, dd1, calendar=cal) - cftime.datetime(y0, m0, dd0, calendar=cal)).days)
        except Exception:
            pass
    y0, m0, dd0 = _clamp_calendar_ymd(max(1, d0[0]), d0[1], d0[2], "standard")
    y1, m1, dd1 = _clamp_calendar_ymd(max(1, d1[0]), d1[1], d1[2], "standard")
    return int((datetime(y1, m1, dd1) - datetime(y0, m0, dd0)).days)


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
        days_per_mo = 30.0 if cal == "360_day" else (365.0 / 12.0 if cal in ("noleap", "365_day") else (366.0 / 12.0 if cal in ("all_leap", "366_day") else 30.4375))
        out_nums: list[float] = []
        for y, mo, d in dates:
            yc, mc, dc = _clamp_calendar_ymd(y, mo, d, cal)
            diff_m = (yc * 12 + (mc - 1) - base_m) + (dc - bd) / days_per_mo
            out_nums.append(diff_m / 12.0 if is_yr else diff_m)
        return out_nums

    # 2) Year-0 epoch "days since 0000-01-01" (noleap, 360_day, all_leap, MATLAB datenum)
    m_zero = re.match(r"^\s*days?\s+since\s+0{1,4}-0?1-0?1\b", u_norm, flags=re.IGNORECASE)
    if m_zero:
        if cal in ("noleap", "365_day", "360_day", "360", "all_leap", "366_day"):
            return [float(_calendar_ordinal_days(y, mo, d, cal) or 0) for (y, mo, d) in dates]
        try:
            epoch = datetime(1, 1, 1)
            return [float((datetime(*_clamp_calendar_ymd(y, mo, d, "standard")) - epoch).days + 366) for (y, mo, d) in dates]
        except Exception:
            pass

    # 3) Exact zero-drift fixed-calendar conversion for days/hours/minutes/seconds since YYYY-MM-DD
    m_unit = re.match(
        r"^\s*(days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\s+since\s+(\d{1,4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?",
        u_norm,
        flags=re.IGNORECASE,
    )
    if m_unit and cal in ("noleap", "365_day", "360_day", "all_leap", "366_day"):
        u_tok = m_unit.group(1).lower()
        ey, em, ed = int(m_unit.group(2)), int(m_unit.group(3)), int(m_unit.group(4))
        eh = int(m_unit.group(5) or 0)
        emi = int(m_unit.group(6) or 0)
        es = int(m_unit.group(7) or 0)
        epoch_ord = _calendar_ordinal_days(ey, em, ed, cal)
        if epoch_ord is not None:
            epoch_frac = (eh * 3600.0 + emi * 60.0 + es) / 86400.0
            if u_tok.startswith("day"):
                mult = 1.0
            elif u_tok.startswith("h"):
                mult = 24.0
            elif u_tok.startswith("m"):
                mult = 1440.0
            else:
                mult = 86400.0
            return [
                float(((_calendar_ordinal_days(y, mo, d, cal) or 0) - epoch_ord - epoch_frac) * mult)
                for (y, mo, d) in dates
            ]

    if cftime is not None:
        try:
            objs = [cftime.datetime(*_clamp_calendar_ymd(y, mo, d, cal), calendar=cal) for (y, mo, d) in dates]
            nums = cftime.date2num(objs, u_norm, calendar=cal)
            return [float(x) for x in np.asarray(nums).ravel().tolist()]
        except Exception:
            pass
    # Fallback for standard Gregorian "days/hours/minutes/seconds since YYYY-MM-DD"
    if m_unit:
        try:
            u_tok = m_unit.group(1).lower()
            ey, em, ed = int(m_unit.group(2)), int(m_unit.group(3)), int(m_unit.group(4))
            eh = int(m_unit.group(5) or 0)
            emi = int(m_unit.group(6) or 0)
            es = int(m_unit.group(7) or 0)
            epoch = datetime(max(1, ey), max(1, min(12, em)), max(1, min(28 if em == 2 and not _is_leap_year(ey) else 31, ed)), eh, emi, es)
            if u_tok.startswith("day"):
                denom = 86400.0
            elif u_tok.startswith("h"):
                denom = 3600.0
            elif u_tok.startswith("m"):
                denom = 60.0
            else:
                denom = 1.0
            return [
                float((datetime(*_clamp_calendar_ymd(y, mo, d, "standard")) - epoch).total_seconds() / denom)
                for (y, mo, d) in dates
            ]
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
    # Accurate two-tailed alpha=0.05 Student-t critical value lookup + smooth Cornish-Fisher tail
    if df <= 0:
        return float("inf")
    table = {
        1: 12.7062, 2: 4.3027, 3: 3.1824, 4: 2.7764, 5: 2.5706,
        6: 2.4469, 7: 2.3646, 8: 2.3060, 9: 2.2622, 10: 2.2281,
        12: 2.1788, 15: 2.1314, 20: 2.0860, 25: 2.0595, 30: 2.0423,
        40: 2.0211, 60: 2.0003, 120: 1.9799,
    }
    if df in table:
        return table[df]
    if df > 120:
        df_f = float(df)
        return 1.959964 + 2.37227 / df_f + 2.8225 / (df_f * df_f)
    keys = sorted(table.keys())
    for a, b in zip(keys, keys[1:]):
        if a <= df <= b:
            return table[a] + (table[b] - table[a]) * (df - a) / (b - a)
    return 1.959964


_T_CRIT_95_LUT = np.asarray([_t_crit_95(k) for k in range(121)], dtype=np.float64)


def _t_crit_95_vec(df_int: np.ndarray) -> np.ndarray:
    """Vectorized two-tailed alpha=0.05 Student-t critical values via 1D LUT + Cornish-Fisher tail."""
    df_c = np.maximum(0, np.asarray(df_int, dtype=np.int32))
    out = np.empty(df_c.shape, dtype=np.float64)
    small = df_c <= 120
    if np.any(small):
        out[small] = _T_CRIT_95_LUT[df_c[small]]
    big = ~small
    if np.any(big):
        df_f = df_c[big].astype(np.float64)
        out[big] = 1.959964 + 2.37227 / df_f + 2.8225 / (df_f * df_f)
    return out


_LANCZOS_P = (
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
)
_HALF_LOG_2PI = 0.5 * math.log(2.0 * math.pi)


def _lgamma_vec(z: np.ndarray) -> np.ndarray:
    """Vectorized log-gamma accurate to <1e-14 for all real z > 0 (zero-SciPy)."""
    za = np.asarray(z, dtype=np.float64)
    out = np.empty_like(za, dtype=np.float64)
    small = za < 0.5
    if np.any(small):
        zs = za[small]
        out[small] = np.log(math.pi / np.sin(math.pi * zs)) - _lgamma_vec(1.0 - zs)
    big = ~small
    if np.any(big):
        zm1 = za[big] - 1.0
        x = np.full_like(zm1, _LANCZOS_P[0], dtype=np.float64)
        for i in range(1, len(_LANCZOS_P)):
            x += _LANCZOS_P[i] / (zm1 + float(i))
        t = zm1 + 7.5
        out[big] = _HALF_LOG_2PI + (zm1 + 0.5) * np.log(t) - t + np.log(x)
    return out


def _betainc_reg_vec(a: np.ndarray, b: np.ndarray, x: np.ndarray) -> np.ndarray:
    """Vectorized regularized incomplete beta I_x(a, b) via Modified Lentz continued fraction."""
    a_arr = np.asarray(a, dtype=np.float64)
    b_arr = np.asarray(b, dtype=np.float64)
    x_arr = np.asarray(x, dtype=np.float64)
    flip = x_arr > (a_arr + 1.0) / (a_arr + b_arr + 2.0)
    aa = np.where(flip, b_arr, a_arr)
    bb = np.where(flip, a_arr, b_arr)
    xx = np.where(flip, 1.0 - x_arr, x_arr)
    xx = np.clip(xx, 1e-300, 1.0 - 1e-16)
    bt = np.exp(
        _lgamma_vec(aa + bb) - _lgamma_vec(aa) - _lgamma_vec(bb)
        + aa * np.log(xx) + bb * np.log(1.0 - xx)
    )
    fpmin = 1e-300
    qab = aa + bb
    qap = aa + 1.0
    qam = aa - 1.0
    c = np.ones_like(xx, dtype=np.float64)
    d = 1.0 - qab * xx / qap
    d = np.where(np.abs(d) < fpmin, fpmin, d)
    d = 1.0 / d
    h = d.copy()
    for m in range(1, 201):
        m2 = float(2 * m)
        num = float(m) * (bb - float(m)) * xx / ((qam + m2) * (aa + m2))
        d = 1.0 + num * d
        d = np.where(np.abs(d) < fpmin, fpmin, d)
        c = 1.0 + num / c
        c = np.where(np.abs(c) < fpmin, fpmin, c)
        d = 1.0 / d
        h *= d * c
        num = -(aa + float(m)) * (qab + float(m)) * xx / ((aa + m2) * (qap + m2))
        d = 1.0 + num * d
        d = np.where(np.abs(d) < fpmin, fpmin, d)
        c = 1.0 + num / c
        c = np.where(np.abs(c) < fpmin, fpmin, c)
        d = 1.0 / d
        delta = d * c
        h *= delta
        if np.all(np.abs(delta - 1.0) < 1e-12):
            break
    val = bt * h / aa
    res = np.where(flip, 1.0 - val, val)
    return np.clip(res, 0.0, 1.0)


def _student_t_two_tailed_p_vec(t_abs: np.ndarray, df: np.ndarray) -> np.ndarray:
    """Exact vectorized two-tailed Student-t p-value for arbitrary positive fractional df."""
    ta_in = np.asarray(t_abs, dtype=np.float64)
    df_in = np.asarray(df, dtype=np.float64)
    ta_b, df_b = np.broadcast_arrays(ta_in, df_in)
    out = np.ones(ta_b.shape, dtype=np.float64)
    valid_df = np.isfinite(df_b) & (df_b > 0.0)
    inf_mask = valid_df & np.isinf(ta_b)
    if np.any(inf_mask):
        out[inf_mask] = 0.0
    fin_mask = valid_df & np.isfinite(ta_b) & (np.abs(ta_b) > 0.0)
    if np.any(fin_mask):
        ta_f = np.abs(ta_b[fin_mask])
        df_f = df_b[fin_mask]
        with np.errstate(over="ignore", invalid="ignore", divide="ignore"):
            x = df_f / (df_f + ta_f * ta_f)
        p_sub = np.ones_like(x, dtype=np.float64)
        p_sub[x <= 0.0] = 0.0
        mid = (x > 0.0) & (x < 1.0)
        if np.any(mid):
            p_sub[mid] = _betainc_reg_vec(0.5 * df_f[mid], np.full(int(np.sum(mid)), 0.5, dtype=np.float64), x[mid])
        out[fin_mask] = p_sub
    return out


def _student_t_two_tailed_p(t_abs: float, df: float) -> float:
    """Exact scalar two-tailed Student-t p-value for arbitrary positive fractional df."""
    if not math.isfinite(df) or df <= 0.0:
        return 1.0
    if math.isinf(t_abs):
        return 0.0
    if not math.isfinite(t_abs):
        return 1.0
    ta = abs(t_abs)
    if ta == 0.0:
        return 1.0
    return float(_student_t_two_tailed_p_vec(np.array([ta], dtype=np.float64), np.array([df], dtype=np.float64))[0])


def _tie_variance_correction_vec(ys: np.ndarray) -> np.ndarray:
    """Vectorized Mann-Kendall tie-variance correction sum_p t_p*(t_p-1)*(2*t_p+5)
    for every column of an already axis-0-sorted (K, C) matrix (NaNs sorted to end)."""
    k_len, c_len = ys.shape
    corr = np.zeros(c_len, dtype=np.float64)
    if k_len < 2 or c_len == 0:
        return corr
    eq = (ys[1:, :] == ys[:-1, :]) & np.isfinite(ys[:-1, :])
    tie_cols = np.flatnonzero(np.any(eq, axis=0))
    if tie_cols.size == 0:
        return corr
    # Transpose to (C_t, K-1) and pad each row with leading/trailing 0 so runs never cross column boundaries
    eq_c = np.ascontiguousarray(eq[:, tie_cols].T)
    stride = k_len + 1
    padded = np.zeros((eq_c.shape[0], stride), dtype=np.int8)
    padded[:, 1:k_len] = eq_c
    d = np.diff(padded.ravel())
    starts = np.flatnonzero(d == 1)
    ends = np.flatnonzero(d == -1)
    if starts.size == 0:
        return corr
    tp = (ends - starts + 1).astype(np.float64)
    row_ids = starts // stride
    contrib = tp * (tp - 1.0) * (2.0 * tp + 5.0)
    corr[tie_cols] = np.bincount(row_ids, weights=contrib, minlength=eq_c.shape[0])
    return corr


def _theil_sen_mk_chunk(
    y_mat: np.ndarray,
    x_vec: np.ndarray,
    months_vec: np.ndarray | None = None,
    cancel_check: Any = None,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Vectorized Theil-Sen median pairwise slope (per decade) and exact Mann-Kendall Z_mk
    with tie-variance correction for a (T, M) matrix of series.
    When months_vec is provided (deseasonalized monthly data), computes Hirsch-Slack-Smith (1982)
    Seasonal Theil-Sen slope & Seasonal Mann-Kendall Z_mk (within-calendar-month pairs) with
    zero seasonal attenuation bias and per-month tie-variance correction (independent_months variance).
    Returns (slope_per_decade[M], sig_p05_uint8[M]).
    """
    t_len, m_cols = y_mat.shape
    slope_out = np.full(m_cols, np.nan, dtype=np.float64)
    sig_out = np.zeros(m_cols, dtype=np.uint8)
    if t_len < 6 or m_cols == 0:
        return slope_out, sig_out

    n_fin = np.sum(np.isfinite(y_mat), axis=0)
    ok_cols = np.flatnonzero(n_fin >= 6)
    if ok_cols.size == 0:
        return slope_out, sig_out

    ii, jj = np.triu_indices(t_len, k=1)
    dx_pair = x_vec[jj] - x_vec[ii]
    pair_keep = dx_pair > 1e-12
    if months_vec is not None:
        pair_keep &= (months_vec[ii] == months_vec[jj]) & (months_vec[ii] >= 1) & (months_vec[ii] <= 12)
    ii = ii[pair_keep]
    jj = jj[pair_keep]
    dx_pair = dx_pair[pair_keep]
    if ii.size == 0:
        return slope_out, sig_out

    inv_dx32 = (1.0 / dx_pair).astype(np.float32)
    p_len = int(ii.size)
    mid = p_len // 2

    # Compute pairwise slopes in float32 (halves memory -> 2x larger column chunks, <= 32 MB)
    col_chunk = max(16, min(4096, int(ok_cols.size), int((32 * 1024 * 1024) // max(1, p_len * 4))))
    month_indices = [np.flatnonzero(months_vec == mo) for mo in range(1, 13)] if months_vec is not None else []

    for c0 in range(0, ok_cols.size, col_chunk):
        if cancel_check and cancel_check():
            raise _TemporalCancelledError("Cancelled by user")
        c_idx = ok_cols[c0 : c0 + col_chunk]
        sub_y = y_mat[:, c_idx]  # (T, C)
        # Shift each column by its first finite value in float64 before casting to float32 to preserve precision
        fin_y = np.isfinite(sub_y)
        first_i = np.argmax(fin_y, axis=0)
        y_ref = sub_y[first_i, np.arange(c_idx.size)]
        sub_y32 = (sub_y - y_ref[None, :]).astype(np.float32)

        diffs32 = sub_y32[jj, :] - sub_y32[ii, :]  # (P, C) float32
        slopes32 = diffs32 * inv_dx32[:, None]

        # Exact Mann-Kendall S statistic using branchless boolean sums (zero NaN warnings / float64 temp)
        s_stat = (np.sum(diffs32 > 0.0, axis=0) - np.sum(diffs32 < 0.0, axis=0)).astype(np.float64)
        del diffs32

        is_complete = n_fin[c_idx] == t_len
        med = np.full(c_idx.size, np.nan, dtype=np.float64)
        has_slope = np.zeros(c_idx.size, dtype=bool)

        if np.all(is_complete):
            if p_len & 1:
                part = np.partition(slopes32, mid, axis=0)
                med[:] = part[mid, :].astype(np.float64) * 10.0
            else:
                part = np.partition(slopes32, (mid - 1, mid), axis=0)
                med[:] = 0.5 * (part[mid - 1, :].astype(np.float64) + part[mid, :].astype(np.float64)) * 10.0
            has_slope[:] = True
        else:
            comp_loc = np.flatnonzero(is_complete)
            if comp_loc.size > 0:
                sc = slopes32[:, comp_loc]
                if p_len & 1:
                    part = np.partition(sc, mid, axis=0)
                    med[comp_loc] = part[mid, :].astype(np.float64) * 10.0
                else:
                    part = np.partition(sc, (mid - 1, mid), axis=0)
                    med[comp_loc] = 0.5 * (part[mid - 1, :].astype(np.float64) + part[mid, :].astype(np.float64)) * 10.0
                has_slope[comp_loc] = True

            part_loc = np.flatnonzero(~is_complete)
            if part_loc.size > 0:
                sp = slopes32[:, part_loc]
                fin_sp = np.isfinite(sp)
                nv = np.sum(fin_sp, axis=0)
                ok_p = nv > 0
                if np.any(ok_p):
                    s_clean = np.where(fin_sp[:, ok_p], sp[:, ok_p], np.float32(np.inf))
                    s_clean.sort(axis=0)
                    nv_ok = nv[ok_p]
                    ar = np.arange(nv_ok.size)
                    lo_i = (nv_ok - 1) // 2
                    hi_i = nv_ok // 2
                    med_p = 0.5 * (s_clean[lo_i, ar].astype(np.float64) + s_clean[hi_i, ar].astype(np.float64)) * 10.0
                    dst_p = part_loc[ok_p]
                    med[dst_p] = med_p
                    has_slope[dst_p] = True
        del slopes32
        slope_out[c_idx] = med

        # Vectorized exact tie-variance correction (zero per-column np.unique Python loops)
        if months_vec is None:
            nf = n_fin[c_idx].astype(np.float64)
            var_num = nf * (nf - 1.0) * (2.0 * nf + 5.0)
            ys = np.sort(sub_y, axis=0)  # NaNs sorted to end
            var_num -= _tie_variance_correction_vec(ys)
        else:
            var_num = np.zeros(c_idx.size, dtype=np.float64)
            for m_idx in month_indices:
                if m_idx.size < 2:
                    continue
                sub_m = sub_y[m_idx, :]
                nm = np.sum(np.isfinite(sub_m), axis=0).astype(np.float64)
                var_num += np.where(nm >= 2.0, nm * (nm - 1.0) * (2.0 * nm + 5.0), 0.0)
                ysm = np.sort(sub_m, axis=0)
                var_num -= _tie_variance_correction_vec(ysm)
        var_s = np.maximum(0.0, var_num / 18.0)
        z_mk = np.zeros(c_idx.size, dtype=np.float64)
        pos_var = var_s > 0.0
        if np.any(pos_var):
            sd = np.sqrt(var_s[pos_var])
            sv = s_stat[pos_var]
            z_mk[pos_var] = np.where(sv > 0.0, (sv - 1.0) / sd, np.where(sv < 0.0, (sv + 1.0) / sd, 0.0))
        sig_out[c_idx] = (has_slope & (np.abs(z_mk) > 1.96)).astype(np.uint8)

    return slope_out, sig_out


def _decode_single_year_month(val: float, units: str, calendar: str | None) -> tuple[int, int, int] | None:
    if not math.isfinite(val):
        return None
    _, parts = _decode_time_values_with_subday([float(val)], units or "", calendar)
    if parts and parts[0] is not None and parts[0][0] > 0:
        y, mo, day, _ = parts[0]
        return int(y), int(mo), int(day)
    return None


def _advance_calendar_days(
    y: int, mo: int, day: int, delta_days: int, calendar: str | None = "standard"
) -> tuple[int, int, int]:
    """Advance (y, mo, day) by `delta_days` respecting CF calendar semantics (zero drift for noleap/360_day/all_leap)."""
    cal = (calendar or "standard").strip().lower() or "standard"
    if cal == "360":
        cal = "360_day"
    if cal == "360_day":
        yc, mc, dc = _clamp_calendar_ymd(y, mo, day, cal)
        total = yc * 360 + (mc - 1) * 30 + (dc - 1) + int(delta_days)
        ny, rem = divmod(total, 360)
        nmo, nd0 = divmod(rem, 30)
        return int(ny), int(nmo) + 1, int(nd0) + 1
    if cal in ("noleap", "365_day"):
        mdays = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        yc, mc, dc = _clamp_calendar_ymd(y, mo, day, cal)
        total = yc * 365 + sum(mdays[: mc - 1]) + (dc - 1) + int(delta_days)
        ny, rem = divmod(total, 365)
        nmo = 1
        for md in mdays:
            if rem < md:
                break
            rem -= md
            nmo += 1
        return int(ny), int(nmo), int(rem) + 1
    if cal in ("all_leap", "366_day"):
        mdays = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
        yc, mc, dc = _clamp_calendar_ymd(y, mo, day, cal)
        total = yc * 366 + sum(mdays[: mc - 1]) + (dc - 1) + int(delta_days)
        ny, rem = divmod(total, 366)
        nmo = 1
        for md in mdays:
            if rem < md:
                break
            rem -= md
            nmo += 1
        return int(ny), int(nmo), int(rem) + 1
    if cal == "julian" and cftime is not None:
        try:
            yc, mc, dc = _clamp_calendar_ymd(y, mo, day, cal)
            dt_j = cftime.datetime(yc, mc, dc, calendar="julian") + timedelta(days=int(delta_days))
            return int(dt_j.year), int(dt_j.month), int(dt_j.day)
        except Exception:
            pass
    try:
        yc, mc, dc = _clamp_calendar_ymd(max(1, y), mo, day, "standard")
        dt = datetime(yc, mc, dc) + timedelta(days=int(delta_days))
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
                        if _is_time_dim(mname.split("/")[-1], str(u_attr or ""), minfo.get("attributes")):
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
            cal_str = str(cal_val) if cal_val else "standard"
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
                    fy = _ymd_to_frac_year(y, mo, day, df if has_subdaily else None, calendar=cal_str)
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
        is_virtual_time = bool(multi.get("virtualTime"))
        has_wrf_times = bool(multi.get("wrfTimesVar"))
        if (not has_wrf_times) and uniform_single and len(dates) == len(paths) and all(d is not None for d in dates):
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
                    "fracYear": _ymd_to_frac_year(y, mo, day, calendar=t_cal),
                    "cfNum": cfv,
                })
        elif is_virtual_time:
            for idx in range(len(paths)):
                d = dates[idx] if idx < len(dates) else None
                if d is not None:
                    y, mo, day = d
                    cf_list = _dates_to_cf_nums([d], t_units, t_cal)
                    cfv = cf_list[0] if cf_list else float(idx)
                    lbl = f"{y:04d}-{mo:02d}" if (day == 1 or day == 15) else f"{y:04d}-{mo:02d}-{day:02d}"
                    fy = _ymd_to_frac_year(y, mo, day, calendar=t_cal)
                else:
                    y, mo, day = 0, (idx % 12) + 1, 15
                    cfv = float(idx)
                    lbl = f"#{idx + 1}"
                    fy = float(idx) / 12.0
                records.append({
                    "fileIdx": idx,
                    "localT": 0,
                    "year": y,
                    "month": mo,
                    "day": day,
                    "label": lbl,
                    "fracYear": fy,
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
                        vlist: list[float] | None = None
                        if has_wrf_times:
                            parsed_w = _parse_wrf_times_var(ds_i)
                            if parsed_w is not None:
                                vlist = [float(x) for x in parsed_w[2].ravel().tolist()]
                        if vlist is None:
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
                            fy = _ymd_to_frac_year(y, mo, day, df if has_subdaily else None, calendar=t_cal)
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
                # Large multi-file series (>120 files): advance months/days across lt respecting CF calendar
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
                                y, mo, day = _advance_calendar_days(y0, mo0, 1, lt, calendar=t_cal)
                                lbl = f"{y:04d}-{mo:02d}-{day:02d}"
                            elif 360 <= n_lt <= 366:
                                y, mo, day = _advance_calendar_days(y0, 1, 1, lt, calendar=t_cal)
                                lbl = f"{y:04d}-{mo:02d}-{day:02d}"
                            else:
                                # Advance proportionally toward next file date or by 1 day per step
                                d_next = dates[idx + 1] if (idx + 1 < len(dates)) else None
                                if d_next is not None:
                                    span_days = max(1, _calendar_days_between((y0, mo0, day0), d_next, calendar=t_cal))
                                    off_d = int(round(span_days * lt / max(1, n_lt)))
                                else:
                                    off_d = lt
                                y, mo, day = _advance_calendar_days(y0, mo0, day0, off_d, calendar=t_cal)
                                lbl = f"{y:04d}-{mo:02d}-{day:02d}"
                            fy = _ymd_to_frac_year(y, mo, day, calendar=t_cal)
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
    r2 = max(0.0, min(1.0, 1.0 - sse / sst)) if sst > 0.0 else 0.0
    df = len(xa) - 2
    se = math.sqrt((sse / df) / sxx) if (df > 0 and sxx > 0) else 0.0
    y_scale = math.sqrt(max(0.0, sst) / max(1, len(xa)))
    slope_scale = max(abs(slope), y_scale / math.sqrt(sxx))
    se_tol = max(1e-300, 1e-12 * slope_scale)
    if se > se_tol:
        t_stat = abs(slope / se)
        p_val = _student_t_two_tailed_p(t_stat, float(df))
    elif abs(slope) > se_tol:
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
    sentinel_snap: frozenset[Any] | set[Any] | None,
) -> list[float] | None:
    """Fast parallel single-chunk HDF5 extraction for multi-file point_timeseries.
    Groups requests by (fileIdx, chunk_origin) so shared chunks (when t_per_file > 1) are never
    read or decompressed redundantly."""
    if not H5PY_AVAILABLE or entry.get("zeroInode") or entry.get("memBuf") is not None:
        return None
    multi = entry.get("multi")
    if multi and multi.get("virtualTime"):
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
    s_snap = frozenset(sentinel_snap) if sentinel_snap else frozenset()

    def _decode_chunk_group(
        job: tuple[int, bytes | None, list[tuple[int, tuple[int, ...]]], np.dtype, tuple[int, ...], dict[str, Any], Any, list[tuple[int, tuple[int, ...]]]]
    ) -> tuple[list[tuple[int, float]], set[Any]]:
        fm, raw_bytes, filters, raw_dtype, chunks, attrs_snap, fill_v, targets = job
        spec = _prepare_mask_scale_spec(attrs_snap, raw_dtype, np.float32, s_snap)
        local_disc: set[Any] = set()
        if raw_bytes is None:
            raw_vals = np.full(len(targets), fill_v, dtype=raw_dtype)
        else:
            chunk_arr = _decode_h5_chunk_bytes(raw_bytes, fm, filters, raw_dtype, chunks)
            raw_vals = np.asarray([chunk_arr[lpt] for _pos, lpt in targets], dtype=raw_dtype)
        arr_out = _apply_mask_scale_spec(spec, raw_vals, np.float32)
        if not spec["canSkipSentinels"]:
            arr_out = _apply_undocumented_sentinels(arr_out, attrs_snap, s_snap, discovered_out=local_disc)
        return [(pos, float(arr_out[i])) for i, (pos, _lpt) in enumerate(targets)], local_disc

    for b0 in range(0, len(selected), batch_size):
        if entry.get("closed"):
            raise KeyError("Session closed")
        batch_recs = selected[b0 : b0 + batch_size]
        # Group by (fileIdx, chunk_origin) so identical chunks are read & decompressed only once
        chunk_groups: dict[tuple[int, tuple[int, ...]], list[Any]] = {}
        fallback_positions: list[int] = []

        with NC_GLOBAL_LOCK:
            _ensure_entry_open(entry)
            for rel_i, r in enumerate(batch_recs):
                pos = b0 + rel_i
                f_idx = int(r["fileIdx"])
                h5f = _open_h5_for_entry_locked(entry, f_idx)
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
                    gkey = (f_idx, origin)
                    grp = chunk_groups.get(gkey)
                    if grp is None:
                        attrs_snap = _snapshot_h5_scale_attrs(dset, var_name)
                        try:
                            fm, raw_bytes = dset.id.read_direct_chunk(origin)
                        except (OSError, RuntimeError):
                            fm, raw_bytes = 0, None
                        chunk_groups[gkey] = [int(fm), raw_bytes, filters, raw_dtype, chunks, attrs_snap, dset.fillvalue, [(pos, local_pt)]]
                    else:
                        grp[7].append((pos, local_pt))
                except Exception:
                    fallback_positions.append(pos)

        jobs = [tuple(g) for g in chunk_groups.values()]
        if jobs:
            discovered_batch: set[Any] = set()
            if len(jobs) == 1:
                pairs, ldisc = _decode_chunk_group(jobs[0])
                for pos_r, val_r in pairs:
                    out_vals[pos_r] = val_r
                discovered_batch.update(ldisc)
            else:
                for pairs, ldisc in _get_h5_executor().map(_decode_chunk_group, jobs):
                    for pos_r, val_r in pairs:
                        out_vals[pos_r] = val_r
                    discovered_batch.update(ldisc)
            if discovered_batch:
                _merge_sentinels(entry, var_name, discovered_batch)
                s_snap = s_snap | discovered_batch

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

        sentinel_set = _get_sentinel_snapshot(entry, var_name)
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
    sentinel_snap: frozenset[Any] | set[Any] | None,
) -> list[float] | None:
    """Ultra-fast parallel batched HDF5 chunk reduction for multi-file region_timeseries (cos(lat) weighted).
    Groups records by (fileIdx, t_chunk_origin) so identical chunks (when t_per_file > 1) are read and
    decompressed only once."""
    if not H5PY_AVAILABLE or entry.get("zeroInode") or entry.get("memBuf") is not None:
        return None
    multi = entry.get("multi")
    if multi and multi.get("virtualTime"):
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
    sub_ny, sub_nx = y1 - y0, x1 - x0

    ndim = len(dims)
    out_vals: list[float] = [float("nan")] * len(selected)
    s_snap = frozenset(sentinel_snap) if sentinel_snap else frozenset()
    t_per_file_est = int((entry.get("multi") or {}).get("tPerFile", 1))
    batch_size = 64 if t_per_file_est > 1 else 16

    def _reduce_chunk_group(
        job: tuple[list[tuple[int, int]], list[tuple[tuple[int, ...], int, bytes | None]], list[tuple[int, tuple[int, ...]]], np.dtype, tuple[int, ...], list[int], list[int], dict[str, Any], Any]
    ) -> tuple[list[tuple[int, float]], set[Any]]:
        rec_items, chunk_jobs, filters, raw_dtype, chunks, base_s, base_e, attrs_snap, fill_v = job
        spec = _prepare_mask_scale_spec(attrs_snap, raw_dtype, np.float32, s_snap)
        local_disc: set[Any] = set()
        n_recs = len(rec_items)
        # Allocate (n_recs, sub_ny, sub_nx) or (n_recs, sub_nx, sub_ny) depending on axis order
        sp_shape = (sub_nx, sub_ny) if transposed_spatial else (sub_ny, sub_nx)
        slabs = np.empty((n_recs, sp_shape[0], sp_shape[1]), dtype=np.float32)
        t_org = base_s[t_ax]
        local_t_offsets = [lt - t_org for _pos, lt in rec_items]
        unalloc_val: float | None = None
        sp_ax0 = lon_ax if transposed_spatial else lat_ax
        sp_ax1 = lat_ax if transposed_spatial else lon_ax

        for org, fm, raw_bytes in chunk_jobs:
            # Spatial/depth slice inside chunk
            g0_0 = max(base_s[sp_ax0], org[sp_ax0])
            g1_0 = min(base_e[sp_ax0], org[sp_ax0] + chunks[sp_ax0])
            g0_1 = max(base_s[sp_ax1], org[sp_ax1])
            g1_1 = min(base_e[sp_ax1], org[sp_ax1] + chunks[sp_ax1])
            dst_0 = slice(g0_0 - base_s[sp_ax0], g1_0 - base_s[sp_ax0])
            dst_1 = slice(g0_1 - base_s[sp_ax1], g1_1 - base_s[sp_ax1])
            if raw_bytes is None:
                if unalloc_val is None:
                    u_arr = _apply_mask_scale_spec(spec, np.asarray([fill_v], dtype=raw_dtype), np.float32)
                    unalloc_val = float(u_arr[0])
                slabs[:, dst_0, dst_1] = unalloc_val
            else:
                chunk_arr = _decode_h5_chunk_bytes(raw_bytes, fm, filters, raw_dtype, chunks)
                base_idx: list[Any] = [0] * ndim
                for ax in range(ndim):
                    if ax == t_ax:
                        continue
                    elif ax == sp_ax0:
                        base_idx[ax] = slice(g0_0 - org[ax], g1_0 - org[ax])
                    elif ax == sp_ax1:
                        base_idx[ax] = slice(g0_1 - org[ax], g1_1 - org[ax])
                    else:
                        base_idx[ax] = base_s[ax] - org[ax]
                for ri, t_off in enumerate(local_t_offsets):
                    base_idx[t_ax] = t_off
                    sub_raw = chunk_arr[tuple(base_idx)]
                    _apply_mask_scale_spec(spec, sub_raw, np.float32, out_slice=slabs[ri, dst_0, dst_1])

        results: list[tuple[int, float]] = []
        for ri, (pos, _lt) in enumerate(rec_items):
            arr2d = slabs[ri]
            if not spec["canSkipSentinels"]:
                arr2d = _apply_undocumented_sentinels(arr2d, attrs_snap, s_snap, discovered_out=local_disc)
            if transposed_spatial:
                arr2d = arr2d.T
            fin = np.isfinite(arr2d) & w_pos
            if not np.any(fin):
                results.append((pos, float("nan")))
            else:
                wf = w_sub[fin]
                ws = float(wf.sum())
                if ws <= 0.0:
                    results.append((pos, float("nan")))
                else:
                    results.append((pos, float(np.dot(arr2d[fin].astype(np.float64, copy=False), wf) / ws)))
        return results, local_disc

    for b0 in range(0, len(selected), batch_size):
        if entry.get("closed"):
            raise KeyError("Session closed")
        batch_recs = selected[b0 : b0 + batch_size]
        # Group by (fileIdx, t_chunk_origin) so identical chunks are read & decompressed only once!
        t_groups: dict[tuple[int, int], list[Any]] = {}
        fallback_positions: list[int] = []

        with NC_GLOBAL_LOCK:
            _ensure_entry_open(entry)
            for rel_i, r in enumerate(batch_recs):
                pos = b0 + rel_i
                f_idx = int(r["fileIdx"])
                h5f = _open_h5_for_entry_locked(entry, f_idx)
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
                    lt = int(r["localT"])
                    t_org = (lt // chunks[t_ax]) * chunks[t_ax]
                    gkey = (f_idx, t_org)
                    grp = t_groups.get(gkey)
                    if grp is None:
                        base_s = [0] * ndim
                        base_e = [1] * ndim
                        base_s[t_ax] = t_org
                        base_e[t_ax] = t_org + 1
                        base_s[lat_ax] = y0
                        base_e[lat_ax] = y1
                        base_s[lon_ax] = x0
                        base_e[lon_ax] = x1
                        if dep_ax >= 0 and di is not None:
                            base_s[dep_ax] = di
                            base_e[dep_ax] = di + 1
                        attrs_snap = _snapshot_h5_scale_attrs(dset, var_name)
                        ax_ranges = [
                            [t_org]
                            if ax == t_ax
                            else range((base_s[ax] // chunks[ax]) * chunks[ax], ((base_e[ax] - 1) // chunks[ax] + 1) * chunks[ax], chunks[ax])
                            for ax in range(ndim)
                        ]
                        chunk_jobs: list[tuple[tuple[int, ...], int, bytes | None]] = []
                        for org in itertools.product(*ax_ranges):
                            try:
                                fm, raw_bytes = dset.id.read_direct_chunk(org)
                            except (OSError, RuntimeError):
                                fm, raw_bytes = 0, None
                            chunk_jobs.append((org, int(fm), raw_bytes))
                        t_groups[gkey] = [[(pos, lt)], chunk_jobs, filters, raw_dtype, chunks, base_s, base_e, attrs_snap, dset.fillvalue]
                    else:
                        grp[0].append((pos, lt))
                except Exception:
                    fallback_positions.append(pos)

        jobs = [tuple(g) for g in t_groups.values()]
        if jobs:
            discovered_batch: set[Any] = set()
            if len(jobs) == 1:
                pairs, ldisc = _reduce_chunk_group(jobs[0])
                for pos_r, val_r in pairs:
                    out_vals[pos_r] = val_r
                discovered_batch.update(ldisc)
            else:
                for pairs, ldisc in _get_h5_executor().map(_reduce_chunk_group, jobs):
                    for pos_r, val_r in pairs:
                        out_vals[pos_r] = val_r
                    discovered_batch.update(ldisc)
            if discovered_batch:
                _merge_sentinels(entry, var_name, discovered_batch)
                s_snap = s_snap | discovered_batch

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

        w_lat = np.maximum(0.0, np.cos(np.deg2rad(lats))) * _lat_edge_widths_deg(lats)
        w_lon = _lon_edge_widths_deg(lons)
        weights_2d = np.where(region_mask, w_lat[:, None] * w_lon[None, :], 0.0).astype(np.float64)
        sentinel_set = _get_sentinel_snapshot(entry, var_name)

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
    Extract a single grid-cell vertical depth profile normalized to strictly ascending
    positive-down meters (`depthUnit: "m"`, `raw_depths` preserved for reference).
    Releases `entry["lock"]` before file I/O and caches results (LRU 64).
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
        dims: list[str] = list(info["dimensions"])
        shape: list[int] = list(info["shape"])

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
        file_idx_read = 0
        starts = [0] * len(dims)
        counts = [1] * len(dims)
        starts[lat_ax] = li
        starts[lon_ax] = lo
        starts[dep_ax] = 0
        counts[dep_ax] = n_dep

        if multi and tdim and tdim in dims:
            records = _get_session_time_records(entry)
            if not records:
                raise ValueError("No time records available for multi-file dataset")
            clamped_t = max(0, min(len(records) - 1, int(time_idx)))
            rec = records[clamped_t]
            t_label = rec["label"]
            t_ax_multi = dims.index(tdim)
            starts[t_ax_multi] = rec["localT"]
            file_idx_read = int(rec["fileIdx"])
        elif t_ax >= 0:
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

        dep_cid = _dim_coord_id(info, dep_ax)
        dep_arr = _get_cached_coord_1d(entry, dep_cid, n_dep)
        dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax], {})
        dep_attrs = dep_meta.get("attributes") or {}
        dep_u = str(dep_meta.get("units") or dep_attrs.get("units") or "")
        dep_pos = str(dep_attrs.get("positive") or "")
        var_u = str((info.get("attributes") or {}).get("units") or "")
        lat_val_out = _finite_or_none(lat_arr[li]) if li < lat_arr.size else float(li)
        lon_val_out = _finite_or_none(lon_arr[lo]) if lo < lon_arr.size else float(lo)

        raw_dep_vec = np.asarray(
            [float(dep_arr[k]) if k < dep_arr.size else float(k) for k in range(n_dep)],
            dtype=np.float64,
        )
        if np.any(np.isfinite(raw_dep_vec)):
            z_m_sorted, valid_order, _scale = _depths_to_meters_and_order(raw_dep_vec, dep_u, dep_pos)
        else:
            z_m_sorted = np.arange(n_dep, dtype=np.float64)
            valid_order = np.arange(n_dep, dtype=np.int64)

    # Perform NetCDF/HDF5 I/O outside entry["lock"] so concurrent requests never stall
    arr, _ = _read_entry_ds_var(entry, file_idx_read, var_name, starts, counts, False)
    vals_np = np.asarray(arr, dtype=np.float64).ravel()

    depths_out: list[float | None] = [_finite_or_none(float(z_val), 3) for z_val in z_m_sorted]
    raw_depths_out: list[float | None] = [_finite_or_none(float(raw_dep_vec[int(k)]), 3) for k in valid_order]
    values_out: list[float | None] = []
    valid_vals: list[float] = []
    for k_raw in valid_order:
        k = int(k_raw)
        vv = float(vals_np[k]) if k < vals_np.size else float("nan")
        if math.isfinite(vv):
            values_out.append(round(vv, 5))
            valid_vals.append(vv)
        else:
            values_out.append(None)

    surface_val = valid_vals[0] if valid_vals else None
    bottom_val = valid_vals[-1] if valid_vals else None
    res = {
        "variable": var_name,
        "lat": lat_val_out,
        "lon": lon_val_out,
        "latIdx": li,
        "lonIdx": lo,
        "timeIdx": clamped_t,
        "timeLabel": t_label,
        "depthUnit": "m",
        "depth_unit": "m",
        "rawDepthUnit": dep_u,
        "raw_depth_unit": dep_u,
        "unit": var_u,
        "depths": depths_out,
        "rawDepths": raw_depths_out,
        "raw_depths": raw_depths_out,
        "values": values_out,
        "validCount": len(valid_vals),
        "totalCount": len(depths_out),
        "min": round(min(valid_vals), 5) if valid_vals else None,
        "max": round(max(valid_vals), 5) if valid_vals else None,
        "mean": round(sum(valid_vals) / len(valid_vals), 5) if valid_vals else None,
        "surfaceVal": round(surface_val, 5) if surface_val is not None else None,
        "bottomVal": round(bottom_val, 5) if bottom_val is not None else None,
        "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
    }
    with entry["lock"]:
        if not entry.get("closed"):
            prof_cache = entry.setdefault("profileCache", OrderedDict())
            prof_cache[cache_key] = res
            while len(prof_cache) > 64:
                prof_cache.popitem(last=False)
    return res


_TEMPORAL_JOBS_LOCK = threading.Lock()
_TEMPORAL_JOBS: "OrderedDict[str, dict[str, Any]]" = OrderedDict()
_TEMPORAL_JOB_MAX = 16


def _prune_temporal_jobs_locked() -> None:
    now = _time.perf_counter()
    dead = []
    for jid, j in _TEMPORAL_JOBS.items():
        st = j.get("status")
        if st == "running":
            continue
        ttl = 30.0 if st in ("cancelled", "error") else 120.0
        if (now - j.get("updatedAt", now)) > ttl:
            dead.append(jid)
    for jid in dead:
        job_rm = _TEMPORAL_JOBS.pop(jid, None)
        if job_rm is not None:
            job_rm["result"] = None
            job_rm["payload"] = None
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
            job_rm = _TEMPORAL_JOBS.pop(jid, None)
            if job_rm is not None:
                job_rm["result"] = None
                job_rm["payload"] = None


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


TEMPORAL_ACC_MAX_BYTES = 256 * 1024 * 1024  # Adaptive 3D depth-slab RAM cap for streaming stats
_TREND_CUBE_MAX_BYTES = 192 * 1024 * 1024
_THEIL_SEN_CUBE_MAX_BYTES = 192 * 1024 * 1024


def _compute_temporal_batch_layers(
    mode: str,
    trend_method: str,
    do_deseason: bool,
    n_selected: int,
    nz_sub: int,
    ny: int,
    nx: int,
) -> int:
    """Choose RAM-bounded depth-slab batch size using true per-voxel memory footprint."""
    n_plane = max(1, int(ny) * int(nx))
    budget = max(1, int(TEMPORAL_ACC_MAX_BYTES))
    if mode == "trend" and trend_method == "theil_sen":
        t_eff = min(int(n_selected), 160) if int(n_selected) > 180 else int(n_selected)
        bytes_per_voxel = max(64, t_eff * 8)
    elif mode == "trend" and (do_deseason or trend_method == "ols_ar1"):
        cube_one_layer = int(n_selected) * n_plane * 8
        if cube_one_layer <= min(int(_TREND_CUBE_MAX_BYTES), budget):
            bytes_per_voxel = max(64, int(n_selected) * 8)
        else:
            # Streaming multi-pass footprint: ~256 B/voxel for FWL deseason, ~80 B/voxel for AR(1)
            bytes_per_voxel = 256 if do_deseason else 80
    elif mode in ("epoch_diff", "trend", "detrended"):
        bytes_per_voxel = 64
    else:
        bytes_per_voxel = 20
    return max(1, min(int(nz_sub), int(budget // max(1, n_plane * bytes_per_voxel))))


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


def _reject_nonfinite_json(constant: str) -> Any:
    raise ValueError("Non-finite JSON number (NaN/Infinity) is not allowed")


def _coerce_opt_int(body: dict[str, Any], key: str, default: int | None = None) -> int | None:
    val = body.get(key)
    if val is None:
        return default
    if isinstance(val, bool):
        raise ValueError(f"Parameter '{key}' must be an integer, not boolean")
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        if not math.isfinite(val) or not val.is_integer():
            raise ValueError(f"Parameter '{key}' must be a finite integer")
        return int(val)
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return default
        try:
            return int(s)
        except ValueError as exc:
            raise ValueError(f"Parameter '{key}' must be an integer") from exc
    raise ValueError(f"Parameter '{key}' must be an integer")


def _coerce_opt_float(body: dict[str, Any], key: str, default: float | None = None) -> float | None:
    val = body.get(key)
    if val is None:
        return default
    if isinstance(val, bool):
        raise ValueError(f"Parameter '{key}' must be a number, not boolean")
    try:
        f = float(val)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Parameter '{key}' must be a finite number") from exc
    if not math.isfinite(f):
        raise ValueError(f"Parameter '{key}' must be a finite number")
    return f


def _parse_bbox_4(bbox: Any) -> tuple[float, float, float, float]:
    if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
        raise ValueError("bbox mode requires [latMin, latMax, lonMin, lonMax]")
    vals: list[float] = []
    for item in bbox:
        if isinstance(item, bool) or item is None:
            raise ValueError("bbox coordinates must be finite numbers")
        try:
            f = float(item)
        except (TypeError, ValueError) as exc:
            raise ValueError("bbox coordinates must be finite numbers") from exc
        if not math.isfinite(f):
            raise ValueError("bbox coordinates must be finite numbers")
        vals.append(f)
    return vals[0], vals[1], vals[2], vals[3]


def _parse_temporal_kwargs(body: dict[str, Any]) -> dict[str, Any]:
    t_idx = _coerce_opt_int(body, "targetTimeIdx")
    if t_idx is None:
        t_idx = _coerce_opt_int(body, "targetStep")
    raw_anom_mode = body.get("anomalyTargetMode")
    anom_mode = str(raw_anom_mode).strip().lower() if isinstance(raw_anom_mode, str) and raw_anom_mode.strip() else None
    return {
        "var_name": _normalize_var_path(body["variable"]),
        "mode": str(body.get("mode", "annual")),
        "depth_idx": _coerce_opt_int(body, "depthIdx"),
        "depth_start": _coerce_opt_int(body, "depthStart"),
        "depth_end": _coerce_opt_int(body, "depthEnd"),
        "target_month": _coerce_opt_int(body, "targetMonth"),
        "target_time_idx": t_idx,
        "target_year_start": _coerce_opt_int(body, "targetYearStart"),
        "target_year_end": _coerce_opt_int(body, "targetYearEnd"),
        "year_start": _coerce_opt_int(body, "yearStart"),
        "year_end": _coerce_opt_int(body, "yearEnd"),
        "stride": int(_coerce_opt_int(body, "stride", 1) or 1),
        "baseline_year_start": _coerce_opt_int(body, "baselineYearStart"),
        "baseline_year_end": _coerce_opt_int(body, "baselineYearEnd"),
        "epoch_a_start": _coerce_opt_int(body, "epochAStart"),
        "epoch_a_end": _coerce_opt_int(body, "epochAEnd"),
        "epoch_b_start": _coerce_opt_int(body, "epochBStart"),
        "epoch_b_end": _coerce_opt_int(body, "epochBEnd"),
        "deseasonalize": bool(body.get("deseasonalize", False)),
        "trend_method": str(body.get("trendMethod", "ols") or "ols"),
        "anomaly_target_mode": anom_mode,
    }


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
    baseline_year_start: int | None = None,
    baseline_year_end: int | None = None,
    epoch_a_start: int | None = None,
    epoch_a_end: int | None = None,
    epoch_b_start: int | None = None,
    epoch_b_end: int | None = None,
    deseasonalize: bool = False,
    trend_method: str = "ols",
    target_year_start: int | None = None,
    target_year_end: int | None = None,
    anomaly_target_mode: str | None = None,
) -> tuple[np.ndarray, np.ndarray | None, dict[str, Any]]:
    """
    RAM-bounded streaming temporal statistics across single-file or multi-file NetCDF datasets
    for either a single depth layer (2D output [ny, nx]) or a user-selected depth layer range
    [depth_start..depth_end] (3D output [nz, ny, nx]).
    Releases `entry["lock"]` before executing file I/O loops so concurrent slice/probe/close stay responsive.
    """
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    stride = max(1, int(stride))
    mode = mode.lower().strip()
    trend_method = str(trend_method or "ols").strip().lower()
    if trend_method not in ("ols", "ols_ar1", "theil_sen"):
        raise ValueError(f"Unsupported trendMethod: {trend_method}. Expected 'ols', 'ols_ar1', or 'theil_sen'.")
    season_months = {
        "djf": {12, 1, 2},
        "mam": {3, 4, 5},
        "jja": {6, 7, 8},
        "son": {9, 10, 11},
    }
    # Never apply monthly [::stride] after month/season filtering (prevents dropping 2/3 of DJF or months)
    eff_stride = 1 if (mode in season_months or mode in ("climatology", "anomaly")) else stride

    if year_start is not None and year_end is not None and year_start > year_end:
        year_start, year_end = year_end, year_start
    if baseline_year_start is not None and baseline_year_end is not None and baseline_year_start > baseline_year_end:
        baseline_year_start, baseline_year_end = baseline_year_end, baseline_year_start
    if target_year_start is not None and target_year_end is not None and target_year_start > target_year_end:
        target_year_start, target_year_end = target_year_end, target_year_start
    if epoch_a_start is not None and epoch_a_end is not None and epoch_a_start > epoch_a_end:
        epoch_a_start, epoch_a_end = epoch_a_end, epoch_a_start
    if epoch_b_start is not None and epoch_b_end is not None and epoch_b_start > epoch_b_end:
        epoch_b_start, epoch_b_end = epoch_b_end, epoch_b_start

    # Phase 1: Snapshot metadata, select records, and check caches under entry["lock"]
    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = list(info["dimensions"])
        shape: list[int] = list(info["shape"])
        lat_ax, lon_ax, t_ax_s, dep_ax_opt, _lats, _lons, _ = _find_spatial_axes(entry, var_name)
        dep_ax = dep_ax_opt if dep_ax_opt is not None else -1
        multi = entry.get("multi")
        tdim = multi.get("timeDim") if (multi and multi.get("timeDim") in dims) else (dims[t_ax_s] if t_ax_s is not None else None)
        if not tdim or tdim not in dims:
            raise ValueError(f"Variable {var_name} has no merged time dimension")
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

        records = list(_get_session_time_records(entry, time_dim=tdim))
        if not records:
            raise ValueError("No time records available for temporal computation")
        total_files = int(len(entry.get("paths") or []))

        cadence = _infer_time_cadence(records)
        if cadence == "annual" and (mode in season_months or mode == "climatology"):
            raise ValueError("Annual dataset does not support seasonal or monthly climatology; use Annual Mean, Anomaly, Epoch Diff, Detrended, or Trend.")

        base_records = [
            r for r in records
            if (year_start is None or r["year"] == 0 or r["year"] >= year_start)
            and (year_end is None or r["year"] == 0 or r["year"] <= year_end)
        ]

        # Independent baseline, target-period anomaly & epoch selection
        has_baseline = (mode in ("anomaly", "climatology")) and (baseline_year_start is not None or baseline_year_end is not None)
        has_target_period = (mode == "anomaly") and (target_year_start is not None or target_year_end is not None)
        anomaly_period_target = False
        target_period_recs: list[dict[str, Any]] = []
        recs_a: list[dict[str, Any]] = []
        recs_b: list[dict[str, Any]] = []
        target_rec = None
        anomaly_period_fallback = False
        overlap_warning = False

        if mode == "epoch_diff":
            if (epoch_a_start is None and epoch_a_end is None) or (epoch_b_start is None and epoch_b_end is None):
                raise ValueError("epoch_diff mode requires epochAStart/epochAEnd and epochBStart/epochBEnd")
            recs_a = [
                r for r in records
                if (epoch_a_start is None or r["year"] == 0 or r["year"] >= epoch_a_start)
                and (epoch_a_end is None or r["year"] == 0 or r["year"] <= epoch_a_end)
            ]
            recs_b = [
                r for r in records
                if (epoch_b_start is None or r["year"] == 0 or r["year"] >= epoch_b_start)
                and (epoch_b_end is None or r["year"] == 0 or r["year"] <= epoch_b_end)
            ]
            if target_month is not None and 1 <= int(target_month) <= 12 and cadence != "annual":
                tm = int(target_month)
                recs_a = [r for r in recs_a if r["month"] == tm]
                recs_b = [r for r in recs_b if r["month"] == tm]
            else:
                recs_a = recs_a[::eff_stride]
                recs_b = recs_b[::eff_stride]
            if len(recs_a) < 2 or len(recs_b) < 2:
                raise ValueError(
                    f"Epoch A ({len(recs_a)} timesteps) and Epoch B ({len(recs_b)} timesteps) must each contain at least 2 valid timesteps"
                )
            keys_a = {(int(r["fileIdx"]), int(r["localT"])) for r in recs_a}
            keys_b = {(int(r["fileIdx"]), int(r["localT"])) for r in recs_b}
            a_yrs = [int(r["year"]) for r in recs_a if r.get("year")]
            b_yrs = [int(r["year"]) for r in recs_b if r.get("year")]
            yr_ov = bool(a_yrs and b_yrs and (min(a_yrs) <= max(b_yrs) and min(b_yrs) <= max(a_yrs)))
            overlap_warning = bool((keys_a & keys_b) or yr_ov)
            selected = recs_a + recs_b
        elif mode in ("anomaly", "detrended"):
            if mode == "anomaly":
                anom_mode_norm = (anomaly_target_mode or "").strip().lower() if isinstance(anomaly_target_mode, str) else ""
                if anom_mode_norm == "step":
                    want_period_target = False
                elif anom_mode_norm == "period":
                    want_period_target = True
                elif target_time_idx is not None:
                    # Explicit targetTimeIdx / targetStep always runs single-step anomaly
                    want_period_target = False
                else:
                    want_period_target = bool(
                        has_target_period or (has_baseline and (year_start is not None or year_end is not None))
                    )

                if has_baseline:
                    clim_base_records = [
                        r for r in records
                        if (baseline_year_start is None or r["year"] == 0 or r["year"] >= baseline_year_start)
                        and (baseline_year_end is None or r["year"] == 0 or r["year"] <= baseline_year_end)
                    ]
                    if not clim_base_records:
                        raise ValueError(f"No timesteps match baseline period [{baseline_year_start}, {baseline_year_end}]")
                else:
                    clim_base_records = base_records
                    if not clim_base_records:
                        raise ValueError("No baseline timesteps match the selected year range")

                if want_period_target:
                    anomaly_period_target = True
                    if has_target_period:
                        target_pool = [
                            r for r in records
                            if (target_year_start is None or r["year"] == 0 or r["year"] >= target_year_start)
                            and (target_year_end is None or r["year"] == 0 or r["year"] <= target_year_end)
                        ]
                        # If caller set targetYearStart/End == yearStart/End with no custom baseline on a sub-period,
                        # compare the target sub-period against the full dataset climatology rather than itself!
                        if not has_baseline and len(records) > len(target_pool):
                            base_keys = {(int(r["fileIdx"]), int(r["localT"])) for r in clim_base_records}
                            targ_keys = {(int(r["fileIdx"]), int(r["localT"])) for r in target_pool}
                            if base_keys == targ_keys:
                                clim_base_records = list(records)
                    else:
                        target_pool = base_records
                    if cadence != "annual" and target_month is not None and 1 <= int(target_month) <= 12:
                        tm = int(target_month)
                        selected = [r for r in clim_base_records if r["month"] == tm]
                        target_period_recs = [r for r in target_pool if r["month"] == tm]
                        if not selected:
                            raise ValueError(f"No baseline timesteps found for calendar month {tm}; refusing cross-season fallback")
                        if not target_period_recs:
                            raise ValueError(f"No target timesteps found for calendar month {tm} in target period")
                    else:
                        selected = list(clim_base_records)
                        target_period_recs = list(target_pool)
                        if not target_period_recs:
                            raise ValueError("No timesteps match the requested target period")
                else:
                    tidx = max(0, min(len(records) - 1, int(target_time_idx or 0)))
                    target_rec = records[tidx]
                    target_month = target_rec["month"]
                    if cadence != "annual" and target_month is not None and 1 <= int(target_month) <= 12:
                        tm = int(target_month)
                        month_recs = [r for r in clim_base_records if r["month"] == tm]
                        if not month_recs:
                            raise ValueError(
                                f"No baseline timesteps found for calendar month {tm}; refusing cross-season fallback"
                            )
                        if len(month_recs) >= 2 or has_baseline:
                            selected = month_recs
                        else:
                            # Single-year dataset where no calendar month repeats: label explicitly as Period Anomaly
                            month_counts: dict[int, int] = {}
                            for r in clim_base_records:
                                mm = int(r.get("month", 0))
                                if 1 <= mm <= 12:
                                    month_counts[mm] = month_counts.get(mm, 0) + 1
                            if len(clim_base_records) >= 2 and max(month_counts.values(), default=0) <= 1:
                                selected = list(clim_base_records)
                                anomaly_period_fallback = True
                            else:
                                selected = month_recs
                    else:
                        selected = list(clim_base_records)
                        if cadence == "annual":
                            anomaly_period_fallback = True
            else:
                tidx = max(0, min(len(records) - 1, int(target_time_idx or 0)))
                target_rec = records[tidx]
                selected = base_records[::eff_stride]
        elif mode in season_months:
            wanted = season_months[mode]
            selected = [r for r in base_records if r["month"] in wanted]
        elif mode == "climatology":
            if has_baseline:
                clim_src = [
                    r for r in records
                    if (baseline_year_start is None or r["year"] == 0 or r["year"] >= baseline_year_start)
                    and (baseline_year_end is None or r["year"] == 0 or r["year"] <= baseline_year_end)
                ]
                if not clim_src:
                    raise ValueError(f"No timesteps match baseline period [{baseline_year_start}, {baseline_year_end}]")
            else:
                clim_src = base_records
            if target_month is not None and 1 <= int(target_month) <= 12:
                tm = int(target_month)
                selected = [r for r in clim_src if r["month"] == tm]
            else:
                selected = list(clim_src)
        else:
            selected = base_records[::eff_stride]

        if not selected:
            raise ValueError("No timesteps match the selected mode / year range")

        do_deseason = (
            mode == "trend"
            and bool(deseasonalize)
            and cadence == "monthly"
            and len(selected) >= 24
            and len({int(r["month"]) for r in selected if 1 <= int(r["month"]) <= 12}) >= 2
        )

        norm_month = None if anomaly_period_fallback else (int(target_month) if (target_month is not None and 1 <= int(target_month) <= 12) else None)
        norm_tidx = (int(target_time_idx or 0) if not anomaly_period_target else None) if mode in ("anomaly", "detrended") else None
        depth_key = (d0, d1)
        result_key = (
            var_name,
            mode,
            depth_key,
            norm_month,
            norm_tidx,
            year_start,
            year_end,
            eff_stride,
            anomaly_period_fallback,
            baseline_year_start if has_baseline else None,
            baseline_year_end if has_baseline else None,
            target_year_start if has_target_period else None,
            target_year_end if has_target_period else None,
            anomaly_period_target,
            (int(selected[0]["year"]), int(selected[-1]["year"]), len(selected)) if mode == "anomaly" else None,
            epoch_a_start if mode == "epoch_diff" else None,
            epoch_a_end if mode == "epoch_diff" else None,
            epoch_b_start if mode == "epoch_diff" else None,
            epoch_b_end if mode == "epoch_diff" else None,
            do_deseason if mode == "trend" else False,
            trend_method if mode == "trend" else "ols",
        )
        cached_res = _bounded_cache_get(entry, "temporalCache", result_key)
        if cached_res is not None:
            c_arr, c_sig, c_meta = cached_res
            hit_meta = dict(c_meta)
            hit_meta["cached"] = True
            hit_meta["elapsedMs"] = round((_time.perf_counter() - t0_wall) * 1000.0, 1)
            if progress_cb:
                progress_cb(len(selected), len(selected), "cache hit", True)
            return c_arr, c_sig, hit_meta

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

        clim_y0 = baseline_year_start if has_baseline else year_start
        clim_y1 = baseline_year_end if has_baseline else year_end
        clim_key = (var_name, depth_key, norm_month if mode in ("climatology", "anomaly") else mode, clim_y0, clim_y1, eff_stride)
        cached_clim_3d = _bounded_cache_get(entry, "climCache", clim_key) if mode in ("climatology", "anomaly") else None

    # Phase 2: Execute all multi-file I/O and heavy numerical reductions OUTSIDE entry["lock"]!
    def read_slab(
        rec: dict[str, Any],
        b_start: int | None,
        b_cnt: int,
        row_slice: tuple[int, int] | None = None,
    ) -> np.ndarray:
        starts = [0] * len(dims)
        counts = list(shape)
        starts[t_ax] = rec["localT"]
        counts[t_ax] = 1
        if dep_ax >= 0 and b_start is not None:
            starts[dep_ax] = b_start
            counts[dep_ax] = b_cnt
        if row_slice is not None and lat_ax >= 0:
            r0_s, r1_s = int(row_slice[0]), int(row_slice[1])
            starts[lat_ax] = r0_s
            counts[lat_ax] = max(0, r1_s - r0_s)
            exp_ny = max(0, r1_s - r0_s)
        else:
            exp_ny = ny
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
                if sub.shape == (b_cnt, exp_ny, nx):
                    return sub
        if arr.size != b_cnt * exp_ny * nx:
            raise ValueError(f"Cannot reshape temporal slab of size {arr.size} into ({b_cnt}, {exp_ny}, {nx})")
        return arr.reshape(b_cnt, exp_ny, nx)

    def _is_cancelled() -> bool:
        return bool(entry.get("closed") or (cancel_check and cancel_check()))

    def iter_slabs(
        recs_seq: list[dict[str, Any]],
        b_start: int | None,
        b_cnt: int,
        row_slice: tuple[int, int] | None = None,
    ):
        r0_s, r1_s = (int(row_slice[0]), int(row_slice[1])) if row_slice is not None else (0, ny)
        if multi is not None and len(recs_seq) >= 2 and lat_ax >= 0 and lon_ax >= 0:
            yield from _iter_multi_slabs_h5_batched(
                entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
                recs_seq, b_start, b_cnt, r0_s, r1_s, 0, nx,
                cancel_check=_is_cancelled,
            )
            return
        for ti_loc, rec_loc in enumerate(recs_seq):
            if _is_cancelled():
                raise _TemporalCancelledError("Cancelled by user")
            yield ti_loc, rec_loc, read_slab(rec_loc, b_start, b_cnt, row_slice=row_slice)

    batch_layers = _compute_temporal_batch_layers(
        mode, trend_method, do_deseason, len(selected), nz_sub, ny, nx
    )
    batches: list[tuple[int, int]] = []
    off = 0
    while off < nz_sub:
        cnt = min(batch_layers, nz_sub - off)
        batches.append((off, cnt))
        off += cnt

    total_steps = len(selected)
    total_work = len(batches) * total_steps
    effective_sampled_count = len(selected)
    sig_mask_3d: np.ndarray | None = None
    sig_pct: float | None = None
    _used_cache = False
    extra_meta: dict[str, Any] = {}

    if mode == "epoch_diff":
        out_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
        sig_mask_3d = np.zeros((nz_sub, ny, nx), dtype=np.uint8)
        work_done = 0
        for b_off, b_cnt in batches:
            b_dep_start = (d0 + b_off) if d0 is not None else None
            batch_tag = f" (L{b_off + 1}–{b_off + b_cnt}/{nz_sub})" if len(batches) > 1 else ""
            n_a = np.zeros((b_cnt, ny, nx), dtype=np.int32)
            mean_a = np.zeros((b_cnt, ny, nx), dtype=np.float64)
            m2_a = np.zeros((b_cnt, ny, nx), dtype=np.float64)
            for _ti, r, sl_raw in iter_slabs(recs_a, b_dep_start, b_cnt):
                sl = np.asarray(sl_raw, dtype=np.float64)
                fin = np.isfinite(sl)
                if np.any(fin):
                    np.add(n_a, fin, out=n_a)
                    delta = np.where(fin, sl - mean_a, 0.0)
                    np.add(mean_a, delta / np.maximum(n_a, 1), out=mean_a)
                    delta2 = np.where(fin, sl - mean_a, 0.0)
                    np.add(m2_a, delta * delta2, out=m2_a)
                work_done += 1
                if progress_cb:
                    progress_cb(work_done, total_work, f"A: {r.get('label', '')}{batch_tag}", False)

            n_b = np.zeros((b_cnt, ny, nx), dtype=np.int32)
            mean_b = np.zeros((b_cnt, ny, nx), dtype=np.float64)
            m2_b = np.zeros((b_cnt, ny, nx), dtype=np.float64)
            for _ti, r, sl_raw in iter_slabs(recs_b, b_dep_start, b_cnt):
                sl = np.asarray(sl_raw, dtype=np.float64)
                fin = np.isfinite(sl)
                if np.any(fin):
                    np.add(n_b, fin, out=n_b)
                    delta = np.where(fin, sl - mean_b, 0.0)
                    np.add(mean_b, delta / np.maximum(n_b, 1), out=mean_b)
                    delta2 = np.where(fin, sl - mean_b, 0.0)
                    np.add(m2_b, delta * delta2, out=m2_b)
                work_done += 1
                if progress_cb:
                    progress_cb(work_done, total_work, f"B: {r.get('label', '')}{batch_tag}", False)

            diff_b = np.full((b_cnt, ny, nx), np.nan, dtype=np.float64)
            has_both = (n_a >= 1) & (n_b >= 1)
            diff_b[has_both] = mean_b[has_both] - mean_a[has_both]
            out_3d[b_off : b_off + b_cnt] = diff_b.astype(np.float32)

            sig_b = np.zeros((b_cnt, ny, nx), dtype=np.uint8)
            testable = (n_a >= 2) & (n_b >= 2)
            if np.any(testable):
                na_f = n_a[testable].astype(np.float64)
                nb_f = n_b[testable].astype(np.float64)
                va = np.maximum(0.0, m2_a[testable] / (na_f - 1.0))
                vb = np.maximum(0.0, m2_b[testable] / (nb_f - 1.0))
                sea2 = va / na_f
                seb2 = vb / nb_f
                se2 = sea2 + seb2
                dv = diff_b[testable]
                scale_dv = np.maximum(np.abs(dv), np.maximum(np.abs(mean_a[testable]), np.abs(mean_b[testable])))
                se_tol = np.maximum(1e-300, 1e-12 * scale_dv)
                sig_local = np.zeros(na_f.shape, dtype=np.uint8)
                zero_se = se2 <= (se_tol * se_tol)
                if np.any(zero_se):
                    sig_local[zero_se] = (np.abs(dv[zero_se]) > se_tol[zero_se]).astype(np.uint8)
                pos_se = ~zero_se
                if np.any(pos_se):
                    se2_p = se2[pos_se]
                    sea2_p = sea2[pos_se]
                    seb2_p = seb2[pos_se]
                    t_abs = np.abs(dv[pos_se]) / np.sqrt(se2_p)
                    denom_df = (sea2_p * sea2_p) / (na_f[pos_se] - 1.0) + (seb2_p * seb2_p) / (nb_f[pos_se] - 1.0)
                    df_w = np.where(denom_df > 0.0, (se2_p * se2_p) / np.where(denom_df > 0.0, denom_df, 1.0), na_f[pos_se] + nb_f[pos_se] - 2.0)
                    p_vals = _student_t_two_tailed_p_vec(t_abs, df_w)
                    sig_local[pos_se] = (p_vals < 0.05).astype(np.uint8)
                sig_b[testable] = sig_local
            sig_mask_3d[b_off : b_off + b_cnt] = sig_b

        fin_count = int(np.sum(np.isfinite(out_3d)))
        sig_pct = float(np.sum(sig_mask_3d == 1) / fin_count * 100.0) if fin_count else 0.0
        a_y0, a_y1 = recs_a[0]["year"], recs_a[-1]["year"]
        b_y0, b_y1 = recs_b[0]["year"], recs_b[-1]["year"]
        a_lbl = f"{a_y0}–{a_y1}" if a_y0 and a_y1 else "Period A"
        b_lbl = f"{b_y0}–{b_y1}" if b_y0 and b_y1 else "Period B"
        label_zh = f"三维时期差 {b_lbl} − {a_lbl} ({span_str})" if is_3d_out and span_str else f"时期差 {b_lbl} − {a_lbl}"
        label_en = f"3D Epoch Diff {b_lbl} − {a_lbl} ({span_str})" if is_3d_out and span_str else f"Epoch Diff {b_lbl} − {a_lbl}"
        extra_meta = {
            "epochAStart": int(epoch_a_start) if epoch_a_start is not None else (int(a_y0) if a_y0 else None),
            "epochAEnd": int(epoch_a_end) if epoch_a_end is not None else (int(a_y1) if a_y1 else None),
            "epochBStart": int(epoch_b_start) if epoch_b_start is not None else (int(b_y0) if b_y0 else None),
            "epochBEnd": int(epoch_b_end) if epoch_b_end is not None else (int(b_y1) if b_y1 else None),
            "epochACount": len(recs_a),
            "epochBCount": len(recs_b),
            "overlapWarning": bool(overlap_warning),
        }

    elif mode == "trend" and (do_deseason or trend_method != "ols"):
        out_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
        sig_mask_3d = np.zeros((nz_sub, ny, nx), dtype=np.uint8)
        x0 = float(selected[0]["fracYear"])
        x_all = np.asarray([float(r["fracYear"]) - x0 for r in selected], dtype=np.float64)
        months_all = np.asarray([int(r["month"]) for r in selected], dtype=np.int32)
        t_len = len(selected)

        if trend_method == "theil_sen":
            # Cap pairwise matrix cleanly at 160 evenly spaced steps if T > 180 (exact loop for T <= 180)
            if t_len > 180:
                idx_sub = np.unique(np.round(np.linspace(0, t_len - 1, 160)).astype(np.int32))
                ts_selected = [selected[int(i)] for i in idx_sub]
                x_ts = x_all[idx_sub]
                months_ts = months_all[idx_sub] if do_deseason else None
            else:
                ts_selected = selected
                x_ts = x_all
                months_ts = months_all if do_deseason else None
            t_read = len(ts_selected)
            effective_sampled_count = t_read
            total_work = len(batches) * t_read
            work_done = 0
            for b_off, b_cnt in batches:
                b_dep_start = (d0 + b_off) if d0 is not None else None
                batch_tag = f" (L{b_off + 1}–{b_off + b_cnt}/{nz_sub})" if len(batches) > 1 else ""
                cube_bytes = t_read * b_cnt * ny * nx * 8
                if cube_bytes <= _THEIL_SEN_CUBE_MAX_BYTES:
                    cube = np.empty((t_read, b_cnt, ny, nx), dtype=np.float64)
                    for ti, r, sl_raw in iter_slabs(ts_selected, b_dep_start, b_cnt):
                        cube[ti] = np.asarray(sl_raw, dtype=np.float64)
                        work_done += 1
                        if progress_cb:
                            progress_cb(work_done, total_work, f"{r.get('label', '')}{batch_tag}", False)
                    flat_y = cube.reshape(t_read, -1)
                    sl_flat, sg_flat = _theil_sen_mk_chunk(flat_y, x_ts, months_vec=months_ts, cancel_check=_is_cancelled)
                    out_3d[b_off : b_off + b_cnt] = sl_flat.reshape(b_cnt, ny, nx).astype(np.float32)
                    sig_mask_3d[b_off : b_off + b_cnt] = sg_flat.reshape(b_cnt, ny, nx)
                else:
                    # Spatial row tiling reading strictly [r0:r1, :] from disk (no full-plane over-read!)
                    tile_cap = max(1, min(128 * 1024 * 1024, _THEIL_SEN_CUBE_MAX_BYTES))
                    rows_per_tile = max(1, min(ny, tile_cap // max(1, t_read * b_cnt * nx * 8)))
                    tiles = [(r0, min(ny, r0 + rows_per_tile)) for r0 in range(0, ny, rows_per_tile)]
                    tile_total = len(batches) * len(tiles) * t_read
                    for r0, r1 in tiles:
                        cube_t = np.empty((t_read, b_cnt, r1 - r0, nx), dtype=np.float64)
                        for ti, r, sl_raw in iter_slabs(ts_selected, b_dep_start, b_cnt, row_slice=(r0, r1)):
                            cube_t[ti] = np.asarray(sl_raw, dtype=np.float64)
                            work_done += 1
                            if progress_cb:
                                progress_cb(work_done, tile_total, f"{r.get('label', '')}{batch_tag}", False)
                        flat_y = cube_t.reshape(t_read, -1)
                        sl_flat, sg_flat = _theil_sen_mk_chunk(flat_y, x_ts, months_vec=months_ts, cancel_check=_is_cancelled)
                        out_3d[b_off : b_off + b_cnt, r0:r1, :] = sl_flat.reshape(b_cnt, r1 - r0, nx).astype(np.float32)
                        sig_mask_3d[b_off : b_off + b_cnt, r0:r1, :] = sg_flat.reshape(b_cnt, r1 - r0, nx)
        else:
            # trend_method in ("ols", "ols_ar1") with exact Frisch-Waugh-Lovell deseasonalization (df = n - K - 1) and/or AR(1) n_eff
            work_done = 0
            for b_off, b_cnt in batches:
                b_dep_start = (d0 + b_off) if d0 is not None else None
                batch_tag = f" (L{b_off + 1}–{b_off + b_cnt}/{nz_sub})" if len(batches) > 1 else ""
                cube_bytes = t_len * b_cnt * ny * nx * 8
                if cube_bytes <= _TREND_CUBE_MAX_BYTES:
                    cube = np.empty((t_len, b_cnt, ny, nx), dtype=np.float64)
                    for ti, r, sl_raw in iter_slabs(selected, b_dep_start, b_cnt):
                        cube[ti] = np.asarray(sl_raw, dtype=np.float64)
                        work_done += 1
                        if progress_cb:
                            progress_cb(work_done, total_work, f"{r.get('label', '')}{batch_tag}", False)

                    fin_c = np.isfinite(cube)
                    n_acc = np.sum(fin_c, axis=0)
                    out_b = np.full((b_cnt, ny, nx), np.nan, dtype=np.float32)
                    sig_b = np.zeros((b_cnt, ny, nx), dtype=np.uint8)
                    valid = n_acc >= 6
                    if np.any(valid):
                        yv = cube[:, valid].copy()  # (T, M)
                        fv = fin_c[:, valid]  # (T, M)
                        nf = n_acc[valid].astype(np.float64)
                        x_mat = np.broadcast_to(x_all[:, None], yv.shape).copy()
                        k_months = np.zeros(yv.shape[1], dtype=np.float64)

                        if do_deseason:
                            # Frisch-Waugh-Lovell: demean BOTH y and x within each calendar month (zero attenuation bias!)
                            for mo in range(1, 13):
                                m_idx = np.flatnonzero(months_all == mo)
                                if m_idx.size == 0:
                                    continue
                                fm = fv[m_idx, :]
                                cm = np.sum(fm, axis=0)
                                k_months += (cm > 0).astype(np.float64)
                                ym_sum = np.sum(np.where(fm, yv[m_idx, :], 0.0), axis=0)
                                xm_sum = np.sum(np.where(fm, x_mat[m_idx, :], 0.0), axis=0)
                                ym_bar = np.where(cm > 0, ym_sum / np.maximum(cm, 1), 0.0)
                                xm_bar = np.where(cm > 0, xm_sum / np.maximum(cm, 1), 0.0)
                                yv[m_idx, :] = np.where(fm, yv[m_idx, :] - ym_bar[None, :], np.nan)
                                x_mat[m_idx, :] = np.where(fm, x_mat[m_idx, :] - xm_bar[None, :], 0.0)
                            y0_v = np.zeros(yv.shape[1], dtype=np.float64)
                        else:
                            # Shift y by first finite value per cell to eliminate catastrophic cancellation
                            first_idx = np.argmax(fv, axis=0)
                            y0_v = yv[first_idx, np.arange(yv.shape[1])]

                        ys = np.where(fv, yv - y0_v[None, :], 0.0)
                        xf = np.where(fv, x_mat, 0.0)
                        sx = np.sum(xf, axis=0)
                        sxx = np.sum(xf * xf, axis=0)
                        sy = np.sum(ys, axis=0)
                        sxy = np.sum(xf * ys, axis=0)
                        syy = np.sum(ys * ys, axis=0)

                        sxx_c = sxx - (sx * sx) / nf
                        sxy_c = sxy - (sx * sy) / nf
                        syy_c = syy - (sy * sy) / nf
                        good = sxx_c > 1e-12
                        if do_deseason:
                            good = good & (nf > (k_months + 2.0))
                        slope = np.zeros_like(nf)
                        slope[good] = sxy_c[good] / sxx_c[good]
                        sse = np.maximum(0.0, syy_c - slope * sxy_c)
                        p_params = (k_months + 1.0) if do_deseason else 2.0

                        if trend_method == "ols_ar1":
                            x_bar = sx / nf
                            y_bar = sy / nf
                            fit = y_bar[None, :] + slope[None, :] * (x_mat - x_bar[None, :])
                            res = np.where(fv, (yv - y0_v[None, :]) - fit, np.nan)
                            r_prev = res[:-1, :]
                            r_curr = res[1:, :]
                            pair_ok = np.isfinite(r_prev) & np.isfinite(r_curr)
                            n_pairs = np.sum(pair_ok, axis=0).astype(np.float64)
                            rp0 = np.where(pair_ok, r_prev, 0.0)
                            rc0 = np.where(pair_ok, r_curr, 0.0)
                            m1 = np.where(n_pairs > 0, np.sum(rp0, axis=0) / np.maximum(n_pairs, 1.0), 0.0)
                            m2 = np.where(n_pairs > 0, np.sum(rc0, axis=0) / np.maximum(n_pairs, 1.0), 0.0)
                            d1_p = np.where(pair_ok, rp0 - m1[None, :], 0.0)
                            d2_p = np.where(pair_ok, rc0 - m2[None, :], 0.0)
                            cov12 = np.sum(d1_p * d2_p, axis=0)
                            v1_p = np.sum(d1_p * d1_p, axis=0)
                            v2_p = np.sum(d2_p * d2_p, axis=0)
                            denom_r = np.sqrt(np.maximum(0.0, v1_p * v2_p))
                            r1 = np.where((n_pairs >= 3.0) & (denom_r > 0.0), cov12 / np.where(denom_r > 0.0, denom_r, 1.0), 0.0)
                            r1 = np.clip(r1, -0.95, 0.95)
                            r1_pos = np.maximum(0.0, r1)
                            n_eff = np.maximum(3.0, nf * (1.0 - r1_pos) / (1.0 + r1_pos))
                            df_use = np.maximum(1.0, n_eff - p_params)
                        else:
                            df_use = np.maximum(1.0, nf - p_params)

                        se = np.sqrt((sse / df_use) / np.maximum(sxx_c, 1e-12))
                        y_scale = np.sqrt(np.maximum(0.0, syy_c) / np.maximum(nf, 1.0))
                        slope_scale = np.maximum(np.abs(slope), y_scale / np.sqrt(np.maximum(sxx_c, 1e-12)))
                        se_tol = np.maximum(1e-300, 1e-12 * slope_scale)
                        t_abs = np.where(
                            se > se_tol,
                            np.abs(slope) / np.where(se > se_tol, se, 1.0),
                            np.where(np.abs(slope) > se_tol, np.inf, 0.0),
                        )
                        p_vals = _student_t_two_tailed_p_vec(t_abs, df_use)
                        sig_local = (good & (p_vals < 0.05)).astype(np.uint8)
                        vals_out = np.full_like(nf, np.nan, dtype=np.float64)
                        vals_out[good] = slope[good] * 10.0
                        out_b[valid] = vals_out.astype(np.float32)
                        sig_b[valid] = sig_local
                    out_3d[b_off : b_off + b_cnt] = out_b
                    sig_mask_3d[b_off : b_off + b_cnt] = sig_b
                else:
                    # Streaming multi-pass fallback when full cube > _TREND_CUBE_MAX_BYTES
                    passes = (1 if do_deseason else 0) + 1 + (1 if trend_method == "ols_ar1" else 0)
                    stream_total = len(batches) * t_len * passes
                    m_mean: np.ndarray | None = None
                    m_xmean: np.ndarray | None = None
                    k_months_3d: np.ndarray | None = None
                    if do_deseason:
                        m_sum = np.zeros((12, b_cnt, ny, nx), dtype=np.float64)
                        m_xsum = np.zeros((12, b_cnt, ny, nx), dtype=np.float64)
                        cnt_dtype = np.uint16 if t_len < 65535 else np.int32
                        m_cnt = np.zeros((12, b_cnt, ny, nx), dtype=cnt_dtype)
                        for ti, r, sl_raw in iter_slabs(selected, b_dep_start, b_cnt):
                            sl = np.asarray(sl_raw, dtype=np.float64)
                            mo = int(r["month"])
                            if 1 <= mo <= 12:
                                fin = np.isfinite(sl)
                                np.add(m_sum[mo - 1], np.where(fin, sl, 0.0), out=m_sum[mo - 1])
                                np.add(m_xsum[mo - 1], np.where(fin, float(x_all[ti]), 0.0), out=m_xsum[mo - 1])
                                np.add(m_cnt[mo - 1], fin, out=m_cnt[mo - 1])
                            work_done += 1
                            if progress_cb:
                                progress_cb(work_done, stream_total, f"Clim: {r.get('label', '')}{batch_tag}", False)
                        k_months_3d = np.sum(m_cnt > 0, axis=0).astype(np.uint8)
                        zero_m = m_cnt == 0
                        denom_m = np.maximum(m_cnt, 1)
                        m_sum /= denom_m
                        m_sum[zero_m] = np.nan
                        m_xsum /= denom_m
                        m_xsum[zero_m] = 0.0
                        m_mean = m_sum
                        m_xmean = m_xsum
                        del m_cnt, zero_m, denom_m

                    n_acc = np.zeros((b_cnt, ny, nx), dtype=np.int32)
                    sx = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                    sxx = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                    sy = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                    sxy = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                    syy = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                    y0_acc = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                    has_y0 = np.zeros((b_cnt, ny, nx), dtype=bool)
                    for ti, r, sl_raw in iter_slabs(selected, b_dep_start, b_cnt):
                        sl = np.asarray(sl_raw, dtype=np.float64)
                        mo = int(r["month"])
                        if m_mean is not None and m_xmean is not None and 1 <= mo <= 12:
                            sl = sl - m_mean[mo - 1]
                            dx_arr = float(x_all[ti]) - m_xmean[mo - 1]
                        else:
                            dx_arr = None
                        fin = np.isfinite(sl)
                        new_y0 = fin & (~has_y0)
                        if np.any(new_y0):
                            if m_mean is None:
                                np.copyto(y0_acc, sl, where=new_y0)
                            np.logical_or(has_y0, new_y0, out=has_y0)
                        v = np.where(fin, sl - y0_acc, 0.0)
                        np.add(n_acc, fin, out=n_acc)
                        if dx_arr is not None:
                            dx_v = np.where(fin, dx_arr, 0.0)
                            np.add(sx, dx_v, out=sx)
                            np.add(sxx, dx_v * dx_v, out=sxx)
                            np.add(sxy, dx_v * v, out=sxy)
                        else:
                            dx = float(x_all[ti])
                            fin_f = fin.astype(np.float64)
                            np.add(sx, dx * fin_f, out=sx)
                            np.add(sxx, (dx * dx) * fin_f, out=sxx)
                            np.add(sxy, dx * v, out=sxy)
                        np.add(sy, v, out=sy)
                        np.add(syy, v * v, out=syy)
                        work_done += 1
                        if progress_cb:
                            progress_cb(work_done, stream_total, f"OLS: {r.get('label', '')}{batch_tag}", False)

                    out_b = np.full((b_cnt, ny, nx), np.nan, dtype=np.float32)
                    sig_b = np.zeros((b_cnt, ny, nx), dtype=np.uint8)
                    valid = n_acc >= 6
                    if np.any(valid):
                        nf = n_acc[valid].astype(np.float64)
                        k_months = k_months_3d[valid].astype(np.float64) if (do_deseason and k_months_3d is not None) else np.zeros_like(nf)
                        sxx_c = sxx[valid] - (sx[valid] * sx[valid]) / nf
                        sxy_c = sxy[valid] - (sx[valid] * sy[valid]) / nf
                        syy_c = syy[valid] - (sy[valid] * sy[valid]) / nf
                        good = sxx_c > 1e-12
                        if do_deseason:
                            good = good & (nf > (k_months + 2.0))
                        slope = np.zeros_like(nf)
                        slope[good] = sxy_c[good] / sxx_c[good]
                        sse = np.maximum(0.0, syy_c - slope * sxy_c)
                        p_params = (k_months + 1.0) if do_deseason else 2.0

                        if trend_method == "ols_ar1":
                            slope_3d = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                            xbar_3d = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                            ybar_3d = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                            slope_3d[valid] = slope
                            xbar_3d[valid] = sx[valid] / nf
                            ybar_3d[valid] = sy[valid] / nf
                            prev_res = np.full((b_cnt, ny, nx), np.nan, dtype=np.float64)
                            np_acc = np.zeros((b_cnt, ny, nx), dtype=np.int32)
                            sp1 = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                            sp2 = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                            sp11 = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                            sp22 = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                            sp12 = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                            for ti, r, sl_raw in iter_slabs(selected, b_dep_start, b_cnt):
                                sl = np.asarray(sl_raw, dtype=np.float64)
                                mo = int(r["month"])
                                if m_mean is not None and m_xmean is not None and 1 <= mo <= 12:
                                    sl = sl - m_mean[mo - 1]
                                    dx_use: Any = float(x_all[ti]) - m_xmean[mo - 1]
                                else:
                                    dx_use = float(x_all[ti])
                                cur_res = (sl - y0_acc) - (ybar_3d + slope_3d * (dx_use - xbar_3d))
                                pair = valid & np.isfinite(prev_res) & np.isfinite(cur_res)
                                if np.any(pair):
                                    p1 = np.where(pair, prev_res, 0.0)
                                    p2 = np.where(pair, cur_res, 0.0)
                                    np.add(np_acc, pair, out=np_acc)
                                    np.add(sp1, p1, out=sp1)
                                    np.add(sp2, p2, out=sp2)
                                    np.add(sp11, p1 * p1, out=sp11)
                                    np.add(sp22, p2 * p2, out=sp22)
                                    np.add(sp12, p1 * p2, out=sp12)
                                prev_res = cur_res
                                work_done += 1
                                if progress_cb:
                                    progress_cb(work_done, stream_total, f"AR1: {r.get('label', '')}{batch_tag}", False)
                            n_p = np_acc[valid].astype(np.float64)
                            c12 = sp12[valid] - (sp1[valid] * sp2[valid]) / np.maximum(n_p, 1.0)
                            v1 = np.maximum(0.0, sp11[valid] - (sp1[valid] * sp1[valid]) / np.maximum(n_p, 1.0))
                            v2 = np.maximum(0.0, sp22[valid] - (sp2[valid] * sp2[valid]) / np.maximum(n_p, 1.0))
                            den = np.sqrt(v1 * v2)
                            r1 = np.where((n_p >= 3.0) & (den > 0.0), c12 / np.where(den > 0.0, den, 1.0), 0.0)
                            r1 = np.clip(r1, -0.95, 0.95)
                            r1_pos = np.maximum(0.0, r1)
                            n_eff = np.maximum(3.0, nf * (1.0 - r1_pos) / (1.0 + r1_pos))
                            df_use = np.maximum(1.0, n_eff - p_params)
                        else:
                            df_use = np.maximum(1.0, nf - p_params)

                        se = np.sqrt((sse / df_use) / np.maximum(sxx_c, 1e-12))
                        y_scale = np.sqrt(np.maximum(0.0, syy_c) / np.maximum(nf, 1.0))
                        slope_scale = np.maximum(np.abs(slope), y_scale / np.sqrt(np.maximum(sxx_c, 1e-12)))
                        se_tol = np.maximum(1e-300, 1e-12 * slope_scale)
                        t_abs = np.where(
                            se > se_tol,
                            np.abs(slope) / np.where(se > se_tol, se, 1.0),
                            np.where(np.abs(slope) > se_tol, np.inf, 0.0),
                        )
                        p_vals = _student_t_two_tailed_p_vec(t_abs, df_use)
                        sig_local = (good & (p_vals < 0.05)).astype(np.uint8)
                        vals_out = np.full_like(nf, np.nan, dtype=np.float64)
                        vals_out[good] = slope[good] * 10.0
                        out_b[valid] = vals_out.astype(np.float32)
                        sig_b[valid] = sig_local
                    out_3d[b_off : b_off + b_cnt] = out_b
                    sig_mask_3d[b_off : b_off + b_cnt] = sig_b

        fin_count = int(np.sum(np.isfinite(out_3d)))
        sig_pct = float(np.sum(sig_mask_3d == 1) / fin_count * 100.0) if fin_count else 0.0
        method_tag_zh = {"ols": "OLS", "ols_ar1": "OLS+AR(1)", "theil_sen": "Theil-Sen/MK"}[trend_method]
        method_tag_en = {"ols": "OLS", "ols_ar1": "OLS+AR(1)", "theil_sen": "Theil-Sen/MK"}[trend_method]
        ds_zh = "去季节 " if do_deseason else ""
        ds_en = "Deseas. " if do_deseason else ""
        label_zh = f"三维{ds_zh}{method_tag_zh}趋势/10yr ({span_str})" if is_3d_out and span_str else f"{ds_zh}{method_tag_zh}趋势 (/10yr)"
        label_en = f"3D {ds_en}{method_tag_en} Trend/10yr ({span_str})" if is_3d_out and span_str else f"{ds_en}{method_tag_en} Trend (/10yr)"
        extra_meta = {
            "trendMethod": trend_method,
            "deseasonalize": bool(do_deseason),
        }
        if trend_method == "theil_sen":
            extra_meta["mkVarianceMethod"] = "independent_months"

    elif mode in ("trend", "detrended"):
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

            for _ti, r, sl_raw in iter_slabs(selected, b_dep_start, b_cnt):
                if mode == "detrended" and target_rec is not None and r["fileIdx"] == target_file and r["localT"] == target_lt:
                    cached_target_slab = np.asarray(sl_raw, dtype=np.float64)
                sl = np.asarray(sl_raw, dtype=np.float64)
                fin = np.isfinite(sl)
                new_y0 = fin & (~has_y0)
                if np.any(new_y0):
                    np.copyto(y0, sl, where=new_y0)
                    np.logical_or(has_y0, new_y0, out=has_y0)
                dx = float(r["fracYear"]) - x0
                fin_f = fin.astype(np.float64)
                v = np.where(fin, sl - y0, 0.0)
                np.add(n_acc, fin, out=n_acc)
                np.add(sx, dx * fin_f, out=sx)
                np.add(sxx, (dx * dx) * fin_f, out=sxx)
                np.add(sy, v, out=sy)
                np.add(sxy, dx * v, out=sxy)
                np.add(syy, v * v, out=syy)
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
                    y_scale = np.sqrt(np.maximum(0.0, syy_c) / np.maximum(nf, 1.0))
                    slope_scale = np.maximum(np.abs(slope), y_scale / np.sqrt(np.maximum(sxx_c, 1e-12)))
                    se_tol = np.maximum(1e-300, 1e-12 * slope_scale)
                    t_abs = np.where(
                        se > se_tol,
                        np.abs(slope) / np.where(se > se_tol, se, 1.0),
                        np.where(np.abs(slope) > se_tol, np.inf, 0.0),
                    )
                    df_int = df.astype(np.int32)
                    crit_arr = _t_crit_95_vec(df_int)
                    sig_local = (good & (t_abs >= crit_arr)).astype(np.uint8)
                    vals_out = np.full_like(nf, np.nan, dtype=np.float64)
                    vals_out[good] = slope[good] * 10.0  # per decade!
                    out_b[valid] = vals_out.astype(np.float32)
                    if sig_mask_3d is not None:
                        sig_b = np.zeros((b_cnt, ny, nx), dtype=np.uint8)
                        sig_b[valid] = sig_local
                        sig_mask_3d[b_off : b_off + b_cnt] = sig_b
                else:
                    if _is_cancelled():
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
            extra_meta = {"trendMethod": "ols", "deseasonalize": False}
        else:
            t_lbl = target_rec["label"] if target_rec is not None else ""
            label_zh = f"三维 {t_lbl} 去趋势 ({span_str})" if is_3d_out and span_str else (f"{t_lbl} 去趋势残差" if t_lbl else "去趋势残差")
            label_en = f"3D {t_lbl} Detrended ({span_str})" if is_3d_out and span_str else (f"{t_lbl} Detrended" if t_lbl else "Detrended")
    elif mode == "anomaly" and anomaly_period_target:
        # Deseasonalized period-target anomaly: compute per-calendar-month baseline climatology clim[m]
        # (m = 1..12) when monthly/sub-annual months are available and distinct, subtract clim[month(t)]
        # for each target timestep t, then average the deseasonalized anomalies over the target period.
        # Fall back to overall baseline mean ONLY for annual / non-monthly cadence where months are unavailable/identical.
        base_months_set = {int(r.get("month", 0)) for r in selected if 1 <= int(r.get("month", 0)) <= 12}
        targ_months_set = {int(r.get("month", 0)) for r in target_period_recs if 1 <= int(r.get("month", 0)) <= 12}
        use_monthly_clim = bool(
            cadence != "annual"
            and len(base_months_set) >= 1
            and len(targ_months_set) >= 1
            and (len(base_months_set) >= 2 or norm_month is not None)
        )
        if use_monthly_clim:
            needed_months = sorted(targ_months_set & base_months_set)
            if not needed_months:
                raise ValueError(
                    "No baseline timesteps match the calendar months of the target period; refusing cross-season fallback"
                )
            needed_set = set(needed_months)
            base_needed = [r for r in selected if int(r.get("month", 0)) in needed_set]
            target_matched = [r for r in target_period_recs if int(r.get("month", 0)) in needed_set]
            # Bound batch size for up to len(needed_months) simultaneous monthly accumulators
            per_vox = max(24, len(needed_months) * 16 + 16)
            m_batch_layers = max(1, min(nz_sub, int(TEMPORAL_ACC_MAX_BYTES // max(1, ny * nx * per_vox))))
            m_batches: list[tuple[int, int]] = []
            m_off = 0
            while m_off < nz_sub:
                m_cnt = min(m_batch_layers, nz_sub - m_off)
                m_batches.append((m_off, m_cnt))
                m_off += m_cnt

            out_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
            p_work_total = len(m_batches) * (len(base_needed) + len(target_matched))
            p_work_done = 0
            for b_off, b_cnt in m_batches:
                b_dep_start = (d0 + b_off) if d0 is not None else None
                batch_tag = f" (L{b_off + 1}–{b_off + b_cnt}/{nz_sub})" if len(m_batches) > 1 else ""
                clim_sums = {m: np.zeros((b_cnt, ny, nx), dtype=np.float64) for m in needed_months}
                clim_cnts = {m: np.zeros((b_cnt, ny, nx), dtype=np.int32) for m in needed_months}
                for _ti, r, sl_raw in iter_slabs(base_needed, b_dep_start, b_cnt):
                    m = int(r["month"])
                    sl = np.asarray(sl_raw, dtype=np.float64)
                    fin = np.isfinite(sl)
                    np.add(clim_sums[m], np.where(fin, sl, 0.0), out=clim_sums[m])
                    np.add(clim_cnts[m], fin, out=clim_cnts[m])
                    p_work_done += 1
                    if progress_cb:
                        progress_cb(p_work_done, p_work_total, f"Baseline: {r.get('label', '')}{batch_tag}", False)
                clim_by_m: dict[int, np.ndarray] = {}
                for m in needed_months:
                    cb = np.full((b_cnt, ny, nx), np.nan, dtype=np.float64)
                    ok_m = clim_cnts[m] > 0
                    cb[ok_m] = clim_sums[m][ok_m] / clim_cnts[m][ok_m]
                    clim_by_m[m] = cb
                del clim_sums, clim_cnts

                anom_sum = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                anom_cnt = np.zeros((b_cnt, ny, nx), dtype=np.int32)
                for _ti, r, sl_raw in iter_slabs(target_matched, b_dep_start, b_cnt):
                    m = int(r["month"])
                    anom = np.asarray(sl_raw, dtype=np.float64) - clim_by_m[m]
                    fin_a = np.isfinite(anom)
                    np.add(anom_sum, np.where(fin_a, anom, 0.0), out=anom_sum)
                    np.add(anom_cnt, fin_a, out=anom_cnt)
                    p_work_done += 1
                    if progress_cb:
                        progress_cb(p_work_done, p_work_total, f"Target: {r.get('label', '')}{batch_tag}", False)
                out_b = np.full((b_cnt, ny, nx), np.nan, dtype=np.float32)
                ok_a = anom_cnt > 0
                out_b[ok_a] = (anom_sum[ok_a] / anom_cnt[ok_a]).astype(np.float32)
                out_3d[b_off : b_off + b_cnt] = out_b
            effective_sampled_count = len(target_matched)
        else:
            # Annual / non-monthly cadence fallback: subtract overall baseline mean
            mean_3d = cached_clim_3d
            used_clim_cache = mean_3d is not None
            if mean_3d is None:
                mean_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
                work_done = 0
                for b_off, b_cnt in batches:
                    b_dep_start = (d0 + b_off) if d0 is not None else None
                    sum_acc = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                    cnt_acc = np.zeros((b_cnt, ny, nx), dtype=np.int32)
                    for _ti, r, sl_raw in iter_slabs(selected, b_dep_start, b_cnt):
                        sl = np.asarray(sl_raw, dtype=np.float64)
                        fin = np.isfinite(sl)
                        np.add(sum_acc, np.where(fin, sl, 0.0), out=sum_acc)
                        np.add(cnt_acc, fin, out=cnt_acc)
                        work_done += 1
                        if progress_cb:
                            progress_cb(work_done, total_work, f"{r.get('label', '')}", False)
                    mb = np.full((b_cnt, ny, nx), np.nan, dtype=np.float32)
                    ok = cnt_acc > 0
                    mb[ok] = (sum_acc[ok] / cnt_acc[ok]).astype(np.float32)
                    mean_3d[b_off : b_off + b_cnt] = mb
            target_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
            t_work_total = len(batches) * len(target_period_recs)
            t_work_done = 0
            for b_off, b_cnt in batches:
                b_dep_start = (d0 + b_off) if d0 is not None else None
                sum_t = np.zeros((b_cnt, ny, nx), dtype=np.float64)
                cnt_t = np.zeros((b_cnt, ny, nx), dtype=np.int32)
                for _ti, r, sl_raw in iter_slabs(target_period_recs, b_dep_start, b_cnt):
                    sl = np.asarray(sl_raw, dtype=np.float64)
                    fin = np.isfinite(sl)
                    np.add(sum_t, np.where(fin, sl, 0.0), out=sum_t)
                    np.add(cnt_t, fin, out=cnt_t)
                    t_work_done += 1
                    if progress_cb:
                        progress_cb(t_work_done, t_work_total, f"Target: {r.get('label', '')}", False)
                tb = np.full((b_cnt, ny, nx), np.nan, dtype=np.float32)
                ok_t = cnt_t > 0
                tb[ok_t] = (sum_t[ok_t] / cnt_t[ok_t]).astype(np.float32)
                target_3d[b_off : b_off + b_cnt] = tb
            out_3d = (target_3d - mean_3d).astype(np.float32)
            effective_sampled_count = len(target_period_recs)
            _used_cache = used_clim_cache

        b_lbl = f"{selected[0]['year']}–{selected[-1]['year']}"
        t_lbl = f"{target_period_recs[0]['year']}–{target_period_recs[-1]['year']}"
        label_zh = f"三维 {t_lbl} 距平 (基准 {b_lbl}, {span_str})" if is_3d_out and span_str else f"{t_lbl} 距平 (基准 {b_lbl})"
        label_en = f"3D {t_lbl} Anomaly (vs {b_lbl}, {span_str})" if is_3d_out and span_str else f"{t_lbl} Anomaly (vs {b_lbl})"
        extra_meta = {
            "baselineYearStart": int(selected[0]["year"]) if selected[0]["year"] else baseline_year_start,
            "baselineYearEnd": int(selected[-1]["year"]) if selected[-1]["year"] else baseline_year_end,
            "baselineCount": len(selected),
            "targetYearStart": int(target_period_recs[0]["year"]) if target_period_recs[0]["year"] else target_year_start,
            "targetYearEnd": int(target_period_recs[-1]["year"]) if target_period_recs[-1]["year"] else target_year_end,
            "targetCount": int(effective_sampled_count),
            "deseasonalizedBaseline": bool(use_monthly_clim),
        }
    else:
        mean_3d = cached_clim_3d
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
                for _ti, r, sl_raw in iter_slabs(selected, b_dep_start, b_cnt):
                    if cached_target_3d is not None and r["fileIdx"] == target_file and r["localT"] == target_lt:
                        cached_target_3d[b_off : b_off + b_cnt] = np.asarray(sl_raw, dtype=np.float32)
                        hit_target_batches += 1
                    sl = np.asarray(sl_raw, dtype=np.float64)
                    fin = np.isfinite(sl)
                    np.add(sum_acc, np.where(fin, sl, 0.0), out=sum_acc)
                    np.add(cnt_acc, fin, out=cnt_acc)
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
                with entry["lock"]:
                    if not entry.get("closed"):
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
            if _is_cancelled():
                raise _TemporalCancelledError("Cancelled by user")
            if cached_target_3d is not None:
                cur_3d = cached_target_3d
            else:
                cur_3d = np.full((nz_sub, ny, nx), np.nan, dtype=np.float32)
                for b_off, b_cnt in batches:
                    if _is_cancelled():
                        raise _TemporalCancelledError("Cancelled by user")
                    b_dep_start = (d0 + b_off) if d0 is not None else None
                    cur_3d[b_off : b_off + b_cnt] = np.asarray(read_slab(target_rec, b_dep_start, b_cnt), dtype=np.float32)
            out_3d = (cur_3d - mean_3d).astype(np.float32)
            anom_tag_zh = "全期距平" if anomaly_period_fallback else "距平"
            anom_tag_en = "Period Anomaly" if anomaly_period_fallback else "Anomaly"
            if has_baseline:
                b_lbl = f"{selected[0]['year']}–{selected[-1]['year']}"
                label_zh = f"三维 {target_rec['label']} {anom_tag_zh} (基准 {b_lbl}, {span_str})" if is_3d_out and span_str else f"{target_rec['label']} {anom_tag_zh} (基准 {b_lbl})"
                label_en = f"3D {target_rec['label']} {anom_tag_en} (vs {b_lbl}, {span_str})" if is_3d_out and span_str else f"{target_rec['label']} {anom_tag_en} (vs {b_lbl})"
                extra_meta = {
                    "baselineYearStart": int(selected[0]["year"]) if selected[0]["year"] else baseline_year_start,
                    "baselineYearEnd": int(selected[-1]["year"]) if selected[-1]["year"] else baseline_year_end,
                    "baselineCount": len(selected),
                }
            else:
                label_zh = f"三维 {target_rec['label']} {anom_tag_zh} ({span_str})" if is_3d_out and span_str else f"{target_rec['label']} {anom_tag_zh}"
                label_en = f"3D {target_rec['label']} {anom_tag_en} ({span_str})" if is_3d_out and span_str else f"{target_rec['label']} {anom_tag_en}"
        elif mode == "climatology":
            out_3d = mean_3d
            mlbl = f"{int(target_month)}月" if (target_month is not None and 1 <= int(target_month) <= 12) else "全期"
            if has_baseline:
                b_lbl = f"{selected[0]['year']}–{selected[-1]['year']}"
                label_zh = f"三维 {mlbl}气候态 ({b_lbl}, {span_str})" if is_3d_out and span_str else f"{mlbl}气候态 ({b_lbl})"
                label_en = f"3D Climatology {mlbl} ({b_lbl}, {span_str})" if is_3d_out and span_str else f"Climatology {mlbl} ({b_lbl})"
                extra_meta = {
                    "baselineYearStart": int(selected[0]["year"]) if selected[0]["year"] else baseline_year_start,
                    "baselineYearEnd": int(selected[-1]["year"]) if selected[-1]["year"] else baseline_year_end,
                    "baselineCount": len(selected),
                }
            else:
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
        "effectiveSampledCount": int(effective_sampled_count),
        "totalFiles": total_files,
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
        "cached": False if mode in ("trend", "detrended", "epoch_diff") else bool(_used_cache),
        "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
        **extra_meta,
    }
    out_c = np.ascontiguousarray(out, dtype=np.float32)
    sig_c = np.ascontiguousarray(sig_mask, dtype=np.uint8) if sig_mask is not None else None
    entry_bytes = int(out_c.nbytes) + (int(sig_c.nbytes) if sig_c is not None else 0)
    with entry["lock"]:
        if not entry.get("closed"):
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
    kwargs = _parse_temporal_kwargs(body)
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
                if job.get("cancel") or entry.get("closed"):
                    job["result"] = None
                    job["payload"] = None
                    job["status"] = "cancelled"
                    job["updatedAt"] = now
                else:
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
                job["result"] = None
                job["payload"] = None
                job["status"] = "cancelled"
                job["updatedAt"] = _time.perf_counter()
                _prune_temporal_jobs_locked()
        except Exception as exc:
            with _TEMPORAL_JOBS_LOCK:
                job["result"] = None
                job["payload"] = None
                job["status"] = "error"
                job["error"] = str(exc)
                job["updatedAt"] = _time.perf_counter()
                _prune_temporal_jobs_locked()

    threading.Thread(target=worker, daemon=True).start()
    return {"jobId": job_id}


def _read_cdf3_dim_len(path: str, dim_name: str) -> int | None:
    """Lock-free pure-Python header reader for classic NetCDF-3 (CDF-1 / CDF-2) dimension length."""
    try:
        with open(path, "rb") as fp:
            hdr = fp.read(65536)
        if len(hdr) < 16 or hdr[:4] not in (b"CDF\x01", b"CDF\x02"):
            return None
        numrecs, dim_tag, nelems = struct.unpack_from(">III", hdr, 4)
        if dim_tag != 10 or nelems == 0 or nelems > 4096:  # NC_DIMENSION = 10
            return None
        pos = 16
        target_b = dim_name.encode("utf-8")
        for _ in range(nelems):
            if pos + 4 > len(hdr):
                return None
            nlen = struct.unpack_from(">I", hdr, pos)[0]
            pos += 4
            padded = (nlen + 3) & ~3
            if pos + padded + 4 > len(hdr):
                return None
            name_b = hdr[pos : pos + nlen]
            pos += padded
            dlen = struct.unpack_from(">I", hdr, pos)[0]
            pos += 4
            if name_b == target_b:
                return int(numrecs) if dlen == 0 else int(dlen)
    except Exception:
        return None
    return None


def _probe_multi_file_time_lengths(
    paths: list[str],
    time_dim_name: str,
    t_per_file: int,
    zero_inode: bool,
) -> list[int]:
    """Accurately read per-file time dimension lengths across ALL files in a multi-file sequence
    (never guessing counts on >32 or >120 file sequences)."""
    file_lengths: list[int] = [int(t_per_file)] * len(paths)
    if len(paths) <= 1:
        return file_lengths

    if zero_inode:
        # Strict single-handle sequential probing under NC_GLOBAL_LOCK for WinFsp/SSHFS zero-inode mounts
        for pi in range(1, len(paths)):
            with NC_GLOBAL_LOCK:
                h_i = _open_nc_unicode_safe(paths[pi])
                try:
                    ds_i = h_i[0]
                    if time_dim_name in ds_i.dimensions:
                        ln_i = int(len(ds_i.dimensions[time_dim_name]))
                        if ln_i > 0:
                            file_lengths[pi] = ln_i
                finally:
                    _close_cached_handle(h_i)
        return file_lengths

    def _probe_one(pi: int) -> tuple[int, int]:
        p = paths[pi]
        # Fast lock-free pure-Python classic NetCDF-3 header read
        cdf_len = _read_cdf3_dim_len(p, time_dim_name)
        if cdf_len is not None and cdf_len > 0:
            return pi, cdf_len
        with NC_GLOBAL_LOCK:
            if H5PY_AVAILABLE and not mat_reader.is_mat_file(p):
                h5_path = p if (os.name != "nt" or p.isascii()) else (_win_short_path(p) or "")
                if h5_path:
                    try:
                        with h5py.File(h5_path, "r") as h5f:
                            if time_dim_name in h5f:
                                obj = h5f[time_dim_name]
                                if isinstance(obj, h5py.Dataset) and obj.ndim == 1 and int(obj.shape[0]) > 0:
                                    return pi, int(obj.shape[0])
                    except Exception:
                        pass
            h_i = _open_nc_unicode_safe(p)
            try:
                ds_i = h_i[0]
                if time_dim_name in ds_i.dimensions:
                    ln_i = int(len(ds_i.dimensions[time_dim_name]))
                    if ln_i > 0:
                        return pi, ln_i
            finally:
                _close_cached_handle(h_i)
        return pi, int(t_per_file)

    if len(paths) > 4:
        workers = min(8, len(paths) - 1)
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers, thread_name_prefix="pelagic-mprobe") as pool:
            for pi, ln_i in pool.map(_probe_one, range(1, len(paths))):
                file_lengths[pi] = ln_i
    else:
        for pi in range(1, len(paths)):
            _, ln_i = _probe_one(pi)
            file_lengths[pi] = ln_i
    return file_lengths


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

    def open_file(
        self,
        file_path: str,
        replace_session_id: str | None = None,
        grid_file: str | None = None,
    ) -> dict[str, Any]:
        resolved = str(Path(file_path).resolve())
        if not os.path.isfile(resolved):
            raise FileNotFoundError(f"File not found: {resolved}")
        resolved_grid: str | None = None
        if isinstance(grid_file, str) and grid_file.strip():
            resolved_grid = str(Path(grid_file).resolve())
            if not os.path.isfile(resolved_grid):
                raise FileNotFoundError(f"Companion grid file not found: {resolved_grid}")

        zero_inode, st_dev = _detect_path_inode_info(resolved)
        sid = secrets.token_hex(16)
        session_lock = threading.RLock()
        entry_obj: dict[str, Any] = {
            "sessionId": sid,
            "path": resolved,
            "paths": [resolved],
            "fileName": os.path.basename(resolved),
            "gridFile": resolved_grid,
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
            "lruLock": threading.RLock(),
            "metaByName": {},
            "closed": False,
            "lastAccess": _time.monotonic(),
        }

        with NC_GLOBAL_LOCK:
            ds, mem_buf, link_path = _open_nc_unicode_safe(resolved)
            try:
                ds.set_auto_maskandscale(True)
                global_attrs, variables, full_meta = collect_dataset_summary(ds)
                curvilinear, synthetic_coords = _apply_curvilinear_metadata(
                    ds, full_meta, file_path=resolved, explicit_grid_path=resolved_grid
                )
                _normalize_1d_radian_coords(ds, full_meta, synthetic_coords)
                _normalize_shifted_lon_coords(ds, full_meta, synthetic_coords)
                overview = _apply_overview_metadata(ds, full_meta, curvilinear, synthetic_coords)
                meta_by_name = {m["name"]: m for m in full_meta}
                detected_time = _detect_single_file_time(ds, resolved, full_meta, synthetic_coords=synthetic_coords)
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

        # Close replace_session_id ONLY AFTER the new session is opened and validated completely
        replaced_entry: dict[str, Any] | None = None
        with self._lock:
            if replace_session_id and replace_session_id != sid:
                replaced_entry = self._sessions.pop(replace_session_id, None)
            evicted = self._collect_evictions_locked(reserve_slots=1)
            self._sessions[sid] = entry_obj
        if replaced_entry is not None:
            evicted.insert(0, replaced_entry)
        if evicted:
            self._close_entries(evicted)
            if replaced_entry is not None:
                gc.collect()

        return {
            "sessionId": sid,
            "path": resolved,
            "paths": [resolved],
            "fileName": os.path.basename(resolved),
            **({"gridFile": resolved_grid} if resolved_grid else {}),
            "variables": variables,
            "globalAttributes": global_attrs,
            "fullMetadata": full_meta,
            "detectedTime": detected_time,
        }

    def open_multi(
        self,
        file_paths: list[str],
        replace_session_id: str | None = None,
        grid_file: str | None = None,
    ) -> dict[str, Any]:
        """
        Ultra-fast lazy virtual concatenation along time (~100x faster than eager opening).
        1. Natural filename sort (zero disk/network I/O per file).
        2. Opens paths[0] to inspect schema/dims/variables/attributes (synthesizing a virtual
           leading time axis when 2D/3D snapshot files lack an explicit time dimension, and
           probing exact per-file time counts across all files).
        3. Slices lazily via an LRU handle cache (and strict process-global per-st_dev
           single-handle isolation on zero-inode WinFsp/SSHFS mounts).
        """
        cleaned = [os.path.abspath(p) for p in file_paths if isinstance(p, str) and p.strip()]
        if len(cleaned) == 1:
            return self.open_file(cleaned[0], replace_session_id=replace_session_id, grid_file=grid_file)
        if not cleaned:
            raise ValueError("No files provided")
        resolved_grid: str | None = None
        if isinstance(grid_file, str) and grid_file.strip():
            resolved_grid = str(Path(grid_file).resolve())
            if not os.path.isfile(resolved_grid):
                raise FileNotFoundError(f"Companion grid file not found: {resolved_grid}")

        # Natural sort by filename (handles EN.4.2.2.*.190003.nc, GLOBAL_DO_19600115_0p5deg_v1.nc, etc.)
        sorted_paths = sorted(cleaned, key=_natural_sort_key)
        paths, skipped_files, file_dates = _group_consistent_multi_files(sorted_paths)
        if not paths:
            raise ValueError("No consistent NetCDF files found")
        if len(paths) == 1:
            single = self.open_file(paths[0], replace_session_id=replace_session_id, grid_file=resolved_grid)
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

                is_virtual_time = time_dim_name is None
                time_units = ""
                time_cal: str | None = None
                wrf_times_var: str | None = None
                time_coord_id: str | None = time_dim_name
                if time_dim_name and time_dim_name in ref_ds.variables:
                    tv = ref_ds.variables[time_dim_name]
                    time_units = str(getattr(tv, "units", "") or "")
                    c_attr = getattr(tv, "calendar", None)
                    time_cal = str(c_attr) if c_attr else None
                if time_dim_name and (not time_units or time_dim_name not in ref_ds.variables):
                    wrf_t_ref = _parse_wrf_times_var(ref_ds)
                    if wrf_t_ref is not None and wrf_t_ref[0] == time_dim_name:
                        wrf_times_var = wrf_t_ref[1]
                        time_units = wrf_t_ref[3]
                        time_cal = "standard"

                global_attrs, variables, full_meta = collect_dataset_summary(ref_ds)
                curvilinear, synthetic_coords = _apply_curvilinear_metadata(
                    ref_ds, full_meta, file_path=paths[0], explicit_grid_path=resolved_grid
                )
                if wrf_times_var and time_dim_name:
                    # Remove file-0 synthetic WRF time array so multi-file queries read concatenated Times across all files
                    for cand_tid in (time_dim_name, "pelagic_wrf_time"):
                        if cand_tid in synthetic_coords:
                            synthetic_coords.pop(cand_tid, None)
                            time_coord_id = cand_tid
                            break
                _normalize_1d_radian_coords(ref_ds, full_meta, synthetic_coords)
                _normalize_shifted_lon_coords(ref_ds, full_meta, synthetic_coords)
                lon_wrap = _detect_lon_wrap_perm(ref_ds)
                t_per_file = len(ref_ds.dimensions[time_dim_name]) if (time_dim_name and time_dim_name in ref_ds.dimensions) else 1
                if time_dim_name and t_per_file <= 0:
                    raise ValueError(f"Reference file has empty time dimension '{time_dim_name}'")

                # Pre-cache 1D non-time coordinates (lat, lon, depth, subgroup coords) from paths[0] while open
                coord_cache: dict[str, np.ndarray] = {}
                for m in full_meta:
                    vname = m["name"]
                    if len(m["shape"]) == 1 and vname != time_dim_name and vname != time_coord_id:
                        if vname in synthetic_coords:
                            coord_cache[vname] = np.asarray(synthetic_coords[vname], dtype=np.float64).ravel()
                            continue
                        try:
                            resolve_group_and_var(ref_ds, vname)
                            c_arr, _ = _read_single_ds_var(ref_ds, vname, None, None, True)
                            c_1d = np.asarray(c_arr, dtype=np.float64).ravel()
                            if lon_wrap is not None and m["dimensions"] == [lon_wrap[0]] and c_1d.size == len(lon_wrap[1]):
                                c_1d = _normalize_wrapped_lon_1d(np.take(c_1d, lon_wrap[1]))
                            coord_cache[vname] = c_1d
                        except Exception:
                            pass

                ref_still_open = True
                if not is_virtual_time and time_dim_name and zero_inode:
                    _close_cached_handle((ref_ds, ref_mem, ref_link))
                    ref_still_open = False
            except Exception:
                _close_cached_handle((ref_ds, ref_mem, ref_link))
                raise

        try:
            virtual_vars: set[str] = set()
            if is_virtual_time:
                # Synthesize a virtual leading time dimension across ALL valid snapshot files!
                existing_names = {m["name"] for m in full_meta}
                existing_dims = {d for m in full_meta for d in m.get("dimensions", [])}
                virt_name = "time" if ("time" not in existing_names and "time" not in existing_dims) else "pelagic_time"
                time_dim_name = virt_name
                if any(d is not None for d in file_dates):
                    time_units = "days since 1970-01-01 00:00:00"
                    time_cal = "standard"
                file_lengths = [1] * len(paths)
                t_per_file = 1
                time_offsets = list(range(len(paths) + 1))
                total_time = len(paths)
                uniform_t = True

                # Identify 2D curvilinear coordinate variables so we don't prepend time to static lat2d/lon2d grids
                curv_coord_vars: set[str] = set()
                if curvilinear and isinstance(curvilinear.get("grids"), dict):
                    for gspec in curvilinear["grids"].values():
                        if isinstance(gspec, dict):
                            if gspec.get("lat2dPath"):
                                curv_coord_vars.add(str(gspec["lat2dPath"]))
                            if gspec.get("lon2dPath"):
                                curv_coord_vars.add(str(gspec["lon2dPath"]))

                for m in full_meta:
                    vname = m["name"]
                    if len(m["shape"]) >= 2 and vname not in curv_coord_vars and vname in variables:
                        m["dimensions"] = [virt_name] + list(m["dimensions"])
                        m["shape"] = [int(total_time)] + list(m["shape"])
                        m["dims"] = [
                            {
                                "name": virt_name,
                                "len": int(total_time),
                                "id": virt_name,
                                "units": time_units or None,
                                "calendar": time_cal,
                                "unlimited": False,
                            }
                        ] + list(m.get("dims") or [])
                        sz = 1
                        for s in m["shape"]:
                            sz *= int(s)
                        m["size"] = int(sz)
                        m["estimatedFloat32Bytes"] = int(sz * 4)
                        if sz * 4 > 512 * 1024 * 1024:
                            m["recommendedCoarsen"] = 4
                        elif sz * 4 > 200 * 1024 * 1024:
                            m["recommendedCoarsen"] = 2
                        virtual_vars.add(vname)

                full_meta.append({
                    "name": virt_name,
                    "dtype": "float64",
                    "dtype_base": "float64",
                    "shape": [int(total_time)],
                    "dims": [
                        {
                            "name": virt_name,
                            "len": int(total_time),
                            "id": virt_name,
                            "units": time_units or None,
                            "calendar": time_cal,
                            "unlimited": False,
                        }
                    ],
                    "dimensions": [virt_name],
                    "size": int(total_time),
                    "totalSize": int(total_time * 8),
                    "estimatedFloat32Bytes": int(total_time * 4),
                    "recommendedCoarsen": 1,
                    "gridType": "regular",
                    "verticalType": "standard",
                    "warnings": [],
                    "attributes": {
                        "long_name": "Virtual Multi-file Time",
                        "axis": "T",
                        **({"units": time_units} if time_units else {}),
                        **({"calendar": time_cal} if time_cal else {}),
                    },
                    "chunked": False,
                    "chunks": [int(total_time)],
                })
            else:
                assert time_dim_name is not None
                # Accurately probe per-file time counts across ALL files (supports variable lengths for ANY file count!)
                file_lengths = _probe_multi_file_time_lengths(paths, time_dim_name, t_per_file, zero_inode)
                time_offsets = [0]
                for ln in file_lengths:
                    time_offsets.append(time_offsets[-1] + int(ln))
                total_time = int(time_offsets[-1])
                uniform_t = all(ln == t_per_file for ln in file_lengths)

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
                "gridFile": resolved_grid,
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
                    "timeCoordId": time_coord_id or time_dim_name,
                    "wrfTimesVar": wrf_times_var,
                    "offsets": time_offsets,
                    "fileLengths": file_lengths,
                    "uniformT": uniform_t,
                    "tPerFile": t_per_file,
                    "totalTime": total_time,
                    "fileDates": file_dates,
                    "timeUnits": time_units,
                    "timeCalendar": time_cal,
                    "skippedFiles": skipped_files,
                    "virtualTime": is_virtual_time,
                    "virtualVars": virtual_vars,
                },
                "lock": threading.RLock(),
                "lruLock": threading.RLock(),
                "metaByName": meta_by_name,
                "closed": False,
                "lastAccess": _time.monotonic(),
            }
            if ref_still_open and zero_inode and st_dev is not None and ref_mem is None:
                with NC_GLOBAL_LOCK:
                    _ZERO_INO_ACTIVE_BY_DEV[st_dev] = entry_obj
        except Exception:
            with NC_GLOBAL_LOCK:
                if cache:
                    for h_old in list(cache.values()):
                        _close_cached_handle(h_old)
                    cache.clear()
                elif ref_still_open:
                    _close_cached_handle((ref_ds, ref_mem, ref_link))
            raise

        # Precompute exact calendar metadata & cadence using median positive per-step delta
        valid_dates = [d for d in file_dates if d is not None]
        cadence = "monthly"
        available_months: list[int] = []
        if len(valid_dates) == len(paths) and len(paths) > 48:
            valid_years = sorted({d[0] for d in valid_dates})
            year_min = int(valid_years[0]) if valid_years else None
            year_max = int(valid_years[-1]) if valid_years else None
            available_months = sorted({int(d[1]) for d in valid_dates if 1 <= int(d[1]) <= 12})
            frac_s = [_ymd_to_frac_year(d[0], d[1], d[2], calendar=time_cal) for d in valid_dates]
            step_diffs = [
                (frac_s[i + 1] - frac_s[i]) / max(1, int(file_lengths[i]))
                for i in range(len(frac_s) - 1)
                if frac_s[i + 1] > frac_s[i]
            ]
            if step_diffs:
                med_dt = float(np.median(step_diffs))
                if med_dt >= 0.85:
                    cadence = "annual"
                elif med_dt >= 0.06:
                    cadence = "monthly"
                elif med_dt >= 0.001:
                    cadence = "daily"
                else:
                    cadence = "irregular"
            else:
                cadence = "irregular"
            if cadence == "daily":
                date_start = f"{valid_dates[0][0]:04d}-{valid_dates[0][1]:02d}-{valid_dates[0][2]:02d}"
                date_end = f"{valid_dates[-1][0]:04d}-{valid_dates[-1][1]:02d}-{valid_dates[-1][2]:02d}"
            elif cadence == "annual":
                date_start = f"{valid_dates[0][0]:04d}"
                date_end = f"{valid_dates[-1][0]:04d}"
            else:
                date_start = f"{valid_dates[0][0]:04d}-{valid_dates[0][1]:02d}"
                date_end = f"{valid_dates[-1][0]:04d}-{valid_dates[-1][1]:02d}"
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

        # Close replace_session_id ONLY AFTER new multi-file session is fully validated and registered
        replaced_entry_m: dict[str, Any] | None = None
        with self._lock:
            if replace_session_id and replace_session_id != sid:
                replaced_entry_m = self._sessions.pop(replace_session_id, None)
            evicted = self._collect_evictions_locked(reserve_slots=1)
            self._sessions[sid] = entry_obj
        if replaced_entry_m is not None:
            evicted.insert(0, replaced_entry_m)
        if evicted:
            self._close_entries(evicted)
            if replaced_entry_m is not None:
                gc.collect()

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
            "timeCalendar": time_cal,
            "dateStart": date_start,
            "dateEnd": date_end,
            "yearMin": year_min,
            "yearMax": year_max,
            "tPerFile": t_per_file,
            "cadence": cadence,
            "availableMonths": available_months,
        }

    def attach_grid(self, sid: str, grid_file: str) -> dict[str, Any]:
        """Attach an external companion grid NetCDF file to an already open session at runtime."""
        if not isinstance(grid_file, str) or not grid_file.strip():
            raise ValueError("Missing gridFile path")
        resolved_grid = str(Path(grid_file).resolve())
        if not os.path.isfile(resolved_grid):
            raise FileNotFoundError(f"Companion grid file not found: {resolved_grid}")
        norm_grid = os.path.normcase(os.path.abspath(resolved_grid))
        grid_base = os.path.basename(resolved_grid)

        entry = self.get(sid)
        with entry["lock"]:
            _ensure_entry_open(entry)
            multi = entry.get("multi")
            with NC_GLOBAL_LOCK:
                ds0 = _get_entry_dataset(entry, 0)
                global_attrs, variables, full_meta = collect_dataset_summary(ds0)
                curvilinear, synthetic_coords = _apply_curvilinear_metadata(
                    ds0, full_meta, file_path=entry["path"], explicit_grid_path=resolved_grid
                )
                _normalize_1d_radian_coords(ds0, full_meta, synthetic_coords)
                _normalize_shifted_lon_coords(ds0, full_meta, synthetic_coords)

                matched_2d = bool(
                    curvilinear
                    and any(
                        isinstance(sp, dict) and sp.get("companionPath") == norm_grid
                        for sp in (curvilinear.get("grids") or {}).values()
                    )
                )
                matched_1d = any(
                    (m.get("attributes") or {}).get("pelagic_companion_grid") == grid_base
                    for m in full_meta
                )
                matched_bry = any(k.startswith("pelagic_bry_") for k in synthetic_coords.keys())
                if not (matched_2d or matched_1d or matched_bry):
                    raise ValueError(
                        f"Companion grid file '{grid_base}' does not contain matching coordinates for this dataset"
                    )

                overview: dict[str, dict[str, Any]] = {}
                if multi:
                    tdim = multi.get("timeDim")
                    total_t = int(multi.get("totalTime", 1))
                    if multi.get("wrfTimesVar") and tdim:
                        for cand_tid in (tdim, "pelagic_wrf_time"):
                            synthetic_coords.pop(cand_tid, None)
                    if multi.get("virtualTime") and tdim:
                        t_units = multi.get("timeUnits") or None
                        t_cal = multi.get("timeCalendar")
                        vvars = set(multi.get("virtualVars") or ())
                        for m in full_meta:
                            if m["name"] in vvars:
                                m["dimensions"] = [tdim] + list(m["dimensions"])
                                m["shape"] = [total_t] + list(m["shape"])
                                m["dims"] = [
                                    {"name": tdim, "len": total_t, "id": tdim, "units": t_units, "calendar": t_cal, "unlimited": False}
                                ] + list(m.get("dims") or [])
                                sz = 1
                                for s in m["shape"]:
                                    sz *= int(s)
                                m["size"] = int(sz)
                                m["estimatedFloat32Bytes"] = int(sz * 4)
                        full_meta.append({
                            "name": tdim, "dtype": "float64", "dtype_base": "float64",
                            "shape": [total_t],
                            "dims": [{"name": tdim, "len": total_t, "id": tdim, "units": t_units, "calendar": t_cal, "unlimited": False}],
                            "dimensions": [tdim], "size": total_t, "totalSize": total_t * 8,
                            "estimatedFloat32Bytes": total_t * 4, "recommendedCoarsen": 1,
                            "gridType": "regular", "verticalType": "standard", "warnings": [],
                            "attributes": {"long_name": "Virtual Multi-file Time", "axis": "T", **({"units": t_units} if t_units else {})},
                            "chunked": False, "chunks": [total_t],
                        })
                    elif tdim:
                        for m in full_meta:
                            if tdim in m["dimensions"]:
                                ax = m["dimensions"].index(tdim)
                                m["shape"][ax] = total_t
                                m["dims"][ax]["len"] = total_t
                                sz = 1
                                for s in m["shape"]:
                                    sz *= int(s)
                                m["size"] = int(sz)
                                m["estimatedFloat32Bytes"] = int(sz * 4)
                else:
                    overview = _apply_overview_metadata(ds0, full_meta, curvilinear, synthetic_coords)

            # Atomically swap updated metadata and flush stale spatial/slice caches
            entry["curvilinear"] = curvilinear
            entry["syntheticCoords"] = synthetic_coords
            entry["overview"] = overview
            entry["metaByName"] = {m["name"]: m for m in full_meta}
            entry["gridFile"] = resolved_grid
            for ck in ("binSliceCache", "temporalCache", "climCache", "tsCache", "regionTsCache", "profileCache", "coordCache"):
                c = entry.get(ck)
                if isinstance(c, dict):
                    c.clear()
            lru_lock = entry.get("lruLock")
            if lru_lock is not None:
                with lru_lock:
                    gs = entry.get("gridStatsCache")
                    if isinstance(gs, dict):
                        gs.clear()
            entry["binSliceCacheBytes"] = 0
            entry["temporalCacheBytes"] = 0
            entry["climCacheBytes"] = 0

        return {
            "sessionId": sid,
            "path": entry["path"],
            "paths": entry["paths"],
            "fileName": entry["fileName"],
            "gridFile": resolved_grid,
            "attached": True,
            "variables": variables,
            "globalAttributes": global_attrs,
            "fullMetadata": full_meta,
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


_TEMP_VAR_RE = re.compile(r"(^|_)(sst|tos|temp|temperature)($|_)")
_TEMP_UNITS_SET = frozenset({
    "c", "degc", "degree_c", "degree_celsius", "degrees_c", "celsius", "°c",
})


def _is_temp_var(var_or_attrs: Any) -> bool:
    if isinstance(var_or_attrs, dict):
        v_name = str(var_or_attrs.get("_name", "") or "").lower()
        v_units = str(var_or_attrs.get("_units", "") or "").lower()
    else:
        v_name = str(getattr(var_or_attrs, "name", "") or "").lower()
        v_units = str(getattr(var_or_attrs, "units", "") or "").lower()
    return bool(_TEMP_VAR_RE.search(v_name)) or (v_units in _TEMP_UNITS_SET)


def _apply_undocumented_sentinels(
    arr: np.ndarray,
    var_or_attrs: Any,
    sentinel_set: set[Any] | frozenset[Any] | None = None,
    discovered_out: set[Any] | None = None,
) -> np.ndarray:
    """Guard undocumented float sentinels (HadISST -1000, IFREMER 1e+9, MPI_SOM-FFN 1e+20, NC_FILL_FLOAT)."""
    if arr.dtype.kind != "f":
        return arr
    if isinstance(var_or_attrs, dict):
        ncattrs = var_or_attrs.get("_ncattrs", set())
    else:
        ncattrs = set(var_or_attrs.ncattrs())
    has_explicit_fill = ("_FillValue" in ncattrs) or ("missing_value" in ncattrs)

    def _record_sentinel(val: Any) -> None:
        if discovered_out is not None:
            discovered_out.add(val)
        if isinstance(sentinel_set, set):
            sentinel_set.add(val)

    # Always catch the unmistakable default NetCDF fill value (9.96921e36) regardless of slice size
    if np.any(arr > 9.9691e36):
        nc_def = (arr > 9.9691e36) & (arr < 9.9693e36)
        if np.any(nc_def):
            if not arr.flags.writeable:
                arr = arr.copy()
            arr[nc_def] = np.nan
    # Apply sentinels previously discovered on larger slices of this variable (covers point_timeseries / shallow profile)
    if sentinel_set:
        for s_item in tuple(sentinel_set):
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
                _record_sentinel("huge_1e20")
        # Classic IFREMER / LPO 1e+9 / -1e+9 mask when moderate physical data coexist
        for big_s in (1e9, -1e9):
            bm = arr == big_s
            if np.any(bm):
                normal = np.isfinite(arr) & (~bm) & (np.abs(arr) < 1e6)
                if np.any(normal):
                    if not arr.flags.writeable:
                        arr = arr.copy()
                    arr[bm] = np.nan
                    _record_sentinel(big_s)
        # HadISST sea-ice sentinel: -1000.0 in SST/Celsius temperature fields only (gate early on is_temp!)
        if _is_temp_var(var_or_attrs):
            m1000 = arr == -1000.0
            if np.any(m1000):
                other = np.isfinite(arr) & (~m1000)
                if np.any(other):
                    o_min = float(np.nanmin(arr[other]))
                    o_max = float(np.nanmax(arr[other]))
                    if o_min >= -10.0 and o_max <= 60.0:
                        if not arr.flags.writeable:
                            arr = arr.copy()
                        arr[m1000] = np.nan
                        _record_sentinel(-1000.0)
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
                        _record_sentinel(sentinel)
    return arr


def _prepare_mask_scale_spec(
    var_or_attrs: Any,
    raw_dtype: np.dtype,
    target_dtype: Any,
    sentinel_set: set[Any] | frozenset[Any] | None = None,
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
    h5_link_path: str | None = None
    try:
        h5f = h5py.File(path, "r")
    except Exception:
        short_p = _win_short_path(path)
        if short_p:
            try:
                h5f = h5py.File(short_p, "r")
            except Exception:
                h5f = None
        # NTFS hardlink fallback for Windows non-ASCII paths on drives without 8.3 short names (e.g. D:/E:)
        if h5f is None and os.name == "nt" and not path.isascii():
            drive = os.path.splitdrive(path)[0]
            link_dir = _get_ascii_link_dir(drive)
            if link_dir:
                ascii_name = os.path.basename(path).encode("ascii", "ignore").decode("ascii").strip() or "dataset.nc"
                if not ascii_name.lower().endswith((".nc", ".nc3", ".nc4", ".netcdf", ".mat")):
                    ascii_name = "dataset.nc"
                lp = os.path.join(link_dir, f"pid{os.getpid()}_{secrets.token_hex(10)}_{ascii_name}")
                try:
                    os.makedirs(link_dir, exist_ok=True)
                    os.link(path, lp)
                    h5f = h5py.File(lp, "r")
                    h5_link_path = lp
                except Exception:
                    h5f = None
                    try:
                        if os.path.exists(lp):
                            os.unlink(lp)
                        if os.path.isdir(link_dir) and not os.listdir(link_dir):
                            os.rmdir(link_dir)
                    except OSError:
                        pass
    if h5f is None:
        unsupported.add(file_idx)
        return None
    h5_cache[file_idx] = h5f
    h5_cache.move_to_end(file_idx)
    h5_links: dict[int, str] = entry.setdefault("h5Links", {})
    if h5_link_path is not None:
        h5_links[file_idx] = h5_link_path
    while len(h5_cache) > H5_LRU_MAX_OPEN:
        old_idx, old_f = h5_cache.popitem(last=False)
        try:
            old_f.close()
        except Exception:
            pass
        old_lp = h5_links.pop(old_idx, None)
        if old_lp:
            try:
                if os.path.exists(old_lp):
                    os.unlink(old_lp)
                parent_lp = os.path.dirname(old_lp)
                if os.path.isdir(parent_lp) and not os.listdir(parent_lp):
                    os.rmdir(parent_lp)
            except OSError:
                pass
    return h5f


def _read_h5py_direct_chunks(
    entry: dict[str, Any],
    file_idx: int,
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
    sentinel_set: set[Any] | frozenset[Any] | None = None,
    strides: list[int] | None = None,
    is_background: bool = False,
    discovered_out: set[Any] | None = None,
) -> tuple[np.ndarray, Any] | None:
    """
    Ultra-fast parallel HDF5 direct-chunk reader:
      1) Under NC_GLOBAL_LOCK (~1-25 ms): reads ONLY intersecting raw compressed chunks via
         `dset.id.read_direct_chunk(origin)` and snapshots dataset filters & attributes.
         When `is_background=True`, yields NC_GLOBAL_LOCK every 16 chunks and raises
         `_PrefetchPreempted` immediately if an interactive foreground request arrives.
      2) Completely OUTSIDE NC_GLOBAL_LOCK: decompresses zlib + byte-unshuffles + masks/scales +
         fused per-chunk sentinel checks directly into a single preallocated float32/float64 array
         in parallel across CPU threads (foreground uses `_H5_EXECUTOR`; background uses 2-worker
         `_H5_BG_EXECUTOR` so interactive foreground requests are never starved).
      Returns None on any ineligible dataset/filter so caller seamlessly falls back to netCDF4.
    """
    if not H5PY_AVAILABLE or entry.get("zeroInode") or entry.get("memBuf") is not None:
        return None
    if is_background and _FG_ACTIVE > 0:
        raise _PrefetchPreempted()

    chunk_jobs: list[tuple[tuple[int, ...], int, bytes | None]] = []
    all_origins: list[tuple[int, ...]] = []
    with NC_GLOBAL_LOCK:
        if entry.get("closed"):
            raise KeyError("Session closed")
        if is_background and _FG_ACTIVE > 0:
            raise _PrefetchPreempted()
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

            # Modern HDF5 plugin filters (Zstd, LZ4, Blosc, Bitshuffle, BZip2, SZ, ZFP):
            # Decode via h5py's C-registered hdf5plugin pipeline directly so it works even if
            # netCDF4 was initialized before HDF5_PLUGIN_PATH was populated.
            if filters is None:
                if HDF5PLUGIN_VERSION is None:
                    return None
                h5_sl = tuple(slice(req_starts[ax], req_stops[ax], req_strides[ax]) for ax in range(ndim))
                plugin_raw = np.asarray(dset[h5_sl])
                plugin_attrs = _snapshot_h5_scale_attrs(dset, var_path)
            else:
                plugin_raw = None
                plugin_attrs = None

            if plugin_raw is None:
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
                all_origins = list(itertools.product(*ax_origins))
                first_limit = 16 if (is_background and len(all_origins) > 16) else len(all_origins)
                for org in all_origins[:first_limit]:
                    try:
                        fm, raw_bytes = dset.id.read_direct_chunk(org)
                    except (OSError, RuntimeError):
                        fm, raw_bytes = 0, None
                    chunk_jobs.append((org, int(fm), raw_bytes))
        except _PrefetchPreempted:
            raise
        except Exception:
            return None

    if plugin_raw is not None and plugin_attrs is not None:
        out_pl = _fast_mask_and_scale(
            plugin_attrs,
            plugin_raw,
            target_dtype,
            sentinel_set=sentinel_set,
            discovered_out=discovered_out,
        )
        return out_pl, target_dtype

    # Background mini-batching: release NC_GLOBAL_LOCK every 16 chunks so foreground requests never wait
    if is_background and len(all_origins) > 16:
        for off in range(16, len(all_origins), 16):
            if _FG_ACTIVE > 0:
                raise _PrefetchPreempted()
            with NC_GLOBAL_LOCK:
                if entry.get("closed"):
                    raise KeyError("Session closed")
                if _FG_ACTIVE > 0:
                    raise _PrefetchPreempted()
                h5f = _open_h5_for_entry_locked(entry, file_idx)
                if h5f is None or var_path not in h5f:
                    return None
                dset = h5f[var_path]
                for org in all_origins[off : off + 16]:
                    try:
                        fm, raw_bytes = dset.id.read_direct_chunk(org)
                    except (OSError, RuntimeError):
                        fm, raw_bytes = 0, None
                    chunk_jobs.append((org, int(fm), raw_bytes))

    if is_background and _FG_ACTIVE > 0:
        raise _PrefetchPreempted()

    # Step 2: Parallel GIL-free decompression + byte-unshuffle + mask/scale + fused sentinel check
    sentinel_snap = frozenset(sentinel_set) if sentinel_set else frozenset()
    spec = _prepare_mask_scale_spec(attrs_snap, raw_dtype, target_dtype, sentinel_snap)
    out = np.empty(out_shape, dtype=target_dtype)
    unalloc_scalar = float(_apply_mask_scale_spec(spec, np.asarray([fill_v], dtype=raw_dtype), target_dtype)[0])

    check_chunk_sentinels = (not spec["canSkipSentinels"]) and (np.dtype(target_dtype).kind == "f")
    ncattrs_set = attrs_snap.get("_ncattrs", set())
    has_explicit_fill = ("_FillValue" in ncattrs_set) or ("missing_value" in ncattrs_set)
    is_temp = _is_temp_var(attrs_snap)
    lo_trig = -1000.0 if is_temp else (-9999.0 if not has_explicit_fill else -1e9)
    hi_trig = 99999.0 if not has_explicit_fill else 1e9
    known_has_huge = "huge_1e20" in sentinel_snap
    known_scalars = tuple(x for x in sentinel_snap if x != "huge_1e20")

    def _process_chunk(job: tuple[tuple[int, ...], int, bytes | None]) -> bool:
        if is_background and _FG_ACTIVE > 0:
            raise _PrefetchPreempted()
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
                return False
            k1 = (chunk_end - 1 - s_a) // st_a + 1
            g_last = s_a + (k1 - 1) * st_a
            src_sl.append(slice(g0 - org_a, g_last - org_a + 1, st_a))
            dst_sl.append(slice(k0, k1))

        dst_view = out[tuple(dst_sl)]
        if raw_bytes is None:
            dst_view[...] = unalloc_scalar
        else:
            chunk_arr = _decode_h5_chunk_bytes(raw_bytes, fm, filters, raw_dtype, chunks)
            sub_raw = chunk_arr[tuple(src_sl)]
            _apply_mask_scale_spec(spec, sub_raw, target_dtype, out_slice=dst_view)

        if check_chunk_sentinels:
            # Clean unmistakable NetCDF default fill (9.96921e36) & already-known sentinels while L1-hot
            if np.any(dst_view > 9.9691e36):
                nc_m = (dst_view > 9.9691e36) & (dst_view < 9.9693e36)
                if np.any(nc_m):
                    dst_view[nc_m] = np.nan
            if known_has_huge:
                hm = np.abs(dst_view) >= 9.99e19
                if np.any(hm):
                    dst_view[hm] = np.nan
            for s_val in known_scalars:
                sm = dst_view == s_val
                if np.any(sm):
                    dst_view[sm] = np.nan
            # Flag full-slice scan ONLY if an extreme candidate sentinel remains in this chunk
            return bool(np.any(dst_view <= lo_trig) or np.any(dst_view >= hi_trig))
        return False

    needs_full_scan = False
    if len(chunk_jobs) <= 1:
        for job in chunk_jobs:
            if _process_chunk(job):
                needs_full_scan = True
    else:
        executor = _get_h5_bg_executor() if is_background else _get_h5_executor()
        # Consume full iterator so every chunk finishes writing and any exception propagates cleanly
        for flag in executor.map(_process_chunk, chunk_jobs):
            if flag:
                needs_full_scan = True

    if check_chunk_sentinels and needs_full_scan and out.size >= 16:
        out = _apply_undocumented_sentinels(out, attrs_snap, sentinel_set, discovered_out=discovered_out)
    return out, target_dtype


def _read_entry_var_raw(
    entry: dict[str, Any],
    ds_or_idx: nc.Dataset | int,
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
    sentinel_set: set[Any] | frozenset[Any] | None = None,
    strides: list[int] | None = None,
    is_background: bool = False,
    discovered_out: set[Any] | None = None,
) -> tuple[np.ndarray, Any]:
    """Read raw regular/strided slice preferring parallel h5py direct-chunk path with atomic netCDF4 fallback."""
    if isinstance(ds_or_idx, int):
        if H5PY_AVAILABLE:
            fast_res = _read_h5py_direct_chunks(
                entry,
                ds_or_idx,
                var_path,
                starts,
                counts,
                is_coord_full,
                sentinel_set,
                strides=strides,
                is_background=is_background,
                discovered_out=discovered_out,
            )
            if fast_res is not None:
                return fast_res
        if is_background and _FG_ACTIVE > 0:
            raise _PrefetchPreempted()
        local_s: set[Any] | None = set(sentinel_set) if sentinel_set is not None else None
        res = _read_single_ds_var(
            None,
            var_path,
            starts,
            counts,
            is_coord_full,
            local_s,
            strides=strides,
            _entry_and_idx=(entry, ds_or_idx),
        )
        if local_s is not None and sentinel_set is not None:
            new_s = local_s - set(sentinel_set)
            if new_s:
                if discovered_out is not None:
                    discovered_out.update(new_s)
                if isinstance(sentinel_set, set):
                    sentinel_set.update(new_s)
        return res
    local_s2: set[Any] | None = set(sentinel_set) if sentinel_set is not None else None
    res2 = _read_single_ds_var(ds_or_idx, var_path, starts, counts, is_coord_full, local_s2, strides=strides)
    if local_s2 is not None and sentinel_set is not None:
        new_s2 = local_s2 - set(sentinel_set)
        if new_s2:
            if discovered_out is not None:
                discovered_out.update(new_s2)
            if isinstance(sentinel_set, set):
                sentinel_set.update(new_s2)
    return res2


def _fast_mask_and_scale(
    var_or_attrs: Any,
    raw: np.ndarray,
    target_dtype: Any,
    sentinel_set: set[Any] | frozenset[Any] | None = None,
    discovered_out: set[Any] | None = None,
) -> np.ndarray:
    """
    Fused unmasked NumPy mask+scale fast path.
    Accepts either a NetCDF variable or a pre-snapshotted attrs dict from `_snapshot_var_scale_attrs`
    so callers can execute all NumPy work outside `NC_GLOBAL_LOCK`.
    """
    spec = _prepare_mask_scale_spec(var_or_attrs, raw.dtype, target_dtype, sentinel_set=sentinel_set)
    arr = _apply_mask_scale_spec(spec, raw, target_dtype)
    if not spec["canSkipSentinels"]:
        arr = _apply_undocumented_sentinels(arr, var_or_attrs, sentinel_set=sentinel_set, discovered_out=discovered_out)
    return arr


def _read_single_ds_var(
    ds: nc.Dataset | None,
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_coord_full: bool,
    sentinel_set: set[Any] | None = None,
    strides: list[int] | None = None,
    *,
    _entry_and_idx: tuple[dict[str, Any], int] | None = None,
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
        if _entry_and_idx is not None:
            ent_ref, f_idx = _entry_and_idx
            _ensure_entry_open(ent_ref)
            ds = _get_entry_dataset(ent_ref, f_idx)
        assert ds is not None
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
            except Exception as read_exc:
                raw_fast = None
                var_attrs_snap = None
                var.set_auto_maskandscale(True)
                if H5PY_AVAILABLE and "filter" in str(read_exc).lower():
                    try:
                        fp_h5 = ds.filepath()
                        if fp_h5 and os.path.isfile(fp_h5):
                            with h5py.File(fp_h5, "r") as hf_fb:
                                d_fb = hf_fb[var_path]
                                raw_fast = np.asarray(d_fb[slices])
                                var_attrs_snap = _snapshot_h5_scale_attrs(d_fb, var_path)
                    except Exception:
                        raw_fast = None
                        var_attrs_snap = None
                if raw_fast is None:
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
            if fallback_arr.dtype.kind == "f" and np.any(fallback_arr > 9.9691e36):
                nc_def = (fallback_arr > 9.9691e36) & (fallback_arr < 9.9693e36)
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


def _get_cached_file_stat(entry: dict[str, Any], file_idx: int) -> tuple[str, int, int] | None:
    """Return cached (resolved_path, size_bytes, mtime_ns) for a session file (thread-safe under lruLock)."""
    lru_lock = entry.get("lruLock")
    if lru_lock is not None:
        with lru_lock:
            cached = (entry.get("fileStatCache") or {}).get(file_idx)
            if cached is not None:
                return cached
    else:
        cached = (entry.get("fileStatCache") or {}).get(file_idx)
        if cached is not None:
            return cached
    paths = entry.get("paths")
    if isinstance(paths, list) and 0 <= file_idx < len(paths):
        fpath = str(paths[file_idx])
    else:
        fpath = str(entry.get("path") or "")
    if not fpath:
        return None
    try:
        st = os.stat(fpath)
        rec = (os.path.normcase(os.path.abspath(fpath)), int(st.st_size), int(st.st_mtime_ns))
        if lru_lock is not None:
            with lru_lock:
                entry.setdefault("fileStatCache", {})[file_idx] = rec
        else:
            entry.setdefault("fileStatCache", {})[file_idx] = rec
        return rec
    except OSError:
        return None


def _expected_disk_dtype(ref_info: dict[str, Any] | None, is_coord_full: bool, force_f32: bool = False) -> str:
    if force_f32 or not is_coord_full or not ref_info:
        return "float32"
    dt_str = str(ref_info.get("dtype") or ref_info.get("dtype_base") or "").lower()
    if any(tok in dt_str for tok in ("float64", "f8", "int32", "uint32", "int64", "uint64", "i4", "u4", "i8", "u8")):
        return "float64"
    return "float32"


def _build_disk_cache_spec(
    entry: dict[str, Any],
    var_path: str,
    ref_shape: list[int],
    starts: list[int] | None,
    counts: list[int] | None,
    is_multi_time: bool,
    multi: dict[str, Any] | None,
    t_ax: int = -1,
    expected_dtype: str = "float32",
) -> tuple[str, tuple[int, ...], tuple[int, ...], str] | None:
    """
    Build content-addressed Disk L2 Cache key `(fv_sig, local_starts, local_counts, expected_dtype)`
    using ONLY touched source file(s) plus overview strides, target dtype, lonWrap permutation CRC,
    and curvilinear/companion grid geometry so single-file and multi-file sessions share safely
    with zero spatial/dtype/staleness collisions.
    """
    if not DISK_L2_CACHE.is_enabled() or not ref_shape:
        return None
    # Skip tiny 1D coordinate vectors and synthetic in-memory overrides
    if len(ref_shape) < 2:
        return None
    if var_path in (entry.get("varOverrides") or {}):
        return None
    eff_s = [int(v) for v in starts] if starts is not None else [0] * len(ref_shape)
    eff_c = [int(v) for v in counts] if counts is not None else [int(s) for s in ref_shape]
    if len(eff_s) != len(ref_shape) or len(eff_c) != len(ref_shape):
        return None

    sig_parts: list[str] = [f"dt:{expected_dtype}"]
    # Include overview strides so strided standalone open_file never collides with unstrided open_multi
    ov_spec = (entry.get("overview") or {}).get(var_path)
    if ov_spec and ov_spec.get("strides"):
        sig_parts.append("ov:" + ",".join(str(int(s)) for s in ov_spec["strides"]))
    lw = entry.get("lonWrap")
    if lw is not None:
        lw_crc = zlib.crc32(np.asarray(lw[1], dtype=np.int64).tobytes()) & 0xFFFFFFFF
        sig_parts.append(f"lw:{lw[0]}:{len(lw[1])}:{lw_crc:08x}")
    curv = entry.get("curvilinear")
    if curv and var_path in curv.get("varMap", {}):
        pair_key = curv["varMap"][var_path]
        gspec = (curv.get("grids") or {}).get(pair_key)
        if gspec is not None:
            t_lat = gspec["tLat"]
            t_lon = gspec["tLon"]
            sig_parts.append(
                f"curv:{int(t_lat.size)}x{int(t_lon.size)}:{gspec.get('step', 0)}:"
                f"{round(float(t_lat[0]), 4)},{round(float(t_lat[-1]), 4)},"
                f"{round(float(t_lon[0]), 4)},{round(float(t_lon[-1]), 4)}"
            )
            comp_path = gspec.get("companionPath")
            if isinstance(comp_path, str) and comp_path:
                try:
                    cst = os.stat(comp_path)
                    sig_parts.append(f"cg:{comp_path}:{int(cst.st_size)}:{int(cst.st_mtime_ns)}")
                except OSError:
                    sig_parts.append(f"cg:{comp_path}")
    wrap_sig = "|".join(sig_parts)

    if is_multi_time and multi is not None and t_ax >= 0:
        offsets = list(multi["offsets"])
        n_files = len(entry.get("paths") or [])
        if n_files <= 0:
            return None
        t_start = eff_s[t_ax]
        t_end = t_start + eff_c[t_ax]
        if t_end <= t_start:
            return None
        i_lo = max(0, min(n_files - 1, bisect.bisect_right(offsets, t_start) - 1))
        i_hi = max(i_lo, min(n_files - 1, bisect.bisect_right(offsets, max(0, t_end - 1)) - 1))
        fps: list[tuple[str, int, int, int, int]] = []
        if i_lo == i_hi:
            fstat = _get_cached_file_stat(entry, i_lo)
            if fstat is None:
                return None
            f0 = offsets[i_lo]
            # Normalize time axis relative to this single file so single-file & multi-file share one blob!
            local_s = list(eff_s)
            local_c = list(eff_c)
            local_s[t_ax] = t_start - f0
            local_c[t_ax] = t_end - t_start
            fps.append((fstat[0], fstat[1], fstat[2], 0, 0))
            fv_sig = disk_cache.make_file_var_sig(tuple(fps), var_path, wrap_sig)
            return fv_sig, tuple(local_s), tuple(local_c), expected_dtype
        # Multi-file spanning slice (rare): fingerprint every touched file + its local time span
        for i in range(i_lo, i_hi + 1):
            f0, f1 = offsets[i], offsets[i + 1]
            ov0, ov1 = max(t_start, f0), min(t_end, f1)
            if ov1 <= ov0:
                continue
            fstat = _get_cached_file_stat(entry, i)
            if fstat is None:
                return None
            fps.append((fstat[0], fstat[1], fstat[2], ov0 - f0, ov1 - ov0))
        if not fps:
            return None
        local_s = list(eff_s)
        local_s[t_ax] = 0
        fv_sig = disk_cache.make_file_var_sig(tuple(fps), var_path, wrap_sig)
        return fv_sig, tuple(local_s), tuple(eff_c), expected_dtype

    fstat = _get_cached_file_stat(entry, 0)
    if fstat is None:
        return None
    fv_sig = disk_cache.make_file_var_sig(((fstat[0], fstat[1], fstat[2], 0, 0),), var_path, wrap_sig)
    return fv_sig, tuple(eff_s), tuple(eff_c), expected_dtype


def _read_var_array_binary_ex(
    entry: dict[str, Any],
    var_path: str,
    starts: list[int] | None,
    counts: list[int] | None,
    is_background: bool = False,
    cache_l1: bool = True,
) -> tuple[np.ndarray, str, list[int], bool]:
    """
    Read binary slice with RAM LRU caching, sub-slice cache hits, _InFlightSlot deduplication,
    interactive-first priority preemption, and lock-free parallel HDF5 decompression (releases
    entry['lock'] during heavy chunk I/O so foreground slices never stall behind background work).
    Returns (arr, dtype_name, shape, cache_hit).
    """
    var_path = _normalize_var_path(var_path)
    is_coord_full = starts is None or counts is None

    # Wait loop for in-flight deduplication when prefetch and foreground request the same slice
    while True:
        wait_slot: _InFlightSlot | None = None
        own_slot: _InFlightSlot | None = None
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
                total_t = int(multi["totalTime"])
                n_files = len(entry["paths"])
                t_start = 0 if is_coord_full else int(starts[ax])  # type: ignore[index]
                t_end = total_t if is_coord_full else min(total_t, t_start + int(counts[ax]))  # type: ignore[index]
                # Exact time coordinate via _get_session_time_records for <=120 files (fixes 65-120
                # non-dated linear extrapolation bug) as well as dated or >120-file series
                time_cid_m = multi.get("timeCoordId") or tdim
                if var_path in (tdim, time_cid_m) and (is_coord_full or multi.get("virtualTime") or multi.get("wrfTimesVar")):
                    dates_list = multi.get("fileDates") or []
                    if (
                        multi.get("virtualTime")
                        or n_files <= 120
                        or (uniform_single and len(dates_list) == n_files and all(d is not None for d in dates_list))
                        or n_files > 120
                    ):
                        recs = _get_session_time_records(entry)
                        if len(recs) == total_t:
                            arr = np.asarray([r["cfNum"] for r in recs], dtype=np.float64)
                            if not is_coord_full and starts is not None and counts is not None and len(starts) == 1:
                                arr = arr[int(starts[0]) : int(starts[0]) + int(counts[0])]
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

            if is_background and _FG_ACTIVE > 0:
                raise _PrefetchPreempted()

            inflight: dict[tuple[Any, ...], _InFlightSlot] = entry.setdefault("inFlightSlices", {})
            existing_slot = inflight.get(slice_key)
            if existing_slot is not None:
                wait_slot = existing_slot
            else:
                own_slot = _InFlightSlot()
                inflight[slice_key] = own_slot
                ref_shape = list(ref_info["shape"])

        if wait_slot is not None:
            wait_slot.event.wait(timeout=60.0)
            if entry.get("closed"):
                raise KeyError("Session closed")
            if wait_slot.result is not None:
                r_arr, r_dt, r_sh = wait_slot.result
                return r_arr, r_dt, r_sh, True
            if wait_slot.exc is not None:
                if isinstance(wait_slot.exc, _PrefetchPreempted):
                    if is_background:
                        raise wait_slot.exc
                    # Foreground waiter takes over after background leader yielded!
                    continue
                raise wait_slot.exc
            continue

        # Perform Disk L2 NVMe lookup -> fallback to HDF5 / parallel decompression OUTSIDE entry["lock"]!
        prev_bg_tls = getattr(_BG_TLS, "is_bg", False)
        _BG_TLS.is_bg = bool(is_background)
        try:
            exp_dt = _expected_disk_dtype(ref_info, is_coord_full)
            disk_spec = _build_disk_cache_spec(
                entry,
                var_path,
                ref_shape,
                starts,
                counts,
                is_multi_time,
                multi,
                t_ax=ax if is_multi_time else -1,
                expected_dtype=exp_dt,
            )
            if disk_spec is not None:
                d_fv, d_s, d_c, d_exp_dt = disk_spec
                disk_hit = DISK_L2_CACHE.get(d_fv, d_s, d_c, expected_dtype=d_exp_dt)
                if disk_hit is not None:
                    d_arr, d_dt, d_sh = disk_hit
                    persisted_sentinels = DISK_L2_CACHE.get_sentinels(d_fv)
                    if persisted_sentinels:
                        _merge_sentinels(entry, var_path, persisted_sentinels)
                    if cache_l1 or not DISK_L2_CACHE.is_enabled() or d_arr.nbytes <= 128 * 1024 * 1024:
                        with entry["lock"]:
                            if entry.get("closed"):
                                raise KeyError("Session closed")
                            _bin_cache_put(entry, slice_key, d_arr, d_dt, d_sh)
                    if own_slot is not None:
                        own_slot.result = (d_arr, d_dt, d_sh)
                    return d_arr, d_dt, d_sh, True

            if is_multi_time:
                i_lo = max(0, min(n_files - 1, bisect.bisect_right(offsets, t_start) - 1))
                i_hi = max(i_lo, min(n_files - 1, bisect.bisect_right(offsets, max(0, t_end - 1)) - 1))
                total_out_t = max(0, t_end - t_start)
                out_arr: np.ndarray | None = None
                out_dtype: Any = np.float32
                write_off = 0
                single_file_read = (i_lo == i_hi)
                for i in range(i_lo, i_hi + 1):
                    if is_background and _FG_ACTIVE > 0:
                        raise _PrefetchPreempted()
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

            if cache_l1 or not DISK_L2_CACHE.is_enabled() or arr.nbytes <= 128 * 1024 * 1024:
                with entry["lock"]:
                    if entry.get("closed"):
                        raise KeyError("Session closed")
                    _bin_cache_put(entry, slice_key, arr, dtype_name, shape)
            if disk_spec is not None:
                d_fv, d_s, d_c, d_exp_dt = disk_spec
                if dtype_name == d_exp_dt:
                    sent_snap = _get_sentinel_snapshot(entry, var_path)
                    DISK_L2_CACHE.put_async(d_fv, d_s, d_c, arr, dtype_name, shape, sentinels=sent_snap)
            if own_slot is not None:
                own_slot.result = (arr, dtype_name, shape)
            return arr, dtype_name, shape, False
        except BaseException as exc:
            if own_slot is not None:
                own_slot.exc = exc
            raise
        finally:
            _BG_TLS.is_bg = prev_bg_tls
            with entry["lock"]:
                inflight_now = entry.get("inFlightSlices")
                if isinstance(inflight_now, dict) and slice_key is not None and inflight_now.get(slice_key) is own_slot:
                    inflight_now.pop(slice_key, None)
            if own_slot is not None:
                own_slot.event.set()


_VOL_NORM_POOL: concurrent.futures.ThreadPoolExecutor | None = None
_VOL_NORM_POOL_LOCK = threading.Lock()


def _get_vol_norm_pool() -> concurrent.futures.ThreadPoolExecutor:
    global _VOL_NORM_POOL
    if _VOL_NORM_POOL is None:
        with _VOL_NORM_POOL_LOCK:
            if _VOL_NORM_POOL is None:
                workers = max(2, min(8, int(os.cpu_count() or 4)))
                _VOL_NORM_POOL = concurrent.futures.ThreadPoolExecutor(
                    max_workers=workers,
                    thread_name_prefix="pelagic-vnorm",
                )
    return _VOL_NORM_POOL


def _normalize_volume_frame(
    arr: np.ndarray,
    min_val: float,
    max_val: float,
    scaling_factor: float = 0.0,
    out_dtype: str = "uint8",
) -> tuple[np.ndarray, str]:
    """
    Parallel C-level zero-allocation NumPy normalization for 3D WebGPU volume textures with
    exact IEEE-754 float64 parity against frontend `TextureMakers.tsx` (`writeNormalizedIntoBuffer`):
    - `uint8`: `(v * 10^(-scalingFactor) - minVal) * (254 / (maxVal - minVal))`,
      clamped to `[0, 254]` (truncated toward zero), `NaN -> 255`.
      Cuts HTTP payload 4x vs float32 (276 MB -> 69 MB) and runs in ~45 ms on 69M voxels.
    - `float16`: `(v * 10^(-scalingFactor) - minVal) / (maxVal - minVal)`,
      clamped to `[-65504, 65504]`, preserving IEEE-754 half-float NaN (`0x7e00`).
    """
    if out_dtype not in ("uint8", "float16"):
        raise ValueError(f"Unsupported volume_frame outDtype: {out_dtype!r}")
    if not (math.isfinite(min_val) and math.isfinite(max_val)):
        raise ValueError("minVal and maxVal must be finite numbers")
    if not math.isfinite(scaling_factor):
        raise ValueError("scalingFactor must be a finite number")

    span = float(max_val) - float(min_val)
    inv_range = 0.0 if (span == 0.0 or not math.isfinite(span)) else (1.0 / span)
    raw_to_scaled = (10.0 ** (-float(scaling_factor))) if scaling_factor else 1.0

    # Preserve zero-copy view when already C-contiguous (crucial for read-only mmap Disk L2 hits!)
    flat = arr.ravel() if arr.flags.c_contiguous else np.ascontiguousarray(arr).ravel()
    n = int(flat.size)
    n_workers = max(2, min(8, int(os.cpu_count() or 4)))
    strip_elems = 131_072  # 1 MB float64 scratch per worker -> L2/L3 cache resident

    if out_dtype == "uint8":
        out = np.empty(n, dtype=np.uint8)
        scale = 254.0 * inv_range

        def _work_u8(lo: int, hi: int) -> None:
            tmp = np.empty(strip_elems, dtype=np.float64)
            mask = np.empty(strip_elems, dtype=np.bool_)
            with np.errstate(invalid="ignore", over="ignore"):
                for s in range(lo, hi, strip_elems):
                    e = hi if (s + strip_elems) > hi else (s + strip_elems)
                    k = e - s
                    t = tmp[:k]
                    m = mask[:k]
                    np.copyto(t, flat[s:e], casting="unsafe")
                    if raw_to_scaled != 1.0:
                        np.multiply(t, raw_to_scaled, out=t)
                    if min_val != 0.0:
                        np.subtract(t, min_val, out=t)
                    np.multiply(t, scale, out=t)
                    np.isnan(t, out=m)
                    np.clip(t, 0.0, 254.0, out=t)
                    if m.any():
                        t[m] = 255.0
                    out[s:e] = t

        if n >= 2_000_000:
            pool = _get_vol_norm_pool()
            step = (n + n_workers - 1) // n_workers
            futs = [
                pool.submit(_work_u8, i * step, min(n, (i + 1) * step))
                for i in range(n_workers)
                if i * step < n
            ]
            for f in futs:
                f.result()
        elif n > 0:
            _work_u8(0, n)
        return out.reshape(arr.shape), "uint8"

    # float16 path (little-endian IEEE-754 binary16, matching Three.js HalfFloatType Uint16Array)
    f16_dt = np.dtype("<f2")
    out_f16 = np.empty(n, dtype=f16_dt)

    def _work_f16(lo: int, hi: int) -> None:
        tmp = np.empty(strip_elems, dtype=np.float64)
        with np.errstate(invalid="ignore", over="ignore"):
            for s in range(lo, hi, strip_elems):
                e = hi if (s + strip_elems) > hi else (s + strip_elems)
                k = e - s
                t = tmp[:k]
                np.copyto(t, flat[s:e], casting="unsafe")
                if raw_to_scaled != 1.0:
                    np.multiply(t, raw_to_scaled, out=t)
                if min_val != 0.0:
                    np.subtract(t, min_val, out=t)
                np.multiply(t, inv_range, out=t)
                np.clip(t, -65504.0, 65504.0, out=t)
                out_f16[s:e] = t

    if n >= 2_000_000:
        pool = _get_vol_norm_pool()
        step = (n + n_workers - 1) // n_workers
        futs = [
            pool.submit(_work_f16, i * step, min(n, (i + 1) * step))
            for i in range(n_workers)
            if i * step < n
        ]
        for f in futs:
            f.result()
    elif n > 0:
        _work_f16(0, n)
    return out_f16.reshape(arr.shape), "float16"


def read_var_array_binary(entry: dict[str, Any], var_path: str, starts: list[int] | None, counts: list[int] | None) -> tuple[np.ndarray, str, list[int]]:
    arr, dtype_name, shape, _hit = _read_var_array_binary_ex(entry, var_path, starts, counts)
    return arr, dtype_name, shape


def _ensure_prefetch_worker(entry: dict[str, Any]) -> None:
    if entry.get("prefetchThread") is not None:
        return
    pf_lock = threading.Lock()
    pf_cond = threading.Condition(pf_lock)
    pf_queue: deque[tuple[int, tuple[Any, ...], str, list[int] | None, list[int] | None]] = deque()
    pf_queue_set: set[tuple[Any, ...]] = set()
    entry["prefetchLock"] = pf_lock
    entry["prefetchCond"] = pf_cond
    entry["prefetchQueue"] = pf_queue
    entry["prefetchQueueSet"] = pf_queue_set
    entry["prefetchGen"] = 0

    def _worker() -> None:
        while True:
            with pf_cond:
                while not entry.get("closed") and not pf_queue:
                    pf_cond.wait(timeout=1.0)
                if entry.get("closed"):
                    return
            if entry.get("closed"):
                return
            # Yield completely while interactive foreground requests are active
            if not _FG_IDLE_EVENT.wait(timeout=0.5):
                continue
            with pf_cond:
                if entry.get("closed"):
                    return
                if not pf_queue:
                    continue
                item_gen, skey, vname, st, cnt = pf_queue.popleft()
                pf_queue_set.discard(skey)
                cur_gen = int(entry.get("prefetchGen", 0))
            if item_gen != cur_gen or entry.get("closed"):
                continue
            try:
                _read_var_array_binary_ex(entry, vname, st, cnt, is_background=True)
            except _PrefetchPreempted:
                # Re-queue preempted item at the front without error or stale inFlightSlices
                with pf_cond:
                    if not entry.get("closed") and int(entry.get("prefetchGen", 0)) == item_gen:
                        if skey not in pf_queue_set:
                            pf_queue.appendleft((item_gen, skey, vname, st, cnt))
                            pf_queue_set.add(skey)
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
    """Queue up to 16 lookahead slices for non-blocking background RAM pre-warming with full deduplication."""
    var_norm = _normalize_var_path(var_name)
    with entry["lock"]:
        _ensure_entry_open(entry)
        ref_info = entry["metaByName"].get(var_norm)
        if ref_info is None:
            raise KeyError(f"Unknown variable: {var_norm}")
        _ensure_prefetch_worker(entry)
        inflight = entry.get("inFlightSlices") or {}
        validated: list[tuple[tuple[Any, ...], list[int] | None, list[int] | None]] = []
        seen_batch: set[tuple[Any, ...]] = set()
        already_cached = 0
        for item in slices_req[:16]:
            if not isinstance(item, dict):
                continue
            st = item.get("starts") if "starts" in item else item.get("start")
            cnt = item.get("counts") if "counts" in item else item.get("count")
            st_c, cnt_c = _validate_slice_bounds(ref_info, st, cnt, st is None or cnt is None)
            skey = (
                var_norm,
                None if st_c is None else tuple(int(v) for v in st_c),
                None if cnt_c is None else tuple(int(v) for v in cnt_c),
            )
            if _bin_cache_has(entry, skey):
                already_cached += 1
            elif skey not in inflight and skey not in seen_batch:
                seen_batch.add(skey)
                validated.append((skey, st_c, cnt_c))
        cached_count = len(entry.get("binSliceCache") or {})

    pf_cond: threading.Condition = entry["prefetchCond"]
    pf_queue: deque[Any] = entry["prefetchQueue"]
    pf_queue_set: set[tuple[Any, ...]] = entry["prefetchQueueSet"]
    queued_count = 0
    with pf_cond:
        if replace_queue:
            entry["prefetchGen"] = int(entry.get("prefetchGen", 0)) + 1
            pf_queue.clear()
            pf_queue_set.clear()
        gen = int(entry.get("prefetchGen", 0))
        for skey, st_c, cnt_c in validated:
            if skey in pf_queue_set:
                continue
            if len(pf_queue) < 24:
                pf_queue.append((gen, skey, var_norm, st_c, cnt_c))
                pf_queue_set.add(skey)
                queued_count += 1
        if queued_count > 0:
            pf_cond.notify_all()
    return {
        "queued": queued_count,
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
    request_queue_size = 64

    def __init__(self, server_address: tuple[str, int], handler_class: Any, out_dir: Path, token: str, store: SessionStore) -> None:
        self.out_dir = out_dir.resolve()
        self.token = token
        self.store = store
        super().__init__(server_address, handler_class)

    def get_request(self) -> tuple[socket.socket, Any]:
        sock, addr = super().get_request()
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4 * 1024 * 1024)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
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


def _select_and_order_lon_crop(
    lons: np.ndarray, lon_min: float, lon_max: float
) -> tuple[np.ndarray, np.ndarray]:
    """Select longitude indices within [lon_min, lon_max] and return (ordered_indices, monotonic_out_lons).
    Handles:
      - Full globe requests ((lon_max - lon_min) >= 359.5) in native order.
      - Prime-meridian crossings on 0..360 grids (e.g. lonMin=-10, lonMax=40 or lonMin=350, lonMax=40):
        concatenates [350..360) with [0..40] into strictly monotonic [-10..40] without gaps or inversions.
      - Dateline crossings on [-180..180] grids (including grids containing +180.0 endpoint):
        concatenates eastern segment with western segment shifted ONCE by +360 only when < seg1[-1],
        guaranteeing monotonic output with span <= 360° and NEVER double-shifting to 540°E!
    """
    lons_f = np.asarray(lons, dtype=np.float64)
    lon_mask = _normalize_lon_mask(lons_f, lon_min, lon_max)
    lon_indices = np.flatnonzero(lon_mask)
    if lon_indices.size == 0:
        return lon_indices, np.empty(0, dtype=np.float64)

    is_full_globe = (lon_max - lon_min) >= 359.5
    if is_full_globe or lon_indices.size == 1:
        return lon_indices, lons_f[lon_indices].copy()

    sel_lons = lons_f[lon_indices]
    span = float((lon_max - lon_min) % 360.0)
    if span <= 1e-9:
        span = 360.0

    # Check if native selected longitudes are already a contiguous monotonic run without seam wrap
    diffs = np.diff(sel_lons)
    native_span = float(abs(sel_lons[-1] - sel_lons[0]))
    is_contiguous_mono = bool(
        (np.all(diffs >= -1e-9) or np.all(diffs <= 1e-9))
        and float(np.max(np.abs(diffs))) < 180.0
        and native_span <= span + 1.0
    )
    if is_contiguous_mono:
        return lon_indices, sel_lons.copy()

    # Seam crossing (0°/360° prime meridian on 0..360 grid OR ±180° dateline on -180..180 grid):
    # Order points monotonically eastward starting from lon_min.
    rel = (sel_lons - float(lon_min)) % 360.0
    if span < 359.5:
        rel = np.where(rel > 359.999, 0.0, rel)
    order = np.argsort(rel, kind="stable")
    ordered_idx = lon_indices[order]
    raw_ord = sel_lons[order]
    rel_ord = rel[order]

    # Anchor output longitudes near normalized lon_min in [-180, 180] (keeping +180 when lon_min > 0),
    # then adjust each native coordinate ONLY by exact integer multiples of 360° (span always <= 360°, never 540°E!).
    anchor = float(((float(lon_min) + 180.0) % 360.0) - 180.0)
    if anchor <= -180.0 + 1e-9 and float(lon_min) > 0.0:
        anchor = 180.0
    target_ord = anchor + rel_ord
    k_shift = np.round((target_ord - raw_ord) / 360.0)
    out_lons = raw_ord + 360.0 * k_shift
    return ordered_idx, out_lons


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
    first_meta: dict[str, list[int]] = {}
    first_spatial: dict[str, list[int]] = {}
    for idx in probe_indices:
        handle = _open_nc_unicode_safe(kept[idx])
        try:
            ds = handle[0]
            with NC_GLOBAL_LOCK:
                # Identify this file's true time dimension (if any) so we compare ONLY spatial axes!
                file_time_dim: str | None = None
                for d in ds.dimensions.keys():
                    if d.lower() in _TIME_DIM_NAMES:
                        file_time_dim = d
                        break
                if file_time_dim is None:
                    for d in ds.dimensions.keys():
                        u_str = ""
                        if d in ds.variables:
                            u_str = str(getattr(ds.variables[d], "units", "") or "")
                        if _is_time_dim(d, u_str):
                            file_time_dim = d
                            break
                vars_now: dict[str, list[int]] = {}
                spatial_now: dict[str, list[int]] = {}
                for vname, vobj in ds.variables.items():
                    if len(vobj.dimensions) >= 2:
                        vars_now[vname] = [int(s) for s in vobj.shape]
                        spatial_now[vname] = [
                            int(s) for d_name, s in zip(vobj.dimensions, vobj.shape) if d_name != file_time_dim
                        ]
                if common_vars is None:
                    common_vars = set(vars_now.keys())
                    first_meta = vars_now
                    first_spatial = spatial_now
                else:
                    common_vars &= set(vars_now.keys())
                    for k in list(common_vars):
                        s0 = first_meta.get(k, [])
                        s1 = vars_now.get(k, [])
                        sp0 = first_spatial.get(k, [])
                        sp1 = spatial_now.get(k, [])
                        if len(s0) != len(s1) or sp0 != sp1:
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
            d_cid = _dim_coord_id(info, i)
            d_meta = entry["metaByName"].get(d_cid) or entry["metaByName"].get(d) or {}
            d_attrs = d_meta.get("attributes") if isinstance(d_meta, dict) else None
            if dl in _LAT_DIM_NAMES or dl.startswith("pelagic_lat_") or "degrees_north" in du_low or "degree_north" in du_low:
                lat_ax = i
            elif dl in _LON_DIM_NAMES or dl.startswith("pelagic_lon_") or "degrees_east" in du_low or "degree_east" in du_low:
                lon_ax = i
            elif _is_time_dim(d, dunit, d_attrs):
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

    # Read only the [y0:y1, x0:x1] bounding box instead of full-globe 2D slices
    y0, y1 = int(lat_indices.min()), int(lat_indices.max()) + 1
    x0, x1 = int(lon_indices.min()), int(lon_indices.max()) + 1
    rel_lat = lat_indices - y0
    rel_lon = lon_indices - x0
    starts = [0] * len(shape)
    counts = [1] * len(shape)
    starts[lat_ax] = y0
    counts[lat_ax] = y1 - y0
    starts[lon_ax] = x0
    counts[lon_ax] = x1 - x0
    if depth_ax is not None:
        starts[depth_ax] = max(0, min(shape[depth_ax] - 1, depth_idx))
    if time_ax is not None:
        starts[time_ax] = max(0, min(shape[time_ax] - 1, time_idx))
    arr, _, _ = read_var_array_binary(entry, var_name, starts, counts)
    idx_keep = tuple(slice(None) if ax in (lat_ax, lon_ax) else 0 for ax in range(arr.ndim))
    arr2d = arr[idx_keep]
    if arr2d.ndim != 2:
        raise ValueError(f"Expected 2D slice, got shape {arr.shape}")
    if lat_ax > lon_ax:
        arr2d = arr2d.T
    sub = np.asarray(arr2d[np.ix_(rel_lat, rel_lon)], dtype=np.float64)
    w_lat_full = np.maximum(0.0, np.cos(np.deg2rad(lats))) * _lat_edge_widths_deg(lats)
    w_lon_full = _lon_edge_widths_deg(lons)
    w2d = w_lat_full[lat_indices][:, None] * w_lon_full[lon_indices][None, :]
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
            a2 = a_t[idx_keep]
            if lat_ax > lon_ax and a2.ndim == 2:
                a2 = a2.T
            sb = np.asarray(a2[np.ix_(rel_lat, rel_lon)], dtype=np.float64)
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
                sst = float(((ys - my) ** 2).sum())
                df = len(pts) - 2
                se = math.sqrt(max(0.0, sse) / max(1, df) / sxx)
                y_scale = math.sqrt(max(0.0, sst) / max(1, len(pts)))
                slope_scale = max(abs(slope), y_scale / math.sqrt(sxx))
                se_tol = max(1e-300, 1e-12 * slope_scale)
                if se > se_tol:
                    p_val = _finite_or_none(_student_t_two_tailed_p(abs(slope) / se, float(df)), 6)
                elif abs(slope) > se_tol:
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
        lon_indices, out_lons = _select_and_order_lon_crop(lons, lon_min, lon_max)
        if lat_indices.size == 0 or lon_indices.size == 0:
            raise ValueError("Selected bounding box contains no grid points")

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


_DERIVED_EXPORT_MAX_RAW_BYTES = 256 * 1024 * 1024  # 256 MB float32 payload cap
_DERIVED_EXPORT_MAX_JSON_BYTES = 360 * 1024 * 1024  # Allows 256 MB float32 + 64 MB sigMask in base64
_DERIVED_EXPORT_SEM = threading.Semaphore(2)
_POSIX_SYSTEM_PREFIXES = ("/etc", "/usr", "/bin", "/sbin", "/System", "/Library", "/private/etc", "/var/db")
_EARTH_RADIUS_KM = 6371.0088


def _validate_safe_export_nc_path(raw_path: str) -> str:
    """Validate an output NetCDF file path, blocking traversal, non-.nc extensions, symlinks, dirs, and system dirs."""
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise ValueError("Missing output file path")
    raw_clean = raw_path.strip()
    if ".." in Path(raw_clean).parts:
        raise ValueError("Path traversal ('..') is not allowed in output path")
    resolved_out = _validate_safe_nc_path(raw_clean, must_exist=False)
    if not resolved_out.lower().endswith((".nc", ".nc4", ".netcdf")):
        raise ValueError("Output file must have a .nc, .nc4, or .netcdf extension")
    if os.path.islink(resolved_out):
        raise ValueError("Refusing to overwrite a symbolic link")
    if os.path.isdir(resolved_out):
        raise ValueError("Refusing to overwrite an existing directory")
    if os.name == "nt":
        low_out = resolved_out.lower()
        for blocked in (os.environ.get("WINDIR", "C:\\Windows").lower(), "c:\\program files"):
            if blocked and low_out.startswith(blocked):
                raise ValueError("Refusing to write inside system directory")
        if raw_clean.startswith("/"):
            for prefix in _POSIX_SYSTEM_PREFIXES:
                if raw_clean == prefix or raw_clean.startswith(prefix + "/"):
                    raise ValueError("Refusing to write inside system directory")
    else:
        for candidate in (resolved_out, os.path.realpath(resolved_out)):
            for prefix in _POSIX_SYSTEM_PREFIXES:
                if candidate == prefix or candidate.startswith(prefix + "/"):
                    raise ValueError("Refusing to write inside system directory")
    parent = os.path.dirname(resolved_out)
    if not os.path.isdir(parent):
        raise ValueError(f"Output directory does not exist: {os.path.basename(parent)}")
    return resolved_out


def _coerce_opt_float_list(body: dict[str, Any], key: str) -> np.ndarray | None:
    val = body.get(key)
    if val is None:
        return None
    if not isinstance(val, (list, tuple)):
        raise ValueError(f"Parameter '{key}' must be a list of finite numbers")
    out: list[float] = []
    for item in val:
        if isinstance(item, bool) or item is None:
            raise ValueError(f"Parameter '{key}' must contain only finite numbers")
        try:
            f = float(item)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Parameter '{key}' must contain only finite numbers") from exc
        if not math.isfinite(f):
            raise ValueError(f"Parameter '{key}' must contain only finite numbers")
        out.append(f)
    return np.asarray(out, dtype=np.float64)


def export_derived_netcdf(
    entry: dict[str, Any],
    body: dict[str, Any],
    raw_binary: bytes | bytearray | memoryview | None = None,
) -> dict[str, Any]:
    """Export a derived 2D [ny, nx] or 3D [nz, ny, nx] analysis field (plus optional p<0.05 significance mask)
    into a valid CF-1.8 NetCDF4 file using deadlock-free lock ordering and atomic Windows-safe replacement.
    Supports both JSON base64 (`dataB64`/`sigMaskB64`) and zero-overhead raw binary (`raw_binary` + `dataByteLength`/`sigMaskByteLength`)."""
    var_name = _normalize_var_path(body["variable"])
    out_path = str(body.get("outPath", "")).strip()
    resolved_out = _validate_safe_export_nc_path(out_path)
    parent = os.path.dirname(resolved_out)

    shape_raw = body.get("shape")
    if not isinstance(shape_raw, list) or len(shape_raw) not in (2, 3):
        raise ValueError("shape must be [ny, nx] or [nz, ny, nx]")
    if not all(isinstance(s, int) and not isinstance(s, bool) and s > 0 for s in shape_raw):
        raise ValueError("shape dimensions must be positive integers")
    shape = [int(s) for s in shape_raw]

    total_elems = 1
    for s in shape:
        total_elems *= s
    expected_data_bytes = total_elems * 4
    if expected_data_bytes > _DERIVED_EXPORT_MAX_RAW_BYTES:
        raise ValueError(
            f"Derived field size ({expected_data_bytes // (1024 * 1024)} MB) exceeds 256 MB safety limit"
        )

    operation = str(body.get("operation") or "derived").strip()
    title_in = str(body.get("title") or "").strip()
    unit_in = body.get("unit")
    depth_start_idx = _coerce_opt_int(body, "depthStartIdx")
    depth_end_idx = _coerce_opt_int(body, "depthEndIdx")
    if depth_start_idx is None:
        depth_start_idx = _coerce_opt_int(body, "depthStart")
    if depth_end_idx is None:
        depth_end_idx = _coerce_opt_int(body, "depthEnd")

    lat_vals_in = _coerce_opt_float_list(body, "latVals")
    lon_vals_in = _coerce_opt_float_list(body, "lonVals")
    z_vals_in = _coerce_opt_float_list(body, "zVals")
    eff_sampled_in = _coerce_opt_int(body, "effectiveSampledCount")
    mk_var_method_in = body.get("mkVarianceMethod")
    overlap_warn_in = body.get("overlapWarning")

    ny, nx = shape[-2], shape[-1]
    is_3d = len(shape) == 3
    nz = shape[0] if is_3d else 0

    if lat_vals_in is not None and int(lat_vals_in.size) != ny:
        raise ValueError(f"latVals length ({lat_vals_in.size}) does not match shape ny ({ny})")
    if lon_vals_in is not None and int(lon_vals_in.size) != nx:
        raise ValueError(f"lonVals length ({lon_vals_in.size}) does not match shape nx ({nx})")
    if z_vals_in is not None:
        if not is_3d:
            raise ValueError("zVals is only valid for 3D shapes [nz, ny, nx]")
        if int(z_vals_in.size) != nz:
            raise ValueError(f"zVals length ({z_vals_in.size}) does not match shape nz ({nz})")

    leading_axis_raw = body.get("leadingAxis")
    if leading_axis_raw is not None:
        if not isinstance(leading_axis_raw, str) or leading_axis_raw.strip().lower() not in ("depth", "month", "time"):
            raise ValueError("leadingAxis must be 'depth', 'month', or 'time'")
        leading_axis: str | None = leading_axis_raw.strip().lower()
    elif is_3d:
        op_low = operation.lower()
        if op_low in ("climatology",) and nz == 12 and depth_start_idx is None:
            leading_axis = "month"
        elif op_low in ("anomaly", "detrended") and depth_start_idx is None:
            leading_axis = "time"
        else:
            leading_axis = "depth"
    else:
        leading_axis = None

    with _DERIVED_EXPORT_SEM:
        sig_arr: np.ndarray | None = None
        if raw_binary is not None:
            mv_bin = memoryview(raw_binary).cast("B")
            data_byte_len_raw = body.get("dataByteLength")
            if data_byte_len_raw is None:
                data_byte_len_raw = body.get("dataBytes")
            if data_byte_len_raw is None:
                data_byte_len = expected_data_bytes
            else:
                if isinstance(data_byte_len_raw, bool) or not isinstance(data_byte_len_raw, int) or data_byte_len_raw <= 0:
                    raise ValueError("dataByteLength must be a positive integer")
                data_byte_len = int(data_byte_len_raw)
            if data_byte_len != expected_data_bytes:
                raise ValueError(
                    f"dataByteLength ({data_byte_len}) does not match shape {shape} ({expected_data_bytes} bytes)"
                )
            sig_mask_len_raw = body.get("sigMaskByteLength")
            sig_alias_len_raw = body.get("sigBytes")
            if sig_mask_len_raw is not None and sig_alias_len_raw is not None:
                if (
                    isinstance(sig_mask_len_raw, bool)
                    or isinstance(sig_alias_len_raw, bool)
                    or not isinstance(sig_mask_len_raw, int)
                    or not isinstance(sig_alias_len_raw, int)
                    or int(sig_mask_len_raw) != int(sig_alias_len_raw)
                ):
                    raise ValueError("Conflicting sigMaskByteLength and sigBytes values")
                sig_byte_len_raw = sig_mask_len_raw
            else:
                sig_byte_len_raw = sig_mask_len_raw if sig_mask_len_raw is not None else sig_alias_len_raw
            if sig_byte_len_raw is None:
                sig_byte_len = 0
            else:
                if isinstance(sig_byte_len_raw, bool) or not isinstance(sig_byte_len_raw, int) or sig_byte_len_raw < 0:
                    raise ValueError("sigMaskByteLength must be a non-negative integer")
                sig_byte_len = int(sig_byte_len_raw)
            if sig_byte_len not in (0, total_elems):
                raise ValueError(
                    f"sigMaskByteLength ({sig_byte_len}) must be 0 or prod(shape) ({total_elems})"
                )
            if len(mv_bin) != data_byte_len + sig_byte_len:
                raise ValueError(
                    f"Binary export body length ({len(mv_bin)}) does not match dataByteLength + sigMaskByteLength ({data_byte_len + sig_byte_len})"
                )
            data_arr = np.frombuffer(mv_bin[:data_byte_len], dtype="<f4").reshape(tuple(shape)).copy()
            if sig_byte_len > 0:
                sig_arr = (
                    np.frombuffer(mv_bin[data_byte_len : data_byte_len + sig_byte_len], dtype=np.uint8)
                    .reshape(tuple(shape))
                    != 0
                ).astype(np.int8)
            mv_bin.release()
        else:
            data_b64 = body.pop("dataB64", None)
            if not isinstance(data_b64, str) or not data_b64:
                raise ValueError("Missing dataB64 payload")
            max_b64_data_chars = ((_DERIVED_EXPORT_MAX_RAW_BYTES + 2) // 3) * 4 + 64
            if len(data_b64) > max_b64_data_chars:
                raise ValueError("dataB64 payload exceeds 256 MB safety limit")
            try:
                raw_data = base64.b64decode(data_b64, validate=True)
            except Exception as exc:
                raise ValueError("Invalid base64 encoding in dataB64") from exc
            del data_b64
            if len(raw_data) != expected_data_bytes:
                raise ValueError(
                    f"dataB64 decoded length ({len(raw_data)} bytes) does not match shape {shape} ({expected_data_bytes} bytes)"
                )
            data_arr = np.frombuffer(raw_data, dtype="<f4").reshape(tuple(shape)).copy()
            del raw_data

            sig_b64 = body.pop("sigMaskB64", None)
            if sig_b64 is not None and sig_b64 != "":
                if not isinstance(sig_b64, str):
                    raise ValueError("sigMaskB64 must be a base64 string")
                max_b64_sig_chars = ((total_elems + 2) // 3) * 4 + 64
                if len(sig_b64) > max_b64_sig_chars:
                    raise ValueError("sigMaskB64 payload exceeds allowed size")
                try:
                    raw_sig = base64.b64decode(sig_b64, validate=True)
                except Exception as exc:
                    raise ValueError("Invalid base64 encoding in sigMaskB64") from exc
                del sig_b64
                if len(raw_sig) != total_elems:
                    raise ValueError(
                        f"sigMaskB64 decoded length ({len(raw_sig)} bytes) does not match prod(shape) ({total_elems})"
                    )
                sig_arr = (np.frombuffer(raw_sig, dtype=np.uint8).reshape(tuple(shape)) != 0).astype(np.int8)
                del raw_sig
            else:
                del sig_b64

        has_sig_mask = sig_arr is not None

        # Phase 1: Copy coordinates and metadata under entry["lock"] ONLY (no NC_GLOBAL_LOCK)
        with entry["lock"]:
            _ensure_entry_open(entry)
            info = entry["metaByName"].get(var_name)
            if info is None:
                raise KeyError(f"Unknown variable: {var_name}")
            _lat_ax, _lon_ax, time_ax, depth_ax, lats, lons, dims = _find_spatial_axes(entry, var_name)
            if lat_vals_in is not None:
                lats_out = lat_vals_in.copy()
            else:
                if int(lats.size) != ny:
                    raise ValueError(
                        f"Derived field spatial shape ({ny}, {nx}) does not match active dataset grid ({lats.size}, {lons.size})"
                    )
                lats_out = np.asarray(lats, dtype=np.float64).copy()
            if lon_vals_in is not None:
                lons_out = lon_vals_in.copy()
            else:
                if int(lons.size) != nx:
                    raise ValueError(
                        f"Derived field spatial shape ({ny}, {nx}) does not match active dataset grid ({lats.size}, {lons.size})"
                    )
                lons_out = np.asarray(lons, dtype=np.float64).copy()

            lead_out: np.ndarray | None = None
            lead_units = ""
            lead_positive = ""
            lead_calendar = ""
            if is_3d:
                if leading_axis == "month":
                    lead_out = (
                        z_vals_in.astype(np.int32).copy()
                        if z_vals_in is not None
                        else np.arange(1, nz + 1, dtype=np.int32)
                    )
                    lead_units = "1"
                elif leading_axis == "time":
                    if time_ax is not None:
                        t_cid = _dim_coord_id(info, time_ax)
                        t_meta = entry["metaByName"].get(t_cid) or entry["metaByName"].get(dims[time_ax], {})
                        t_attrs = t_meta.get("attributes") or {}
                        dmeta_t = dict(info["dims"][time_ax]) if time_ax < len(info.get("dims", [])) else {}
                        lead_units = str(t_meta.get("units") or t_attrs.get("units") or dmeta_t.get("units") or "")
                        lead_calendar = str(t_meta.get("calendar") or t_attrs.get("calendar") or dmeta_t.get("calendar") or "")
                    if z_vals_in is not None:
                        lead_out = z_vals_in.copy()
                    elif time_ax is not None and int(info["shape"][time_ax]) == nz:
                        t_cid = _dim_coord_id(info, time_ax)
                        if entry.get("multi") is not None:
                            try:
                                t_arr, _, _ = read_var_array_binary(entry, t_cid, None, None)
                                t_full = np.asarray(t_arr, dtype=np.float64).ravel()
                            except Exception:
                                recs = _get_session_time_records(entry, time_dim=t_cid)
                                if len(recs) == nz:
                                    t_full = np.asarray([float(r.get("cfNum", idx)) for idx, r in enumerate(recs)], dtype=np.float64)
                                else:
                                    t_full = np.arange(nz, dtype=np.float64)
                        else:
                            t_full = _get_cached_coord_1d(entry, t_cid, nz)
                        lead_out = np.asarray(t_full, dtype=np.float64).copy() if int(t_full.size) == nz else np.arange(nz, dtype=np.float64)
                    else:
                        lead_out = np.arange(nz, dtype=np.float64)
                else:
                    if depth_ax is not None:
                        dep_cid = _dim_coord_id(info, depth_ax)
                        dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[depth_ax], {})
                        dep_attrs = dep_meta.get("attributes") or {}
                        lead_units = str(dep_meta.get("units") or dep_attrs.get("units") or "")
                        lead_positive = str(dep_attrs.get("positive") or "")
                    if z_vals_in is not None:
                        lead_out = z_vals_in.copy()
                    elif depth_ax is not None:
                        dep_cid = _dim_coord_id(info, depth_ax)
                        dep_full = _get_cached_coord_1d(entry, dep_cid, int(info["shape"][depth_ax]))
                        d0 = depth_start_idx if depth_start_idx is not None else 0
                        if depth_end_idx is not None and depth_end_idx < d0:
                            d0 = depth_end_idx
                        if d0 < 0 or d0 + nz > int(dep_full.size):
                            raise ValueError(
                                f"3D depth slice [{d0}..{d0 + nz - 1}] out of range for depth axis length {dep_full.size}"
                            )
                        lead_out = np.asarray(dep_full[d0 : d0 + nz], dtype=np.float64).copy()
                    else:
                        lead_out = np.arange(nz, dtype=np.float64)
            var_attrs = dict(info.get("attributes") or {})
            src_file_name = str(entry.get("fileName") or var_name)

        # Phase 2: Atomic temp file path (same directory for normal ASCII, ASCII temp for non-ASCII Windows / zero-inode)
        dst_zero_inode, dst_st_dev = _detect_path_inode_info(parent)
        same_zero_dev = bool(
            dst_zero_inode
            and entry.get("zeroInode")
            and dst_st_dev is not None
            and dst_st_dev == entry.get("stDev")
        )
        if same_zero_dev:
            tbase = os.environ.get("TEMP") or os.environ.get("TMP") or parent
            sub_t = os.path.join(tbase, "pelagic_tmp_links")
            os.makedirs(sub_t, exist_ok=True)
            write_path = os.path.join(sub_t, f"pid{os.getpid()}_{secrets.token_hex(8)}_derived.nc")
        elif os.name == "nt" and not resolved_out.isascii():
            write_path = _choose_ascii_export_temp_path(resolved_out)
        else:
            write_path = os.path.join(parent, f".pelagic_tmp_{os.getpid()}_{secrets.token_hex(8)}.nc")

        safe_var = re.sub(r"[^a-zA-Z0-9_]", "_", os.path.basename(var_name)) or "data"
        if safe_var[0].isdigit():
            safe_var = f"v_{safe_var}"
        if safe_var.lower() in {"lat", "lon", "depth", "time", "month", "significant_p05", "p_value", "sig_mask"}:
            safe_var = f"{safe_var}_derived"
        out_title = title_in or f"Pelagic {operation} of {var_name}"
        out_unit = str(unit_in) if unit_in is not None else str(var_attrs.get("units") or "")
        ts_utc = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        # Phase 3: Write CF-1.8 NetCDF4 under NC_GLOBAL_LOCK ONLY, then atomically replace target
        dst: nc.Dataset | None = None
        try:
            with NC_GLOBAL_LOCK:
                dst = nc.Dataset(write_path, "w", format="NETCDF4")
                dst.Conventions = "CF-1.8"
                dst.title = out_title
                dst.source = f"Pelagic derived analysis from {src_file_name} ({var_name})"
                dst.history = f"{ts_utc} Pelagic export_derived_nc: operation={operation}, variable={var_name}"
                if eff_sampled_in is not None:
                    dst.effective_sampled_count = int(eff_sampled_in)
                if mk_var_method_in is not None and str(mk_var_method_in).strip():
                    dst.mk_variance_method = str(mk_var_method_in).strip()
                elif "theil_sen" in operation.lower() or "mann_kendall" in operation.lower():
                    dst.mk_variance_method = "independent_months"
                if overlap_warn_in is not None:
                    dst.overlap_warning = "true" if bool(overlap_warn_in) else "false"

                dims_out: tuple[str, ...]
                if is_3d and lead_out is not None:
                    if leading_axis == "month":
                        dst.createDimension("month", nz)
                        vmo = dst.createVariable("month", "i4", ("month",))
                        vmo[:] = lead_out
                        vmo.units = "1"
                        vmo.axis = "T"
                        vmo.standard_name = "time"
                        vmo.long_name = "climatological month"
                        dims_out = ("month", "lat", "lon")
                    elif leading_axis == "time":
                        dst.createDimension("time", nz)
                        vtime = dst.createVariable("time", "f8", ("time",))
                        vtime[:] = lead_out
                        if lead_units:
                            vtime.units = lead_units
                        if lead_calendar:
                            vtime.calendar = lead_calendar
                        vtime.axis = "T"
                        dims_out = ("time", "lat", "lon")
                    else:
                        dst.createDimension("depth", nz)
                        vdep = dst.createVariable("depth", "f8", ("depth",))
                        vdep[:] = lead_out
                        if lead_units:
                            vdep.units = lead_units
                        vdep.axis = "Z"
                        if lead_positive:
                            vdep.positive = lead_positive
                        dims_out = ("depth", "lat", "lon")
                else:
                    dims_out = ("lat", "lon")

                dst.createDimension("lat", ny)
                vlat = dst.createVariable("lat", "f8", ("lat",))
                vlat[:] = lats_out
                vlat.units = "degrees_north"
                vlat.standard_name = "latitude"
                vlat.axis = "Y"

                dst.createDimension("lon", nx)
                vlon = dst.createVariable("lon", "f8", ("lon",))
                vlon[:] = lons_out
                vlon.units = "degrees_east"
                vlon.standard_name = "longitude"
                vlon.axis = "X"

                vout = dst.createVariable(safe_var, "f4", dims_out, zlib=True, complevel=2, fill_value=np.float32(np.nan))
                vout[:] = data_arr
                del data_arr
                vout.units = out_unit
                vout.long_name = out_title
                vout.pelagic_operation = operation

                if sig_arr is not None:
                    vsig = dst.createVariable("significant_p05", "i1", dims_out, zlib=True, complevel=2)
                    vsig[:] = sig_arr
                    del sig_arr
                    vsig.long_name = "Statistical significance mask (two-tailed p < 0.05)"
                    vsig.flag_values = np.array([0, 1], dtype=np.int8)
                    vsig.flag_meanings = "not_significant significant_p_lt_0_05"

                dst.close()
                dst = None

            if write_path != resolved_out:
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
                if write_path != resolved_out and os.path.exists(write_path):
                    os.unlink(write_path)
            except OSError:
                pass
            raise

    return {
        "outPath": resolved_out,
        "bytesWritten": int(os.path.getsize(resolved_out)),
        "shape": [int(s) for s in shape],
        "variable": safe_var,
        "hasSigMask": has_sig_mask,
    }


def _lat_edge_widths_deg(lats: np.ndarray) -> np.ndarray:
    """Compute positive cell-edge latitude widths |dlat| in degrees (clamped to [-90, 90])."""
    lats_f = np.asarray(lats, dtype=np.float64)
    ny = int(lats_f.size)
    if ny == 0:
        return np.empty(0, dtype=np.float64)
    if ny == 1:
        return np.array([1.0], dtype=np.float64)
    mids = 0.5 * (lats_f[:-1] + lats_f[1:])
    e0 = lats_f[0] - 0.5 * (lats_f[1] - lats_f[0])
    e1 = lats_f[-1] + 0.5 * (lats_f[-1] - lats_f[-2])
    edges = np.clip(np.concatenate([[e0], mids, [e1]]), -90.0, 90.0)
    dlat = np.abs(edges[1:] - edges[:-1])
    pos = dlat[dlat > 1e-9]
    med = float(np.median(pos)) if pos.size else 1.0
    return np.where(dlat > 1e-9, dlat, med)


def _lon_edge_widths_deg(lons: np.ndarray) -> np.ndarray:
    """Compute positive cell-edge longitude widths dlon in degrees, halving closed periodic seam endpoints."""
    lons_f = np.asarray(lons, dtype=np.float64)
    nx = int(lons_f.size)
    if nx == 0:
        return np.empty(0, dtype=np.float64)
    if nx == 1:
        return np.array([1.0], dtype=np.float64)
    diffs = np.abs(np.diff(lons_f))
    diffs = np.where(diffs > 180.0, 360.0 - diffs, diffs)
    pos_d = diffs[diffs > 1e-9]
    med_d = float(np.median(pos_d)) if pos_d.size else 1.0
    diffs = np.where(diffs <= 1e-9, med_d, diffs)
    dlon_deg = np.empty(nx, dtype=np.float64)
    dlon_deg[0] = diffs[0]
    dlon_deg[-1] = diffs[-1]
    if nx > 2:
        dlon_deg[1:-1] = 0.5 * (diffs[:-1] + diffs[1:])
    if nx >= 3 and abs(abs(lons_f[-1] - lons_f[0]) - 360.0) < 0.5 * med_d:
        dlon_deg[0] *= 0.5
        dlon_deg[-1] *= 0.5
    return dlon_deg


def _build_region_mask_and_weights(
    mode: str,
    basin_id: int | None,
    bbox: list[float] | tuple[float, float, float, float] | None,
    lats: np.ndarray,
    lons: np.ndarray,
) -> tuple[str, str, np.ndarray, np.ndarray, int]:
    """Build boolean spatial mask and cos(lat)*|dlat|*dlon area weights for 'global' | 'basin' | 'bbox' modes."""
    mode_norm = str(mode or "global").strip().lower()
    if mode_norm not in ("global", "basin", "bbox"):
        raise ValueError(f"Unsupported mode: {mode}. Expected 'global', 'basin', or 'bbox'.")
    ny, nx = int(lats.size), int(lons.size)
    if mode_norm == "global":
        region_mask = np.ones((ny, nx), dtype=bool)
        region_label = "Global Ocean"
    elif mode_norm == "basin":
        bid = int(basin_id) if basin_id is not None else 0
        if bid not in _BASIN_NAMES_EN:
            raise ValueError(f"Unsupported basinId: {bid}. Valid IDs are 0..7.")
        region_mask = _build_grid_basin_mask(bid, lats, lons)
        region_label = _BASIN_NAMES_EN.get(bid, f"Basin #{bid}")
    else:
        lat_a, lat_b, lon_a, lon_b = _parse_bbox_4(bbox)
        if lat_a > lat_b:
            lat_a, lat_b = lat_b, lat_a
        lat_mask = (lats >= lat_a) & (lats <= lat_b)
        lon_mask = _normalize_lon_mask(lons, lon_a, lon_b)
        region_mask = lat_mask[:, None] & lon_mask[None, :]
        region_label = f"Box [{lat_a:g}°, {lat_b:g}°] × [{lon_a:g}°, {lon_b:g}°]"

    cell_count = int(region_mask.sum())
    if cell_count == 0:
        raise ValueError("Selected region contains no grid points")
    w_lat = np.maximum(0.0, np.cos(np.deg2rad(lats))) * _lat_edge_widths_deg(lats)
    w_lon = _lon_edge_widths_deg(lons)
    weights_2d = np.where(region_mask, w_lat[:, None] * w_lon[None, :], 0.0).astype(np.float64)
    return mode_norm, region_label, region_mask, weights_2d, cell_count


def _read_spatial_depth_slab(
    entry: dict[str, Any],
    var_name: str,
    dims: list[str],
    lat_ax: int,
    lon_ax: int,
    dep_ax: int,
    t_ax: int,
    file_idx: int,
    local_t: int | None,
    dep_start: int | None,
    dep_count: int,
    y0: int,
    y1: int,
    x0: int,
    x1: int,
) -> np.ndarray:
    """Read a spatial/depth slab via _read_entry_ds_var (h5py accelerated) normalized to shape (dep_count, y1-y0, x1-x0)."""
    starts = [0] * len(dims)
    counts = [1] * len(dims)
    if t_ax >= 0 and local_t is not None:
        starts[t_ax] = int(local_t)
        counts[t_ax] = 1
    if dep_ax >= 0 and dep_start is not None:
        starts[dep_ax] = int(dep_start)
        counts[dep_ax] = int(dep_count)
    starts[lat_ax] = int(y0)
    counts[lat_ax] = int(y1 - y0)
    starts[lon_ax] = int(x0)
    counts[lon_ax] = int(x1 - x0)

    arr, _ = _read_entry_ds_var(entry, file_idx, var_name, starts, counts, False)
    arr = np.asarray(arr)
    kept: list[int] = []
    if dep_ax >= 0:
        kept.append(dep_ax)
    kept.append(lat_ax)
    kept.append(lon_ax)
    idx_tuple = tuple(slice(None) if ax in kept else 0 for ax in range(arr.ndim))
    sub = arr[idx_tuple]
    sorted_kept = sorted(kept)
    perm = [sorted_kept.index(ax) for ax in kept]
    if perm != list(range(len(perm))):
        sub = np.transpose(sub, perm)
    if dep_ax < 0:
        sub = sub[np.newaxis, :, :]
    expected = (dep_count if dep_ax >= 0 else 1, y1 - y0, x1 - x0)
    if sub.shape != expected:
        sub = sub.reshape(expected)
    return sub


def _iter_multi_slabs_h5_batched(
    entry: dict[str, Any],
    var_name: str,
    dims: list[str],
    lat_ax: int,
    lon_ax: int,
    dep_ax: int,
    t_ax: int,
    records: list[dict[str, Any]],
    dep_start: int | None,
    dep_count: int,
    y0: int,
    y1: int,
    x0: int,
    x1: int,
    cancel_check: Any = None,
    batch_size: int = 16,
):
    """Batched parallel multi-file h5py slab iterator (16 records per NC_GLOBAL_LOCK sweep +
    parallel _H5_EXECUTOR chunk decoding) yielding (idx, rec, slab[dep_count, y1-y0, x1-x0]) in order.
    Seamlessly falls back to _read_spatial_depth_slab for ineligible sessions/files."""
    n_recs = len(records)
    if n_recs == 0:
        return

    lon_wrap = entry.get("lonWrap")
    lw_perm: np.ndarray | None = None
    partial_lw = False
    if lon_wrap is not None and 0 <= lon_ax < len(dims) and dims[lon_ax] == lon_wrap[0]:
        if x0 == 0 and x1 == len(lon_wrap[1]):
            lw_perm = lon_wrap[1]
        else:
            partial_lw = True

    curv = entry.get("curvilinear")
    ov_spec = (entry.get("overview") or {}).get(var_name)
    can_batch = bool(
        H5PY_AVAILABLE
        and n_recs >= 2
        and t_ax >= 0
        and entry.get("multi") is not None
        and not (entry.get("multi") or {}).get("virtualTime")
        and not entry.get("zeroInode")
        and entry.get("memBuf") is None
        and not (curv and var_name in curv.get("varMap", {}))
        and ov_spec is None
        and not partial_lw
    )

    if not can_batch:
        for idx, r in enumerate(records):
            if cancel_check is not None and cancel_check():
                raise _TemporalCancelledError("Cancelled by user")
            if entry.get("closed"):
                raise KeyError("Session closed")
            yield idx, r, _read_spatial_depth_slab(
                entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
                int(r["fileIdx"]), r.get("localT"), dep_start, dep_count, y0, y1, x0, x1,
            )
        return

    ndim = len(dims)
    expected = (dep_count if dep_ax >= 0 else 1, y1 - y0, x1 - x0)
    kept: list[int] = []
    if dep_ax >= 0:
        kept.append(dep_ax)
    kept.append(lat_ax)
    kept.append(lon_ax)
    idx_tuple = tuple(slice(None) if ax in kept else 0 for ax in range(ndim))
    sorted_kept = sorted(kept)
    perm = [sorted_kept.index(ax) for ax in kept]
    need_transpose = perm != list(range(len(perm)))
    s_snap = _get_sentinel_snapshot(entry, var_name)

    def _decode_slab_job(
        job: tuple[int, list[tuple[tuple[int, ...], int, bytes | None]], list[tuple[int, tuple[int, ...]]], np.dtype, tuple[int, ...], list[int], list[int], dict[str, Any], Any]
    ) -> tuple[int, np.ndarray, set[Any]]:
        pos, chunk_jobs, filters, raw_dtype, chunks, req_s, req_e, attrs_snap, fill_v = job
        spec = _prepare_mask_scale_spec(attrs_snap, raw_dtype, np.float32, s_snap)
        out_shape = tuple(req_e[ax] - req_s[ax] for ax in range(ndim))
        slab = np.empty(out_shape, dtype=np.float32)
        unalloc_val: float | None = None
        for org, fm, raw_bytes in chunk_jobs:
            src_sl: list[slice] = []
            dst_sl: list[slice] = []
            for ax in range(ndim):
                s_a, e_a = req_s[ax], req_e[ax]
                org_a, ch_a = org[ax], chunks[ax]
                g0 = max(s_a, org_a)
                g1 = min(e_a, org_a + ch_a)
                src_sl.append(slice(g0 - org_a, g1 - org_a))
                dst_sl.append(slice(g0 - s_a, g1 - s_a))
            if raw_bytes is None:
                if unalloc_val is None:
                    unalloc_val = float(_apply_mask_scale_spec(spec, np.asarray([fill_v], dtype=raw_dtype), np.float32)[0])
                slab[tuple(dst_sl)] = unalloc_val
            else:
                chunk_arr = _decode_h5_chunk_bytes(raw_bytes, fm, filters, raw_dtype, chunks)
                _apply_mask_scale_spec(spec, chunk_arr[tuple(src_sl)], np.float32, out_slice=slab[tuple(dst_sl)])
        local_disc: set[Any] = set()
        if not spec["canSkipSentinels"]:
            slab = _apply_undocumented_sentinels(slab, attrs_snap, s_snap, discovered_out=local_disc)
        sub = slab[idx_tuple]
        if need_transpose:
            sub = np.transpose(sub, perm)
        if dep_ax < 0:
            sub = sub[np.newaxis, :, :]
        if sub.shape != expected:
            sub = sub.reshape(expected)
        if lw_perm is not None:
            sub = np.take(sub, lw_perm, axis=-1)
        return pos, sub, local_disc

    for b0 in range(0, n_recs, batch_size):
        if cancel_check is not None and cancel_check():
            raise _TemporalCancelledError("Cancelled by user")
        if entry.get("closed"):
            raise KeyError("Session closed")
        batch_recs = records[b0 : b0 + batch_size]
        jobs = []
        fallback_rel: set[int] = set()
        raw_chunk_memo: dict[tuple[int, tuple[int, ...]], tuple[int, bytes | None]] = {}

        with NC_GLOBAL_LOCK:
            _ensure_entry_open(entry)
            for rel_i, r in enumerate(batch_recs):
                lt_raw = r.get("localT")
                if lt_raw is None:
                    fallback_rel.add(rel_i)
                    continue
                f_idx = int(r["fileIdx"])
                h5f = _open_h5_for_entry_locked(entry, f_idx)
                if h5f is None:
                    fallback_rel.add(rel_i)
                    continue
                try:
                    dset = h5f[var_name]
                    if not isinstance(dset, h5py.Dataset) or dset.ndim != ndim or dset.chunks is None:
                        fallback_rel.add(rel_i)
                        continue
                    raw_dtype = np.dtype(dset.dtype)
                    if not _is_h5_fast_dtype(raw_dtype):
                        fallback_rel.add(rel_i)
                        continue
                    filters = _get_h5_dataset_filters(dset)
                    if filters is None:
                        fallback_rel.add(rel_i)
                        continue
                    chunks = tuple(int(c) for c in dset.chunks)
                    req_s = [0] * ndim
                    req_e = [1] * ndim
                    req_s[t_ax] = int(lt_raw)
                    req_e[t_ax] = int(lt_raw) + 1
                    if dep_ax >= 0 and dep_start is not None:
                        req_s[dep_ax] = int(dep_start)
                        req_e[dep_ax] = int(dep_start) + int(dep_count)
                    req_s[lat_ax] = int(y0)
                    req_e[lat_ax] = int(y1)
                    req_s[lon_ax] = int(x0)
                    req_e[lon_ax] = int(x1)
                    attrs_snap = _snapshot_h5_scale_attrs(dset, var_name)
                    ax_ranges = [
                        range((req_s[ax] // chunks[ax]) * chunks[ax], ((req_e[ax] - 1) // chunks[ax] + 1) * chunks[ax], chunks[ax])
                        for ax in range(ndim)
                    ]
                    chunk_jobs: list[tuple[tuple[int, ...], int, bytes | None]] = []
                    for org in itertools.product(*ax_ranges):
                        mkey = (f_idx, org)
                        cached_c = raw_chunk_memo.get(mkey)
                        if cached_c is None:
                            try:
                                fm, raw_bytes = dset.id.read_direct_chunk(org)
                                cached_c = (int(fm), raw_bytes)
                            except (OSError, RuntimeError):
                                cached_c = (0, None)
                            raw_chunk_memo[mkey] = cached_c
                        chunk_jobs.append((org, cached_c[0], cached_c[1]))
                    jobs.append((rel_i, chunk_jobs, filters, raw_dtype, chunks, req_s, req_e, attrs_snap, dset.fillvalue))
                except Exception:
                    fallback_rel.add(rel_i)

        decoded: dict[int, np.ndarray] = {}
        if jobs:
            disc_batch: set[Any] = set()
            if len(jobs) == 1:
                rel_r, arr_r, ldisc = _decode_slab_job(jobs[0])
                decoded[rel_r] = arr_r
                disc_batch.update(ldisc)
            else:
                for rel_r, arr_r, ldisc in _get_h5_executor().map(_decode_slab_job, jobs):
                    decoded[rel_r] = arr_r
                    disc_batch.update(ldisc)
            if disc_batch:
                _merge_sentinels(entry, var_name, disc_batch)
                s_snap = s_snap | disc_batch

        for rel_i, r in enumerate(batch_recs):
            if cancel_check is not None and cancel_check():
                raise _TemporalCancelledError("Cancelled by user")
            if entry.get("closed"):
                raise KeyError("Session closed")
            if rel_i in decoded:
                slab_out = decoded.pop(rel_i)
            else:
                slab_out = _read_spatial_depth_slab(
                    entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
                    int(r["fileIdx"]), r.get("localT"), dep_start, dep_count, y0, y1, x0, x1,
                )
            yield b0 + rel_i, r, slab_out


_DEP_UNIT_MM_RE = re.compile(r"millimet|(?:^|[^a-z])mm(?:$|[^a-z])", re.IGNORECASE)
_DEP_UNIT_CM_RE = re.compile(r"centimet|(?:^|[^a-z])cm(?:$|[^a-z])", re.IGNORECASE)
_DEP_UNIT_DM_RE = re.compile(r"decimet|(?:^|[^a-z])dm(?:$|[^a-z])", re.IGNORECASE)
_DEP_UNIT_KM_RE = re.compile(r"kilomet|(?:^|[^a-z])km(?:$|[^a-z])", re.IGNORECASE)
_DEP_UNIT_DBAR_RE = re.compile(r"decibar|(?:^|[^a-z])dbar(?:$|[^a-z])", re.IGNORECASE)
_DEP_UNIT_HPA_RE = re.compile(r"hectopascal|millibar|(?:^|[^a-z])(?:hpa|mbar)(?:$|[^a-z])", re.IGNORECASE)
_DEP_UNIT_KPA_RE = re.compile(r"kilopascal|(?:^|[^a-z])kpa(?:$|[^a-z])", re.IGNORECASE)
_DEP_UNIT_PA_RE = re.compile(r"(?:^|[^a-z])pascals?(?:$|[^a-z])|(?:^|[^a-z])pa(?:$|[^a-z])", re.IGNORECASE)
_DEP_UNIT_BAR_RE = re.compile(r"(?:^|[^a-z])bars?(?:$|[^a-z])", re.IGNORECASE)


def _depths_to_meters_and_order(
    raw_depths: np.ndarray,
    depth_unit: str,
    positive_attr: str = "",
) -> tuple[np.ndarray, np.ndarray, float]:
    """Convert raw depth coordinate array into strictly ascending positive-down meters plus index permutation."""
    u = str(depth_unit or "").strip().lower()
    if _DEP_UNIT_MM_RE.search(u):
        scale = 0.001
    elif _DEP_UNIT_CM_RE.search(u):
        scale = 0.01
    elif _DEP_UNIT_DM_RE.search(u):
        scale = 0.1
    elif _DEP_UNIT_KM_RE.search(u):
        scale = 1000.0
    elif _DEP_UNIT_DBAR_RE.search(u):
        scale = 1.0
    elif _DEP_UNIT_HPA_RE.search(u):
        scale = 0.01
    elif _DEP_UNIT_KPA_RE.search(u):
        scale = 0.1
    elif _DEP_UNIT_PA_RE.search(u):
        scale = 1e-4
    elif _DEP_UNIT_BAR_RE.search(u):
        scale = 10.0
    else:
        # m, meter(s), metre(s), or unitless -> 1.0
        scale = 1.0

    z = np.asarray(raw_depths, dtype=np.float64) * scale
    fin_idx = np.flatnonzero(np.isfinite(z))
    if fin_idx.size == 0:
        raise ValueError("Depth coordinate contains no finite values")
    zf = z[fin_idx]
    pos_low = str(positive_attr or "").strip().lower()
    has_neg = bool(float(np.min(zf)) < 0.0)
    if pos_low == "up":
        # Flip negative or mixed-sign ocean elevation axes (e.g. [-1000..0] or [-1000..+2]);
        # leave strictly non-negative positive="up" height axes positive.
        if has_neg:
            zf = -zf
    elif pos_low != "down":
        if has_neg and float(np.sum(zf <= 0.0)) >= 0.5 * zf.size:
            zf = -zf
    else:
        if has_neg and float(np.max(zf)) <= 1e-9:
            zf = -zf
    order_local = np.argsort(zf, kind="stable")
    return zf[order_local], fin_idx[order_local], scale


def _spherical_cell_area_km2(lats: np.ndarray, lons: np.ndarray) -> np.ndarray:
    """Exact spherical cell area A_ij = R_earth^2 * dlon_rad * |sin(lat_top) - sin(lat_bot)| in km^2."""
    lats_f = np.asarray(lats, dtype=np.float64)
    lons_f = np.asarray(lons, dtype=np.float64)
    ny = int(lats_f.size)

    if ny == 1:
        lat_e0 = np.array([max(-90.0, lats_f[0] - 0.5)], dtype=np.float64)
        lat_e1 = np.array([min(90.0, lats_f[0] + 0.5)], dtype=np.float64)
    else:
        mids = 0.5 * (lats_f[:-1] + lats_f[1:])
        e0 = lats_f[0] - 0.5 * (lats_f[1] - lats_f[0])
        e1 = lats_f[-1] + 0.5 * (lats_f[-1] - lats_f[-2])
        edges = np.clip(np.concatenate([[e0], mids, [e1]]), -90.0, 90.0)
        lat_e0 = edges[:-1]
        lat_e1 = edges[1:]
    dsin = np.abs(np.sin(np.deg2rad(lat_e1)) - np.sin(np.deg2rad(lat_e0)))

    dlon_deg = _lon_edge_widths_deg(lons_f)
    dlon_rad = np.deg2rad(dlon_deg)
    return (_EARTH_RADIUS_KM * _EARTH_RADIUS_KM) * (dsin[:, None] * dlon_rad[None, :])


def compute_region_profile(
    entry: dict[str, Any],
    var_name: str,
    mode: str = "global",
    basin_id: int | None = None,
    bbox: list[float] | tuple[float, float, float, float] | None = None,
    time_idx: int | None = None,
    year_start: int | None = None,
    year_end: int | None = None,
    stride: int = 1,
    single_point: bool = False,
    point_lat: float | None = None,
    point_lon: float | None = None,
    full_period: bool = False,
    epoch_mean: bool = False,
) -> dict[str, Any]:
    """Compute area-weighted mean and spatial +/-1 sigma std vertical profile over a region
    (or exact single nearest grid cell when single_point=True) for either a single timestep,
    an explicit epoch [yearStart, yearEnd], or full-period epoch mean across all timesteps
    when `mode=='epoch_mean'`, `full_period=True`, or `epoch_mean=True`."""
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    stride = max(1, int(stride))
    if year_start is not None and year_end is not None and year_start > year_end:
        year_start, year_end = year_end, year_start
    mode_low = str(mode or "global").strip().lower()
    is_epoch_mean_req = bool(full_period or epoch_mean or mode_low == "epoch_mean")
    spatial_mode = mode
    if mode_low == "epoch_mean":
        if bbox is not None:
            spatial_mode = "bbox"
        elif basin_id is not None:
            spatial_mode = "basin"
        else:
            spatial_mode = "global"

    sp_lat_out: float | None = None
    sp_lon_out: float | None = None
    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = list(info["dimensions"])
        shape: list[int] = list(info["shape"])
        lat_ax, lon_ax, t_ax_opt, dep_ax_opt, lat_arr, lon_arr, _ = _find_spatial_axes(entry, var_name)
        if dep_ax_opt is None:
            raise ValueError(f"Variable {var_name} has no depth dimension: {dims}")
        dep_ax = int(dep_ax_opt)
        n_dep = int(shape[dep_ax])

        ny, nx = int(shape[lat_ax]), int(shape[lon_ax])
        lats = np.asarray(lat_arr[:ny], dtype=np.float64).copy()
        lons = np.asarray(lon_arr[:nx], dtype=np.float64).copy()

        if single_point:
            if point_lat is None or point_lon is None:
                raise ValueError("singlePoint mode requires pointLat and pointLon")
            iy = int(np.argmin(np.abs(lats - float(point_lat))))
            ix = int(np.argmin(np.abs(((lons - float(point_lon) + 180.0) % 360.0) - 180.0)))
            mode_norm = "point"
            sp_lat_out = _finite_or_none(float(lats[iy]), 4)
            sp_lon_out = _finite_or_none(float(lons[ix]), 4)
            region_label = f"Point ({float(lats[iy]):g}°, {float(lons[ix]):g}°)"
            cell_count = 1
            y0, y1 = iy, iy + 1
            x0, x1 = ix, ix + 1
            w_sub = np.array([[1.0]], dtype=np.float64)
            w_pos = np.array([[True]], dtype=bool)
        else:
            mode_norm, region_label, _region_mask, weights_2d, cell_count = _build_region_mask_and_weights(
                spatial_mode, basin_id, bbox, lats, lons
            )
            nz_rows = np.flatnonzero(np.any(weights_2d > 0.0, axis=1))
            nz_cols = np.flatnonzero(np.any(weights_2d > 0.0, axis=0))
            y0, y1 = int(nz_rows[0]), int(nz_rows[-1]) + 1
            x0, x1 = int(nz_cols[0]), int(nz_cols[-1]) + 1
            w_sub = np.ascontiguousarray(weights_2d[y0:y1, x0:x1], dtype=np.float64)
            w_pos = w_sub > 0.0

        multi = entry.get("multi")
        tdim = multi.get("timeDim") if (multi and multi.get("timeDim") in dims) else (dims[t_ax_opt] if t_ax_opt is not None else None)
        t_ax = dims.index(tdim) if (tdim and tdim in dims) else -1

        selected: list[dict[str, Any]] | None = None
        if t_ax >= 0:
            records = list(_get_session_time_records(entry, time_dim=tdim))
            if year_start is not None or year_end is not None:
                if not records:
                    raise ValueError("No time records available for epoch profile")
                selected = [
                    r for r in records
                    if (year_start is None or r["year"] == 0 or r["year"] >= year_start)
                    and (year_end is None or r["year"] == 0 or r["year"] <= year_end)
                ][::stride]
                if not selected:
                    raise ValueError("No timesteps match the selected year range")
            elif is_epoch_mean_req:
                # Full-period epoch mean with omitted yearStart/yearEnd averages ALL 0..n_time-1 timesteps
                if records:
                    selected = records[::stride]
                else:
                    n_t = int(shape[t_ax])
                    selected = [{"fileIdx": 0, "localT": ti} for ti in range(0, n_t, stride)]
                if not selected:
                    raise ValueError("No timesteps available for full-period epoch profile")
            else:
                if records:
                    tidx = max(0, min(len(records) - 1, int(time_idx or 0)))
                    selected = [records[tidx]]
                else:
                    tidx = max(0, min(int(shape[t_ax]) - 1, int(time_idx or 0)))
                    selected = [{"fileIdx": 0, "localT": tidx}]
            step_count = len(selected)
        else:
            step_count = 1

        dep_cid = _dim_coord_id(info, dep_ax)
        dep_arr = _get_cached_coord_1d(entry, dep_cid, n_dep)
        dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax], {})
        dep_attrs = dep_meta.get("attributes") or {}
        dep_u = str(dep_meta.get("units") or dep_attrs.get("units") or "")
        dep_pos = str(dep_attrs.get("positive") or "")
        z_m_sorted, valid_order, _scale = _depths_to_meters_and_order(dep_arr[:n_dep], dep_u, dep_pos)
        var_u = str((info.get("attributes") or {}).get("units") or "")

    # Phase 2: Perform multi-file depth-slab I/O OUTSIDE entry["lock"]!
    sub_ny, sub_nx = y1 - y0, x1 - x0
    bytes_per_layer = max(1, sub_ny * sub_nx * 20)
    batch_layers = max(1, min(n_dep, int(TEMPORAL_ACC_MAX_BYTES // bytes_per_layer)))

    values_raw: list[float | None] = [None] * n_dep
    stds_raw: list[float | None] = [None] * n_dep
    valid_counts_raw: list[int] = [0] * n_dep

    for d_off in range(0, n_dep, batch_layers):
        b_cnt = min(batch_layers, n_dep - d_off)
        if selected is None:
            epoch_mean = np.asarray(
                _read_spatial_depth_slab(entry, var_name, dims, lat_ax, lon_ax, dep_ax, -1, 0, None, d_off, b_cnt, y0, y1, x0, x1),
                dtype=np.float64,
            )
        elif len(selected) == 1:
            r0 = selected[0]
            epoch_mean = np.asarray(
                _read_spatial_depth_slab(entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax, int(r0["fileIdx"]), int(r0["localT"]), d_off, b_cnt, y0, y1, x0, x1),
                dtype=np.float64,
            )
        else:
            sum_acc = np.zeros((b_cnt, sub_ny, sub_nx), dtype=np.float64)
            cnt_acc = np.zeros((b_cnt, sub_ny, sub_nx), dtype=np.int32)
            for _ti, _r, sl_raw in _iter_multi_slabs_h5_batched(
                entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
                selected, d_off, b_cnt, y0, y1, x0, x1,
            ):
                sl = np.asarray(sl_raw, dtype=np.float64)
                fin = np.isfinite(sl)
                np.add(sum_acc, np.where(fin, sl, 0.0), out=sum_acc)
                np.add(cnt_acc, fin, out=cnt_acc)
            epoch_mean = np.where(cnt_acc > 0, sum_acc / np.maximum(cnt_acc, 1), np.nan)

        for k_rel in range(b_cnt):
            k_abs = d_off + k_rel
            layer = epoch_mean[k_rel]
            fin = np.isfinite(layer) & w_pos
            vc = int(np.sum(fin))
            valid_counts_raw[k_abs] = vc
            if vc > 0:
                vals = layer[fin]
                if single_point:
                    values_raw[k_abs] = _finite_or_none(float(vals[0]), 5)
                    stds_raw[k_abs] = None
                else:
                    wf = w_sub[fin]
                    ws = float(np.sum(wf))
                    if ws > 0.0:
                        wmean = float(np.dot(vals, wf) / ws)
                        wvar = float(np.dot((vals - wmean) ** 2, wf) / ws)
                        wstd = math.sqrt(max(0.0, wvar))
                        values_raw[k_abs] = _finite_or_none(wmean, 5)
                        stds_raw[k_abs] = _finite_or_none(wstd, 5)

    depths_out = [_finite_or_none(float(z_val), 3) for z_val in z_m_sorted]
    values_out = [values_raw[int(k)] for k in valid_order]
    stds_out = [stds_raw[int(k)] for k in valid_order]
    valid_counts_out = [valid_counts_raw[int(k)] for k in valid_order]

    out_dict: dict[str, Any] = {
        "mode": mode_norm,
        "label": region_label,
        "unit": var_u,
        "depthUnit": "m",
        "depths": depths_out,
        "values": values_out,
        "stds": stds_out,
        "validCounts": valid_counts_out,
        "totalCells": cell_count,
        "stepCount": step_count,
        "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
    }
    if single_point:
        out_dict["lat"] = sp_lat_out
        out_dict["lon"] = sp_lon_out
        out_dict["singlePoint"] = True
    return out_dict


def _compute_vertical_diag_from_layers(
    layer_iter: Any,
    ny: int,
    nx: int,
    metric: str,
    z_lo: float,
    z_hi: float,
    threshold: float | None,
    compare: str,
) -> tuple[np.ndarray, np.ndarray | None]:
    """
    Streaming exact vertical diagnostics over (z_m, layer_2d) yielded in strictly ascending depth order.
    Returns (primary_field_f64[ny, nx], optional_active_inventory_f64[ny, nx] for OMZ volume/inventory).
    """
    need_inv_active = metric == "_omz_thick_and_inv"
    integ = np.zeros((ny, nx), dtype=np.float64)
    span = np.zeros((ny, nx), dtype=np.float64)
    n_valid_in = np.zeros((ny, nx), dtype=np.int32)
    single_val = np.full((ny, nx), np.nan, dtype=np.float64)
    single_z = np.full((ny, nx), np.nan, dtype=np.float64)

    prev_z = np.full((ny, nx), np.nan, dtype=np.float64)
    prev_c = np.full((ny, nx), np.nan, dtype=np.float64)
    has_prev = np.zeros((ny, nx), dtype=bool)

    iso_upper = np.full((ny, nx), np.inf, dtype=np.float64)
    iso_lower = np.full((ny, nx), -np.inf, dtype=np.float64)
    iso_thick = np.zeros((ny, nx), dtype=np.float64)
    iso_inv = np.zeros((ny, nx), dtype=np.float64)

    ext_val = np.full((ny, nx), np.inf if metric == "min_depth" else -np.inf, dtype=np.float64)
    ext_depth = np.full((ny, nx), np.nan, dtype=np.float64)

    is_iso = metric in ("iso_upper_depth", "iso_lower_depth", "iso_thickness", "_omz_thick_and_inv")
    thr = float(threshold) if threshold is not None else 0.0

    for zk, ck_raw in layer_iter:
        ck = np.asarray(ck_raw, dtype=np.float64)
        fin = np.isfinite(ck)
        if not np.any(fin):
            continue

        seg = fin & has_prev
        if z_lo == z_hi and np.any(seg):
            z0_p = prev_z[seg]
            c0_p = prev_c[seg]
            c1_p = ck[seg]
            dz_p = zk - z0_p
            straddle = (z0_p < z_lo) & (z_lo < float(zk)) & (dz_p > 0.0)
            if np.any(straddle):
                si = np.flatnonzero(seg)[straddle]
                c_at = c0_p[straddle] + ((z_lo - z0_p[straddle]) / dz_p[straddle]) * (c1_p[straddle] - c0_p[straddle])
                n_valid_in.ravel()[si] += 1
                single_val.ravel()[si] = c_at
                single_z.ravel()[si] = z_lo

        if np.any(seg) and metric in ("min_depth", "max_depth"):
            z0_e = prev_z[seg]
            c0_e = prev_c[seg]
            c1_e = ck[seg]
            dz_e = zk - z0_e
            seg_idx_e = np.flatnonzero(seg)
            bisect_lo = (z0_e < z_lo) & (z_lo < float(zk)) & (dz_e > 0.0)
            if np.any(bisect_lo):
                bi = seg_idx_e[bisect_lo]
                c_bnd = c0_e[bisect_lo] + ((z_lo - z0_e[bisect_lo]) / dz_e[bisect_lo]) * (c1_e[bisect_lo] - c0_e[bisect_lo])
                ev_flat = ext_val.ravel()
                ed_flat = ext_depth.ravel()
                better = (c_bnd < ev_flat[bi]) if metric == "min_depth" else (c_bnd > ev_flat[bi])
                if np.any(better):
                    win = bi[better]
                    ev_flat[win] = c_bnd[better]
                    ed_flat[win] = z_lo

        in_range = z_lo <= zk <= z_hi
        if in_range:
            n_valid_in[fin] += 1
            single_val[fin] = ck[fin]
            single_z[fin] = zk
            if metric == "min_depth":
                better = fin & (ck < ext_val)
                ext_val[better] = ck[better]
                ext_depth[better] = zk
            elif metric == "max_depth":
                better = fin & (ck > ext_val)
                ext_val[better] = ck[better]
                ext_depth[better] = zk

        if np.any(seg):
            z0 = prev_z[seg]
            c0 = prev_c[seg]
            c1 = ck[seg]
            dz_seg = zk - z0
            if metric in ("min_depth", "max_depth"):
                bisect_hi = (z0 < z_hi) & (z_hi < float(zk)) & (dz_seg > 0.0)
                if np.any(bisect_hi):
                    seg_idx_h = np.flatnonzero(seg)
                    bi = seg_idx_h[bisect_hi]
                    c_bnd = c0[bisect_hi] + ((z_hi - z0[bisect_hi]) / dz_seg[bisect_hi]) * (c1[bisect_hi] - c0[bisect_hi])
                    ev_flat = ext_val.ravel()
                    ed_flat = ext_depth.ravel()
                    better = (c_bnd < ev_flat[bi]) if metric == "min_depth" else (c_bnd > ev_flat[bi])
                    if np.any(better):
                        win = bi[better]
                        ev_flat[win] = c_bnd[better]
                        ed_flat[win] = z_hi
            a = np.maximum(z0, z_lo)
            b_val = min(float(zk), z_hi)
            ov = (b_val > a) & (dz_seg > 0.0)
            if np.any(ov):
                seg_idx = np.flatnonzero(seg)
                ov_idx = seg_idx[ov]
                z0_o = z0[ov]
                c0_o = c0[ov]
                c1_o = c1[ov]
                dz_o = dz_seg[ov]
                a_o = a[ov]
                b_o = np.full_like(a_o, b_val)
                dc_o = c1_o - c0_o
                ca = c0_o + ((a_o - z0_o) / dz_o) * dc_o
                cb = c0_o + ((b_o - z0_o) / dz_o) * dc_o
                seg_dz = b_o - a_o

                span.ravel()[ov_idx] += seg_dz
                if metric in ("column_inventory", "vertical_mean"):
                    integ.ravel()[ov_idx] += 0.5 * (ca + cb) * seg_dz
                elif is_iso:
                    if compare == "eq":
                        da = ca - thr
                        db = cb - thr
                        cross = (da * db <= 0.0)
                        if np.any(cross):
                            ci = ov_idx[cross]
                            da_c = da[cross]
                            db_c = db[cross]
                            a_c = a_o[cross]
                            b_c = b_o[cross]
                            denom = da_c - db_c
                            both_zero = (da_c == 0.0) & (db_c == 0.0)
                            zc_lo = np.where(both_zero, a_c, a_c + (b_c - a_c) * (da_c / np.where(both_zero, 1.0, denom)))
                            zc_hi = np.where(both_zero, b_c, zc_lo)
                            u_flat = iso_upper.ravel()
                            l_flat = iso_lower.ravel()
                            u_flat[ci] = np.minimum(u_flat[ci], zc_lo)
                            l_flat[ci] = np.maximum(l_flat[ci], zc_hi)
                    else:
                        # Signed deviation: <= 0 means condition satisfied!
                        if compare == "le":
                            da = ca - thr
                            db = cb - thr
                        else:  # "ge"
                            da = thr - ca
                            db = thr - cb
                        s_lo = np.full_like(a_o, np.inf)
                        s_hi = np.full_like(a_o, -np.inf)
                        s_th = np.zeros_like(a_o)
                        s_in = np.zeros_like(a_o)

                        both_in = (da <= 0.0) & (db <= 0.0)
                        if np.any(both_in):
                            s_lo[both_in] = a_o[both_in]
                            s_hi[both_in] = b_o[both_in]
                            s_th[both_in] = seg_dz[both_in]
                            if need_inv_active:
                                s_in[both_in] = 0.5 * (ca[both_in] + cb[both_in]) * seg_dz[both_in]

                        enter = (da > 0.0) & (db <= 0.0)
                        if np.any(enter):
                            zc = a_o[enter] + seg_dz[enter] * (da[enter] / (da[enter] - db[enter]))
                            th_e = b_o[enter] - zc
                            s_lo[enter] = zc
                            s_hi[enter] = b_o[enter]
                            s_th[enter] = th_e
                            if need_inv_active:
                                s_in[enter] = 0.5 * (thr + cb[enter]) * th_e

                        exit_m = (da <= 0.0) & (db > 0.0)
                        if np.any(exit_m):
                            zc = a_o[exit_m] + seg_dz[exit_m] * (da[exit_m] / (da[exit_m] - db[exit_m]))
                            th_x = zc - a_o[exit_m]
                            s_lo[exit_m] = a_o[exit_m]
                            s_hi[exit_m] = zc
                            s_th[exit_m] = th_x
                            if need_inv_active:
                                s_in[exit_m] = 0.5 * (ca[exit_m] + thr) * th_x

                        act = both_in | enter | exit_m
                        if np.any(act):
                            ai = ov_idx[act]
                            u_flat = iso_upper.ravel()
                            l_flat = iso_lower.ravel()
                            u_flat[ai] = np.minimum(u_flat[ai], s_lo[act])
                            l_flat[ai] = np.maximum(l_flat[ai], s_hi[act])
                            iso_thick.ravel()[ai] += s_th[act]
                            if need_inv_active:
                                iso_inv.ravel()[ai] += s_in[act]

        prev_z[fin] = zk
        prev_c[fin] = ck[fin]
        has_prev[fin] = True

    has_ocean = (span > 0.0) | (n_valid_in >= 1)
    if metric == "column_inventory":
        out = np.where(span > 0.0, integ, np.where((n_valid_in >= 1) & (z_lo == z_hi), 0.0, np.nan))
        return out, None
    if metric == "vertical_mean":
        out = np.where(span > 0.0, integ / np.where(span > 0.0, span, 1.0), np.where(n_valid_in >= 1, single_val, np.nan))
        return out, None
    if metric in ("min_depth", "max_depth"):
        return ext_depth, None

    # Handle single-point / zero-span (z_lo == z_hi) ocean columns for iso metrics
    one_pt = (span == 0.0) & (n_valid_in >= 1)
    if np.any(one_pt):
        sv = single_val[one_pt]
        sz = single_z[one_pt]
        if compare == "le":
            ok1 = sv <= thr
        elif compare == "ge":
            ok1 = sv >= thr
        else:
            ok1 = sv == thr
        if np.any(ok1):
            idx1 = np.flatnonzero(one_pt)[ok1]
            iso_upper.ravel()[idx1] = np.minimum(iso_upper.ravel()[idx1], sz[ok1])
            iso_lower.ravel()[idx1] = np.maximum(iso_lower.ravel()[idx1], sz[ok1])

    if metric == "iso_upper_depth":
        return np.where(np.isfinite(iso_upper), iso_upper, np.nan), None
    if metric == "iso_lower_depth":
        return np.where(np.isfinite(iso_lower), iso_lower, np.nan), None
    if metric == "iso_thickness":
        if compare == "eq":
            has_pair = np.isfinite(iso_upper) & np.isfinite(iso_lower)
            out = np.where(has_ocean, np.where(has_pair, np.maximum(0.0, iso_lower - iso_upper), 0.0), np.nan)
        else:
            out = np.where(has_ocean, iso_thick, np.nan)
        return out, None
    # "_omz_thick_and_inv"
    thick_out = np.where(has_ocean, iso_thick, np.nan)
    inv_out = np.where(has_ocean, iso_inv, np.nan)
    return thick_out, inv_out


def compute_vertical_diag(
    entry: dict[str, Any],
    var_name: str,
    metric: str,
    depth_min: float | None = None,
    depth_max: float | None = None,
    threshold: float | None = None,
    compare: str = "le",
    time_idx: int | None = None,
    year_start: int | None = None,
    year_end: int | None = None,
    stride: int = 1,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Compute exact 2D vertical diagnostic field (column_inventory, vertical_mean, iso_upper_depth,
    iso_lower_depth, iso_thickness, min_depth, max_depth) in meters over [depthMin, depthMax],
    releasing entry["lock"] before multi-file depth-slab I/O."""
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    metric_norm = str(metric or "").strip().lower()
    valid_metrics = {
        "vertical_mean", "column_inventory", "iso_upper_depth",
        "iso_lower_depth", "iso_thickness", "min_depth", "max_depth",
    }
    if metric_norm not in valid_metrics:
        raise ValueError(f"Unsupported vertical diagnostic metric: {metric}")
    compare_norm = str(compare or "le").strip().lower()
    if compare_norm not in ("le", "ge", "eq"):
        raise ValueError(f"Unsupported compare mode: {compare}. Expected 'le', 'ge', or 'eq'.")
    if metric_norm in ("iso_upper_depth", "iso_lower_depth", "iso_thickness") and threshold is None:
        raise ValueError(f"Metric '{metric_norm}' requires a numeric threshold")
    stride = max(1, int(stride))
    if year_start is not None and year_end is not None and year_start > year_end:
        year_start, year_end = year_end, year_start

    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = list(info["dimensions"])
        shape: list[int] = list(info["shape"])
        lat_ax, lon_ax, t_ax_opt, dep_ax_opt, _lats, _lons, _ = _find_spatial_axes(entry, var_name)
        if dep_ax_opt is None:
            raise ValueError(f"Variable {var_name} has no depth dimension: {dims}")
        dep_ax = int(dep_ax_opt)
        n_dep = int(shape[dep_ax])
        ny, nx = int(shape[lat_ax]), int(shape[lon_ax])

        dep_cid = _dim_coord_id(info, dep_ax)
        dep_raw = _get_cached_coord_1d(entry, dep_cid, n_dep)
        dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax], {})
        dep_attrs = dep_meta.get("attributes") or {}
        dep_u = str(dep_meta.get("units") or dep_attrs.get("units") or "")
        dep_pos = str(dep_attrs.get("positive") or "")
        z_m_sorted, valid_order, _scale = _depths_to_meters_and_order(dep_raw, dep_u, dep_pos)

        z_lo = abs(float(depth_min)) if depth_min is not None else float(z_m_sorted[0])
        z_hi = abs(float(depth_max)) if depth_max is not None else float(z_m_sorted[-1])
        if z_lo > z_hi:
            z_lo, z_hi = z_hi, z_lo

        multi = entry.get("multi")
        tdim = multi.get("timeDim") if (multi and multi.get("timeDim") in dims) else (dims[t_ax_opt] if t_ax_opt is not None else None)
        t_ax = dims.index(tdim) if (tdim and tdim in dims) else -1

        selected: list[dict[str, Any]] | None = None
        if t_ax >= 0:
            records = list(_get_session_time_records(entry, time_dim=tdim))
            if year_start is not None or year_end is not None:
                if not records:
                    raise ValueError("No time records available for epoch vertical diagnostic")
                selected = [
                    r for r in records
                    if (year_start is None or r["year"] == 0 or r["year"] >= year_start)
                    and (year_end is None or r["year"] == 0 or r["year"] <= year_end)
                ][::stride]
                if not selected:
                    raise ValueError("No timesteps match the selected year range")
            else:
                if records:
                    tidx = max(0, min(len(records) - 1, int(time_idx or 0)))
                    selected = [records[tidx]]
                else:
                    tidx = max(0, min(int(shape[t_ax]) - 1, int(time_idx or 0)))
                    selected = [{"fileIdx": 0, "localT": tidx}]
            step_count = len(selected)
        else:
            step_count = 1

        var_u = str((info.get("attributes") or {}).get("units") or "")

    # Phase 2: Execute multi-file depth-slab I/O OUTSIDE entry["lock"]!
    is_asc_contig = bool(np.array_equal(valid_order, np.arange(n_dep)))
    is_desc_contig = bool(np.array_equal(valid_order, np.arange(n_dep - 1, -1, -1)))
    batch_layers = max(1, min(n_dep, int(TEMPORAL_ACC_MAX_BYTES // max(1, ny * nx * 20))))

    def _read_epoch_slab(d_start: int, d_cnt: int) -> np.ndarray:
        if selected is None:
            return np.asarray(
                _read_spatial_depth_slab(entry, var_name, dims, lat_ax, lon_ax, dep_ax, -1, 0, None, d_start, d_cnt, 0, ny, 0, nx),
                dtype=np.float64,
            )
        if len(selected) == 1:
            r0 = selected[0]
            return np.asarray(
                _read_spatial_depth_slab(entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax, int(r0["fileIdx"]), int(r0["localT"]), d_start, d_cnt, 0, ny, 0, nx),
                dtype=np.float64,
            )
        sum_acc = np.zeros((d_cnt, ny, nx), dtype=np.float64)
        cnt_acc = np.zeros((d_cnt, ny, nx), dtype=np.int32)
        for _ti, _r, sl_raw in _iter_multi_slabs_h5_batched(
            entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
            selected, d_start, d_cnt, 0, ny, 0, nx,
        ):
            sl = np.asarray(sl_raw, dtype=np.float64)
            fin = np.isfinite(sl)
            np.add(sum_acc, np.where(fin, sl, 0.0), out=sum_acc)
            np.add(cnt_acc, fin, out=cnt_acc)
        return np.where(cnt_acc > 0, sum_acc / np.maximum(cnt_acc, 1), np.nan)

    def _yield_sorted_layers():
        if is_asc_contig:
            for d0_b in range(0, n_dep, batch_layers):
                bc = min(batch_layers, n_dep - d0_b)
                slab = _read_epoch_slab(d0_b, bc)
                for j in range(bc):
                    yield float(z_m_sorted[d0_b + j]), slab[j]
        elif is_desc_contig:
            pos_z = 0
            for d_end in range(n_dep, 0, -batch_layers):
                d0_b = max(0, d_end - batch_layers)
                bc = d_end - d0_b
                slab = _read_epoch_slab(d0_b, bc)
                for j in range(bc - 1, -1, -1):
                    yield float(z_m_sorted[pos_z]), slab[j]
                    pos_z += 1
        else:
            for pos_z, raw_k in enumerate(valid_order):
                slab = _read_epoch_slab(int(raw_k), 1)
                yield float(z_m_sorted[pos_z]), slab[0]

    out_f64, _ = _compute_vertical_diag_from_layers(
        _yield_sorted_layers(), ny, nx, metric_norm, z_lo, z_hi, threshold, compare_norm
    )

    out_f32 = np.ascontiguousarray(out_f64, dtype=np.float32)
    finite = out_f32[np.isfinite(out_f32)]
    min_v = _finite_or_none(np.nanmin(finite)) if finite.size else 0.0
    max_v = _finite_or_none(np.nanmax(finite)) if finite.size else 1.0

    cmp_sym = {"le": "≤", "ge": "≥", "eq": "="}[compare_norm]
    thr_lbl = f"{float(threshold):g}" if threshold is not None else ""
    if metric_norm == "column_inventory":
        out_unit = f"{var_u}·m" if var_u else "m"
        label_zh = f"柱积分 ({z_lo:g}–{z_hi:g}m)"
        label_en = f"Column Inventory ({z_lo:g}–{z_hi:g} m)"
    elif metric_norm == "vertical_mean":
        out_unit = var_u
        label_zh = f"垂向平均 ({z_lo:g}–{z_hi:g}m)"
        label_en = f"Vertical Mean ({z_lo:g}–{z_hi:g} m)"
    elif metric_norm == "iso_upper_depth":
        out_unit = "m"
        label_zh = f"等值面上界深度 ({cmp_sym} {thr_lbl})"
        label_en = f"Isosurface Upper Depth ({cmp_sym} {thr_lbl})"
    elif metric_norm == "iso_lower_depth":
        out_unit = "m"
        label_zh = f"等值面下界深度 ({cmp_sym} {thr_lbl})"
        label_en = f"Isosurface Lower Depth ({cmp_sym} {thr_lbl})"
    elif metric_norm == "iso_thickness":
        out_unit = "m"
        label_zh = f"等值面层厚度 ({cmp_sym} {thr_lbl})"
        label_en = f"Isosurface Thickness ({cmp_sym} {thr_lbl})"
    elif metric_norm == "min_depth":
        out_unit = "m"
        label_zh = f"最小值深度 ({z_lo:g}–{z_hi:g}m)"
        label_en = f"Depth of Minimum ({z_lo:g}–{z_hi:g} m)"
    else:
        out_unit = "m"
        label_zh = f"最大值深度 ({z_lo:g}–{z_hi:g}m)"
        label_en = f"Depth of Maximum ({z_lo:g}–{z_hi:g} m)"

    meta = {
        "metric": metric_norm,
        "shape": [int(ny), int(nx)],
        "minVal": min_v if min_v is not None else 0.0,
        "maxVal": max_v if max_v is not None else 1.0,
        "unit": out_unit,
        "labelZh": label_zh,
        "labelEn": label_en,
        "depthMin": _finite_or_none(z_lo, 3),
        "depthMax": _finite_or_none(z_hi, 3),
        "threshold": _finite_or_none(threshold, 5) if threshold is not None else None,
        "compare": compare_norm,
        "stepCount": step_count,
        "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
    }
    return out_f32, meta


def compute_omz_volume_series(
    entry: dict[str, Any],
    var_name: str,
    threshold: float,
    compare: str = "le",
    mode: str = "global",
    basin_id: int | None = None,
    bbox: list[float] | tuple[float, float, float, float] | None = None,
    depth_min: float | None = None,
    depth_max: float | None = None,
    year_start: int | None = None,
    year_end: int | None = None,
    stride: int = 1,
    max_steps: int = 400,
) -> dict[str, Any]:
    """Compute exact spherical-shell OMZ/threshold volume (km^3), area (km^2), and inventory time series
    with OLS linear trends over global, ocean-basin, or bounding-box regions."""
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    compare_norm = str(compare or "le").strip().lower()
    if compare_norm not in ("le", "ge"):
        raise ValueError(f"Unsupported compare mode for omz_volume_series: {compare}. Expected 'le' or 'ge'.")
    thr = float(threshold)
    if not math.isfinite(thr):
        raise ValueError("threshold must be a finite number")
    stride = max(1, int(stride))
    cap_steps = max(1, min(2000, int(max_steps)))
    if year_start is not None and year_end is not None and year_start > year_end:
        year_start, year_end = year_end, year_start

    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = list(info["dimensions"])
        shape: list[int] = list(info["shape"])
        lat_ax, lon_ax, t_ax_opt, dep_ax_opt, lat_arr, lon_arr, _ = _find_spatial_axes(entry, var_name)
        if dep_ax_opt is None:
            raise ValueError(f"Variable {var_name} has no depth dimension: {dims}")
        dep_ax = int(dep_ax_opt)
        n_dep = int(shape[dep_ax])
        ny, nx = int(shape[lat_ax]), int(shape[lon_ax])

        lats = np.asarray(lat_arr[:ny], dtype=np.float64)
        lons = np.asarray(lon_arr[:nx], dtype=np.float64)
        mode_norm, region_label, region_mask, _weights_2d, _cell_count = _build_region_mask_and_weights(
            mode, basin_id, bbox, lats, lons
        )
        area_km2_full = _spherical_cell_area_km2(lats, lons)

        dep_cid = _dim_coord_id(info, dep_ax)
        dep_raw = _get_cached_coord_1d(entry, dep_cid, n_dep)
        dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax], {})
        dep_attrs = dep_meta.get("attributes") or {}
        dep_u = str(dep_meta.get("units") or dep_attrs.get("units") or "")
        dep_pos = str(dep_attrs.get("positive") or "")
        z_m_sorted, valid_order, _scale = _depths_to_meters_and_order(dep_raw, dep_u, dep_pos)

        z_lo = abs(float(depth_min)) if depth_min is not None else float(z_m_sorted[0])
        z_hi = abs(float(depth_max)) if depth_max is not None else float(z_m_sorted[-1])
        if z_lo > z_hi:
            z_lo, z_hi = z_hi, z_lo

        # Trim sorted depth levels to [z_lo, z_hi] plus 1 boundary neighbor on each side for exact linear interpolation
        i_lo = max(0, int(np.searchsorted(z_m_sorted, z_lo, side="right")) - 2)
        i_hi = min(int(z_m_sorted.size) - 1, int(np.searchsorted(z_m_sorted, z_hi, side="left")) + 1)
        z_use = z_m_sorted[i_lo : i_hi + 1]
        order_use = valid_order[i_lo : i_hi + 1]

        multi = entry.get("multi")
        tdim = multi.get("timeDim") if (multi and multi.get("timeDim") in dims) else (dims[t_ax_opt] if t_ax_opt is not None else None)
        t_ax = dims.index(tdim) if (tdim and tdim in dims) else -1

        selected: list[dict[str, Any]] | None = None
        total_steps_count = 1
        if t_ax >= 0:
            records = _get_session_time_records(entry, time_dim=tdim)
            if not records:
                raise ValueError("No time records available for omz_volume_series")
            selected = [
                r for r in records
                if (year_start is None or r["year"] == 0 or r["year"] >= year_start)
                and (year_end is None or r["year"] == 0 or r["year"] <= year_end)
            ][::stride]
            if not selected:
                raise ValueError("No timesteps match the selected year range")
            total_steps_count = len(selected)
            if len(selected) > cap_steps:
                idx_sub = np.unique(np.round(np.linspace(0, len(selected) - 1, cap_steps)).astype(np.int64))
                selected = [selected[int(i)] for i in idx_sub]

        nz_rows = np.flatnonzero(np.any(region_mask, axis=1))
        nz_cols = np.flatnonzero(np.any(region_mask, axis=0))
        y0, y1 = int(nz_rows[0]), int(nz_rows[-1]) + 1
        x0, x1 = int(nz_cols[0]), int(nz_cols[-1]) + 1
        region_sub = np.ascontiguousarray(region_mask[y0:y1, x0:x1])
        area_sub = np.ascontiguousarray(area_km2_full[y0:y1, x0:x1], dtype=np.float64)
        sub_ny, sub_nx = y1 - y0, x1 - x0

        raw_d0 = int(order_use.min())
        raw_d1 = int(order_use.max()) + 1
        rel_order = order_use - raw_d0
        var_u = str((info.get("attributes") or {}).get("units") or "")

    # Phase 2: Perform multi-file time-series I/O OUTSIDE entry["lock"]!
    out_labels: list[str] = []
    out_x: list[float] = []
    out_vol: list[float | None] = []
    out_area: list[float | None] = []
    out_inv: list[float | None] = []
    valid_x: list[float] = []
    valid_vol: list[float] = []
    valid_area: list[float] = []

    steps_iter = selected if selected is not None else [{"fileIdx": 0, "localT": None, "label": "Static", "fracYear": 0.0}]
    for _ti, r, slab_raw in _iter_multi_slabs_h5_batched(
        entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
        steps_iter, raw_d0, raw_d1 - raw_d0, y0, y1, x0, x1,
    ):
        slab = np.asarray(slab_raw, dtype=np.float64)

        def _layers_for_step(s_arr=slab):
            for z_val, rk in zip(z_use, rel_order):
                yield float(z_val), s_arr[int(rk)]

        thick_m, inv_m = _compute_vertical_diag_from_layers(
            _layers_for_step(), sub_ny, sub_nx, "_omz_thick_and_inv", z_lo, z_hi, thr, compare_norm
        )
        fin_ocean = np.isfinite(thick_m) & region_sub
        out_labels.append(str(r["label"]))
        fx = float(r["fracYear"])
        out_x.append(fx)
        if not np.any(fin_ocean):
            out_vol.append(None)
            out_area.append(None)
            out_inv.append(None)
        else:
            vol_km3 = float(np.sum(area_sub[fin_ocean] * (thick_m[fin_ocean] * 1e-3)))
            has_omz = fin_ocean & (thick_m > 0.0)
            area_km2 = float(np.sum(area_sub[has_omz])) if np.any(has_omz) else 0.0
            inv_val = float(np.sum((area_sub[fin_ocean] * 1e6) * inv_m[fin_ocean])) if inv_m is not None else 0.0
            out_vol.append(_finite_or_none(vol_km3))
            out_area.append(_finite_or_none(area_km2))
            out_inv.append(_finite_or_none(inv_val))
            if math.isfinite(vol_km3) and math.isfinite(area_km2):
                valid_x.append(fx)
                valid_vol.append(vol_km3)
                valid_area.append(area_km2)

    vol_trend = _compute_ols_trend(valid_x, valid_vol)
    area_trend = _compute_ols_trend(valid_x, valid_area)
    return {
        "mode": mode_norm,
        "label": region_label,
        "unit": var_u,
        "threshold": thr,
        "compare": compare_norm,
        "labels": out_labels,
        "xValues": out_x,
        "volumeKm3": out_vol,
        "areaKm2": out_area,
        "inventory": out_inv,
        "volumeTrend": vol_trend,
        "areaTrend": area_trend,
        "validCount": len(valid_x),
        "sampledCount": len(steps_iter),
        "totalCount": total_steps_count,
        "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
    }


def compute_hovmoller(
    entry: dict[str, Any],
    var_name: str,
    kind: str,
    mode: str = "global",
    lat: float | None = None,
    lon: float | None = None,
    basin_id: int | None = None,
    bbox: list[float] | tuple[float, float, float, float] | None = None,
    depth_idx: int = 0,
    depth_min: float | None = None,
    depth_max: float | None = None,
    year_start: int | None = None,
    year_end: int | None = None,
    stride: int = 1,
) -> dict[str, Any]:
    """Extract 2D Hovmoller diagram matrix for depth_time (rows=depths, cols=times),
    lon_time (rows=times, cols=lons), or lat_time (rows=lats, cols=times)."""
    t0_wall = _time.perf_counter()
    var_name = _normalize_var_path(var_name)
    kind_norm = str(kind or "").strip().lower()
    if kind_norm not in ("depth_time", "lon_time", "lat_time"):
        raise ValueError(f"Unsupported Hovmoller kind: {kind}. Expected 'depth_time', 'lon_time', or 'lat_time'.")
    mode_norm = str(mode or "global").strip().lower()
    if mode_norm not in ("point", "global", "basin", "bbox"):
        raise ValueError(f"Unsupported mode: {mode}. Expected 'point', 'global', 'basin', or 'bbox'.")
    stride = max(1, int(stride))
    if year_start is not None and year_end is not None and year_start > year_end:
        year_start, year_end = year_end, year_start

    with entry["lock"]:
        _ensure_entry_open(entry)
        info = entry["metaByName"].get(var_name)
        if info is None:
            raise KeyError(f"Unknown variable: {var_name}")
        dims: list[str] = list(info["dimensions"])
        shape: list[int] = list(info["shape"])
        lat_ax, lon_ax, t_ax_opt, dep_ax_opt, lat_arr, lon_arr, _ = _find_spatial_axes(entry, var_name)
        dep_ax = int(dep_ax_opt) if dep_ax_opt is not None else -1

        multi = entry.get("multi")
        tdim = multi.get("timeDim") if (multi and multi.get("timeDim") in dims) else (dims[t_ax_opt] if t_ax_opt is not None else None)
        if not tdim or tdim not in dims:
            raise ValueError(f"Variable {var_name} has no time dimension")
        t_ax = dims.index(tdim)

        records = list(_get_session_time_records(entry, time_dim=tdim))
        if not records:
            raise ValueError("No time records available for Hovmoller diagram")
        selected = [
            r for r in records
            if (year_start is None or r["year"] == 0 or r["year"] >= year_start)
            and (year_end is None or r["year"] == 0 or r["year"] <= year_end)
        ][::stride]
        if not selected:
            raise ValueError("No timesteps match the selected year range")

        ny, nx = int(shape[lat_ax]), int(shape[lon_ax])
        lats = np.asarray(lat_arr[:ny], dtype=np.float64).copy()
        lons = np.asarray(lon_arr[:nx], dtype=np.float64).copy()
        var_u = str((info.get("attributes") or {}).get("units") or "")

        z_m_sorted: np.ndarray | None = None
        valid_order: np.ndarray | None = None
        if kind_norm == "depth_time":
            if dep_ax < 0:
                raise ValueError(f"Variable {var_name} has no depth dimension for depth_time Hovmoller")
            n_dep_total = int(shape[dep_ax])
            dep_cid = _dim_coord_id(info, dep_ax)
            dep_full = _get_cached_coord_1d(entry, dep_cid, n_dep_total)
            dep_meta = entry["metaByName"].get(dep_cid) or entry["metaByName"].get(dims[dep_ax], {})
            dep_attrs = dep_meta.get("attributes") or {}
            dep_u = str(dep_meta.get("units") or dep_attrs.get("units") or "")
            dep_pos = str(dep_attrs.get("positive") or "")
            z_m_sorted, valid_order, _scale = _depths_to_meters_and_order(dep_full[:n_dep_total], dep_u, dep_pos)

    # Phase 2: Perform Hovmoller index setup & multi-file I/O OUTSIDE entry["lock"]!
    t_vals = [float(r["fracYear"]) for r in selected]
    t_labels = [str(r["label"]) for r in selected]
    n_t = len(selected)

    def _nearest_lat_idx(target_lat: float) -> int:
        return int(np.argmin(np.abs(lats - target_lat)))

    def _nearest_lon_idx(target_lon: float) -> int:
        d = np.abs(((lons - target_lon + 180.0) % 360.0) - 180.0)
        return int(np.argmin(d))

    if kind_norm == "depth_time":
        assert z_m_sorted is not None and valid_order is not None
        if depth_min is not None or depth_max is not None:
            d_lo = abs(float(depth_min)) if depth_min is not None else -float("inf")
            d_hi = abs(float(depth_max)) if depth_max is not None else float("inf")
            if d_lo > d_hi:
                d_lo, d_hi = d_hi, d_lo
            d_mask = (z_m_sorted >= d_lo) & (z_m_sorted <= d_hi)
        else:
            d_mask = np.ones(z_m_sorted.size, dtype=bool)
        sel_pos = np.flatnonzero(d_mask)
        if sel_pos.size == 0:
            raise ValueError("No depth levels match the requested [depthMin, depthMax] range")
        z_m_sel = z_m_sorted[sel_pos]
        dep_indices = valid_order[sel_pos]
        n_dep = int(dep_indices.size)
        if n_dep * n_t > 2_000_000:
            raise ValueError("Requested Hovmoller matrix exceeds 2,000,000 cells; increase stride or narrow range")

        raw_d0, raw_d1 = int(dep_indices.min()), int(dep_indices.max()) + 1
        rel_dep = dep_indices - raw_d0
        grid = np.full((n_dep, n_t), np.nan, dtype=np.float64)

        if mode_norm == "point":
            if lat is None or lon is None:
                raise ValueError("point mode requires lat and lon")
            li = _nearest_lat_idx(float(lat))
            lo = _nearest_lon_idx(float(lon))
            region_label = f"Point ({lats[li]:g}°, {lons[lo]:g}°)"
            for ti, _r, slab in _iter_multi_slabs_h5_batched(
                entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
                selected, raw_d0, raw_d1 - raw_d0, li, li + 1, lo, lo + 1,
            ):
                col = np.asarray(slab[:, 0, 0], dtype=np.float64)
                grid[:, ti] = col[rel_dep]
        else:
            _, region_label, _rmask, weights_2d, _cc = _build_region_mask_and_weights(
                mode_norm, basin_id, bbox, lats, lons
            )
            nz_rows = np.flatnonzero(np.any(weights_2d > 0.0, axis=1))
            nz_cols = np.flatnonzero(np.any(weights_2d > 0.0, axis=0))
            y0, y1 = int(nz_rows[0]), int(nz_rows[-1]) + 1
            x0, x1 = int(nz_cols[0]), int(nz_cols[-1]) + 1
            w_sub = np.ascontiguousarray(weights_2d[y0:y1, x0:x1], dtype=np.float64)
            w_pos = w_sub > 0.0
            for ti, _r, slab_raw in _iter_multi_slabs_h5_batched(
                entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
                selected, raw_d0, raw_d1 - raw_d0, y0, y1, x0, x1,
            ):
                slab = np.asarray(slab_raw, dtype=np.float64)
                sub_d = slab[rel_dep]  # (n_dep, sub_ny, sub_nx)
                fin = np.isfinite(sub_d) & w_pos[None, :, :]
                w_eff = np.where(fin, w_sub[None, :, :], 0.0)
                w_sum = np.sum(w_eff, axis=(1, 2))
                v_sum = np.sum(np.where(fin, sub_d * w_eff, 0.0), axis=(1, 2))
                ok = w_sum > 0.0
                grid[ok, ti] = v_sum[ok] / w_sum[ok]

        y_vals = [_finite_or_none(float(z_val), 3) for z_val in z_m_sel]
        y_labels = [f"{v:g}" if v is not None else "" for v in y_vals]
        x_axis_name, y_axis_name = "time", "depth"
        x_unit, y_unit = "year", "m"
        x_values, x_labels = t_vals, t_labels
        y_values = y_vals

    elif kind_norm == "lon_time":
        di = max(0, min(int(shape[dep_ax]) - 1, int(depth_idx or 0))) if dep_ax >= 0 else None
        w_lat = np.maximum(0.0, np.cos(np.deg2rad(lats))) * _lat_edge_widths_deg(lats)

        if mode_norm == "bbox":
            lat_a, lat_b, lon_a, lon_b = _parse_bbox_4(bbox)
            if lat_a > lat_b:
                lat_a, lat_b = lat_b, lat_a
            lat_mask = (lats >= lat_a) & (lats <= lat_b)
            lon_mask = _normalize_lon_mask(lons, lon_a, lon_b)
            lon_indices, out_lons = _select_and_order_lon_crop(lons, lon_a, lon_b)
            if not np.any(lat_mask) or lon_indices.size == 0:
                raise ValueError("Selected bbox contains no grid points")
            w_band = np.where(lat_mask[:, None] & lon_mask[None, :], w_lat[:, None], 0.0)
            region_label = f"Lat [{lat_a:g}°, {lat_b:g}°] × Lon [{lon_a:g}°, {lon_b:g}°]"
        elif mode_norm == "basin":
            bid = int(basin_id) if basin_id is not None else 0
            if bid not in _BASIN_NAMES_EN:
                raise ValueError(f"Unsupported basinId: {bid}. Valid IDs are 0..7.")
            bmask = _build_grid_basin_mask(bid, lats, lons)
            lon_indices = np.flatnonzero(np.any(bmask, axis=0))
            if lon_indices.size == 0:
                raise ValueError("Selected basin contains no grid points")
            sel_b_lons = lons[lon_indices]
            if (
                lon_indices.size >= 2
                and float(np.nanmin(lons)) >= -0.5
                and float(np.nanmax(lons)) > 180.0
                and float(sel_b_lons[0]) < 30.0
                and float(sel_b_lons[-1]) > 330.0
            ):
                gaps = np.diff(sel_b_lons)
                if gaps.size and float(np.max(gaps)) > 90.0:
                    split_pos = int(np.argmax(gaps)) + 1
                    west_idx = lon_indices[split_pos:]
                    east_idx = lon_indices[:split_pos]
                    lon_indices = np.concatenate([west_idx, east_idx])
                    out_lons = np.concatenate([lons[west_idx] - 360.0, lons[east_idx]])
                else:
                    out_lons = sel_b_lons
            else:
                out_lons = sel_b_lons
            w_band = np.where(bmask, w_lat[:, None], 0.0)
            region_label = _BASIN_NAMES_EN.get(bid, f"Basin #{bid}")
        elif mode_norm == "point" and lat is not None:
            li = _nearest_lat_idx(float(lat))
            lat_mask = np.zeros(ny, dtype=bool)
            lat_mask[li] = True
            lon_indices = np.arange(nx, dtype=np.int64)
            out_lons = lons
            w_band = np.where(lat_mask[:, None], np.ones((ny, nx), dtype=np.float64), 0.0)
            region_label = f"Lat {lats[li]:g}°"
        else:
            # Default equatorial band [-5, 5]; fall back gracefully for non-equatorial regional files
            lat_mask = (lats >= -5.0) & (lats <= 5.0)
            if not np.any(lat_mask):
                lat_mask = np.ones(ny, dtype=bool)
                region_label = f"Lat [{float(lats.min()):g}°, {float(lats.max()):g}°]"
            else:
                region_label = "Equatorial Band [-5°, 5°]"
            lon_indices = np.arange(nx, dtype=np.int64)
            out_lons = lons
            w_band = np.where(lat_mask[:, None], np.broadcast_to(w_lat[:, None], (ny, nx)), 0.0)

        n_lon = int(lon_indices.size)
        if n_t * n_lon > 2_000_000:
            raise ValueError("Requested Hovmoller matrix exceeds 2,000,000 cells; increase stride or narrow range")
        nz_rows = np.flatnonzero(np.any(w_band > 0.0, axis=1))
        y0, y1 = int(nz_rows[0]), int(nz_rows[-1]) + 1
        lon_is_contig = bool(
            n_lon >= 1 and np.array_equal(lon_indices, np.arange(int(lon_indices[0]), int(lon_indices[0]) + n_lon))
        )
        if lon_is_contig:
            x0, x1 = int(lon_indices[0]), int(lon_indices[-1]) + 1
            rel_lon: np.ndarray | None = None
            w_sub = np.ascontiguousarray(w_band[y0:y1, x0:x1], dtype=np.float64)
        else:
            x0, x1 = 0, nx
            rel_lon = lon_indices
            w_sub = np.ascontiguousarray(w_band[y0:y1, :][:, lon_indices], dtype=np.float64)
        w_pos = w_sub > 0.0
        grid = np.full((n_t, n_lon), np.nan, dtype=np.float64)

        for ti, _r, slab_raw in _iter_multi_slabs_h5_batched(
            entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
            selected, di, 1, y0, y1, x0, x1,
        ):
            slab = np.asarray(slab_raw[0], dtype=np.float64)
            if rel_lon is not None:
                slab = slab[:, rel_lon]
            fin = np.isfinite(slab) & w_pos
            w_eff = np.where(fin, w_sub, 0.0)
            w_sum = np.sum(w_eff, axis=0)
            v_sum = np.sum(np.where(fin, slab * w_eff, 0.0), axis=0)
            ok = w_sum > 0.0
            grid[ti, ok] = v_sum[ok] / w_sum[ok]

        x_values = [_finite_or_none(float(v), 4) for v in out_lons]
        x_labels = [f"{v:g}°" if v is not None else "" for v in x_values]
        x_axis_name, y_axis_name = "longitude", "time"
        x_unit, y_unit = "degrees_east", "year"
        y_values, y_labels = t_vals, t_labels

    else:  # kind_norm == "lat_time"
        di = max(0, min(int(shape[dep_ax]) - 1, int(depth_idx or 0))) if dep_ax >= 0 else None
        if mode_norm == "bbox":
            lat_a, lat_b, lon_a, lon_b = _parse_bbox_4(bbox)
            if lat_a > lat_b:
                lat_a, lat_b = lat_b, lat_a
            lat_mask = (lats >= lat_a) & (lats <= lat_b)
            lon_mask = _normalize_lon_mask(lons, lon_a, lon_b)
            lat_indices = np.flatnonzero(lat_mask)
            if lat_indices.size == 0 or not np.any(lon_mask):
                raise ValueError("Selected bbox contains no grid points")
            m_band = lat_mask[:, None] & lon_mask[None, :]
            region_label = f"Lat [{lat_a:g}°, {lat_b:g}°] × Lon [{lon_a:g}°, {lon_b:g}°]"
        elif mode_norm == "basin":
            bid = int(basin_id) if basin_id is not None else 0
            if bid not in _BASIN_NAMES_EN:
                raise ValueError(f"Unsupported basinId: {bid}. Valid IDs are 0..7.")
            m_band = _build_grid_basin_mask(bid, lats, lons)
            lat_indices = np.flatnonzero(np.any(m_band, axis=1))
            if lat_indices.size == 0:
                raise ValueError("Selected basin contains no grid points")
            region_label = _BASIN_NAMES_EN.get(bid, f"Basin #{bid}")
        elif mode_norm == "point" and lon is not None:
            lo = _nearest_lon_idx(float(lon))
            m_band = np.zeros((ny, nx), dtype=bool)
            m_band[:, lo] = True
            lat_indices = np.arange(ny, dtype=np.int64)
            region_label = f"Lon {lons[lo]:g}°"
        else:
            m_band = np.ones((ny, nx), dtype=bool)
            lat_indices = np.arange(ny, dtype=np.int64)
            region_label = "Global Zonal Mean"

        # Always normalize latitude axis strictly ascending (South at row 0, North at top) even on flipY grids
        if lat_indices.size >= 2 and float(lats[lat_indices[0]]) > float(lats[lat_indices[-1]]):
            lat_indices = lat_indices[np.argsort(lats[lat_indices], kind="stable")]

        n_lat = int(lat_indices.size)
        if n_lat * n_t > 2_000_000:
            raise ValueError("Requested Hovmoller matrix exceeds 2,000,000 cells; increase stride or narrow range")
        nz_cols = np.flatnonzero(np.any(m_band, axis=0))
        x0, x1 = int(nz_cols[0]), int(nz_cols[-1]) + 1
        y0, y1 = int(lat_indices.min()), int(lat_indices.max()) + 1
        rel_lat = lat_indices - y0
        m_sub = np.ascontiguousarray(m_band[y0:y1, x0:x1][rel_lat, :])
        w_lon_sub = np.ascontiguousarray(_lon_edge_widths_deg(lons)[x0:x1], dtype=np.float64)
        w_zonal = np.where(m_sub, w_lon_sub[None, :], 0.0)
        grid = np.full((n_lat, n_t), np.nan, dtype=np.float64)

        for ti, _r, slab_raw in _iter_multi_slabs_h5_batched(
            entry, var_name, dims, lat_ax, lon_ax, dep_ax, t_ax,
            selected, di, 1, y0, y1, x0, x1,
        ):
            slab = np.asarray(slab_raw[0], dtype=np.float64)
            sub_l = slab[rel_lat, :]
            fin = np.isfinite(sub_l) & m_sub
            w_eff = np.where(fin, w_zonal, 0.0)
            w_sum = np.sum(w_eff, axis=1)
            v_sum = np.sum(np.where(fin, sub_l * w_eff, 0.0), axis=1)
            ok = w_sum > 0.0
            grid[ok, ti] = v_sum[ok] / w_sum[ok]

        y_values = [_finite_or_none(float(lats[j]), 4) for j in lat_indices]
        y_labels = [f"{v:g}°" if v is not None else "" for v in y_values]
        x_axis_name, y_axis_name = "time", "latitude"
        x_unit, y_unit = "year", "degrees_north"
        x_values, x_labels = t_vals, t_labels

    fin_all = grid[np.isfinite(grid)]
    min_v = _finite_or_none(float(np.min(fin_all)), 6) if fin_all.size else None
    max_v = _finite_or_none(float(np.max(fin_all)), 6) if fin_all.size else None
    data_2d = [
        [None if (not math.isfinite(float(v))) else round(float(v), 5) for v in row]
        for row in grid.tolist()
    ]
    return {
        "kind": kind_norm,
        "mode": mode_norm,
        "label": region_label,
        "xAxisName": x_axis_name,
        "yAxisName": y_axis_name,
        "xUnit": x_unit,
        "yUnit": y_unit,
        "xValues": x_values,
        "xLabels": x_labels,
        "yValues": y_values,
        "yLabels": y_labels,
        "data": data_2d,
        "minVal": min_v,
        "maxVal": max_v,
        "unit": var_u,
        "elapsedMs": round((_time.perf_counter() - t0_wall) * 1000.0, 1),
    }


_SLICE_BATCH_MAX_ITEMS = 32


def _read_slice_batch(
    entry: dict[str, Any],
    var_name: str,
    slices_req: list[Any],
    is_background: bool = False,
) -> tuple[list[dict[str, Any]], list[np.ndarray], int]:
    """
    Read up to 32 slices in a single batch HTTP request:
      - Instant RAM hits from `binSliceCache`
      - Shared multi-file h5py parallel batch decode for uncached multi-file misses
      - Interactive-first priority preemption when `is_background=True` (waits cleanly and retries)
    Returns (meta_list, f32_arrays, total_bytes).
    """
    if not isinstance(slices_req, list) or len(slices_req) == 0:
        raise ValueError("slices must be a non-empty list")
    if len(slices_req) > _SLICE_BATCH_MAX_ITEMS:
        raise ValueError(f"slices batch exceeds maximum of {_SLICE_BATCH_MAX_ITEMS} items")

    var_norm = _normalize_var_path(var_name)
    with entry["lock"]:
        _ensure_entry_open(entry)
        syn = entry.get("syntheticCoords")
        ref_info = entry["metaByName"].get(var_norm)
        if ref_info is None and not (syn and var_norm in syn):
            raise KeyError(f"Unknown variable: {var_norm}")
        ref_dims = list(ref_info["dimensions"]) if ref_info is not None else []
        ref_shape = list(ref_info["shape"]) if ref_info is not None else []
        multi = entry.get("multi")
        has_mcache = entry.get("multiCache") is not None
        is_multi_time = bool(
            multi and has_mcache and multi.get("timeDim") and ref_info and multi["timeDim"] in ref_dims
        )
        t_ax = ref_dims.index(multi["timeDim"]) if is_multi_time else -1
        offsets = list(multi["offsets"]) if is_multi_time else []
        n_files = len(entry.get("paths") or [])
        curv = entry.get("curvilinear")
        ov_spec = (entry.get("overview") or {}).get(var_norm)
        lon_wrap = entry.get("lonWrap")
        lw_ax = -1
        lw_perm: np.ndarray | None = None
        if lon_wrap is not None and lon_wrap[0] in ref_dims:
            lw_ax = ref_dims.index(lon_wrap[0])
            lw_perm = lon_wrap[1]

        parsed_items: list[tuple[list[int] | None, list[int] | None, list[int] | None, tuple[Any, ...] | None, str | None]] = []
        results: list[tuple[np.ndarray | None, str | None]] = [(None, None)] * len(slices_req)

        for idx, item in enumerate(slices_req):
            if not isinstance(item, dict):
                parsed_items.append((None, None, None, None, "Each slice entry must be an object"))
                results[idx] = (None, "Each slice entry must be an object")
                continue
            st_raw = item.get("start") if "start" in item else item.get("starts")
            cnt_raw = item.get("count") if "count" in item else item.get("counts")
            step_raw = item.get("step") if "step" in item else (item.get("steps") if "steps" in item else item.get("strides"))
            try:
                is_full = st_raw is None or cnt_raw is None
                st_c, cnt_c = _validate_slice_bounds(ref_info, st_raw, cnt_raw, is_full)
                step_norm: list[int] | None = None
                if step_raw is not None:
                    if not isinstance(step_raw, (list, tuple)):
                        raise ValueError("step must be a list of positive integers")
                    if ref_shape and len(step_raw) != len(ref_shape):
                        raise ValueError(f"step length ({len(step_raw)}) does not match ndim ({len(ref_shape)})")
                    parsed_step: list[int] = []
                    for sv in step_raw:
                        if isinstance(sv, bool) or not isinstance(sv, int) or sv <= 0:
                            raise ValueError("step values must be positive integers")
                        parsed_step.append(int(sv))
                    if any(sv > 1 for sv in parsed_step):
                        step_norm = parsed_step
                skey = (
                    var_norm,
                    None if st_c is None else tuple(int(v) for v in st_c),
                    None if cnt_c is None else tuple(int(v) for v in cnt_c),
                )
                hit = _bin_cache_get(entry, skey)
                if hit is not None:
                    h_arr = hit[0]
                    if step_norm is not None:
                        h_arr = h_arr[tuple(slice(None, None, sv) for sv in step_norm)]
                    results[idx] = (h_arr, None)
                    parsed_items.append((st_c, cnt_c, step_norm, skey, None))
                else:
                    parsed_items.append((st_c, cnt_c, step_norm, skey, None))
            except Exception as exc:
                parsed_items.append((None, None, None, None, str(exc)))
                results[idx] = (None, str(exc))

    # Check local NVMe Disk L2 Cache for L1 misses BEFORE invoking HDF5 batch decode!
    if DISK_L2_CACHE.is_enabled():
        l2_hits_to_l1: list[tuple[tuple[Any, ...], np.ndarray, str, list[int]]] = []
        l2_sentinels: set[Any] = set()
        for idx, (st_c, cnt_c, step_norm, skey, err_s) in enumerate(parsed_items):
            if err_s is not None or results[idx][0] is not None or skey is None:
                continue
            dspec = _build_disk_cache_spec(
                entry,
                var_norm,
                ref_shape,
                st_c,
                cnt_c,
                is_multi_time,
                multi,
                t_ax=t_ax if is_multi_time else -1,
                expected_dtype="float32",
            )
            if dspec is None:
                continue
            d_hit = DISK_L2_CACHE.get(dspec[0], dspec[1], dspec[2], expected_dtype="float32")
            if d_hit is not None:
                h_arr, h_dt, h_sh = d_hit
                l2_hits_to_l1.append((skey, h_arr, h_dt, h_sh))
                l2_sentinels.update(DISK_L2_CACHE.get_sentinels(dspec[0]))
                if step_norm is not None:
                    h_arr = h_arr[tuple(slice(None, None, sv) for sv in step_norm)]
                results[idx] = (h_arr, None)
        if l2_sentinels:
            _merge_sentinels(entry, var_norm, l2_sentinels)
        if l2_hits_to_l1:
            with entry["lock"]:
                if not entry.get("closed"):
                    for skey, h_arr, h_dt, h_sh in l2_hits_to_l1:
                        _bin_cache_put(entry, skey, h_arr, h_dt, h_sh)

    # Fast parallel multi-file h5py batch read for uncached single-file misses
    can_h5_batch = bool(
        H5PY_AVAILABLE
        and is_multi_time
        and not (multi or {}).get("virtualTime")
        and not entry.get("zeroInode")
        and entry.get("memBuf") is None
        and not (curv and var_norm in curv.get("varMap", {}))
        and ov_spec is None
        and not (syn and var_norm in syn)
    )
    if can_h5_batch:
        h5_candidates: list[tuple[int, int, list[int], list[int], tuple[Any, ...], bool]] = []
        for idx, (st_c, cnt_c, step_norm, skey, err_s) in enumerate(parsed_items):
            if err_s is not None or results[idx][0] is not None or step_norm is not None or skey is None:
                continue
            if st_c is None or cnt_c is None:
                continue
            t0 = int(st_c[t_ax])
            t1 = t0 + int(cnt_c[t_ax])
            if t1 <= t0:
                continue
            i_lo = max(0, min(n_files - 1, bisect.bisect_right(offsets, t0) - 1))
            i_hi = max(i_lo, min(n_files - 1, bisect.bisect_right(offsets, max(0, t1 - 1)) - 1))
            if i_lo != i_hi:
                continue
            need_lw = False
            if lw_ax >= 0 and lw_perm is not None:
                if int(st_c[lw_ax]) == 0 and int(cnt_c[lw_ax]) == len(lw_perm):
                    need_lw = True
                else:
                    continue
            local_s = list(st_c)
            local_c = list(cnt_c)
            local_s[t_ax] = t0 - offsets[i_lo]
            local_c[t_ax] = t1 - t0
            h5_candidates.append((idx, i_lo, local_s, local_c, skey, need_lw))

        if len(h5_candidates) >= 2:
            if is_background and _FG_ACTIVE > 0:
                _FG_IDLE_EVENT.wait(timeout=2.0)
            s_snap = _get_sentinel_snapshot(entry, var_norm)
            ndim = len(ref_shape)
            batch_jobs = []
            chunks_read_since_yield = 0

            def _read_candidate_chunks() -> None:
                nonlocal chunks_read_since_yield
                for cand in h5_candidates:
                    idx, f_idx, local_s, local_c, skey, need_lw = cand
                    if is_background and _FG_ACTIVE > 0:
                        _FG_IDLE_EVENT.wait(timeout=2.0)
                    with NC_GLOBAL_LOCK:
                        if entry.get("closed"):
                            raise KeyError("Session closed")
                        h5f = _open_h5_for_entry_locked(entry, f_idx)
                        if h5f is None or var_norm not in h5f:
                            continue
                        try:
                            dset = h5f[var_norm]
                            if not isinstance(dset, h5py.Dataset) or dset.ndim != ndim or dset.chunks is None:
                                continue
                            raw_dtype = np.dtype(dset.dtype)
                            if not _is_h5_fast_dtype(raw_dtype):
                                continue
                            filters = _get_h5_dataset_filters(dset)
                            if filters is None:
                                continue
                            chunks = tuple(int(c) for c in dset.chunks)
                            dshape = tuple(int(s) for s in dset.shape)
                            req_s = [int(v) for v in local_s]
                            req_e = [min(dshape[ax], int(s) + int(c)) for ax, (s, c) in enumerate(zip(local_s, local_c))]
                            if any(req_e[ax] <= req_s[ax] for ax in range(ndim)):
                                continue
                            attrs_snap = _snapshot_h5_scale_attrs(dset, var_norm)
                            ax_ranges = [
                                range((req_s[ax] // chunks[ax]) * chunks[ax], ((req_e[ax] - 1) // chunks[ax] + 1) * chunks[ax], chunks[ax])
                                for ax in range(ndim)
                            ]
                            c_jobs: list[tuple[tuple[int, ...], int, bytes | None]] = []
                            for org in itertools.product(*ax_ranges):
                                try:
                                    fm, raw_bytes = dset.id.read_direct_chunk(org)
                                except (OSError, RuntimeError):
                                    fm, raw_bytes = 0, None
                                c_jobs.append((org, int(fm), raw_bytes))
                                chunks_read_since_yield += 1
                            batch_jobs.append((idx, skey, need_lw, c_jobs, filters, raw_dtype, chunks, req_s, req_e, attrs_snap, dset.fillvalue))
                        except Exception:
                            continue

            _read_candidate_chunks()

            def _decode_batch_item(job: Any) -> tuple[int, tuple[Any, ...], np.ndarray, set[Any]]:
                idx, skey, need_lw, c_jobs, filters, raw_dtype, chunks, req_s, req_e, attrs_snap, fill_v = job
                spec = _prepare_mask_scale_spec(attrs_snap, raw_dtype, np.float32, s_snap)
                out_shape = tuple(req_e[ax] - req_s[ax] for ax in range(ndim))
                out_arr = np.empty(out_shape, dtype=np.float32)
                unalloc_val: float | None = None
                for org, fm, raw_bytes in c_jobs:
                    src_sl = []
                    dst_sl = []
                    for ax in range(ndim):
                        g0 = max(req_s[ax], org[ax])
                        g1 = min(req_e[ax], org[ax] + chunks[ax])
                        src_sl.append(slice(g0 - org[ax], g1 - org[ax]))
                        dst_sl.append(slice(g0 - req_s[ax], g1 - req_s[ax]))
                    if raw_bytes is None:
                        if unalloc_val is None:
                            unalloc_val = float(_apply_mask_scale_spec(spec, np.asarray([fill_v], dtype=raw_dtype), np.float32)[0])
                        out_arr[tuple(dst_sl)] = unalloc_val
                    else:
                        chunk_arr = _decode_h5_chunk_bytes(raw_bytes, fm, filters, raw_dtype, chunks)
                        _apply_mask_scale_spec(spec, chunk_arr[tuple(src_sl)], np.float32, out_slice=out_arr[tuple(dst_sl)])
                ldisc: set[Any] = set()
                if not spec["canSkipSentinels"]:
                    out_arr = _apply_undocumented_sentinels(out_arr, attrs_snap, s_snap, discovered_out=ldisc)
                if need_lw and lw_perm is not None and lw_ax < out_arr.ndim and out_arr.shape[lw_ax] == len(lw_perm):
                    out_arr = np.take(out_arr, lw_perm, axis=lw_ax)
                return idx, skey, np.ascontiguousarray(out_arr, dtype=np.float32), ldisc

            if batch_jobs:
                executor = _get_h5_bg_executor() if is_background else _get_h5_executor()
                disc_all: set[Any] = set()
                decoded_items = list(executor.map(_decode_batch_item, batch_jobs))
                with entry["lock"]:
                    if entry.get("closed"):
                        raise KeyError("Session closed")
                    for idx, skey, arr_d, ldisc in decoded_items:
                        _bin_cache_put(entry, skey, arr_d, "float32", [int(s) for s in arr_d.shape])
                        results[idx] = (arr_d, None)
                        disc_all.update(ldisc)
                if disc_all:
                    _merge_sentinels(entry, var_norm, disc_all)
                if DISK_L2_CACHE.is_enabled():
                    sent_snap = _get_sentinel_snapshot(entry, var_norm)
                    for idx, _skey, arr_d, _ldisc in decoded_items:
                        st_c, cnt_c, _sn, _sk, _es = parsed_items[idx]
                        dspec = _build_disk_cache_spec(
                            entry,
                            var_norm,
                            ref_shape,
                            st_c,
                            cnt_c,
                            is_multi_time,
                            multi,
                            t_ax=t_ax if is_multi_time else -1,
                            expected_dtype="float32",
                        )
                        if dspec is not None:
                            DISK_L2_CACHE.put_async(
                                dspec[0], dspec[1], dspec[2], arr_d, "float32", [int(s) for s in arr_d.shape], sentinels=sent_snap
                            )

    # Resolve any remaining uncached misses cleanly via _read_var_array_binary_ex
    for idx, (st_c, cnt_c, step_norm, _skey, err_s) in enumerate(parsed_items):
        if err_s is not None or results[idx][0] is not None:
            continue
        try:
            if is_background:
                try:
                    if _FG_ACTIVE > 0:
                        _FG_IDLE_EVENT.wait(timeout=2.0)
                    arr, _, _, _ = _read_var_array_binary_ex(entry, var_norm, st_c, cnt_c, is_background=True)
                except _PrefetchPreempted:
                    _FG_IDLE_EVENT.wait(timeout=2.0)
                    arr, _, _, _ = _read_var_array_binary_ex(entry, var_norm, st_c, cnt_c, is_background=False)
            else:
                arr, _, _, _ = _read_var_array_binary_ex(entry, var_norm, st_c, cnt_c, is_background=False)
            if step_norm is not None:
                arr = arr[tuple(slice(None, None, sv) for sv in step_norm)]
            results[idx] = (arr, None)
        except KeyError:
            if entry.get("closed"):
                raise
            results[idx] = (None, f"Unknown variable: {var_norm}")
        except Exception as exc:
            results[idx] = (None, str(exc))

    meta_list: list[dict[str, Any]] = []
    buffers: list[np.ndarray] = []
    cur_offset = 0
    for arr_r, err_r in results:
        if err_r is not None or arr_r is None:
            meta_list.append({
                "byteOffset": cur_offset,
                "byteLength": 0,
                "shape": [],
                "min": None,
                "max": None,
                "nanCount": 0,
                "error": err_r or "Slice read failed",
            })
            continue
        arr_f32 = np.ascontiguousarray(arr_r, dtype="<f4")
        nbytes = int(arr_f32.nbytes)
        if cur_offset + nbytes > MAX_SLICE_BYTES:
            meta_list.append({
                "byteOffset": cur_offset,
                "byteLength": 0,
                "shape": [],
                "min": None,
                "max": None,
                "nanCount": 0,
                "error": f"Batch payload exceeds {MAX_SLICE_BYTES // (1024 * 1024)} MB limit",
            })
            continue
        finite = arr_f32[np.isfinite(arr_f32)]
        nan_cnt = int(arr_f32.size - finite.size)
        min_v = _finite_or_none(float(finite.min())) if finite.size else None
        max_v = _finite_or_none(float(finite.max())) if finite.size else None
        meta_list.append({
            "byteOffset": cur_offset,
            "byteLength": nbytes,
            "shape": [int(s) for s in arr_f32.shape],
            "min": min_v,
            "max": max_v,
            "nanCount": nan_cnt,
            "error": None,
        })
        buffers.append(arr_f32)
        cur_offset += nbytes
    return meta_list, buffers, cur_offset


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

    def _read_json(self, max_bytes: int = 4 * 1024 * 1024) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header") from exc
        if length < 0 or length > max_bytes:
            raise ValueError("Request body size out of allowed range")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8"), parse_constant=_reject_nonfinite_json)
        except ValueError as exc:
            if "Non-finite JSON number" in str(exc):
                raise
            raise ValueError("Invalid JSON request body") from exc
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
            # Zero-overhead binary derived NetCDF export path (application/octet-stream + X-Export-Meta)
            if path in ("/api/nc/export_derived_nc", "/api/nc/export_nc"):
                ctype = (self.headers.get("Content-Type") or "").strip().lower()
                if ctype.startswith("application/octet-stream"):
                    raw_meta_hdr = self.headers.get("X-Export-Meta")
                    if not raw_meta_hdr:
                        raise ValueError("Missing X-Export-Meta header for binary export")
                    try:
                        meta_str = urllib.parse.unquote(raw_meta_hdr)
                        body = json.loads(meta_str, parse_constant=_reject_nonfinite_json)
                    except ValueError as exc:
                        if "Non-finite JSON number" in str(exc):
                            raise
                        raise ValueError("Invalid X-Export-Meta JSON header") from exc
                    except Exception as exc:
                        raise ValueError("Invalid X-Export-Meta JSON header") from exc
                    if not isinstance(body, dict):
                        raise ValueError("X-Export-Meta must be a JSON object")
                    raw_len_hdr = self.headers.get("Content-Length", "0")
                    try:
                        content_len = int(raw_len_hdr)
                    except ValueError as exc:
                        raise ValueError("Invalid Content-Length header") from exc
                    max_bin_bytes = _DERIVED_EXPORT_MAX_RAW_BYTES + (_DERIVED_EXPORT_MAX_RAW_BYTES // 4)
                    if content_len <= 0 or content_len > max_bin_bytes:
                        raise ValueError("Binary export body size out of allowed range")
                    raw_body = self.rfile.read(content_len)
                    if len(raw_body) != content_len:
                        raise ValueError("Incomplete binary export request body")
                    entry = store.get(body["sessionId"])
                    res = export_derived_netcdf(entry, body, raw_binary=raw_body)
                    self._send_json(HTTPStatus.OK, {"ok": True, **res})
                    return

            max_body_bytes = (
                _DERIVED_EXPORT_MAX_JSON_BYTES
                if path in ("/api/nc/export_derived_nc", "/api/nc/export_nc")
                else (4 * 1024 * 1024)
            )
            body = self._read_json(max_bytes=max_body_bytes)

            if path == "/api/nc/open":
                file_path = body.get("path", "")
                if not isinstance(file_path, str) or not file_path.strip():
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing path"})
                    return
                replace_sid = body.get("replaceSessionId")
                grid_file = body.get("gridFile")
                if grid_file is not None and not isinstance(grid_file, str):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid gridFile"})
                    return
                with _foreground_request():
                    res = store.open_file(
                        file_path,
                        replace_session_id=str(replace_sid) if replace_sid else None,
                        grid_file=grid_file.strip() if isinstance(grid_file, str) and grid_file.strip() else None,
                    )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/open_multi":
                paths = body.get("paths", [])
                if not isinstance(paths, list) or not paths:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing paths list"})
                    return
                replace_sid = body.get("replaceSessionId")
                grid_file = body.get("gridFile")
                if grid_file is not None and not isinstance(grid_file, str):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid gridFile"})
                    return
                with _foreground_request():
                    res = store.open_multi(
                        paths,
                        replace_session_id=str(replace_sid) if replace_sid else None,
                        grid_file=grid_file.strip() if isinstance(grid_file, str) and grid_file.strip() else None,
                    )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/attach_grid":
                sid = body.get("sessionId", "")
                grid_file = body.get("gridFile", "")
                if not isinstance(sid, str) or not sid.strip():
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing sessionId"})
                    return
                if not isinstance(grid_file, str) or not grid_file.strip():
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing gridFile"})
                    return
                with _foreground_request():
                    res = store.attach_grid(sid.strip(), grid_file.strip())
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
                stats_key = (
                    var_name,
                    None if starts is None else tuple(int(v) for v in starts),
                    None if counts is None else tuple(int(v) for v in counts),
                )
                stats: dict[str, Any] | None = None
                lru_lock = entry.get("lruLock")
                if lru_lock is not None:
                    with lru_lock:
                        gcache = entry.get("gridStatsCache")
                        if isinstance(gcache, OrderedDict) and stats_key in gcache:
                            gcache.move_to_end(stats_key)
                            stats = dict(gcache[stats_key])
                if stats is None:
                    finite = arr2d[np.isfinite(arr2d)]
                    stats = {
                        "rows": rows,
                        "cols": cols,
                        "nanCount": int(arr2d.size - finite.size),
                        "min": _finite_or_none(finite.min()) if finite.size else None,
                        "max": _finite_or_none(finite.max()) if finite.size else None,
                        "mean": _finite_or_none(np.mean(finite, dtype=np.float64)) if finite.size else None,
                    }
                    if lru_lock is not None:
                        with lru_lock:
                            if not entry.get("closed"):
                                gcache = entry.setdefault("gridStatsCache", OrderedDict())
                                gcache[stats_key] = dict(stats)
                                gcache.move_to_end(stats_key)
                                while len(gcache) > 64:
                                    gcache.popitem(last=False)
                self._send_json(HTTPStatus.OK, {"ok": True, "values": vals_out, "rowStart": r0, "colStart": c0, "stats": stats})
                return

            if path in ("/api/nc/varinfo", "/api/nc/var_info"):
                entry = store.get(body["sessionId"])
                var_name = _normalize_var_path(body["variable"])
                with _foreground_request():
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
                is_bg = (self.headers.get("X-Priority") or "").strip().lower() == "background"
                if is_bg:
                    try:
                        if _FG_ACTIVE > 0:
                            _FG_IDLE_EVENT.wait(timeout=2.0)
                        arr, dtype, shape, cache_hit = _read_var_array_binary_ex(
                            entry, var_name, starts, counts, is_background=True
                        )
                    except _PrefetchPreempted:
                        _FG_IDLE_EVENT.wait(timeout=2.0)
                        arr, dtype, shape, cache_hit = _read_var_array_binary_ex(
                            entry, var_name, starts, counts, is_background=False
                        )
                else:
                    with _foreground_request():
                        arr, dtype, shape, cache_hit = _read_var_array_binary_ex(
                            entry, var_name, starts, counts, is_background=False
                        )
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

            if path == "/api/nc/volume_frame":
                entry = store.get(body["sessionId"])
                var_name = _normalize_var_path(body["variable"])
                starts = body.get("starts")
                counts = body.get("counts")
                raw_min = body.get("minVal")
                raw_max = body.get("maxVal")
                if isinstance(raw_min, bool) or not isinstance(raw_min, (int, float)) or not math.isfinite(float(raw_min)):
                    raise ValueError("minVal must be a finite number")
                if isinstance(raw_max, bool) or not isinstance(raw_max, (int, float)) or not math.isfinite(float(raw_max)):
                    raise ValueError("maxVal must be a finite number")
                raw_sf = body.get("scalingFactor", 0)
                if raw_sf is None:
                    raw_sf = 0
                if isinstance(raw_sf, bool) or not isinstance(raw_sf, (int, float)) or not math.isfinite(float(raw_sf)):
                    raise ValueError("scalingFactor must be a finite number")
                out_dtype_req = str(body.get("outDtype", "uint8")).strip().lower()
                if out_dtype_req not in ("uint8", "float16"):
                    raise ValueError("outDtype must be 'uint8' or 'float16'")
                is_bg = (self.headers.get("X-Priority") or "").strip().lower() == "background"

                def _try_mmap_l2() -> tuple[np.ndarray, str, list[int]] | None:
                    if not DISK_L2_CACHE.is_enabled():
                        return None
                    with entry["lock"]:
                        _ensure_entry_open(entry)
                        ref_info = entry["metaByName"].get(var_name)
                        if ref_info is None:
                            return None
                        is_full = starts is None or counts is None
                        st_v, cnt_v = _validate_slice_bounds(ref_info, starts, counts, is_full)
                        multi = entry.get("multi")
                        has_cache = entry.get("multiCache") is not None
                        is_mt = bool(
                            multi and has_cache and multi.get("timeDim") and multi["timeDim"] in ref_info["dimensions"]
                        )
                        t_ax_v = ref_info["dimensions"].index(multi["timeDim"]) if is_mt else -1
                        ref_sh = list(ref_info["shape"])
                        exp_dt = _expected_disk_dtype(ref_info, is_full)
                    dspec = _build_disk_cache_spec(
                        entry, var_name, ref_sh, st_v, cnt_v, is_mt, multi, t_ax=t_ax_v, expected_dtype=exp_dt
                    )
                    if dspec is None:
                        return None
                    d_fv, d_s, d_c, d_exp_dt = dspec
                    mapped = DISK_L2_CACHE.read_mapped_exact(
                        d_fv,
                        d_s,
                        d_c,
                        lambda view, _dt, sh: (
                            *_normalize_volume_frame(view, float(raw_min), float(raw_max), float(raw_sf), out_dtype_req),
                            sh,
                        ),
                        expected_dtype=d_exp_dt,
                    )
                    if mapped is None:
                        return None
                    (n_arr, n_dt, n_sh), sents = mapped
                    if sents:
                        _merge_sentinels(entry, var_name, sents)
                    return n_arr, n_dt, n_sh

                norm_arr: np.ndarray | None = None
                norm_dt = out_dtype_req
                shape: list[int] = []
                cache_hit = False
                if is_bg:
                    if _FG_ACTIVE > 0:
                        _FG_IDLE_EVENT.wait(timeout=2.0)
                    mmap_res = _try_mmap_l2()
                    if mmap_res is not None:
                        norm_arr, norm_dt, shape = mmap_res
                        cache_hit = True
                    else:
                        try:
                            arr, _raw_dt, shape, cache_hit = _read_var_array_binary_ex(
                                entry, var_name, starts, counts, is_background=True, cache_l1=False
                            )
                        except _PrefetchPreempted:
                            _FG_IDLE_EVENT.wait(timeout=2.0)
                            arr, _raw_dt, shape, cache_hit = _read_var_array_binary_ex(
                                entry, var_name, starts, counts, is_background=False, cache_l1=False
                            )
                        if _FG_ACTIVE > 0:
                            _FG_IDLE_EVENT.wait(timeout=1.5)
                        norm_arr, norm_dt = _normalize_volume_frame(
                            arr, float(raw_min), float(raw_max), float(raw_sf), out_dtype_req
                        )
                        del arr
                else:
                    with _foreground_request():
                        mmap_res = _try_mmap_l2()
                        if mmap_res is not None:
                            norm_arr, norm_dt, shape = mmap_res
                            cache_hit = True
                        else:
                            arr, _raw_dt, shape, cache_hit = _read_var_array_binary_ex(
                                entry, var_name, starts, counts, is_background=False, cache_l1=False
                            )
                            norm_arr, norm_dt = _normalize_volume_frame(
                                arr, float(raw_min), float(raw_max), float(raw_sf), out_dtype_req
                            )
                            del arr
                mv = memoryview(norm_arr).cast("B")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(mv)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Dtype", norm_dt)
                self.send_header("X-Shape", json.dumps(shape))
                self.send_header("X-Cache", "HIT" if cache_hit else "MISS")
                self.send_header("X-Disk-L2", "1" if DISK_L2_CACHE.is_enabled() else "0")
                self.end_headers()
                step = 8 * 1024 * 1024
                try:
                    if len(mv) <= step:
                        self.wfile.write(mv)
                    else:
                        for off in range(0, len(mv), step):
                            self.wfile.write(mv[off : off + step])
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True
                finally:
                    mv.release()
                    del norm_arr
                return

            if path == "/api/nc/slice_batch":
                entry = store.get(body["sessionId"])
                raw_var = body.get("varPath") if "varPath" in body else body.get("variable")
                if not isinstance(raw_var, str) or not raw_var.strip():
                    raise ValueError("Missing varPath/variable")
                slices_req = body.get("slices")
                is_bg = (self.headers.get("X-Priority") or "").strip().lower() == "background"
                if is_bg:
                    meta_list, buffers, total_bytes = _read_slice_batch(entry, raw_var, slices_req, is_background=True)
                else:
                    with _foreground_request():
                        meta_list, buffers, total_bytes = _read_slice_batch(entry, raw_var, slices_req, is_background=False)
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(total_bytes))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Batch-Meta", json.dumps(meta_list, ensure_ascii=True, allow_nan=False))
                self.end_headers()
                step = 8 * 1024 * 1024
                try:
                    for buf_arr in buffers:
                        mv_b = memoryview(buf_arr).cast("B")
                        try:
                            if len(mv_b) <= step:
                                self.wfile.write(mv_b)
                            else:
                                for off in range(0, len(mv_b), step):
                                    self.wfile.write(mv_b[off : off + step])
                        finally:
                            mv_b.release()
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
                with _foreground_request():
                    res = compute_point_timeseries(
                        entry,
                        str(body["variable"]),
                        int(_coerce_opt_int(body, "latIdx", 0) or 0),
                        int(_coerce_opt_int(body, "lonIdx", 0) or 0),
                        _coerce_opt_int(body, "depthIdx"),
                        _coerce_opt_int(body, "yearStart"),
                        _coerce_opt_int(body, "yearEnd"),
                        int(_coerce_opt_int(body, "stride", 1) or 1),
                    )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/region_timeseries":
                entry = store.get(body["sessionId"])
                res = compute_region_timeseries(
                    entry,
                    str(body["variable"]),
                    str(body.get("mode", "global")),
                    _coerce_opt_int(body, "basinId"),
                    body.get("bbox"),
                    _coerce_opt_int(body, "depthIdx"),
                    _coerce_opt_int(body, "yearStart"),
                    _coerce_opt_int(body, "yearEnd"),
                    int(_coerce_opt_int(body, "stride", 1) or 1),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/point_profile":
                entry = store.get(body["sessionId"])
                with _foreground_request():
                    res = compute_point_profile(
                        entry,
                        str(body["variable"]),
                        int(_coerce_opt_int(body, "latIdx", 0) or 0),
                        int(_coerce_opt_int(body, "lonIdx", 0) or 0),
                        int(_coerce_opt_int(body, "timeIdx", 0) or 0),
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
                    if job is not None:
                        job["cancel"] = True
                        job["result"] = None
                        job["payload"] = None
                        if job.get("status") != "running":
                            job["status"] = "cancelled"
                        job["updatedAt"] = _time.perf_counter()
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
                    job["result"] = None
                    job["payload"] = None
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
                finally:
                    data_bytes.release()
                    if isinstance(sig_bytes, memoryview):
                        sig_bytes.release()
                    del arr, sig_mask
                return

            if path == "/api/nc/temporal_field":
                entry = store.get(body["sessionId"])
                arr, sig_mask, meta = compute_temporal_field(
                    entry,
                    **_parse_temporal_kwargs(body),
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

            if path in ("/api/nc/export_derived_nc", "/api/nc/export_nc"):
                entry = store.get(body["sessionId"])
                res = export_derived_netcdf(entry, body)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/region_profile":
                entry = store.get(body["sessionId"])
                sp_raw = body.get("singlePoint", False)
                if sp_raw is not None and not isinstance(sp_raw, bool):
                    raise ValueError("Parameter 'singlePoint' must be a boolean")
                fp_raw = body.get("fullPeriod", False)
                if fp_raw is not None and not isinstance(fp_raw, bool):
                    raise ValueError("Parameter 'fullPeriod' must be a boolean")
                em_raw = body.get("epochMean", False)
                if em_raw is not None and not isinstance(em_raw, bool):
                    raise ValueError("Parameter 'epochMean' must be a boolean")
                res = compute_region_profile(
                    entry,
                    str(body["variable"]),
                    str(body.get("mode", "global")),
                    _coerce_opt_int(body, "basinId"),
                    body.get("bbox"),
                    _coerce_opt_int(body, "timeIdx"),
                    _coerce_opt_int(body, "yearStart"),
                    _coerce_opt_int(body, "yearEnd"),
                    int(_coerce_opt_int(body, "stride", 1) or 1),
                    single_point=bool(sp_raw),
                    point_lat=_coerce_opt_float(body, "pointLat"),
                    point_lon=_coerce_opt_float(body, "pointLon"),
                    full_period=bool(fp_raw),
                    epoch_mean=bool(em_raw),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/vertical_diag":
                entry = store.get(body["sessionId"])
                if body.get("metric") is None:
                    raise ValueError("vertical_diag requires a metric")
                arr, meta = compute_vertical_diag(
                    entry,
                    str(body["variable"]),
                    str(body["metric"]),
                    _coerce_opt_float(body, "depthMin"),
                    _coerce_opt_float(body, "depthMax"),
                    _coerce_opt_float(body, "threshold"),
                    str(body.get("compare", "le")),
                    _coerce_opt_int(body, "timeIdx"),
                    _coerce_opt_int(body, "yearStart"),
                    _coerce_opt_int(body, "yearEnd"),
                    int(_coerce_opt_int(body, "stride", 1) or 1),
                )
                data_bytes = memoryview(arr).cast("B")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Meta", json.dumps(meta, ensure_ascii=True, allow_nan=False))
                self.end_headers()
                step = 8 * 1024 * 1024
                try:
                    if len(data_bytes) <= step:
                        self.wfile.write(data_bytes)
                    else:
                        for off in range(0, len(data_bytes), step):
                            self.wfile.write(data_bytes[off : off + step])
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.close_connection = True
                return

            if path == "/api/nc/omz_volume_series":
                entry = store.get(body["sessionId"])
                thr_val = _coerce_opt_float(body, "threshold")
                if thr_val is None:
                    raise ValueError("omz_volume_series requires a numeric threshold")
                res = compute_omz_volume_series(
                    entry,
                    str(body["variable"]),
                    thr_val,
                    str(body.get("compare", "le")),
                    str(body.get("mode", "global")),
                    _coerce_opt_int(body, "basinId"),
                    body.get("bbox"),
                    _coerce_opt_float(body, "depthMin"),
                    _coerce_opt_float(body, "depthMax"),
                    _coerce_opt_int(body, "yearStart"),
                    _coerce_opt_int(body, "yearEnd"),
                    int(_coerce_opt_int(body, "stride", 1) or 1),
                    int(_coerce_opt_int(body, "maxSteps", 400) or 400),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/hovmoller":
                entry = store.get(body["sessionId"])
                if body.get("kind") is None:
                    raise ValueError("hovmoller requires kind")
                res = compute_hovmoller(
                    entry,
                    str(body["variable"]),
                    str(body["kind"]),
                    str(body.get("mode", "global")),
                    _coerce_opt_float(body, "lat"),
                    _coerce_opt_float(body, "lon"),
                    _coerce_opt_int(body, "basinId"),
                    body.get("bbox"),
                    int(_coerce_opt_int(body, "depthIdx", 0) or 0),
                    _coerce_opt_float(body, "depthMin"),
                    _coerce_opt_float(body, "depthMax"),
                    _coerce_opt_int(body, "yearStart"),
                    _coerce_opt_int(body, "yearEnd"),
                    int(_coerce_opt_int(body, "stride", 1) or 1),
                )
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/profile_table":
                entry = store.get(body["sessionId"])
                res = query_profile_table(entry, body)
                self._send_json(HTTPStatus.OK, {"ok": True, **res})
                return

            if path == "/api/nc/disk_cache/status":
                self._send_json(HTTPStatus.OK, {"ok": True, **DISK_L2_CACHE.status()})
                return

            if path == "/api/nc/disk_cache/config":
                raw_dir = body.get("dir")
                raw_gb = body.get("maxGB")
                raw_en = body.get("enabled")
                parsed_dir: str | None = None
                if raw_dir is not None:
                    if not isinstance(raw_dir, str):
                        raise ValueError("dir must be a string")
                    if raw_dir.strip():
                        parsed_dir = raw_dir.strip()
                parsed_gb: float | None = None
                if raw_gb is not None:
                    if isinstance(raw_gb, bool) or not isinstance(raw_gb, (int, float)) or not math.isfinite(float(raw_gb)):
                        raise ValueError("maxGB must be a finite number")
                    parsed_gb = float(raw_gb)
                parsed_en: bool | None = None
                if raw_en is not None:
                    if not isinstance(raw_en, bool):
                        raise ValueError("enabled must be a boolean")
                    parsed_en = raw_en
                try:
                    status = DISK_L2_CACHE.configure(
                        cache_dir=parsed_dir,
                        max_gb=parsed_gb,
                        enabled=parsed_en,
                    )
                except OSError as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": f"Cache directory error: {exc}"})
                    return
                self._send_json(HTTPStatus.OK, {"ok": True, **status})
                return

            if path == "/api/nc/disk_cache/clear":
                res = DISK_L2_CACHE.clear()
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
                    try:
                        DISK_L2_CACHE.shutdown(timeout=1.5)
                    except Exception:
                        pass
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
                    "hdf5plugin": HDF5PLUGIN_VERSION,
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
        try:
            DISK_L2_CACHE.shutdown(timeout=2.0)
        except Exception:
            pass
        store.close_all()


if __name__ == "__main__":
    main()
