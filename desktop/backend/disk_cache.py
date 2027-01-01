#!/usr/bin/env python3
"""
Local NVMe / SSD Disk L2 Cache for Pelagic native NetCDF/HDF5/MAT backend.

Stores decoded, scaled, fillValue-masked, lon-wrapped contiguous float32/float64
array slabs on fast local storage (`.pgl2` binary files with a 64-byte CRC-protected
header) so subsequent playback, scrubbing, analytics, and future app launches bypass
slow HDF5 zlib decompression and remote network/SSHFS I/O while keeping RAM usage low.

Design invariants:
- 100% lossless bit-exact float32 / float64 storage (zero float16 overflow/underflow risk).
- Content-addressed keys incorporating source file path, size, mtime_ns, variable,
  lon-wrap signature, and slice bounds -> automatic invalidation if source file changes,
  and cross-session / cross-merge cache reuse.
- Atomic writes (temp file + os.replace) on a bounded background writer thread so
  interactive HTTP responses never stall on disk I/O and crashes never leave partial blobs.
- Active-reader refcounting prevents Windows WinError 32 / mid-read eviction races.
- Direct byte-seek sub-slicing (`fp.seek` + `np.fromfile`) reads a single 2D plane out of
  a cached 3D/4D slab in ~0.3 ms without reading the full cube.
- Contiguous slab-tiling stitches a requested 3D cube from cached Z-slabs on NVMe without
  re-reading HDF5.
- Strict drive free-space safety floor prevents ever filling up the user's SSD.
- Safe directory management: refuses root/OS system directories and only deletes Pelagic's
  own `*.pgl2` / `*.tmp` / `pelagic_l2_index.json` files.
"""

from __future__ import annotations

import ctypes
import hashlib
import json
import math
import mmap
import os
import re
import secrets
import shutil
import struct
import sys
import threading
import time
import zlib
from collections import OrderedDict, deque
from pathlib import Path
from typing import Any, Callable, Iterable

import numpy as np

PGL2_MAGIC = b"PGL2"
PGL2_VERSION = 1
PGL2_HEADER_STRUCT = struct.Struct("<4sIHHI8IQQ")
PGL2_HEADER_SIZE = PGL2_HEADER_STRUCT.size  # exact 64 bytes (4+4+2+2+4 + 32 + 8 + 8)
_VALID_KEY_RE = re.compile(r"^[0-9a-f]{32}$")

DTYPE_CODE_TO_NP: dict[int, tuple[np.dtype, str]] = {
    1: (np.dtype("<f4"), "float32"),
    2: (np.dtype("<f8"), "float64"),
}
NP_TO_DTYPE_CODE: dict[str, int] = {
    "float32": 1,
    "float64": 2,
}

INDEX_FILENAME = "pelagic_l2_index.json"
BLOBS_SUBDIR = "blobs"
SCHEMA_VERSION = 1

DEFAULT_MAX_GB = 20.0
MIN_MAX_GB = 0.0
MAX_MAX_GB = 200.0
MAX_ENTRY_BYTES = 512 * 1024 * 1024  # 512 MB single blob cap
MIN_ENTRY_BYTES = 16 * 1024          # Skip tiny scalars/1D vectors (< 16 KB)
WRITER_THREADS = 2                   # Parallel NVMe writers keep pace with multi-file 3D volume bursts
WRITER_MAX_QUEUE_ITEMS = 48          # Absorbs multi-frame bursts (5+ full cubes / 48 slabs) with zero drops
WRITER_MAX_QUEUE_BYTES = 1536 * 1024 * 1024
INDEX_FLUSH_INTERVAL_SEC = 2.0

_SSD_DRIVE_CACHE: dict[str, bool | None] = {}
_SSD_DRIVE_LOCK = threading.Lock()


def is_path_on_ssd(path: Path | None) -> bool | None:
    """
    Detect whether `path` resides on an SSD/NVMe (True) vs spinning mechanical HDD (False),
    returning None if indeterminate.
    On Windows, uses non-admin Win32 `IOCTL_STORAGE_QUERY_PROPERTY` (`StorageDeviceSeekPenaltyProperty`)
    in < 0.5 ms with zero subprocesses.
    """
    if path is None:
        return None
    if os.name == "nt":
        try:
            resolved = path.resolve()
        except OSError:
            resolved = path
        drv = (resolved.drive or "").upper()
        if len(drv) != 2 or drv[1] != ":" or not drv[0].isalpha():
            return None
        with _SSD_DRIVE_LOCK:
            if drv in _SSD_DRIVE_CACHE:
                return _SSD_DRIVE_CACHE[drv]
        result: bool | None = None
        try:
            k32 = ctypes.windll.kernel32
            k32.CreateFileW.restype = ctypes.c_void_p
            k32.CreateFileW.argtypes = [
                ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32,
                ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
            ]
            k32.DeviceIoControl.restype = ctypes.c_int
            k32.DeviceIoControl.argtypes = [
                ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32,
                ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p,
            ]
            k32.CloseHandle.argtypes = [ctypes.c_void_p]
            invalid_handle = ctypes.c_void_p(-1).value
            h = k32.CreateFileW(f"\\\\.\\{drv}", 0, 3, None, 3, 0, None)
            if h and h != invalid_handle:
                try:
                    # IOCTL_STORAGE_QUERY_PROPERTY = 0x2D1400, StorageDeviceSeekPenaltyProperty = 7
                    in_buf = struct.pack("<II4B", 7, 0, 0, 0, 0, 0)
                    out_buf = ctypes.create_string_buffer(12)
                    returned = ctypes.c_uint32(0)
                    ok = k32.DeviceIoControl(h, 0x2D1400, in_buf, 12, out_buf, 12, ctypes.byref(returned), None)
                    if ok and returned.value >= 12:
                        incurs_seek_penalty = bool(struct.unpack("<II?3x", out_buf.raw)[2])
                        result = not incurs_seek_penalty
                finally:
                    k32.CloseHandle(h)
        except Exception:
            result = None
        with _SSD_DRIVE_LOCK:
            _SSD_DRIVE_CACHE[drv] = result
        return result
    if sys.platform == "darwin":
        return True
    return None


def _clean_sentinel_item(v: Any) -> float | str | None:
    """Validate a single sentinel value, preserving finite floats AND string sentinels (e.g. 'huge_1e20')."""
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, str):
        s = v.strip()
        if not s or len(s) > 64:
            return None
        return s
    try:
        fv_num = float(v)
        return fv_num if math.isfinite(fv_num) else None
    except Exception:
        return None


def _sort_sentinels(vals: Iterable[float | str]) -> list[float | str]:
    """Deterministic ordering for mixed numeric + string sentinel collections."""
    return sorted(
        set(vals),
        key=lambda x: (0, float(x), "") if isinstance(x, (int, float)) else (1, 0.0, str(x)),
    )


def _probe_dir_writable(cand: Path) -> bool:
    """Verify real filesystem writability using a temp-file create+delete probe (reliable under Windows ACLs)."""
    probe_dir = cand if cand.exists() else cand.parent
    while not probe_dir.exists() and probe_dir != probe_dir.parent:
        probe_dir = probe_dir.parent
    if not probe_dir.is_dir():
        return False
    probe_file = probe_dir / f".pelagic_write_probe_{os.getpid()}_{threading.get_ident()}_{secrets.token_hex(4)}.tmp"
    try:
        with open(probe_file, "wb") as fp:
            fp.write(b"ok")
        return True
    except OSError:
        return False
    finally:
        try:
            if probe_file.exists():
                probe_file.unlink()
        except OSError:
            pass


def _c_drive_cache_candidates() -> list[Path]:
    """Return safe user-writable cache directory candidates on system drive C:."""
    cands: list[Path] = []
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        p = Path(local_app)
        if (p.drive or "").upper() == "C:":
            cands.append(p / "Pelagic" / "PelagicDiskCache")
    try:
        home = Path.home()
        if (home.drive or "").upper() == "C:":
            p_home = home / "AppData" / "Local" / "Pelagic" / "PelagicDiskCache"
            if p_home not in cands:
                cands.append(p_home)
    except Exception:
        pass
    cands.append(Path("C:\\PelagicDiskCache"))
    return cands


def find_best_ssd_cache_dir(min_free_gb: float = 15.0, current_dir: Path | None = None) -> str | None:
    """
    On Windows, select the best writable fixed drive cache directory with at least `min_free_gb` free
    using strict priority:
      1) Non-system fixed SSD/NVMe (`D:`..`Z:`) with most free space
      2) System `C:` fixed SSD/NVMe (safe user cache directory fallback when no non-system SSD exists)
      3) Non-system fixed HDD (`D:`..`Z:`) when not already on a non-system HDD
      4) Fallback `None` if no suitable writable drive exists
    Uses a real temp-file create+delete probe instead of Windows `os.access(..., os.W_OK)`.
    """
    if os.name != "nt":
        return None
    cur_drv = ""
    if current_dir is not None:
        try:
            cur_drv = (current_dir.resolve().drive or "").upper()
        except OSError:
            cur_drv = (current_dir.drive or "").upper()
    min_free_bytes = int(min_free_gb * (1024 ** 3))
    try:
        k32 = ctypes.windll.kernel32
        k32.GetDriveTypeW.argtypes = [ctypes.c_wchar_p]
        k32.GetDriveTypeW.restype = ctypes.c_uint32
    except Exception:
        return None

    best_non_sys_ssd: tuple[int, str] | None = None
    best_c_ssd: tuple[int, str] | None = None
    best_non_sys_hdd: tuple[int, str] | None = None

    for letter in "DEFGHIJKLMNOPQRSTUVWXYZC":
        drv = f"{letter}:"
        if drv == cur_drv:
            continue
        root = f"{drv}\\"
        try:
            if k32.GetDriveTypeW(root) != 3:  # DRIVE_FIXED = 3
                continue
            du = shutil.disk_usage(root)
            if du.free < min_free_bytes:
                continue
            ssd_flag = is_path_on_ssd(Path(root))
            if letter == "C":
                if ssd_flag is not True:
                    continue
                for cand in _c_drive_cache_candidates():
                    if _probe_dir_writable(cand):
                        best_c_ssd = (int(du.free), str(cand))
                        break
                continue

            cand = Path(root) / "PelagicDiskCache"
            if not _probe_dir_writable(cand):
                continue
            if ssd_flag is True:
                if best_non_sys_ssd is None or int(du.free) > best_non_sys_ssd[0]:
                    best_non_sys_ssd = (int(du.free), str(cand))
            else:
                if best_non_sys_hdd is None or int(du.free) > best_non_sys_hdd[0]:
                    best_non_sys_hdd = (int(du.free), str(cand))
        except OSError:
            continue

    if best_non_sys_ssd is not None:
        return best_non_sys_ssd[1]
    if best_c_ssd is not None:
        return best_c_ssd[1]
    if best_non_sys_hdd is not None and (not cur_drv or cur_drv == "C:"):
        return best_non_sys_hdd[1]
    return None


def _is_unsafe_root_dir(p: Path) -> bool:
    """Reject filesystem roots, UNC paths, or OS system directories to prevent misuse."""
    raw_str = str(p).strip()
    if "\x00" in raw_str or raw_str.startswith("\\\\") or raw_str.startswith("//"):
        return True
    try:
        resolved = p.resolve()
    except OSError:
        resolved = p
    if str(resolved).startswith("\\\\") or str(resolved).startswith("//"):
        return True
    if os.name == "nt" and resolved.drive.startswith("\\\\"):
        return True
    # Reject drive/filesystem root (e.g. C:\, /, D:\)
    if resolved == resolved.parent:
        return True
    for check_p in (p, resolved):
        s = str(check_p).rstrip("\\/").lower()
        if os.name == "nt":
            parts = [pt.lower() for pt in check_p.parts]
            if len(parts) >= 2:
                if parts[1] in (
                    "windows",
                    "program files",
                    "program files (x86)",
                    "programdata",
                    "system volume information",
                ):
                    return True
                if len(parts) == 2 and parts[1] == "users":
                    return True
            if "\\windows\\" in s or s.endswith("\\windows"):
                return True
        else:
            for forbidden in (
                "/system",
                "/usr",
                "/bin",
                "/sbin",
                "/etc",
                "/private/etc",
                "/var",
                "/private/var",
                "/private/tmp",
                "/dev",
                "/proc",
                "/sys",
                "/library",
            ):
                if s == forbidden or s.startswith(forbidden + "/"):
                    return True
    return False


def resolve_safe_cache_dir(raw_dir: str) -> Path:
    """
    Validate and normalize a target Disk L2 cache directory.
    Rejects UNC network shares, POSIX `/`, and OS system directories.
    If the user selected an existing non-empty folder that doesn't already look like a
    Pelagic cache folder, automatically isolate cache files inside `<dir>/PelagicDiskCache`.
    """
    if not raw_dir or not str(raw_dir).strip():
        raise ValueError("Cache directory cannot be empty")
    raw_s = str(raw_dir).strip()
    if "\x00" in raw_s or raw_s.startswith("\\\\") or raw_s.startswith("//"):
        raise ValueError(f"Refusing network/UNC or invalid cache directory: {raw_s}")
    candidate = Path(os.path.expanduser(raw_s))
    if not candidate.is_absolute():
        candidate = candidate.resolve()
    if _is_unsafe_root_dir(candidate):
        # On Windows drive roots like D:\ or E:\ (never POSIX /), isolate under <drive>\PelagicDiskCache
        if os.name == "nt" and candidate == candidate.parent and not candidate.drive.startswith("\\\\"):
            candidate = candidate / "PelagicDiskCache"
        else:
            raise ValueError(f"Refusing system or root directory for disk cache: {candidate}")

    # Reject symlinks pointing to unexpected targets
    try:
        if candidate.is_symlink():
            raise ValueError(f"Refusing symlink directory for disk cache: {candidate}")
    except OSError:
        pass

    # If user picked a general directory (e.g. E:\Data or D:\Cache) with existing unrelated files,
    # isolate automatically into <picked>/PelagicDiskCache so we never mix with user data.
    name_low = candidate.name.lower()
    looks_dedicated = name_low in ("disk_cache", "pelagicdiskcache", "pelagic_disk_cache", "pelagic-cache")
    if candidate.exists() and candidate.is_dir() and not looks_dedicated:
        has_marker = (candidate / INDEX_FILENAME).is_file() or (candidate / BLOBS_SUBDIR).is_dir()
        if not has_marker:
            try:
                has_other_files = any(True for _ in candidate.iterdir())
            except OSError:
                has_other_files = False
            if has_other_files:
                candidate = candidate / "PelagicDiskCache"

    if _is_unsafe_root_dir(candidate):
        raise ValueError(f"Refusing unsafe cache directory: {candidate}")
    return candidate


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


def _contiguous_c_subslice_offset(
    outer_starts: tuple[int, ...],
    outer_counts: tuple[int, ...],
    inner_starts: tuple[int, ...],
    inner_counts: tuple[int, ...],
) -> tuple[int, int] | None:
    """
    Determine whether `inner` occupies a single contiguous C-order element span inside `outer`.
    Returns `(elem_offset, elem_count)` if contiguous, or `None` if strided/non-contiguous.

    Examples that ARE contiguous (O(1) single fp.seek + np.fromfile!):
      - Single 2D plane [t, z, 0:ny, 0:nx] inside 4D cube [t, z0:z1, 0:ny, 0:nx]
      - Z-slab [t, zA:zB, 0:ny, 0:nx] inside full 4D cube [t, 0:nz, 0:ny, 0:nx]
      - Single row [t, z, y, 0:nx] inside any larger plane/cube
    """
    ndim = len(outer_counts)
    if ndim == 0 or len(inner_counts) != ndim:
        return None
    # Walk from trailing axis to leading axis:
    # - Suffix axes may match full outer extent (`inner_counts[ax] == outer_counts[ax]`).
    # - At most ONE axis may have `1 <= inner_counts[ax] < outer_counts[ax]` (the split axis).
    # - All axes BEFORE the split axis must have `inner_counts[ax] == 1`.
    split_seen = False
    for ax in range(ndim - 1, -1, -1):
        ic = inner_counts[ax]
        oc = outer_counts[ax]
        if ic <= 0 or oc <= 0:
            return None
        if not split_seen:
            if ic == oc and inner_starts[ax] == outer_starts[ax]:
                continue
            split_seen = True
        else:
            if ic != 1:
                return None

    # Compute flat C-order element offset of inner_starts relative to outer_starts
    stride = 1
    elem_offset = 0
    elem_count = 1
    for ax in range(ndim - 1, -1, -1):
        rel = inner_starts[ax] - outer_starts[ax]
        if rel < 0 or rel + inner_counts[ax] > outer_counts[ax]:
            return None
        elem_offset += rel * stride
        stride *= outer_counts[ax]
        elem_count *= inner_counts[ax]
    return elem_offset, elem_count


def _pack_header(dtype_code: int, shape: tuple[int, ...], payload_bytes: int) -> bytes:
    ndim = len(shape)
    if ndim < 1 or ndim > 8:
        raise ValueError(f"Unsupported ndim for PGL2: {ndim}")
    padded = list(shape) + [0] * (8 - ndim)
    prefix = struct.pack(
        "<4sIHHI8IQ",
        PGL2_MAGIC,
        PGL2_VERSION,
        dtype_code,
        ndim,
        0,
        *padded,
        int(payload_bytes),
    )
    crc = zlib.crc32(prefix) & 0xFFFFFFFF
    return prefix + struct.pack("<Q", crc)


def _unpack_and_validate_header(hdr: bytes, file_size: int) -> tuple[np.dtype, str, list[int], int] | None:
    if len(hdr) != PGL2_HEADER_SIZE:
        return None
    fields = PGL2_HEADER_STRUCT.unpack(hdr)
    magic, version, dtype_code, ndim, _flags = fields[0:5]
    dims = fields[5:13]
    payload_bytes = fields[13]
    stored_crc = fields[14]
    if magic != PGL2_MAGIC or version != PGL2_VERSION:
        return None
    if ndim < 1 or ndim > 8:
        return None
    dt_pair = DTYPE_CODE_TO_NP.get(dtype_code)
    if dt_pair is None:
        return None
    expected_crc = zlib.crc32(hdr[:56]) & 0xFFFFFFFF
    if stored_crc != expected_crc:
        return None
    shape = [int(dims[i]) for i in range(ndim)]
    if any(s <= 0 for s in shape):
        return None
    dt, dtype_name = dt_pair
    expected_payload = int(dt.itemsize)
    for s in shape:
        expected_payload *= s
    if expected_payload != payload_bytes:
        return None
    if file_size != PGL2_HEADER_SIZE + payload_bytes:
        return None
    return dt, dtype_name, shape, int(payload_bytes)


def make_file_var_sig(
    file_fingerprints: tuple[tuple[str, int, int, int, int], ...],
    var_name: str,
    lon_wrap_sig: str = "",
) -> str:
    """
    Build a deterministic content signature for `(touched source files + variable + lon_wrap)`.
    Each tuple in `file_fingerprints` is `(resolved_path, size_bytes, mtime_ns, local_t_start, local_t_count)`.
    """
    h = hashlib.sha256()
    h.update(f"v{SCHEMA_VERSION}|{var_name}|{lon_wrap_sig}|".encode("utf-8", errors="replace"))
    for fp, sz, mt, lt0, ltc in file_fingerprints:
        h.update(f"{fp}|{sz}|{mt}|{lt0}|{ltc};".encode("utf-8", errors="replace"))
    return h.hexdigest()[:24]


def make_entry_key(
    file_var_sig: str,
    starts: tuple[int, ...],
    counts: tuple[int, ...],
) -> str:
    h = hashlib.sha256()
    h.update(file_var_sig.encode("ascii"))
    h.update(b"|")
    h.update(",".join(str(v) for v in starts).encode("ascii"))
    h.update(b"|")
    h.update(",".join(str(v) for v in counts).encode("ascii"))
    return h.hexdigest()[:32]


class DiskL2Cache:
    """
    Thread-safe, crash-safe local SSD/NVMe L2 cache for decoded NetCDF/HDF5/MAT slices.
    """

    def __init__(
        self,
        cache_dir: str | Path | None = None,
        max_gb: float = DEFAULT_MAX_GB,
        enabled: bool = True,
    ) -> None:
        self._lock = threading.RLock()
        self._enabled = False
        self._dir: Path | None = None
        self._max_bytes: int = int(max(MIN_MAX_GB, min(MAX_MAX_GB, float(max_gb))) * (1024 ** 3))
        self._entries: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._by_file_var: dict[str, set[str]] = {}
        self._sentinels_by_fv: dict[str, set[float | str]] = {}
        self._total_bytes: int = 0
        self._active_reads: dict[str, int] = {}
        self._deferred_deletes: set[str] = set()
        self._index_dirty: bool = False
        self._index_loaded: bool = False
        self._last_index_flush: float = 0.0

        # Telemetry
        self._hits: int = 0
        self._subslice_hits: int = 0
        self._tiling_hits: int = 0
        self._misses: int = 0
        self._bytes_read: int = 0
        self._bytes_written: int = 0
        self._read_time_ms_total: float = 0.0
        self._read_ops: int = 0
        self._write_drops: int = 0
        self._last_error: str | None = None

        # Bounded asynchronous parallel background writers (2 threads for full NVMe bandwidth)
        self._write_cond = threading.Condition(self._lock)
        self._write_queue: deque[
            tuple[str, str, tuple[int, ...], tuple[int, ...], np.ndarray, str, list[int], int, tuple[float | str, ...], int]
        ] = deque()
        self._write_pending_keys: set[str] = set()
        self._writing_keys: set[str] = set()
        self._write_queue_bytes: int = 0
        self._writer_stop = False
        self._generation: int = 0
        self._writing_now = 0
        self._index_flushing = False
        self._writer_threads: list[threading.Thread] = []

        if cache_dir is not None and enabled and self._max_bytes > 0:
            try:
                self.configure(cache_dir=str(cache_dir), max_gb=max_gb, enabled=True)
            except Exception as exc:
                self._last_error = str(exc)
                self._enabled = False
        elif cache_dir is not None:
            try:
                self._dir = resolve_safe_cache_dir(str(cache_dir))
            except Exception:
                self._dir = None

    @property
    def _writer_gen(self) -> int:
        return self._generation

    @_writer_gen.setter
    def _writer_gen(self, val: int) -> None:
        self._generation = int(val)

    def _load_index(self) -> None:
        with self._lock:
            if self._dir is not None and self._dir.exists():
                self._cleanup_stale_tmps(self._dir)
                self._load_or_rebuild_index_locked(self._dir)

    def _blob_path(self, key: str, base_dir: Path | None = None) -> Path:
        if not _VALID_KEY_RE.match(key):
            raise ValueError(f"Invalid Disk L2 cache key: {key!r}")
        root = base_dir if base_dir is not None else self._dir
        assert root is not None
        return root / BLOBS_SUBDIR / key[:2] / f"{key}.pgl2"

    def _ensure_writer_locked(self) -> None:
        self._writer_threads = [t for t in self._writer_threads if t.is_alive()]
        self._writer_stop = False
        while len(self._writer_threads) < WRITER_THREADS:
            idx = len(self._writer_threads)
            t = threading.Thread(
                target=self._writer_loop,
                daemon=True,
                name=f"pelagic-disk-l2-writer-{idx}",
            )
            self._writer_threads.append(t)
            t.start()

    def _compute_safety_floor_bytes(self, total_disk_bytes: int) -> int:
        # Reserve min(2 GB, 5% of volume), floored at 512 MB (or 0 for tiny test RAM disks < 1 GB)
        if total_disk_bytes < 1024 ** 3:
            return min(64 * 1024 * 1024, total_disk_bytes // 10)
        return max(512 * 1024 * 1024, min(2 * 1024 ** 3, int(total_disk_bytes * 0.05)))

    def _get_disk_usage(self, target_dir: Path | None = None) -> tuple[int, int]:
        d = target_dir if target_dir is not None else self._dir
        if d is None:
            return 0, 0
        try:
            probe = d if d.exists() else d.parent
            while not probe.exists() and probe != probe.parent:
                probe = probe.parent
            du = shutil.disk_usage(probe)
            return int(du.total), int(du.free)
        except OSError:
            return 0, 0

    def _effective_max_bytes_locked(self) -> int:
        if not self._enabled or self._max_bytes <= 0 or self._dir is None:
            return 0
        total_disk, free_disk = self._get_disk_usage(self._dir)
        if total_disk <= 0:
            return self._max_bytes
        floor = self._compute_safety_floor_bytes(total_disk)
        avail_for_cache = max(0, free_disk + self._total_bytes - floor)
        return min(self._max_bytes, avail_for_cache)

    def _cleanup_stale_tmps(self, root: Path) -> None:
        blobs = root / BLOBS_SUBDIR
        if blobs.is_dir() and not blobs.is_symlink():
            try:
                for shard in blobs.iterdir():
                    if not shard.is_dir() or shard.is_symlink():
                        continue
                    for f in shard.iterdir():
                        if f.name.endswith(".tmp") and not f.is_symlink():
                            try:
                                f.unlink()
                            except OSError:
                                pass
            except OSError:
                pass
        try:
            for f in root.iterdir():
                if f.name.startswith(INDEX_FILENAME) and f.name.endswith(".tmp") and not f.is_symlink():
                    try:
                        f.unlink()
                    except OSError:
                        pass
        except OSError:
            pass

    def _load_or_rebuild_index_locked(self, root: Path) -> None:
        self._entries.clear()
        self._by_file_var.clear()
        self._sentinels_by_fv.clear()
        self._total_bytes = 0
        idx_path = root / INDEX_FILENAME
        loaded = False
        if idx_path.is_file() and not idx_path.is_symlink():
            try:
                raw = json.loads(idx_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and raw.get("version") == SCHEMA_VERSION and isinstance(raw.get("entries"), list):
                    for item in raw["entries"]:
                        try:
                            if not isinstance(item, dict):
                                continue
                            key = str(item.get("key") or "")
                            if not _VALID_KEY_RE.match(key) or key in self._entries:
                                continue
                            fv = str(item.get("fv") or "")
                            starts = item.get("starts")
                            counts = item.get("counts")
                            dtype_name = str(item.get("dtype") or "float32")
                            shape = item.get("shape")
                            nbytes = int(item.get("bytes") or 0)
                            ts = float(item.get("ts") or 0.0)
                            if (
                                not fv
                                or dtype_name not in NP_TO_DTYPE_CODE
                                or not isinstance(starts, list)
                                or not isinstance(counts, list)
                                or not isinstance(shape, list)
                                or len(starts) < 1
                                or len(starts) > 8
                                or len(starts) != len(counts)
                                or len(starts) != len(shape)
                                or nbytes <= PGL2_HEADER_SIZE
                            ):
                                continue
                            starts_t = tuple(int(v) for v in starts)
                            counts_t = tuple(int(v) for v in counts)
                            shape_l = [int(v) for v in shape]
                            if any(v < 0 for v in starts_t) or any(v <= 0 for v in counts_t) or shape_l != list(counts_t):
                                continue
                            bp = self._blob_path(key, root)
                            if bp.is_symlink() or not bp.is_file():
                                continue
                            actual_size = bp.stat().st_size
                            if actual_size != nbytes:
                                continue
                            rec = {
                                "key": key,
                                "fv": fv,
                                "starts": starts_t,
                                "counts": counts_t,
                                "dtype": dtype_name,
                                "shape": shape_l,
                                "bytes": actual_size,
                                "ts": ts,
                            }
                            self._entries[key] = rec
                            self._by_file_var.setdefault(fv, set()).add(key)
                            self._total_bytes += actual_size
                        except Exception:
                            # Skip single malformed entry without wiping the entire cache index
                            self._index_dirty = True
                            continue
                    raw_sent = raw.get("sentinels")
                    if isinstance(raw_sent, dict):
                        for fv_k, vals in raw_sent.items():
                            if fv_k in self._by_file_var and isinstance(vals, list):
                                clean_vals: set[float | str] = set()
                                for v in vals:
                                    cleaned = _clean_sentinel_item(v)
                                    if cleaned is not None:
                                        clean_vals.add(cleaned)
                                if clean_vals:
                                    self._sentinels_by_fv[str(fv_k)] = clean_vals
                    loaded = True
            except Exception:
                self._entries.clear()
                self._by_file_var.clear()
                self._sentinels_by_fv.clear()
                self._total_bytes = 0
                loaded = False

        blobs = root / BLOBS_SUBDIR
        if blobs.is_dir() and not blobs.is_symlink():
            # Remove any orphan .pgl2 blobs not referenced by a valid index (e.g. crash between
            # atomic blob write and periodic index flush, or stale/missing index) so SSD usage never leaks.
            known_keys = set(self._entries.keys()) if loaded else set()
            for shard in blobs.iterdir():
                if not shard.is_dir() or shard.is_symlink():
                    continue
                for f in shard.iterdir():
                    if f.is_symlink():
                        continue
                    if f.name.endswith(".tmp"):
                        try:
                            f.unlink()
                        except OSError:
                            pass
                    elif f.name.endswith(".pgl2"):
                        stem = f.name[:-5]
                        if stem not in known_keys:
                            try:
                                f.unlink()
                            except OSError:
                                pass
        if not loaded:
            self._index_dirty = True
        self._index_loaded = True

    def _flush_index_snapshot(
        self,
        root: Path,
        snapshot_entries: list[dict[str, Any]],
        snapshot_sentinels: dict[str, list[float | str]] | None = None,
    ) -> None:
        payload: dict[str, Any] = {
            "version": SCHEMA_VERSION,
            "updatedAt": time.time(),
            "entries": snapshot_entries,
        }
        if snapshot_sentinels:
            payload["sentinels"] = snapshot_sentinels
        idx_path = root / INDEX_FILENAME
        tmp_path = root / f"{INDEX_FILENAME}.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            root.mkdir(parents=True, exist_ok=True)
            tmp_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
            for attempt in range(4):
                try:
                    os.replace(tmp_path, idx_path)
                    break
                except PermissionError:
                    if attempt == 3:
                        raise
                    time.sleep(0.015)
        except OSError:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass

    def _snapshot_entries_locked(self) -> tuple[Path | None, list[dict[str, Any]], dict[str, list[float | str]]]:
        if self._dir is None:
            return None, [], {}
        snap = [
            {
                "key": rec["key"],
                "fv": rec["fv"],
                "starts": list(rec["starts"]),
                "counts": list(rec["counts"]),
                "dtype": rec["dtype"],
                "shape": list(rec["shape"]),
                "bytes": rec["bytes"],
                "ts": rec["ts"],
            }
            for rec in self._entries.values()
        ]
        sent_snap = {
            fv: _sort_sentinels(vals)
            for fv, vals in self._sentinels_by_fv.items()
            if fv in self._by_file_var and vals
        }
        return self._dir, snap, sent_snap

    def _remove_entry_meta_locked(self, key: str) -> Path | None:
        rec = self._entries.pop(key, None)
        if rec is None:
            return None
        self._total_bytes = max(0, self._total_bytes - int(rec["bytes"]))
        fv_set = self._by_file_var.get(rec["fv"])
        if fv_set is not None:
            fv_set.discard(key)
            if not fv_set:
                self._by_file_var.pop(rec["fv"], None)
                self._sentinels_by_fv.pop(rec["fv"], None)
        self._index_dirty = True
        return self._blob_path(key) if self._dir is not None else None

    def _evict_paths_outside_lock(self, paths: list[Path]) -> None:
        for bp in paths:
            name = bp.name
            if name.endswith(".pgl2"):
                stem = name[:-5]
                with self._lock:
                    if stem in self._entries or stem in self._write_pending_keys or stem in self._writing_keys:
                        continue
                    if self._active_reads.get(stem, 0) > 0:
                        self._deferred_deletes.add(str(bp))
                        continue
            try:
                if bp.exists() and not bp.is_symlink():
                    bp.unlink()
            except PermissionError:
                with self._lock:
                    self._deferred_deletes.add(str(bp))
            except OSError:
                pass

    def _retry_deferred_deletes(self) -> None:
        with self._lock:
            if not self._deferred_deletes:
                return
            candidates = list(self._deferred_deletes)
            self._deferred_deletes.clear()
            safe_to_unlink: list[str] = []
            requeue: list[str] = []
            for s in candidates:
                name = os.path.basename(s)
                if name.endswith(".pgl2"):
                    stem = name[:-5]
                    # NEVER unlink a path whose key was re-cached, queued, writing, or actively being read!
                    if stem in self._entries or stem in self._write_pending_keys or stem in self._writing_keys:
                        continue
                    if self._active_reads.get(stem, 0) > 0:
                        requeue.append(s)
                        continue
                safe_to_unlink.append(s)
        still_locked: list[str] = list(requeue)
        for s in safe_to_unlink:
            try:
                p = Path(s)
                if p.exists() and not p.is_symlink():
                    p.unlink()
            except PermissionError:
                still_locked.append(s)
            except OSError:
                pass
        if still_locked:
            with self._lock:
                self._deferred_deletes.update(still_locked)

    def _collect_evictions_locked(self, limit_bytes: int, protected_key: str | None = None) -> list[Path]:
        to_unlink: list[Path] = []
        if self._total_bytes <= limit_bytes:
            return to_unlink
        for cand_key in list(self._entries.keys()):
            if self._total_bytes <= limit_bytes:
                break
            if protected_key is not None and cand_key == protected_key:
                continue
            if self._active_reads.get(cand_key, 0) > 0:
                continue
            bp = self._remove_entry_meta_locked(cand_key)
            if bp is not None:
                to_unlink.append(bp)
        return to_unlink

    def configure(
        self,
        cache_dir: str | None = None,
        max_gb: float | None = None,
        enabled: bool | None = None,
    ) -> dict[str, Any]:
        """Configure or reconfigure Disk L2 Cache live at runtime."""
        evict_paths: list[Path] = []
        flush_args: tuple[Path | None, list[dict[str, Any]], dict[str, list[float | str]]] | None = None

        with self._lock:
            prev_dir = self._dir
            prev_enabled = self._enabled
            next_enabled = self._enabled if enabled is None else bool(enabled)
            next_max_bytes = (
                self._max_bytes
                if max_gb is None
                else int(max(MIN_MAX_GB, min(MAX_MAX_GB, float(max_gb))) * (1024 ** 3))
            )
            next_dir = self._dir
            if cache_dir is not None and str(cache_dir).strip():
                next_dir = resolve_safe_cache_dir(str(cache_dir))

            if next_enabled and next_max_bytes > 0:
                if next_dir is None:
                    raise ValueError("Disk cache directory is required when enabling disk cache")
                # Verify directory is writable BEFORE mutating state
                blobs_dir = next_dir / BLOBS_SUBDIR
                blobs_dir.mkdir(parents=True, exist_ok=True)
                probe = next_dir / f".pelagic_write_probe_{os.getpid()}_{threading.get_ident()}.tmp"
                probe.write_bytes(b"ok")
                probe.unlink()

            dir_changed = next_dir != prev_dir
            if dir_changed:
                # Flush old index before switching dirs and invalidate queued writes for old dir
                if prev_dir is not None and self._index_dirty:
                    flush_args = self._snapshot_entries_locked()
                self._generation += 1
                self._write_queue.clear()
                self._write_pending_keys.clear()
                self._write_queue_bytes = 0
                self._dir = next_dir
                self._entries.clear()
                self._by_file_var.clear()
                self._sentinels_by_fv.clear()
                self._total_bytes = 0
                self._index_loaded = False
                if next_dir is not None and next_dir.exists():
                    self._cleanup_stale_tmps(next_dir)
                    self._load_or_rebuild_index_locked(next_dir)
            elif next_enabled and next_max_bytes > 0 and next_dir is not None and not self._index_loaded:
                # Re-enabling after starting disabled: MUST load existing index & scan blobs BEFORE
                # accepting writes or saving index so existing blobs are adopted & enforced under max_gb!
                if next_dir.exists():
                    self._cleanup_stale_tmps(next_dir)
                    self._load_or_rebuild_index_locked(next_dir)
            elif prev_enabled and not next_enabled and self._index_dirty and prev_dir is not None:
                flush_args = self._snapshot_entries_locked()
                self._index_dirty = False

            self._max_bytes = next_max_bytes
            self._enabled = bool(next_enabled and next_max_bytes > 0 and self._dir is not None)
            self._last_error = None

            if self._enabled:
                self._ensure_writer_locked()
                eff_limit = self._effective_max_bytes_locked()
                evict_paths = self._collect_evictions_locked(eff_limit)
            else:
                self._generation += 1
                self._write_queue.clear()
                self._write_pending_keys.clear()
                self._write_queue_bytes = 0

        if flush_args and flush_args[0] is not None:
            self._flush_index_snapshot(flush_args[0], flush_args[1], flush_args[2])
        if evict_paths:
            self._evict_paths_outside_lock(evict_paths)
            with self._lock:
                snap = self._snapshot_entries_locked()
            if snap[0] is not None:
                self._flush_index_snapshot(snap[0], snap[1], snap[2])
        return self.status()

    def is_enabled(self) -> bool:
        with self._lock:
            return self._enabled and self._dir is not None and self._max_bytes > 0

    def get_sentinels(self, fv_sig: str) -> set[float | str]:
        with self._lock:
            vals = self._sentinels_by_fv.get(fv_sig)
            return set(vals) if vals else set()

    def _find_contiguous_tiling_locked(
        self,
        fv_sig: str,
        req_starts: tuple[int, ...],
        req_counts: tuple[int, ...],
        expected_dtype: str | None = None,
    ) -> tuple[int, list[tuple[int, int, str, dict[str, Any]]]] | None:
        keys = self._by_file_var.get(fv_sig)
        if not keys or len(keys) < 2:
            return None
        ndim = len(req_starts)
        candidates_by_axis: dict[int, list[tuple[int, int, str, dict[str, Any]]]] = {}
        for k in keys:
            rec = self._entries.get(k)
            if rec is None:
                continue
            if expected_dtype is not None and rec["dtype"] != expected_dtype:
                continue
            c_starts: tuple[int, ...] = rec["starts"]
            c_counts: tuple[int, ...] = rec["counts"]
            if len(c_starts) != ndim:
                continue
            diff_ax = -1
            compatible = True
            for ax in range(ndim):
                if c_starts[ax] == req_starts[ax] and c_counts[ax] == req_counts[ax]:
                    continue
                if diff_ax != -1:
                    compatible = False
                    break
                if c_starts[ax] + c_counts[ax] <= req_starts[ax] or c_starts[ax] >= req_starts[ax] + req_counts[ax]:
                    compatible = False
                    break
                diff_ax = ax
            if compatible and diff_ax >= 0:
                c_lo = c_starts[diff_ax]
                c_hi = c_lo + c_counts[diff_ax]
                candidates_by_axis.setdefault(diff_ax, []).append((c_lo, c_hi, k, rec))

        for split_ax, slabs in candidates_by_axis.items():
            if len(slabs) < 2:
                continue
            req_lo = req_starts[split_ax]
            req_hi = req_lo + req_counts[split_ax]
            slabs.sort(key=lambda item: (item[0], -item[1]))
            chosen: list[tuple[int, int, str, dict[str, Any]]] = []
            cursor = req_lo
            chosen_dtype: str | None = expected_dtype
            for lo, hi, k, rec in slabs:
                if hi <= cursor:
                    continue
                if lo > cursor:
                    break
                if chosen_dtype is None:
                    chosen_dtype = rec["dtype"]
                elif rec["dtype"] != chosen_dtype:
                    continue
                chosen.append((lo, hi, k, rec))
                cursor = hi
                if cursor >= req_hi:
                    return split_ax, chosen
        return None

    def _read_exact_blob(self, bp: Path, expected_shape: list[int] | None = None, expected_dtype: str | None = None) -> tuple[np.ndarray, str, list[int]] | None:
        try:
            with open(bp, "rb") as fp:
                st = os.fstat(fp.fileno())
                hdr = fp.read(PGL2_HEADER_SIZE)
                meta = _unpack_and_validate_header(hdr, st.st_size)
                if meta is None:
                    return None
                dt, dtype_name, shape, _payload_bytes = meta
                if expected_dtype is not None and dtype_name != expected_dtype:
                    return None
                if expected_shape is not None and shape != expected_shape:
                    return None
                n_elems = 1
                for s in shape:
                    n_elems *= s
                arr = np.fromfile(fp, dtype=dt, count=n_elems)
                if arr.size != n_elems:
                    return None
                arr = arr.reshape(shape)
                return arr, dtype_name, shape
        except OSError:
            return None

    def _read_subslice_blob(
        self,
        bp: Path,
        outer_starts: tuple[int, ...],
        outer_counts: tuple[int, ...],
        req_starts: tuple[int, ...],
        req_counts: tuple[int, ...],
        expected_dtype: str | None = None,
    ) -> tuple[np.ndarray, str, list[int]] | None:
        try:
            with open(bp, "rb") as fp:
                st = os.fstat(fp.fileno())
                hdr = fp.read(PGL2_HEADER_SIZE)
                meta = _unpack_and_validate_header(hdr, st.st_size)
                if meta is None:
                    return None
                dt, dtype_name, shape, _payload_bytes = meta
                if expected_dtype is not None and dtype_name != expected_dtype:
                    return None
                if tuple(shape) != outer_counts:
                    return None
                contig = _contiguous_c_subslice_offset(outer_starts, outer_counts, req_starts, req_counts)
                if contig is not None:
                    elem_off, elem_cnt = contig
                    fp.seek(PGL2_HEADER_SIZE + elem_off * int(dt.itemsize))
                    sub = np.fromfile(fp, dtype=dt, count=elem_cnt)
                    if sub.size != elem_cnt:
                        return None
                    out_shape = [int(v) for v in req_counts]
                    return sub.reshape(out_shape), dtype_name, out_shape
                # Non-contiguous inner crop (rare): read parent and slice in RAM
                n_elems = 1
                for s in shape:
                    n_elems *= s
                full = np.fromfile(fp, dtype=dt, count=n_elems)
                if full.size != n_elems:
                    return None
                full = full.reshape(shape)
                sl = tuple(
                    slice(req_starts[ax] - outer_starts[ax], req_starts[ax] - outer_starts[ax] + req_counts[ax])
                    for ax in range(len(req_starts))
                )
                sub = np.ascontiguousarray(full[sl])
                return sub, dtype_name, [int(s) for s in sub.shape]
        except OSError:
            return None

    def get(
        self,
        fv_sig: str,
        starts: tuple[int, ...],
        counts: tuple[int, ...],
        expected_dtype: str | None = None,
    ) -> tuple[np.ndarray, str, list[int]] | None:
        """
        Look up `(fv_sig, starts, counts)` in Disk L2 Cache:
        1. Exact blob hit (`O(1)`)
        2. Contiguous byte-seek sub-slice hit inside a cached parent cube (`~0.3 ms` for 2D plane!)
        3. Contiguous Z-slab tiling hit assembled from multiple cached slabs on NVMe
        Returns `(arr, dtype_name, shape)` or `None`.
        """
        t0 = time.perf_counter()
        exact_key = make_entry_key(fv_sig, starts, counts)

        # Phase 1: Locate candidate(s) and acquire reader refcount(s) under lock
        mode: str = "miss"
        target_path: Path | None = None
        parent_key: str | None = None
        parent_starts: tuple[int, ...] = ()
        parent_counts: tuple[int, ...] = ()
        tiling_plan: tuple[int, list[tuple[int, int, str, Path, list[int]]]] | None = None
        req_gen: int = 0
        req_dir: Path | None = None

        with self._lock:
            if not self._enabled or self._dir is None:
                return None
            req_gen = self._writer_gen
            req_dir = self._dir
            rec = self._entries.get(exact_key)
            if rec is not None and (expected_dtype is None or rec["dtype"] == expected_dtype):
                mode = "exact"
                target_path = self._blob_path(exact_key)
                self._active_reads[exact_key] = self._active_reads.get(exact_key, 0) + 1
                self._entries.move_to_end(exact_key)
                rec["ts"] = time.time()
            else:
                # Check for a strictly containing parent cube
                fv_keys = self._by_file_var.get(fv_sig)
                if fv_keys:
                    ndim = len(starts)
                    best_k: str | None = None
                    best_bytes: int = 1 << 62
                    for k in fv_keys:
                        c_rec = self._entries.get(k)
                        if c_rec is None or len(c_rec["starts"]) != ndim:
                            continue
                        if expected_dtype is not None and c_rec["dtype"] != expected_dtype:
                            continue
                        if _slice_contains(c_rec["starts"], c_rec["counts"], starts, counts):
                            if int(c_rec["bytes"]) < best_bytes:
                                best_bytes = int(c_rec["bytes"])
                                best_k = k
                    if best_k is not None:
                        c_rec = self._entries[best_k]
                        mode = "subslice"
                        parent_key = best_k
                        parent_starts = c_rec["starts"]
                        parent_counts = c_rec["counts"]
                        target_path = self._blob_path(best_k)
                        self._active_reads[best_k] = self._active_reads.get(best_k, 0) + 1
                        self._entries.move_to_end(best_k)
                        c_rec["ts"] = time.time()
                    else:
                        tiling = self._find_contiguous_tiling_locked(fv_sig, starts, counts, expected_dtype=expected_dtype)
                        if tiling is not None:
                            split_ax, chosen = tiling
                            mode = "tiling"
                            plan_items: list[tuple[int, int, str, Path, list[int]]] = []
                            now = time.time()
                            for lo, hi, k, c_rec in chosen:
                                self._active_reads[k] = self._active_reads.get(k, 0) + 1
                                self._entries.move_to_end(k)
                                c_rec["ts"] = now
                                plan_items.append((lo, hi, k, self._blob_path(k), list(c_rec["counts"])))
                            tiling_plan = (split_ax, plan_items)

            if mode == "miss":
                self._misses += 1
                return None

        # Phase 2: Perform NVMe disk read OUTSIDE self._lock
        result: tuple[np.ndarray, str, list[int]] | None = None
        corrupt_keys: list[str] = []
        try:
            if mode == "exact" and target_path is not None:
                result = self._read_exact_blob(target_path, expected_shape=list(counts), expected_dtype=expected_dtype)
                if result is None:
                    corrupt_keys.append(exact_key)
            elif mode == "subslice" and target_path is not None and parent_key is not None:
                result = self._read_subslice_blob(
                    target_path, parent_starts, parent_counts, starts, counts, expected_dtype=expected_dtype
                )
                if result is None:
                    corrupt_keys.append(parent_key)
            elif mode == "tiling" and tiling_plan is not None:
                split_ax, plan_items = tiling_plan
                req_lo = starts[split_ax]
                req_hi = req_lo + counts[split_ax]
                parts: list[np.ndarray] = []
                cursor = req_lo
                ok = True
                for lo, hi, k, bp, exp_sh in plan_items:
                    got = self._read_exact_blob(bp, expected_shape=exp_sh, expected_dtype=expected_dtype)
                    if got is None:
                        corrupt_keys.append(k)
                        ok = False
                        break
                    c_arr, _c_dt, _c_sh = got
                    take_lo = max(cursor, lo) - lo
                    take_hi = min(req_hi, hi) - lo
                    if take_hi > take_lo:
                        sl = [slice(None)] * c_arr.ndim
                        sl[split_ax] = slice(take_lo, take_hi)
                        parts.append(c_arr[tuple(sl)])
                        cursor = min(req_hi, hi)
                if ok and parts and cursor >= req_hi:
                    stitched = np.ascontiguousarray(np.concatenate(parts, axis=split_ax))
                    dtype_name = "float64" if stitched.dtype == np.float64 else "float32"
                    if expected_dtype is None or dtype_name == expected_dtype:
                        result = (stitched, dtype_name, [int(s) for s in stitched.shape])
        finally:
            # Phase 3: Release active reader refcounts and purge corrupt blobs ONLY for matching dir/gen
            purge_paths: list[Path] = []
            with self._lock:
                if mode == "exact":
                    self._dec_read_locked(exact_key)
                elif mode == "subslice" and parent_key is not None:
                    self._dec_read_locked(parent_key)
                elif mode == "tiling" and tiling_plan is not None:
                    for _lo, _hi, k, _bp, _es in tiling_plan[1]:
                        self._dec_read_locked(k)

                same_dir_gen = (self._writer_gen == req_gen and self._dir == req_dir)
                if same_dir_gen:
                    for ck in corrupt_keys:
                        if self._active_reads.get(ck, 0) == 0:
                            bp = self._remove_entry_meta_locked(ck)
                            if bp is not None:
                                purge_paths.append(bp)

                    if result is not None:
                        elapsed_ms = (time.perf_counter() - t0) * 1000.0
                        self._hits += 1
                        if mode == "subslice":
                            self._subslice_hits += 1
                        elif mode == "tiling":
                            self._tiling_hits += 1
                        self._bytes_read += int(result[0].nbytes)
                        self._read_time_ms_total += elapsed_ms
                        self._read_ops += 1
                    else:
                        self._misses += 1

            if purge_paths:
                self._evict_paths_outside_lock(purge_paths)
            if self._deferred_deletes:
                self._retry_deferred_deletes()

        return result

    def read_mapped_exact(
        self,
        fv_sig: str,
        starts: tuple[int, ...],
        counts: tuple[int, ...],
        fn: Callable[[np.ndarray, str, list[int]], Any],
        expected_dtype: str | None = None,
    ) -> tuple[Any, set[float | str]] | None:
        """
        Zero-copy read-only `mmap` exact-blob lookup for `/api/nc/volume_frame`.
        Streams directly from the NVMe `.pgl2` file into `fn(view_nd, dtype_name, shape)`
        without allocating a 276 MB intermediate float32 heap copy, while holding the reader
        refcount until `mm.close()` finishes (Windows WinError 32 safe).
        Returns `(fn_result, persisted_sentinels)` on hit, or `None` on miss/corruption.
        """
        t0 = time.perf_counter()
        exact_key = make_entry_key(fv_sig, starts, counts)
        target_path: Path | None = None
        req_gen = 0
        req_dir: Path | None = None
        sentinels: set[float | str] = set()

        with self._lock:
            if not self._enabled or self._dir is None:
                return None
            rec = self._entries.get(exact_key)
            if rec is None or (expected_dtype is not None and rec["dtype"] != expected_dtype):
                return None
            req_gen = self._writer_gen
            req_dir = self._dir
            target_path = self._blob_path(exact_key)
            self._active_reads[exact_key] = self._active_reads.get(exact_key, 0) + 1
            self._entries.move_to_end(exact_key)
            rec["ts"] = time.time()
            s_vals = self._sentinels_by_fv.get(fv_sig)
            if s_vals:
                sentinels = set(s_vals)

        out_val: Any = None
        hit_bytes = 0
        corrupt = False
        try:
            with open(target_path, "rb") as fp:
                st = os.fstat(fp.fileno())
                hdr = fp.read(PGL2_HEADER_SIZE)
                meta = _unpack_and_validate_header(hdr, st.st_size)
                if meta is None:
                    corrupt = True
                else:
                    dt, dtype_name, shape, payload_bytes = meta
                    if (expected_dtype is not None and dtype_name != expected_dtype) or shape != list(counts):
                        corrupt = True
                    else:
                        mm = mmap.mmap(fp.fileno(), 0, access=mmap.ACCESS_READ)
                        try:
                            view = np.frombuffer(mm, dtype=dt, offset=PGL2_HEADER_SIZE, count=payload_bytes // int(dt.itemsize)).reshape(shape)
                            try:
                                out_val = fn(view, dtype_name, shape)
                                hit_bytes = payload_bytes
                            finally:
                                del view
                        finally:
                            mm.close()
        except OSError:
            corrupt = True
        finally:
            purge_paths: list[Path] = []
            with self._lock:
                self._dec_read_locked(exact_key)
                if self._writer_gen == req_gen and self._dir == req_dir:
                    if corrupt and self._active_reads.get(exact_key, 0) == 0:
                        bp = self._remove_entry_meta_locked(exact_key)
                        if bp is not None:
                            purge_paths.append(bp)
                    if hit_bytes > 0:
                        elapsed_ms = (time.perf_counter() - t0) * 1000.0
                        self._hits += 1
                        self._bytes_read += hit_bytes
                        self._read_time_ms_total += elapsed_ms
                        self._read_ops += 1
                    else:
                        self._misses += 1
            if purge_paths:
                self._evict_paths_outside_lock(purge_paths)
            if self._deferred_deletes:
                self._retry_deferred_deletes()

        if hit_bytes > 0:
            return out_val, sentinels
        return None

    def _dec_read_locked(self, key: str) -> None:
        cur = self._active_reads.get(key, 0)
        if cur <= 1:
            self._active_reads.pop(key, None)
        else:
            self._active_reads[key] = cur - 1

    def put_async(
        self,
        fv_sig: str,
        starts: tuple[int, ...],
        counts: tuple[int, ...],
        arr: np.ndarray,
        dtype_name: str,
        shape: list[int],
        sentinels: set[Any] | tuple[Any, ...] | list[Any] | None = None,
    ) -> bool:
        """
        Queue a decoded slice for asynchronous atomic write to local Disk L2 Cache.
        Returns True if accepted into the write queue, False if skipped/disabled/already cached.
        """
        if dtype_name not in NP_TO_DTYPE_CODE:
            return False
        nbytes = int(arr.nbytes)
        if arr.size <= 1 or nbytes < MIN_ENTRY_BYTES or nbytes > MAX_ENTRY_BYTES:
            return False
        if arr.ndim < 1 or arr.ndim > 8 or len(starts) != arr.ndim or len(counts) != arr.ndim:
            return False
        if tuple(int(s) for s in arr.shape) != tuple(int(c) for c in counts):
            return False

        clean_sent: tuple[float | str, ...] = ()
        if sentinels:
            s_list: list[float | str] = []
            for v in sentinels:
                cleaned = _clean_sentinel_item(v)
                if cleaned is not None:
                    s_list.append(cleaned)
            if s_list:
                clean_sent = tuple(_sort_sentinels(s_list))

        key = make_entry_key(fv_sig, starts, counts)
        with self._lock:
            if not self._enabled or self._dir is None or self._max_bytes <= 0:
                return False
            enqueue_gen = self._generation
            if clean_sent:
                prev_s = self._sentinels_by_fv.setdefault(fv_sig, set())
                if not set(clean_sent).issubset(prev_s):
                    prev_s.update(clean_sent)
                    self._index_dirty = True
            if key in self._entries or key in self._write_pending_keys or key in self._writing_keys:
                return False
            # Skip writing a redundant sub-slab when a strictly larger parent of same dtype is already on disk
            fv_keys = self._by_file_var.get(fv_sig)
            if fv_keys:
                ndim = len(starts)
                for k in fv_keys:
                    c_rec = self._entries.get(k)
                    if (
                        c_rec is not None
                        and c_rec["dtype"] == dtype_name
                        and len(c_rec["starts"]) == ndim
                        and _slice_contains(c_rec["starts"], c_rec["counts"], starts, counts)
                    ):
                        return False
            # Enforce bounded async write queue so slow disks never cause RAM buildup
            while (
                self._write_queue
                and (
                    len(self._write_queue) >= WRITER_MAX_QUEUE_ITEMS
                    or self._write_queue_bytes + nbytes > WRITER_MAX_QUEUE_BYTES
                )
            ):
                dropped = self._write_queue.popleft()
                self._write_pending_keys.discard(dropped[0])
                self._write_queue_bytes = max(0, self._write_queue_bytes - dropped[7])
                self._write_drops += 1
            if nbytes > WRITER_MAX_QUEUE_BYTES:
                self._write_drops += 1
                return False

            # Guarantee contiguous native-endian array reference (zero-copy when already contiguous)
            target_dt = DTYPE_CODE_TO_NP[NP_TO_DTYPE_CODE[dtype_name]][0]
            arr_c = np.ascontiguousarray(arr, dtype=target_dt)
            self._write_queue.append(
                (key, fv_sig, starts, counts, arr_c, dtype_name, [int(s) for s in shape], nbytes, clean_sent, enqueue_gen)
            )
            self._write_pending_keys.add(key)
            self._write_queue_bytes += nbytes
            self._ensure_writer_locked()
            self._write_cond.notify()
            return True

    def _write_one_sync(
        self,
        root: Path,
        gen: int,
        key: str,
        fv_sig: str,
        starts: tuple[int, ...],
        counts: tuple[int, ...],
        arr: np.ndarray,
        dtype_name: str,
        shape: list[int],
        sentinels: tuple[float | str, ...] = (),
    ) -> None:
        dtype_code = NP_TO_DTYPE_CODE.get(dtype_name)
        if dtype_code is None:
            return
        payload_bytes = int(arr.nbytes)
        blob_bytes = PGL2_HEADER_SIZE + payload_bytes
        hdr = _pack_header(dtype_code, tuple(shape), payload_bytes)

        # Pre-evict BEFORE writing tmp_path so drive free-space floor is NEVER violated
        pre_evict_paths: list[Path] = []
        with self._lock:
            if not self._enabled or self._dir != root or self._generation != gen:
                return
            eff_limit = self._effective_max_bytes_locked()
            if blob_bytes > eff_limit:
                return
            pre_evict_paths = self._collect_evictions_locked(max(0, eff_limit - blob_bytes))
        if pre_evict_paths:
            self._evict_paths_outside_lock(pre_evict_paths)

        # Re-verify actual free disk space after pre-eviction before writing tmp_path
        total_disk, free_disk = self._get_disk_usage(root)
        if total_disk > 0:
            floor = self._compute_safety_floor_bytes(total_disk)
            if free_disk < floor + blob_bytes:
                return

        bp = self._blob_path(key, root)
        tmp_path = bp.parent / f"{key}.{os.getpid()}.{threading.get_ident()}.{secrets.token_hex(4)}.tmp"
        try:
            bp.parent.mkdir(parents=True, exist_ok=True)
            with open(tmp_path, "wb") as fp:
                fp.write(hdr)
                mv = memoryview(arr).cast("B")
                try:
                    step = 8 * 1024 * 1024
                    if len(mv) <= step:
                        fp.write(mv)
                    else:
                        for off in range(0, len(mv), step):
                            fp.write(mv[off : off + step])
                finally:
                    mv.release()
                fp.flush()
        except OSError as exc:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
            with self._lock:
                self._last_error = str(exc)
            return

        # Atomic generation gate under lock BEFORE os.replace(tmp_path, bp) and registration!
        # Guarantees stale pre-clear writers NEVER overwrite or delete a post-clear blob.
        evict_paths: list[Path] = []
        stale_tmp: Path | None = None
        replace_err: OSError | None = None
        with self._lock:
            if not self._enabled or self._dir != root or self._generation != gen or self._active_reads.get(key, 0) > 0:
                stale_tmp = tmp_path
            else:
                try:
                    os.replace(tmp_path, bp)
                except OSError as exc:
                    replace_err = exc
                    stale_tmp = tmp_path
                else:
                    self._deferred_deletes.discard(str(bp))
                    fv_keys = self._by_file_var.get(fv_sig)
                    if fv_keys:
                        ndim = len(starts)
                        subsumed = [
                            ck
                            for ck in list(fv_keys)
                            if ck != key
                            and ck in self._entries
                            and self._entries[ck]["dtype"] == dtype_name
                            and len(self._entries[ck]["starts"]) == ndim
                            and _slice_contains(starts, counts, self._entries[ck]["starts"], self._entries[ck]["counts"])
                            and self._active_reads.get(ck, 0) == 0
                        ]
                        for ck in subsumed:
                            cbp = self._remove_entry_meta_locked(ck)
                            if cbp is not None:
                                evict_paths.append(cbp)

                    old = self._entries.pop(key, None)
                    if old is not None:
                        self._total_bytes = max(0, self._total_bytes - int(old["bytes"]))
                    rec = {
                        "key": key,
                        "fv": fv_sig,
                        "starts": starts,
                        "counts": counts,
                        "dtype": dtype_name,
                        "shape": shape,
                        "bytes": blob_bytes,
                        "ts": time.time(),
                    }
                    self._entries[key] = rec
                    self._entries.move_to_end(key)
                    self._by_file_var.setdefault(fv_sig, set()).add(key)
                    if sentinels:
                        self._sentinels_by_fv.setdefault(fv_sig, set()).update(sentinels)
                    self._total_bytes += blob_bytes
                    self._bytes_written += blob_bytes
                    self._index_dirty = True

                    eff_limit = self._effective_max_bytes_locked()
                    evict_paths.extend(self._collect_evictions_locked(eff_limit, protected_key=key))
            if replace_err is not None:
                self._last_error = str(replace_err)

        if stale_tmp is not None:
            try:
                if stale_tmp.exists():
                    stale_tmp.unlink()
            except OSError:
                pass
        if evict_paths:
            self._evict_paths_outside_lock(evict_paths)

    def _writer_loop(self) -> None:
        while True:
            item = None
            root: Path | None = None
            gen = 0
            flush_snap: tuple[Path | None, list[dict[str, Any]], dict[str, list[float | str]]] | None = None

            with self._write_cond:
                while not self._writer_stop and not self._write_queue:
                    now = time.time()
                    if (
                        self._index_dirty
                        and not self._index_flushing
                        and (now - self._last_index_flush) >= INDEX_FLUSH_INTERVAL_SEC
                    ):
                        flush_snap = self._snapshot_entries_locked()
                        self._index_dirty = False
                        self._index_flushing = True
                        self._last_index_flush = now
                        break
                    self._write_cond.wait(timeout=1.0)
                if flush_snap is None:
                    if self._writer_stop and not self._write_queue:
                        if self._index_dirty and not self._index_flushing:
                            flush_snap = self._snapshot_entries_locked()
                            self._index_dirty = False
                            self._index_flushing = True
                            self._last_index_flush = time.time()
                        else:
                            return
                    elif self._write_queue:
                        cand = self._write_queue.popleft()
                        self._write_pending_keys.discard(cand[0])
                        self._write_queue_bytes = max(0, self._write_queue_bytes - cand[7])
                        enqueue_gen = cand[9]
                        if self._enabled and self._dir is not None and enqueue_gen == self._generation:
                            item = cand
                            root = self._dir
                            gen = enqueue_gen
                            self._writing_now += 1
                            self._writing_keys.add(cand[0])

            if flush_snap is not None:
                try:
                    if flush_snap[0] is not None:
                        self._flush_index_snapshot(flush_snap[0], flush_snap[1], flush_snap[2])
                    self._retry_deferred_deletes()
                finally:
                    with self._lock:
                        self._index_flushing = False
                        should_exit = bool(self._writer_stop and not self._write_queue)
                if should_exit:
                    return
                continue

            if item is not None and root is not None:
                key, fv_sig, starts, counts, arr, dtype_name, shape, _nb, sent_t, _egen = item
                try:
                    self._write_one_sync(root, gen, key, fv_sig, starts, counts, arr, dtype_name, shape, sent_t)
                except Exception as exc:
                    with self._lock:
                        self._last_error = str(exc)
                finally:
                    with self._lock:
                        self._writing_now = max(0, self._writing_now - 1)
                        self._writing_keys.discard(key)
                snap_now: tuple[Path | None, list[dict[str, Any]], dict[str, list[float | str]]] | None = None
                with self._lock:
                    now = time.time()
                    if (
                        self._index_dirty
                        and not self._index_flushing
                        and (now - self._last_index_flush) >= INDEX_FLUSH_INTERVAL_SEC
                    ):
                        snap_now = self._snapshot_entries_locked()
                        self._index_dirty = False
                        self._index_flushing = True
                        self._last_index_flush = now
                if snap_now is not None:
                    try:
                        if snap_now[0] is not None:
                            self._flush_index_snapshot(snap_now[0], snap_now[1], snap_now[2])
                    finally:
                        with self._lock:
                            self._index_flushing = False
                self._retry_deferred_deletes()

    def flush(self, timeout: float = 5.0) -> None:
        """Wait for pending and in-flight background writes to finish and persist index.json atomically."""
        deadline = time.perf_counter() + max(0.1, timeout)
        while time.perf_counter() < deadline:
            with self._lock:
                if not self._write_queue and self._writing_now == 0:
                    break
            time.sleep(0.015)
        with self._lock:
            snap = self._snapshot_entries_locked() if self._index_dirty else (None, [], {})
            self._index_dirty = False
            self._last_index_flush = time.time()
        if snap[0] is not None:
            self._flush_index_snapshot(snap[0], snap[1], snap[2])

    def clear(self) -> dict[str, Any]:
        """Safely delete all Pelagic `.pgl2` blobs and index inside the cache directory."""
        root: Path | None = None
        freed_bytes = 0
        has_active_writer = False
        with self._lock:
            root = self._dir
            freed_bytes = self._total_bytes
            has_active_writer = self._writing_now > 0
            self._generation += 1
            self._write_queue.clear()
            self._write_pending_keys.clear()
            self._write_queue_bytes = 0
            self._entries.clear()
            self._by_file_var.clear()
            self._sentinels_by_fv.clear()
            self._total_bytes = 0
            self._index_dirty = False
            self._hits = 0
            self._subslice_hits = 0
            self._tiling_hits = 0
            self._misses = 0
            self._bytes_read = 0
            self._bytes_written = 0
            self._read_time_ms_total = 0.0
            self._read_ops = 0

        removed_files = 0
        own_pid_tag = f".{os.getpid()}."
        if root is not None and root.is_dir() and not root.is_symlink():
            blobs = root / BLOBS_SUBDIR
            if blobs.is_dir() and not blobs.is_symlink():
                for shard in list(blobs.iterdir()):
                    if not shard.is_dir() or shard.is_symlink():
                        continue
                    for f in list(shard.iterdir()):
                        if f.is_symlink():
                            continue
                        if f.name.endswith(".pgl2"):
                            stem = f.name[:-5]
                            skip_unlink = False
                            with self._lock:
                                if stem in self._entries or stem in self._write_pending_keys or stem in self._writing_keys:
                                    skip_unlink = True
                                elif self._active_reads.get(stem, 0) > 0:
                                    self._deferred_deletes.add(str(f))
                                    skip_unlink = True
                            if skip_unlink:
                                continue
                            try:
                                f.unlink()
                                removed_files += 1
                            except PermissionError:
                                with self._lock:
                                    self._deferred_deletes.add(str(f))
                            except OSError:
                                pass
                        elif f.name.endswith(".tmp"):
                            # Skip active writer's in-flight .tmp (stale-gen _write_one_sync cleans it up safely)
                            if has_active_writer and own_pid_tag in f.name:
                                continue
                            try:
                                f.unlink()
                                removed_files += 1
                            except OSError:
                                pass
                    try:
                        if not any(shard.iterdir()):
                            shard.rmdir()
                    except OSError:
                        pass
            for f in list(root.iterdir()):
                if f.is_symlink():
                    continue
                if f.name == INDEX_FILENAME or (f.name.startswith(INDEX_FILENAME) and f.name.endswith(".tmp")):
                    with self._lock:
                        # Do not delete an index newly written by a post-clear generation
                        has_new = bool(self._entries or self._index_flushing)
                    if has_new and f.name == INDEX_FILENAME:
                        continue
                    try:
                        f.unlink()
                    except OSError:
                        pass

        return {
            "cleared": True,
            "freedBytes": freed_bytes,
            "removedFiles": removed_files,
            "status": self.status(),
        }

    def status(self) -> dict[str, Any]:
        with self._lock:
            total_disk, free_disk = self._get_disk_usage(self._dir)
            eff_max = self._effective_max_bytes_locked()
            avg_read_ms = (self._read_time_ms_total / self._read_ops) if self._read_ops > 0 else 0.0
            is_ssd = is_path_on_ssd(self._dir) if self._dir is not None else None
            rec_ssd: str | None = None
            if is_ssd is False:
                cand_rec = find_best_ssd_cache_dir(min_free_gb=15.0, current_dir=self._dir)
                if cand_rec and is_path_on_ssd(Path(cand_rec)) is True:
                    rec_ssd = cand_rec
            return {
                "enabled": self._enabled,
                "dir": str(self._dir) if self._dir is not None else "",
                "isSsd": is_ssd,
                "recommendedSsdDir": rec_ssd,
                "maxBytes": self._max_bytes,
                "maxGB": round(self._max_bytes / (1024 ** 3), 2),
                "effectiveMaxBytes": eff_max,
                "usedBytes": self._total_bytes,
                "entryCount": len(self._entries),
                "pendingWrites": len(self._write_queue),
                "hits": self._hits,
                "subsliceHits": self._subslice_hits,
                "tilingHits": self._tiling_hits,
                "misses": self._misses,
                "bytesRead": self._bytes_read,
                "bytesWritten": self._bytes_written,
                "avgReadMs": round(avg_read_ms, 2),
                "freeDiskBytes": free_disk,
                "totalDiskBytes": total_disk,
                "writeDrops": self._write_drops,
                "lastError": self._last_error,
            }

    def shutdown(self, timeout: float = 2.0) -> None:
        with self._write_cond:
            self._writer_stop = True
            # Drop unstarted queued writes on app shutdown so only active in-flight writes
            # complete and pelagic_l2_index.json flushes well before Electron's exit grace timer.
            self._write_queue.clear()
            self._write_pending_keys.clear()
            self._write_queue_bytes = 0
            self._write_cond.notify_all()
            threads = list(self._writer_threads)
        deadline = time.perf_counter() + max(0.1, timeout)
        for th in threads:
            if th.is_alive():
                rem = max(0.05, deadline - time.perf_counter())
                th.join(timeout=rem)
        with self._lock:
            snap = self._snapshot_entries_locked() if self._index_dirty else (None, [], {})
            self._index_dirty = False
        if snap[0] is not None:
            self._flush_index_snapshot(snap[0], snap[1], snap[2])
        self._retry_deferred_deletes()
