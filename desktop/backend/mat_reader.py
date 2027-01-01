"""
Universal zero-SciPy MATLAB `.mat` reader for Pelagic.
Supports BOTH:
  1) MATLAB v7.3 (HDF5) via netCDF4.Dataset — lazy multi-GB hyperslab slicing, zero RAM bloat,
     nested struct group flattening, automatic #refs# / #subsystem# / sparse {data,ir,jc} filtering.
  2) MATLAB Level 5 (v5/v6/v7) & Level 4 binary `.mat` via a clean pure-Python + NumPy + zlib
     parser — handles miCOMPRESSED, little/big endian, numeric/logical/char/struct/struct-array,
     and skips huge mxSPARSE / mxCELL objects cleanly without OOM or SciPy binary bloat.

Automatically discovers geographic/vertical/temporal coordinates (1D vectors, 3D meshgrids,
2D curvilinear arrays, `grd.*`/`grid.*` structs), infers canonical global grids when coordinate
arrays are absent (e.g., `(91, 180)`, `(180, 360)`), transposes arrays into canonical
`[..., time/depth, lat, lon]` layout, and exposes a NetCDF-compatible Dataset wrapper so every
Pelagic endpoint (Sphere, Flat, 3D Volume, Cross-Section, Temporal, PointProbe, Export) works
identically on `.mat` and `.nc` files.
"""

from __future__ import annotations

import math
import os
import re
import struct
import zlib
from typing import Any

import netCDF4 as nc
import numpy as np


# ---------------------------------------------------------------------------
# Magic-Byte Detection
# ---------------------------------------------------------------------------

def is_mat_file(file_path: str) -> bool:
    return file_path.lower().endswith(".mat")


def is_mat_v73_hdf5(file_path: str) -> bool:
    try:
        with open(file_path, "rb") as fp:
            hdr = fp.read(520)
        if hdr[:8] == b"\x89HDF\r\n\x1a\n":
            return True
        if len(hdr) >= 520 and hdr[512:520] == b"\x89HDF\r\n\x1a\n":
            return True
        if b"MATLAB 7.3" in hdr[:128]:
            return True
    except OSError:
        pass
    return False


# ---------------------------------------------------------------------------
# Pure-Python + NumPy + zlib MATLAB Level 5 (v5/v6/v7) & Level 4 Parser
# ---------------------------------------------------------------------------

_MI_INT8 = 1
_MI_UINT8 = 2
_MI_INT16 = 3
_MI_UINT16 = 4
_MI_INT32 = 5
_MI_UINT32 = 6
_MI_SINGLE = 7
_MI_DOUBLE = 9
_MI_INT64 = 12
_MI_UINT64 = 13
_MI_MATRIX = 14
_MI_COMPRESSED = 15
_MI_UTF8 = 16
_MI_UTF16 = 17
_MI_UTF32 = 18

_MX_CELL_CLASS = 1
_MX_STRUCT_CLASS = 2
_MX_OBJECT_CLASS = 3
_MX_CHAR_CLASS = 4
_MX_SPARSE_CLASS = 5
_MX_DOUBLE_CLASS = 6
_MX_SINGLE_CLASS = 7
_MX_INT8_CLASS = 8
_MX_UINT8_CLASS = 9
_MX_INT16_CLASS = 10
_MX_UINT16_CLASS = 11
_MX_INT32_CLASS = 12
_MX_UINT32_CLASS = 13
_MX_INT64_CLASS = 14
_MX_UINT64_CLASS = 15

_MI_NUMPY_DTYPE = {
    _MI_INT8: "i1",
    _MI_UINT8: "u1",
    _MI_INT16: "i2",
    _MI_UINT16: "u2",
    _MI_INT32: "i4",
    _MI_UINT32: "u4",
    _MI_SINGLE: "f4",
    _MI_DOUBLE: "f8",
    _MI_INT64: "i8",
    _MI_UINT64: "u8",
}

_MX_NUMPY_DTYPE = {
    _MX_DOUBLE_CLASS: np.float64,
    _MX_SINGLE_CLASS: np.float32,
    _MX_INT8_CLASS: np.int8,
    _MX_UINT8_CLASS: np.uint8,
    _MX_INT16_CLASS: np.int16,
    _MX_UINT16_CLASS: np.uint16,
    _MX_INT32_CLASS: np.int32,
    _MX_UINT32_CLASS: np.uint32,
    _MX_INT64_CLASS: np.int64,
    _MX_UINT64_CLASS: np.uint64,
}


def _pad8(n: int) -> int:
    return (n + 7) & ~7


def _read_tag(buf: memoryview, pos: int, endian: str) -> tuple[int, int, int, int]:
    """Read a MAT v5 data element tag (regular or small-data-element).
    Returns (dtype, nbytes, data_start, next_pos)."""
    if pos + 8 > len(buf):
        raise EOFError("Truncated MAT v5 tag")
    word0 = struct.unpack_from(endian + "I", buf, pos)[0]
    upper = (word0 >> 16) & 0xFFFF
    if upper != 0:
        # Small data element format: upper 2 bytes = nbytes (<=4), lower 2 bytes = dtype
        dtype = word0 & 0xFFFF
        nbytes = upper
        return dtype, nbytes, pos + 4, pos + 8
    dtype = word0
    nbytes = struct.unpack_from(endian + "I", buf, pos + 4)[0]
    data_start = pos + 8
    next_pos = data_start + _pad8(nbytes)
    return dtype, nbytes, data_start, next_pos


def _decode_numeric_subelem(buf: memoryview, pos: int, endian: str) -> tuple[np.ndarray, int]:
    dtype, nbytes, dstart, next_pos = _read_tag(buf, pos, endian)
    dt_code = _MI_NUMPY_DTYPE.get(dtype)
    if dt_code is None:
        return np.empty(0, dtype=np.float64), next_pos
    dt = np.dtype(endian + dt_code)
    count = nbytes // dt.itemsize
    # Zero-copy read-only view into buf (callers convert/copy only when dtype/endian differs)
    arr = np.frombuffer(buf[dstart : dstart + count * dt.itemsize], dtype=dt)
    return arr, next_pos


def _decode_string_subelem(buf: memoryview, pos: int, endian: str) -> tuple[str, int]:
    """Decode MAT v5 string/name sub-elements supporting miINT8/miUINT8/miUTF8/miUTF16/miUTF32."""
    dtype, nbytes, dstart, next_pos = _read_tag(buf, pos, endian)
    raw_b = bytes(buf[dstart : dstart + nbytes])
    if dtype in (_MI_INT8, _MI_UINT8, _MI_UTF8):
        text = raw_b.decode("utf-8", errors="ignore")
    elif dtype in (_MI_UINT16, _MI_INT16, _MI_UTF16):
        enc = "utf-16-le" if endian == "<" else "utf-16-be"
        text = raw_b.decode(enc, errors="ignore")
    elif dtype in (_MI_UINT32, _MI_INT32, _MI_UTF32):
        enc = "utf-32-le" if endian == "<" else "utf-32-be"
        text = raw_b.decode(enc, errors="ignore")
    else:
        text = raw_b.decode("utf-8", errors="ignore")
    return text.replace("\x00", "").strip(), next_pos


def _parse_mi_matrix(
    buf: memoryview,
    start: int,
    end: int,
    endian: str,
    prefix: str = "",
    out: dict[str, np.ndarray] | None = None,
    skipped: list[str] | None = None,
    max_array_bytes: int = 1024 * 1024 * 1024,
) -> tuple[str, Any]:
    """Recursively parse a single miMATRIX payload into flattened numeric NumPy arrays."""
    if out is None:
        out = {}
    if skipped is None:
        skipped = []
    pos = start
    if pos + 16 > end:
        return "", None

    # 1) Array flags (2 x uint32)
    flags_arr, pos = _decode_numeric_subelem(buf, pos, endian)
    if flags_arr.size < 1:
        return "", None
    flags0 = int(flags_arr[0])
    mx_class = flags0 & 0xFF
    is_complex = bool(flags0 & 0x0800)
    is_logical = bool(flags0 & 0x0200)

    # 2) Dimensions array (int32)
    dims_arr, pos = _decode_numeric_subelem(buf, pos, endian)
    dims = tuple(int(d) for d in dims_arr.tolist()) if dims_arr.size else ()

    # 3) Array name (supports miINT8 / miUINT8 / miUTF8 / miUTF16 / miUTF32)
    raw_name, pos = _decode_string_subelem(buf, pos, endian)
    full_name = f"{prefix}/{raw_name}" if (prefix and raw_name) else (raw_name or prefix)

    # Skip unsupported or gigantic sparse / object / char containers cleanly
    if mx_class == _MX_SPARSE_CLASS:
        if full_name:
            skipped.append(f"{full_name} (sparse {dims})")
        return raw_name, None
    if mx_class in (_MX_OBJECT_CLASS, _MX_CHAR_CLASS):
        return raw_name, None

    if mx_class == _MX_CELL_CLASS:
        # Unpack small cell arrays of numeric grids if <= 16 cells, skip huge cell containers
        n_cells = 1
        for d in dims:
            n_cells *= max(0, d)
        if n_cells == 0 or n_cells > 16:
            if full_name:
                skipped.append(f"{full_name} (cell {dims})")
            return raw_name, None
        for ci in range(n_cells):
            if pos + 8 > end:
                break
            dt, nb, ds_i, np_i = _read_tag(buf, pos, endian)
            if dt == _MI_MATRIX and nb > 0:
                _parse_mi_matrix(
                    buf, ds_i, min(end, ds_i + nb), endian,
                    prefix=f"{full_name}_{ci + 1}" if full_name else f"cell_{ci + 1}",
                    out=out, skipped=skipped, max_array_bytes=max_array_bytes,
                )
            pos = np_i
        return raw_name, None

    if mx_class == _MX_STRUCT_CLASS:
        # Field name length (int32)
        fnl_arr, pos = _decode_numeric_subelem(buf, pos, endian)
        if fnl_arr.size < 1:
            return raw_name, None
        fn_len = max(1, int(fnl_arr[0]))
        # Field names raw bytes
        fn_dt, fn_nb, fn_ds, pos = _read_tag(buf, pos, endian)
        raw_fn = bytes(buf[fn_ds : fn_ds + fn_nb])
        n_fields = fn_nb // fn_len
        field_names = [
            raw_fn[i * fn_len : (i + 1) * fn_len].split(b"\x00", 1)[0].decode("utf-8", errors="ignore").strip()
            for i in range(n_fields)
        ]
        n_elems = 1
        for d in dims:
            n_elems *= max(0, d)
        if n_elems == 0 or n_fields == 0:
            return raw_name, None
        # Cap struct-array explosion (e.g. u10(1,14) -> keep up to 24 entries cleanly)
        max_elems = min(n_elems, 24)
        for ei in range(n_elems):
            for fi in range(n_fields):
                if pos + 8 > end:
                    break
                dt, nb, ds_i, np_i = _read_tag(buf, pos, endian)
                if ei < max_elems and dt == _MI_MATRIX and nb > 0:
                    fname = field_names[fi] or f"field_{fi}"
                    if n_elems == 1:
                        child_prefix = f"{full_name}/{fname}" if full_name else fname
                    else:
                        child_prefix = f"{full_name}_{ei + 1}/{fname}" if full_name else f"{fname}_{ei + 1}"
                    _parse_mi_matrix(
                        buf, ds_i, min(end, ds_i + nb), endian,
                        prefix=child_prefix, out=out, skipped=skipped,
                        max_array_bytes=max_array_bytes,
                    )
                pos = np_i
        return raw_name, None

    if mx_class not in _MX_NUMPY_DTYPE:
        return raw_name, None

    total_elems = 1
    for d in dims:
        total_elems *= max(0, d)
    if total_elems <= 0:
        return raw_name, None
    target_np = np.uint8 if is_logical else _MX_NUMPY_DTYPE[mx_class]
    est_bytes = total_elems * np.dtype(target_np).itemsize
    if est_bytes > max_array_bytes:
        if full_name:
            skipped.append(f"{full_name} ({dims}, ~{est_bytes // (1024 * 1024)} MB)")
        return raw_name, None

    # 4) Real part
    if pos + 8 > end:
        return raw_name, None
    real_arr, pos = _decode_numeric_subelem(buf, pos, endian)
    if real_arr.size != total_elems:
        return raw_name, None
    # Convert to native byte order & exact target MATLAB class (v5 stores compressed smaller integer types).
    # For large float64 scientific volumes (>128 MB, e.g. WOA18 180x360x102x12 = 635 MB),
    # downcast directly to float32 to halve RAM usage with zero visual loss.
    if target_np is np.float64 and est_bytes > 128 * 1024 * 1024:
        real_arr = np.ascontiguousarray(real_arr, dtype=np.float32)
    elif real_arr.dtype != np.dtype(target_np):
        real_arr = real_arr.astype(target_np, copy=False)
    else:
        native_dt = real_arr.dtype.newbyteorder("=")
        if real_arr.dtype != native_dt:
            real_arr = np.ascontiguousarray(real_arr.astype(native_dt, copy=False))
    # MATLAB stores arrays in Fortran column-major order!
    arr = np.reshape(real_arr, dims, order="F")
    if is_complex and pos + 8 <= end:
        # Skip imaginary part (use real part for scalar scientific visualization)
        _imag_arr, pos = _decode_numeric_subelem(buf, pos, endian)
    if full_name:
        out[full_name] = arr
    return raw_name, arr


def _parse_mat_v4(data: bytes) -> dict[str, np.ndarray]:
    """Parse legacy MATLAB Level 4 binary `.mat` files."""
    out: dict[str, np.ndarray] = {}
    pos = 0
    n = len(data)
    while pos + 20 <= n:
        mopt, mrows, ncols, imagf, namelen = struct.unpack_from("<5I", data, pos)
        endian = "<"
        if mopt > 4096:
            mopt, mrows, ncols, imagf, namelen = struct.unpack_from(">5I", data, pos)
            endian = ">"
        if namelen <= 0 or namelen > 256 or mrows > 100_000_000 or ncols > 100_000_000:
            break
        pos += 20
        name = data[pos : pos + namelen].split(b"\x00", 1)[0].decode("utf-8", errors="ignore").strip()
        pos += namelen
        p_digit = (mopt // 10) % 10
        t_digit = mopt % 10
        dt_map = {0: "f8", 1: "f4", 2: "i4", 3: "i2", 4: "u2", 5: "u1"}
        dt_code = dt_map.get(p_digit)
        if dt_code is None:
            break
        dt = np.dtype(endian + dt_code)
        count = mrows * ncols
        nbytes = count * dt.itemsize
        if pos + nbytes > n:
            break
        if t_digit == 0 and name:
            arr = np.frombuffer(data, dtype=dt, count=count, offset=pos)
            native_dt = arr.dtype.newbyteorder("=")
            if arr.dtype != native_dt:
                arr = arr.astype(native_dt, copy=False)
            arr = arr.reshape((mrows, ncols), order="F")
            out[name] = arr
        pos += nbytes
        if imagf:
            pos += nbytes
    return out


def load_mat_v5_v4(file_path: str) -> tuple[dict[str, np.ndarray], dict[str, Any], list[str]]:
    """Load MATLAB Level 5 (v5/v6/v7) or Level 4 `.mat` into flattened NumPy arrays."""
    file_size = os.path.getsize(file_path)
    if file_size > 1536 * 1024 * 1024:
        raise ValueError(
            f"Legacy MATLAB v5 file ({file_size // (1024 * 1024)} MB) exceeds 1.5 GB in-memory parser limit. "
            "Save as MATLAB v7.3 (-v7.3) or NetCDF4 for lazy out-of-core slicing."
        )
    with open(file_path, "rb") as fp:
        raw = fp.read()

    if len(raw) < 128:
        raise ValueError("File is too small to be a valid MATLAB .mat file")

    header_text = raw[:116].decode("latin1", errors="replace").strip()
    endian_marker = raw[126:128]
    if endian_marker == b"IM":
        endian = "<"
    elif endian_marker == b"MI":
        endian = ">"
    else:
        # Fallback: try MAT v4
        v4_arrays = _parse_mat_v4(raw)
        if v4_arrays:
            return v4_arrays, {"format": "MATLAB Level 4 (.mat)"}, []
        raise ValueError("Unrecognized MATLAB .mat header (neither v7.3 HDF5 nor v5/v4 MAT)")

    out: dict[str, np.ndarray] = {}
    skipped: list[str] = []
    mv = memoryview(raw)
    pos = 128
    total = len(raw)
    while pos + 8 <= total:
        dtype, nbytes, dstart, next_pos = _read_tag(mv, pos, endian)
        if nbytes == 0:
            pos = next_pos
            continue
        if dtype == _MI_COMPRESSED:
            comp_end = min(total, dstart + nbytes)
            try:
                decomp = zlib.decompress(mv[dstart:comp_end])
            except Exception as exc:
                skipped.append(f"<corrupt zlib block @ {pos}: {exc}>")
                pos = dstart + nbytes  # miCOMPRESSED is NOT 8-byte padded per MATLAB spec!
                continue
            dmv = memoryview(decomp)
            if len(dmv) >= 8:
                mdt, mnb, mds, _ = _read_tag(dmv, 0, endian)
                if mdt == _MI_MATRIX:
                    _parse_mi_matrix(dmv, mds, min(len(dmv), mds + mnb), endian, "", out, skipped)
            # Per MathWorks MAT-file Level 5 specification, miCOMPRESSED elements are NOT padded to 8 bytes
            pos = comp_end
        elif dtype == _MI_MATRIX:
            _parse_mi_matrix(mv, dstart, min(total, dstart + nbytes), endian, "", out, skipped)
            pos = next_pos
        else:
            pos = next_pos

    gattrs = {
        "format": "MATLAB Level 5 (.mat)",
        "matlab_header": header_text[:116],
    }
    if skipped:
        gattrs["pelagic_mat_skipped"] = "; ".join(skipped[:8])
    return out, gattrs, skipped


# ---------------------------------------------------------------------------
# Universal Semantic Axis / Coordinate Inference for MATLAB `.mat` Files
# ---------------------------------------------------------------------------

_LAT_NAME_RE = re.compile(r"(^|[/_])(lat|lats|latitude|ylat|yt|yu|yv|nav_lat|lat_rho)($|[/_])", re.IGNORECASE)
_LON_NAME_RE = re.compile(r"(^|[/_])(lon|lons|longitude|xlon|xt|xu|xv|nav_lon|lon_rho)($|[/_])", re.IGNORECASE)
_DEPTH_NAME_RE = re.compile(r"(^|[/_])(depth|depths|dep|pres|pres_std|pressure|zt|zw|z|lev|level)($|[/_])", re.IGNORECASE)
_TIME_NAME_RE = re.compile(r"(^|[/_])(time|tt|t|yr|yrs|year|years|tyear|tyr|yyyymm|date|datenum|month|mon|time_raw)($|[/_])", re.IGNORECASE)

# Standard oceanography/climate global grid dimensions: (nlat, nlon) -> (lat_start, lat_end, lon_start, lon_end)
_STANDARD_GLOBAL_GRIDS: dict[tuple[int, int], tuple[float, float, float, float]] = {
    (91, 180): (-90.0, 90.0, 1.0, 359.0),
    (90, 180): (-89.0, 89.0, 1.0, 359.0),
    (45, 90): (-88.0, 88.0, 2.0, 358.0),
    (46, 90): (-90.0, 90.0, 2.0, 358.0),
    (180, 360): (-89.5, 89.5, 0.5, 359.5),
    (181, 360): (-90.0, 90.0, 0.5, 359.5),
    (360, 720): (-89.75, 89.75, 0.25, 359.75),
    (361, 720): (-90.0, 90.0, 0.25, 359.75),
    (720, 1440): (-89.875, 89.875, 0.125, 359.875),
    (721, 1440): (-90.0, 90.0, 0.125, 359.875),
}


def _extract_1d_from_meshgrid(arr: Any) -> tuple[int, np.ndarray] | None:
    """If a 2D/3D numeric array (NumPy ndarray or lazy HDF5/netCDF4 Variable) varies along
    exactly one axis (meshgrid), return (axis, 1d_vector)."""
    ndim = getattr(arr, "ndim", 0)
    size = getattr(arr, "size", 0)
    if ndim < 2 or ndim > 3 or size == 0:
        return None
    shape = tuple(int(s) for s in arr.shape)

    def _read_1d(sl_t: tuple[Any, ...]) -> np.ndarray:
        raw = arr[sl_t]
        if np.ma.isMaskedArray(raw):
            return np.asarray(np.ma.filled(raw, np.nan), dtype=np.float64).ravel()
        return np.asarray(raw, dtype=np.float64).ravel()

    for ax in range(ndim):
        if shape[ax] < 2:
            continue
        sl = [0] * ndim
        sl[ax] = slice(None)
        vec = _read_1d(tuple(sl))
        if not np.any(np.isfinite(vec)):
            continue
        # Compare against a few slices along other axes
        consistent = True
        for other_ax in range(ndim):
            if other_ax == ax or shape[other_ax] < 2:
                continue
            sl2 = list(sl)
            sl2[other_ax] = shape[other_ax] // 2
            vec2 = _read_1d(tuple(sl2))
            both = np.isfinite(vec) & np.isfinite(vec2)
            if np.any(both) and float(np.max(np.abs(vec[both] - vec2[both]))) > 1e-4:
                consistent = False
                break
        if consistent and float(np.nanmax(vec) - np.nanmin(vec)) > 1e-6:
            return ax, vec
    return None


# MATLAB datenum(1970, 1, 1) == 719529 (1-based days since 0000-01-00).
# Converting datenum -> (vec - 719529.0) with "days since 1970-01-01 00:00:00" eliminates
# the +1 day offset against CF "days since 0000-01-01" in nc_server.py & oceanAnalytics.ts!
_MATLAB_DATENUM_UNIX_EPOCH = 719529.0


def _is_matlab_datenum(vec: np.ndarray) -> bool:
    fin = vec[np.isfinite(vec)]
    if fin.size == 0:
        return False
    vmin, vmax = float(fin.min()), float(fin.max())
    return vmin >= 600000.0 and vmax <= 850000.0


def _normalize_time_coord(vec: np.ndarray, name: str) -> tuple[np.ndarray, str | None]:
    """Normalize time coordinate values & CF units, converting MATLAB datenum to exact Unix-epoch CF days."""
    if _is_matlab_datenum(vec):
        return np.asarray(vec, dtype=np.float64) - _MATLAB_DATENUM_UNIX_EPOCH, "days since 1970-01-01 00:00:00"
    return np.asarray(vec, dtype=np.float64), _infer_time_units(vec, name)


def _infer_time_units(vec: np.ndarray, name: str) -> str | None:
    fin = vec[np.isfinite(vec)]
    if fin.size == 0:
        return None
    vmin, vmax = float(fin.min()), float(fin.max())
    # MATLAB datenum (1700..2200 -> ~620915..803534): normalized via _normalize_time_coord using base 719529
    if vmin >= 600000.0 and vmax <= 850000.0:
        return "days since 1970-01-01 00:00:00"
    # Decimal years or integer years (e.g. eSST_obs_1749_2023.mat [1749.0 .. 2023.333], SOCAT tyear)
    if vmin >= 1650.0 and vmax <= 2200.0:
        return "years since 0000-01-01"
    # Packed YYYYMM (e.g. 200101..201012)
    if vmin >= 180001.0 and vmax <= 219912.0 and np.all(fin == np.floor(fin)):
        return None  # nc_server _decode_time_values auto-decodes packed YYYYMM when units empty
    if "month" in name.lower() and vmin >= 1 and vmax <= 12:
        return "Month of year"
    return None


def _hdf5_complex_real_field(dt: Any) -> str | None:
    """Detect MATLAB v7.3 HDF5 compound complex dtype (e.g. [('real', '<f8'), ('imag', '<f8')]).
    Returns the exact field name of the real part, or None."""
    if not isinstance(dt, np.dtype) or not dt.names:
        return None
    low_to_orig = {nm.lower(): nm for nm in dt.names}
    if "real" in low_to_orig and "imag" in low_to_orig:
        rf = low_to_orig["real"]
        imf = low_to_orig["imag"]
        if np.issubdtype(dt.fields[rf][0], np.number) and np.issubdtype(dt.fields[imf][0], np.number):
            return rf
    return None


class _MatComplexRealSource:
    """Lazy HDF5 adapter exposing the real part of a MATLAB v7.3 complex compound dataset as float32."""

    def __init__(self, vobj: Any, real_field: str) -> None:
        self._vobj = vobj
        self._real_field = real_field
        self.shape = tuple(int(s) for s in vobj.shape)
        self.ndim = len(self.shape)
        self.size = int(vobj.size)
        self.dtype = np.dtype(np.float32)

    def chunking(self) -> Any:
        try:
            return self._vobj.chunking()
        except Exception:
            return "contiguous"

    def filters(self) -> Any:
        try:
            return self._vobj.filters()
        except Exception:
            return None

    def set_auto_maskandscale(self, flag: bool) -> None:
        try:
            self._vobj.set_auto_maskandscale(flag)
        except Exception:
            pass

    def __getitem__(self, key: Any) -> np.ndarray:
        raw = self._vobj[key]
        if np.ma.isMaskedArray(raw):
            mask = np.ma.getmaskarray(raw)
            re_part = np.asarray(raw.data[self._real_field], dtype=np.float32).copy()
            re_part[mask] = np.nan
            return re_part
        return np.asarray(raw[self._real_field], dtype=np.float32)


class _MatDim:
    def __init__(self, length: int) -> None:
        self._len = int(length)

    def __len__(self) -> int:
        return self._len

    def isunlimited(self) -> bool:
        return False


class _MatVariable:
    """NetCDF4-Variable-compatible adapter wrapping either an in-memory NumPy array (v5/v4)
    or a lazy HDF5 netCDF4.Variable (v7.3) with optional axis permutation."""

    def __init__(
        self,
        name: str,
        dimensions: tuple[str, ...],
        source: Any,  # np.ndarray OR nc.Variable
        perm: tuple[int, ...] | None = None,
        attrs: dict[str, Any] | None = None,
        squeeze_1d: bool = False,
    ) -> None:
        self.name = name
        self.dimensions = dimensions
        self._source = source
        self._perm = perm
        self._squeeze_1d = squeeze_1d
        self._attrs: dict[str, Any] = dict(attrs or {})
        raw_shape = tuple(int(s) for s in source.shape)
        if squeeze_1d:
            self.shape = (int(np.prod(raw_shape)),)
        elif perm is not None:
            self.shape = tuple(raw_shape[p] for p in perm)
        else:
            self.shape = raw_shape
        self.ndim = len(self.shape)
        self.size = int(np.prod(self.shape)) if self.shape else 0
        self.dtype = np.dtype(source.dtype)

    def ncattrs(self) -> list[str]:
        return list(self._attrs.keys())

    def getncattr(self, key: str) -> Any:
        return self._attrs[key]

    def __getattr__(self, key: str) -> Any:
        if key in self._attrs:
            return self._attrs[key]
        raise AttributeError(key)

    def chunking(self) -> Any:
        if isinstance(self._source, np.ndarray):
            return "contiguous"
        try:
            ch = self._source.chunking()
            if isinstance(ch, (list, tuple)) and self._perm is not None and len(ch) == len(self._perm):
                return [int(ch[p]) for p in self._perm]
            return ch
        except Exception:
            return "contiguous"

    def filters(self) -> Any:
        if isinstance(self._source, np.ndarray):
            return None
        try:
            return self._source.filters()
        except Exception:
            return None

    def set_auto_maskandscale(self, _flag: bool) -> None:
        if not isinstance(self._source, np.ndarray):
            try:
                self._source.set_auto_maskandscale(_flag)
            except Exception:
                pass

    def __len__(self) -> int:
        return self.shape[0] if self.shape else 0

    def __getitem__(self, key: Any) -> np.ndarray:
        if self._squeeze_1d:
            full = np.asarray(self._source[:]).ravel()
            return full[key]

        if self._perm is None:
            return np.asarray(self._source[key])

        # Map canonical-order slice tuple back to raw storage axis order (lazy on HDF5!)
        if key is Ellipsis or key == slice(None):
            raw = np.asarray(self._source[:])
            return np.transpose(raw, self._perm)

        if not isinstance(key, tuple):
            key = (key,)
        # Pad trailing slices
        norm_key = list(key)
        while len(norm_key) < self.ndim:
            norm_key.append(slice(None))
        raw_ndim = len(self._perm)
        raw_key: list[Any] = [slice(None)] * raw_ndim
        kept_canonical_axes: list[int] = []
        for canon_ax, raw_ax in enumerate(self._perm):
            sel = norm_key[canon_ax]
            raw_key[raw_ax] = sel
            if not isinstance(sel, (int, np.integer)):
                kept_canonical_axes.append(canon_ax)
        raw_slice = np.asarray(self._source[tuple(raw_key)])
        # Determine permutation among surviving axes
        surviving_raw_axes = [ax for ax in range(raw_ndim) if not isinstance(raw_key[ax], (int, np.integer))]
        desired_raw_order = [self._perm[c_ax] for c_ax in kept_canonical_axes]
        if len(surviving_raw_axes) == len(desired_raw_order) and surviving_raw_axes != desired_raw_order:
            pos_map = {r_ax: i for i, r_ax in enumerate(surviving_raw_axes)}
            sub_perm = tuple(pos_map[r_ax] for r_ax in desired_raw_order)
            raw_slice = np.transpose(raw_slice, sub_perm)
        return raw_slice


class MatDatasetAdapter:
    """
    NetCDF4-Dataset-compatible wrapper over MATLAB `.mat` files (both v7.3 HDF5 and v5/v4).
    """

    def __init__(self, file_path: str, h5_ds: nc.Dataset | None = None) -> None:
        self.path = "/"
        self.parent = None
        self.groups: dict[str, Any] = {}
        self.dimensions: dict[str, _MatDim] = {}
        self.variables: dict[str, _MatVariable] = {}
        self._attrs: dict[str, Any] = {}
        self._h5_ds: nc.Dataset | None = None
        self._file_path = file_path

        if h5_ds is not None or is_mat_v73_hdf5(file_path):
            self._init_v73(file_path, h5_ds=h5_ds)
        else:
            self._init_v5_v4(file_path)

    def ncattrs(self) -> list[str]:
        return list(self._attrs.keys())

    def getncattr(self, key: str) -> Any:
        return self._attrs[key]

    def __getattr__(self, key: str) -> Any:
        if key in self._attrs:
            return self._attrs[key]
        raise AttributeError(key)

    def set_auto_maskandscale(self, flag: bool) -> None:
        if self._h5_ds is not None:
            try:
                self._h5_ds.set_auto_maskandscale(flag)
            except Exception:
                pass

    def close(self) -> None:
        if self._h5_ds is not None:
            try:
                self._h5_ds.close()
            except Exception:
                pass
            self._h5_ds = None
        self.variables.clear()

    def _init_v73(self, file_path: str, h5_ds: nc.Dataset | None = None) -> None:
        ds = h5_ds if h5_ds is not None else nc.Dataset(file_path, "r")
        self._h5_ds = ds
        self._attrs = {
            "format": "MATLAB v7.3 (HDF5)",
            "title": os.path.basename(file_path),
        }
        raw_sources: dict[str, Any] = {}

        def _walk(grp: nc.Dataset, prefix: str) -> None:
            vkeys = set(grp.variables.keys())
            # Skip MATLAB HDF5 sparse matrix groups ({data, ir, jc})
            if {"data", "ir", "jc"} <= vkeys and len(vkeys) <= 4:
                return
            for vn, vobj in grp.variables.items():
                if vn.startswith("#"):
                    continue
                if vobj.dtype is str or not isinstance(vobj.dtype, np.dtype):
                    continue
                # Skip uint16 MATLAB char arrays (tagged MATLAB_class == 'char')
                mclass = str(getattr(vobj, "MATLAB_class", "") or "").lower()
                if mclass in ("char", "cell", "object", "opaque", "function_handle"):
                    continue
                if vobj.ndim < 1 or vobj.size == 0:
                    continue
                key = f"{prefix}_{vn}" if prefix else vn
                if np.issubdtype(vobj.dtype, np.number):
                    raw_sources[key] = vobj
                else:
                    real_field = _hdf5_complex_real_field(vobj.dtype)
                    if real_field is not None:
                        raw_sources[key] = _MatComplexRealSource(vobj, real_field)
            for gn, sub in grp.groups.items():
                if gn.startswith("#"):
                    continue
                sub_prefix = f"{prefix}_{gn}" if prefix else gn
                _walk(sub, sub_prefix)

        _walk(ds, "")
        self._build_schema(raw_sources, is_hdf5_v73=True)

    def _init_v5_v4(self, file_path: str) -> None:
        arrays, gattrs, _skipped = load_mat_v5_v4(file_path)
        self._attrs = dict(gattrs)
        self._attrs.setdefault("title", os.path.basename(file_path))
        # Normalize nested '/' struct paths to safe flat variable names using '.' or '_'
        raw_sources: dict[str, Any] = {}
        for k, arr in arrays.items():
            clean_k = k.replace("/", "_")
            raw_sources[clean_k] = arr
        self._build_schema(raw_sources, is_hdf5_v73=False)

    def _build_schema(self, raw_sources: dict[str, Any], is_hdf5_v73: bool) -> None:
        """
        Inspect all numeric arrays in the .mat file, discover explicit 1D/2D/3D coordinates,
        infer standard global grids when coords are absent, and canonicalize every plottable
        array into `[..., time/depth, lat, lon]` order with clean dimension names & units.
        """
        # 1) Discover candidate 1D coordinate vectors & 2D/3D grid coordinate arrays
        lat_1d: dict[int, tuple[str, np.ndarray]] = {}
        lon_1d: dict[int, tuple[str, np.ndarray]] = {}
        depth_1d: dict[int, tuple[str, np.ndarray]] = {}
        time_1d: dict[int, tuple[str, np.ndarray, str | None]] = {}
        coord_2d_lat: dict[tuple[int, int], tuple[str, Any]] = {}
        coord_2d_lon: dict[tuple[int, int], tuple[str, Any]] = {}
        coord_source_keys: set[str] = set()

        def _is_1d_like(shape: tuple[int, ...]) -> bool:
            non_one = [s for s in shape if s > 1]
            return len(non_one) == 1 and non_one[0] >= 2

        for name, src in raw_sources.items():
            shape = tuple(int(s) for s in src.shape)
            total = int(np.prod(shape)) if shape else 0
            if total <= 1:
                continue

            if _is_1d_like(shape) and total <= 200_000:
                if _LAT_NAME_RE.search(name) and not _LON_NAME_RE.search(name):
                    vec = np.asarray(src[:], dtype=np.float64).ravel()
                    fin = vec[np.isfinite(vec)]
                    if fin.size >= 2 and float(fin.min()) >= -90.5 and float(fin.max()) <= 90.5:
                        lat_1d.setdefault(vec.size, (name, vec))
                        coord_source_keys.add(name)
                        continue
                if _LON_NAME_RE.search(name) and not _LAT_NAME_RE.search(name):
                    vec = np.asarray(src[:], dtype=np.float64).ravel()
                    fin = vec[np.isfinite(vec)]
                    if fin.size >= 2 and float(fin.min()) >= -365.0 and float(fin.max()) <= 365.0:
                        lon_1d.setdefault(vec.size, (name, vec))
                        coord_source_keys.add(name)
                        continue
                if _DEPTH_NAME_RE.search(name):
                    vec = np.asarray(src[:], dtype=np.float64).ravel()
                    if np.any(np.isfinite(vec)):
                        depth_1d.setdefault(vec.size, (name, vec))
                        coord_source_keys.add(name)
                        continue
                if _TIME_NAME_RE.search(name):
                    vec = np.asarray(src[:], dtype=np.float64).ravel()
                    if np.any(np.isfinite(vec)):
                        vec_norm, tu = _normalize_time_coord(vec, name)
                        time_1d.setdefault(vec_norm.size, (name, vec_norm, tu))
                        coord_source_keys.add(name)
                        continue

            # 2D lat/lon grids (e.g. Argo_TSD_clima lats(1599, 3599), lons(1599, 3599))
            if len(shape) == 2 and min(shape) >= 8 and total <= 20_000_000:
                if _LAT_NAME_RE.search(name) and not _LON_NAME_RE.search(name):
                    coord_2d_lat[shape] = (name, src)
                    coord_source_keys.add(name)
                    continue
                if _LON_NAME_RE.search(name) and not _LAT_NAME_RE.search(name):
                    coord_2d_lon[shape] = (name, src)
                    coord_source_keys.add(name)
                    continue

            # 3D rectilinear meshgrid coordinates (e.g. WOA09.mat LON/LAT/DEPTH (180,360,33), BOTH v5 & v7.3 HDF5!)
            if len(shape) == 3 and total <= 20_000_000:
                if _LAT_NAME_RE.search(name) and not _LON_NAME_RE.search(name):
                    ext = _extract_1d_from_meshgrid(src)
                    if ext is not None:
                        _, vec = ext
                        fin = vec[np.isfinite(vec)]
                        if fin.size >= 2 and float(fin.min()) >= -90.5 and float(fin.max()) <= 90.5:
                            lat_1d.setdefault(vec.size, (name, vec))
                            coord_source_keys.add(name)
                            continue
                if _LON_NAME_RE.search(name) and not _LAT_NAME_RE.search(name):
                    ext = _extract_1d_from_meshgrid(src)
                    if ext is not None:
                        _, vec = ext
                        fin = vec[np.isfinite(vec)]
                        if fin.size >= 2 and float(fin.min()) >= -365.0 and float(fin.max()) <= 365.0:
                            lon_1d.setdefault(vec.size, (name, vec))
                            coord_source_keys.add(name)
                            continue
                if _DEPTH_NAME_RE.search(name):
                    ext = _extract_1d_from_meshgrid(src)
                    if ext is not None:
                        _, vec = ext
                        depth_1d.setdefault(vec.size, (name, vec))
                        coord_source_keys.add(name)
                        continue

        # Also inspect 2D lat/lon grids: if rectilinear (varying cleanly along 1 axis), extract 1D coords!
        rectilinear_2d_shapes: set[tuple[int, int]] = set()
        rect_axis_hints: dict[tuple[int, int], tuple[int, int]] = {}
        for sh2, (lat_k, lat_src) in list(coord_2d_lat.items()):
            if sh2 not in coord_2d_lon:
                continue
            lon_k, lon_src = coord_2d_lon[sh2]
            try:
                # Sample 2 rows and 2 cols (instant even on 4.4 GB HDF5!)
                r0 = np.asarray(lat_src[0, :], dtype=np.float64)
                r_mid = np.asarray(lat_src[sh2[0] // 2, :], dtype=np.float64)
                c0 = np.asarray(lat_src[:, 0], dtype=np.float64)
                c_mid = np.asarray(lat_src[:, sh2[1] // 2], dtype=np.float64)
                # Check if lat varies along axis 0 (constant across cols) or axis 1 (constant across rows)
                lat_along_0 = float(np.nanmax(np.abs(c0 - c_mid))) < 1e-4 and float(np.nanmax(c0) - np.nanmin(c0)) > 1e-4
                lat_along_1 = float(np.nanmax(np.abs(r0 - r_mid))) < 1e-4 and float(np.nanmax(r0) - np.nanmin(r0)) > 1e-4
                lr0 = np.asarray(lon_src[0, :], dtype=np.float64)
                lr_mid = np.asarray(lon_src[sh2[0] // 2, :], dtype=np.float64)
                lc0 = np.asarray(lon_src[:, 0], dtype=np.float64)
                lc_mid = np.asarray(lon_src[:, sh2[1] // 2], dtype=np.float64)
                lon_along_1 = float(np.nanmax(np.abs(lr0 - lr_mid))) < 1e-4 and float(np.nanmax(lr0) - np.nanmin(lr0)) > 1e-4
                lon_along_0 = float(np.nanmax(np.abs(lc0 - lc_mid))) < 1e-4 and float(np.nanmax(lc0) - np.nanmin(lc0)) > 1e-4
                if lat_along_0 and lon_along_1:
                    lat_1d.setdefault(c0.size, (lat_k, c0))
                    lon_1d.setdefault(lr0.size, (lon_k, lr0))
                    rectilinear_2d_shapes.add(sh2)
                    rect_axis_hints[sh2] = (0, 1)
                elif lat_along_1 and lon_along_0:
                    lat_1d.setdefault(r0.size, (lat_k, r0))
                    lon_1d.setdefault(lc0.size, (lon_k, lc0))
                    rectilinear_2d_shapes.add(sh2)
                    rect_axis_hints[sh2] = (1, 0)
            except Exception:
                pass

        # Track created canonical dimensions & coordinate variables
        dim_coord_registered: dict[str, np.ndarray] = {}

        def _ensure_dim(dname: str, length: int, coord_vec: np.ndarray | None = None, units: str | None = None) -> str:
            base = dname
            if base in self.dimensions and len(self.dimensions[base]) != length:
                base = f"{dname}_{length}"
            if base not in self.dimensions:
                self.dimensions[base] = _MatDim(length)
            if coord_vec is not None and base not in self.variables and coord_vec.size == length:
                c_attrs: dict[str, Any] = {}
                if units:
                    c_attrs["units"] = units
                self.variables[base] = _MatVariable(
                    base, (base,), np.ascontiguousarray(coord_vec, dtype=np.float64), attrs=c_attrs
                )
                dim_coord_registered[base] = coord_vec
            return base

        # Register 2D curvilinear coords if any non-rectilinear ones remain:
        # sh2 -> (lat_var_name, lon_var_name, dy_dim_name, dx_dim_name)
        curv_2d_pairs: dict[tuple[int, int], tuple[str, str, str, str]] = {}
        for sh2, (lat_k, lat_src) in coord_2d_lat.items():
            if sh2 in coord_2d_lon and sh2 not in rectilinear_2d_shapes:
                lon_k, lon_src = coord_2d_lon[sh2]
                dy = _ensure_dim(f"y_{sh2[0]}", sh2[0])
                dx = _ensure_dim(f"x_{sh2[1]}", sh2[1])
                self.variables[lat_k] = _MatVariable(lat_k, (dy, dx), lat_src, attrs={"units": "degrees_north"})
                self.variables[lon_k] = _MatVariable(lon_k, (dy, dx), lon_src, attrs={"units": "degrees_east"})
                curv_2d_pairs[sh2] = (lat_k, lon_k, dy, dx)

        # Reserved canonical 1D coordinate names so a 2D/3D data variable named e.g. `depth` or `time`
        # NEVER overwrites or shadows a genuine 1D coordinate variable!
        reserved_1d_coord_names: set[str] = set()
        if lat_1d:
            reserved_1d_coord_names.add("lat")
        if lon_1d:
            reserved_1d_coord_names.add("lon")
        if depth_1d:
            reserved_1d_coord_names.add("depth")
        if time_1d:
            reserved_1d_coord_names.add("time")

        # 2) Build canonical NetCDF-like variables for every data array
        for name, src in raw_sources.items():
            if name in coord_source_keys:
                continue
            raw_shape = tuple(int(s) for s in src.shape)
            ndim = len(raw_shape)
            if ndim == 0 or int(np.prod(raw_shape)) <= 1:
                continue

            extra_var_attrs: dict[str, Any] = {}
            if isinstance(src, _MatComplexRealSource):
                extra_var_attrs["pelagic_complex_part"] = "real (extracted from MATLAB v7.3 complex compound dtype)"

            # Squeeze 1D-like vectors (e.g. GLODAPv2 (1381248, 1)) cleanly as 1D
            if _is_1d_like(raw_shape):
                n1 = int(np.prod(raw_shape))
                dname = _ensure_dim(f"n_{n1}", n1)
                out_name = name
                if out_name in dim_coord_registered or out_name in reserved_1d_coord_names:
                    out_name = f"{name}_data"
                    extra_var_attrs["original_mat_name"] = name
                self.variables[out_name] = _MatVariable(out_name, (dname,), src, squeeze_1d=True, attrs=extra_var_attrs)
                continue

            # Match axes against known lat / lon / depth / time lengths
            lat_ax: int | None = None
            lon_ax: int | None = None
            depth_ax: int | None = None
            time_ax: int | None = None
            curv_y_ax: int | None = None
            curv_x_ax: int | None = None
            curv_match: tuple[str, str, str, str] | None = None
            inferred_global = False
            inferred_lat_vec: np.ndarray | None = None
            inferred_lon_vec: np.ndarray | None = None

            used: set[int] = set()
            # Priority 1: explicit 1D lat & lon coordinate match (distinct sizes first)
            for ax, sz in enumerate(raw_shape):
                if lat_ax is None and sz in lat_1d and sz not in lon_1d:
                    lat_ax = ax
                    used.add(ax)
                elif lon_ax is None and sz in lon_1d and sz not in lat_1d:
                    lon_ax = ax
                    used.add(ax)
            # Handle square or ambiguous lat/lon sizes:
            # - If a 2D rectilinear meshgrid hint exists for (sz, sz), follow its exact orientation.
            # - For MATLAB v7.3 HDF5 (reversed Fortran axis order), MATLAB (lat, lon) is stored as (lon, lat),
            #   so assign lon_ax to the earlier HDF5 axis and lat_ax to the later HDF5 axis.
            ambig_axes = [ax for ax in range(ndim) if ax not in used and raw_shape[ax] in lat_1d and raw_shape[ax] in lon_1d]
            if lat_ax is None and lon_ax is None and len(ambig_axes) >= 2:
                a0, a1 = ambig_axes[-2], ambig_axes[-1]
                sq_key = (raw_shape[a0], raw_shape[a1])
                if sq_key in rect_axis_hints:
                    hint_lat, hint_lon = rect_axis_hints[sq_key]
                    lat_ax = a0 if hint_lat == 0 else a1
                    lon_ax = a1 if hint_lon == 1 else a0
                elif is_hdf5_v73:
                    # HDF5 reverses MATLAB (lat, lon) -> (lon, lat)
                    lon_ax, lat_ax = a0, a1
                else:
                    lat_ax, lon_ax = a0, a1
                used.add(lat_ax)
                used.add(lon_ax)
            else:
                for ax, sz in enumerate(raw_shape):
                    if ax in used:
                        continue
                    if lat_ax is None and sz in lat_1d:
                        lat_ax = ax
                        used.add(ax)
                    elif lon_ax is None and sz in lon_1d:
                        lon_ax = ax
                        used.add(ax)

            # Priority 1b: match 2D curvilinear coordinate pairs (curv_2d_pairs)
            if lat_ax is None and lon_ax is None and curv_2d_pairs:
                for (ny_c, nx_c), c_meta in curv_2d_pairs.items():
                    found_pair = False
                    # Prefer direct (ny_c, nx_c) axis pair (scanning from trailing axes)
                    for i in range(ndim - 1, -1, -1):
                        if i in used or raw_shape[i] != ny_c:
                            continue
                        for j in range(ndim - 1, -1, -1):
                            if j == i or j in used or raw_shape[j] != nx_c:
                                continue
                            if i < j:
                                curv_y_ax, curv_x_ax = i, j
                                curv_match = c_meta
                                used.add(i)
                                used.add(j)
                                found_pair = True
                                break
                        if found_pair:
                            break
                    if not found_pair:
                        # Also match transposed (nx_c, ny_c) pair
                        for i in range(ndim - 1, -1, -1):
                            if i in used or raw_shape[i] != ny_c:
                                continue
                            for j in range(ndim - 1, -1, -1):
                                if j == i or j in used or raw_shape[j] != nx_c:
                                    continue
                                curv_y_ax, curv_x_ax = i, j
                                curv_match = c_meta
                                used.add(i)
                                used.add(j)
                                found_pair = True
                                break
                            if found_pair:
                                break
                    if found_pair:
                        break

            # Priority 2: infer standard global grid (91x180, 180x360, etc.) if no explicit/curvilinear coords matched
            if lat_ax is None and lon_ax is None and curv_match is None:
                for (nlat, nlon), (la0, la1, lo0, lo1) in _STANDARD_GLOBAL_GRIDS.items():
                    cand_lat = [i for i, s in enumerate(raw_shape) if s == nlat]
                    cand_lon = [i for i, s in enumerate(raw_shape) if s == nlon]
                    if cand_lat and cand_lon:
                        la_i = cand_lat[-1]
                        lo_i = next((i for i in reversed(cand_lon) if i != la_i), None)
                        if lo_i is not None:
                            lat_ax = la_i
                            lon_ax = lo_i
                            used.add(lat_ax)
                            used.add(lon_ax)
                            inferred_global = True
                            inferred_lat_vec = np.linspace(la0, la1, nlat, dtype=np.float64)
                            inferred_lon_vec = np.linspace(lo0, lo1, nlon, dtype=np.float64)
                            break

            # Match depth & time axes on remaining dimensions
            for ax, sz in enumerate(raw_shape):
                if ax in used:
                    continue
                if time_ax is None and sz in time_1d:
                    time_ax = ax
                    used.add(ax)
                elif depth_ax is None and sz in depth_1d:
                    depth_ax = ax
                    used.add(ax)

            # Build canonical axis permutation: [other..., time, depth, lat/curv_y, lon/curv_x]
            others = [ax for ax in range(ndim) if ax not in used]
            # For MATLAB v7.3 HDF5, unmatched multi-axis arrays are stored in reversed Fortran order:
            # reverse `others` when >= 2 axes are unmatched so MATLAB (row, col) orientation is restored.
            if is_hdf5_v73 and len(others) >= 2:
                others = list(reversed(others))

            canon_order: list[int] = []
            for ax in others:
                canon_order.append(ax)
            if time_ax is not None:
                canon_order.append(time_ax)
            if depth_ax is not None:
                canon_order.append(depth_ax)
            if curv_match is not None and curv_y_ax is not None and curv_x_ax is not None:
                canon_order.append(curv_y_ax)
                canon_order.append(curv_x_ax)
            elif lat_ax is not None and lon_ax is not None:
                canon_order.append(lat_ax)
                canon_order.append(lon_ax)
            else:
                if lat_ax is not None:
                    canon_order.append(lat_ax)
                if lon_ax is not None:
                    canon_order.append(lon_ax)

            perm = tuple(canon_order) if tuple(canon_order) != tuple(range(ndim)) else None

            dim_names: list[str] = []
            var_attrs: dict[str, Any] = dict(extra_var_attrs)
            for raw_ax in canon_order:
                sz = raw_shape[raw_ax]
                if curv_match is not None and raw_ax == curv_y_ax:
                    dim_names.append(curv_match[2])
                elif curv_match is not None and raw_ax == curv_x_ax:
                    dim_names.append(curv_match[3])
                elif raw_ax == lat_ax:
                    vec = inferred_lat_vec if inferred_global else lat_1d[sz][1]
                    dim_names.append(_ensure_dim("lat", sz, vec, "degrees_north"))
                elif raw_ax == lon_ax:
                    vec = inferred_lon_vec if inferred_global else lon_1d[sz][1]
                    dim_names.append(_ensure_dim("lon", sz, vec, "degrees_east"))
                elif raw_ax == depth_ax:
                    vec = depth_1d[sz][1]
                    dim_names.append(_ensure_dim("depth", sz, vec, "m"))
                elif raw_ax == time_ax:
                    _, vec, tu = time_1d[sz]
                    dim_names.append(_ensure_dim("time", sz, vec, tu))
                else:
                    # Heuristic label for unmatched 3rd axis on 3D global grids (e.g. DICant (91,180,24) -> depth/level)
                    if lat_ax is not None and lon_ax is not None and len(others) == 1:
                        if sz == 12:
                            dim_names.append(_ensure_dim("month", sz, np.arange(1, 13, dtype=np.float64), "Month of year"))
                        elif 2 <= sz <= 120:
                            dim_names.append(_ensure_dim("level", sz, np.arange(1, sz + 1, dtype=np.float64), "level"))
                        else:
                            dim_names.append(_ensure_dim("time", sz, np.arange(sz, dtype=np.float64), None))
                    else:
                        dim_names.append(_ensure_dim(f"dim_{raw_ax}_{sz}", sz))

            if curv_match is not None:
                var_attrs["coordinates"] = f"{curv_match[1]} {curv_match[0]}"
            if inferred_global:
                var_attrs["pelagic_inferred_grid"] = (
                    f"Inferred standard global grid ({raw_shape[lat_ax]}x{raw_shape[lon_ax]}) — no lat/lon arrays in .mat"
                )
            if is_hdf5_v73 and perm is not None:
                var_attrs["pelagic_mat_reordered"] = f"Transposed from MATLAB HDF5 {raw_shape} to canonical {tuple(raw_shape[p] for p in canon_order)}"

            # Prevent a 2D/3D data variable (e.g. seafloor bathymetry named `depth` or `time`)
            # from overwriting a genuine 1D coordinate array!
            out_var_name = name
            if out_var_name in dim_coord_registered or out_var_name.lower() in reserved_1d_coord_names:
                cand_name = f"{name}_data"
                suffix_i = 2
                while cand_name in self.variables:
                    cand_name = f"{name}_data_{suffix_i}"
                    suffix_i += 1
                var_attrs["original_mat_name"] = name
                out_var_name = cand_name

            self.variables[out_var_name] = _MatVariable(out_var_name, tuple(dim_names), src, perm=perm, attrs=var_attrs)

        # Ensure standalone 1D coord vars are also visible in metadata even if no data array matched them
        if not self.variables:
            for name, src in raw_sources.items():
                sh = tuple(int(s) for s in src.shape)
                if not sh or int(np.prod(sh)) <= 0:
                    continue
                dnames = tuple(_ensure_dim(f"dim_{i}_{s}", s) for i, s in enumerate(sh))
                self.variables[name] = _MatVariable(name, dnames, src)
