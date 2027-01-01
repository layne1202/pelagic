#!/usr/bin/env python3
"""
Build standalone native NetCDF backend (`nc_server/nc_server.exe` on Windows,
`nc_server/nc_server` on macOS/Linux) using PyInstaller --onedir mode so:
  - End users do NOT need Python, Anaconda, netCDF4, or numpy installed.
  - Cold start drops from ~23s (--onefile extraction) to <0.6s (~40x faster).
  - Zero _MEI* temp extraction directories are ever written to C:/TEMP.

Usage:
  python desktop/build_backend.py
"""
from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENTRY = HERE / "backend" / "nc_server.py"
WORK_DIR = Path(os.environ.get("PYI_WORK_DIR", str(HERE / "_pyi_build")))
DIST_DIR = HERE / "backend" / "bin"


def main() -> None:
    if not ENTRY.is_file():
        raise SystemExit(f"Entry script not found: {ENTRY}")

    # Clean previous artifacts (both legacy --onefile exe and prior --onedir folder)
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    for stale in (DIST_DIR / "nc_server.exe", DIST_DIR / "nc_server"):
        try:
            if stale.is_dir():
                shutil.rmtree(stale)
            elif stale.is_file():
                stale.unlink()
        except OSError:
            pass
    WORK_DIR.mkdir(parents=True, exist_ok=True)

    basin_mask_candidates = [
        HERE.parent / "src" / "data" / "geo" / "oceanBasins1deg.json",
        HERE / "backend" / "oceanBasins1deg.json",
        Path(r"E:\Software\pelagic\src\data\geo\oceanBasins1deg.json"),
    ]
    basin_mask_json = next((p for p in basin_mask_candidates if p.is_file()), None)
    add_data_args: list[str] = []
    if basin_mask_json is not None:
        sep = ";" if os.name == "nt" else ":"
        add_data_args = ["--add-data", f"{basin_mask_json}{sep}."]
        print(f"Bundling ocean basin mask: {basin_mask_json}", flush=True)
    else:
        print(
            "WARNING: oceanBasins1deg.json not found in any candidate path "
            f"({[str(p) for p in basin_mask_candidates]}); ocean basin masks will be unavailable!",
            file=sys.stderr,
            flush=True,
        )

    # Ensure h5py is available for parallel direct-chunk HDF5 acceleration (safe fallback if offline)
    if importlib.util.find_spec("h5py") is None:
        print("h5py not installed; attempting pip install h5py for parallel HDF5 acceleration...", flush=True)
        subprocess.call([sys.executable, "-m", "pip", "install", "--quiet", "h5py"])
        importlib.invalidate_caches()
    h5py_args: list[str] = (
        ["--collect-all", "h5py", "--hidden-import", "h5py"]
        if importlib.util.find_spec("h5py") is not None
        else []
    )
    if not h5py_args:
        print("Warning: h5py unavailable; nc_server will fall back to netCDF4 reader.", flush=True)

    # Ensure & bundle hdf5plugin compression filters (Zstd, LZ4, Blosc, Bitshuffle, etc.)
    if importlib.util.find_spec("hdf5plugin") is None:
        print("hdf5plugin not installed; attempting pip install hdf5plugin for Zstd/LZ4/Blosc HDF5 filters...", flush=True)
        subprocess.call([sys.executable, "-m", "pip", "install", "--quiet", "hdf5plugin"])
        importlib.invalidate_caches()
    hdf5plugin_args: list[str] = (
        ["--collect-all", "hdf5plugin", "--hidden-import", "hdf5plugin"]
        if importlib.util.find_spec("hdf5plugin") is not None
        else []
    )
    if hdf5plugin_args:
        print("Bundling hdf5plugin compression filters (Zstd/LZ4/Blosc/Bitshuffle).", flush=True)
    else:
        print("Warning: hdf5plugin unavailable; Zstd/LZ4/Blosc HDF5 filters will be unavailable.", flush=True)

    cmd = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onedir",
        "--console",
        "--name", "nc_server",
        "--paths", str(HERE / "backend"),
        "--distpath", str(DIST_DIR),
        "--workpath", str(WORK_DIR / "work"),
        "--specpath", str(WORK_DIR),
        "--collect-all", "netCDF4",
        *h5py_args,
        *hdf5plugin_args,
        "--collect-all", "cftime",
        "--hidden-import", "netCDF4._netCDF4",
        "--hidden-import", "cftime._cftime",
        "--hidden-import", "geo_proj",
        "--hidden-import", "mat_reader",
        "--hidden-import", "disk_cache",
        *add_data_args,
        "--exclude-module", "matplotlib",
        "--exclude-module", "scipy",
        "--exclude-module", "pandas",
        "--exclude-module", "tkinter",
        "--exclude-module", "PyQt5",
        "--exclude-module", "PyQt6",
        "--exclude-module", "IPython",
        str(ENTRY),
    ]
    print("Running:", " ".join(cmd), flush=True)
    rc = subprocess.call(cmd)
    if rc != 0:
        raise SystemExit(rc)

    exe_name = "nc_server.exe" if os.name == "nt" else "nc_server"
    out_dir = DIST_DIR / "nc_server"
    out_bin = out_dir / exe_name
    if not out_bin.is_file():
        raise SystemExit(f"Expected binary not produced: {out_bin}")

    total_bytes = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
    size_mb = total_bytes / (1024 * 1024)
    print(f"OK (onedir): {out_bin} (bundle total {size_mb:.1f} MB)", flush=True)

    try:
        shutil.rmtree(WORK_DIR)
    except OSError:
        pass


if __name__ == "__main__":
    main()
