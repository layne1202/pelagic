"""
Exhaustive tests for Pelagic Local NVMe / SSD Disk L2 Cache (`disk_cache.py` + `nc_server.py`):
- Bit-exact float32/float64 roundtrip (NaN, extremes, tiny fluxes, high pressures)
- Direct fp.seek() contiguous sub-slicing & non-contiguous sub-slicing
- Contiguous Z-slab tiling across multiple on-disk blobs
- Parent/child deduplication
- Cross-session persistence & crash/orphan/corruption self-healing
- LRU eviction & safe user-directory isolation (never deletes unrelated user files!)
- Source-file modification automatic invalidation
- Single-file <-> multi-file cross-merge cache sharing via live HTTP server
- Multi-threaded concurrent read/write/evict/clear stress safety (Windows WinError 32 safe)
- HTTP API endpoints (/api/nc/disk_cache/status, /config, /clear)
"""

from __future__ import annotations

import concurrent.futures
import http.client
import json
import os
import sys
import threading
import time
from pathlib import Path

import netCDF4 as nc
import numpy as np
import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import disk_cache  # noqa: E402
import nc_server  # noqa: E402


def _post_json(port: int, token: str, path: str, payload: dict) -> tuple[int, dict[str, str], bytes]:
    data = json.dumps(payload).encode("utf-8")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request(
            "POST",
            path,
            body=data,
            headers={
                "X-Browzarr-Token": token,
                "Content-Type": "application/json",
                "Content-Length": str(len(data)),
            },
        )
        resp = conn.getresponse()
        return resp.status, {k: v for k, v in resp.getheaders()}, resp.read()
    finally:
        conn.close()


def test_pgl2_bit_exact_roundtrip_subslice_seek_tiling_and_dedup(tmp_path):
    cache_dir = tmp_path / "disk_cache"
    dc = disk_cache.DiskL2Cache(cache_dir=cache_dir, max_gb=1.0, enabled=True)
    try:
        fv = disk_cache.make_file_var_sig((("/data/test.nc", 12345, 999999, 0, 0),), "OXY", "")

        # 1. Float32 bit-exact roundtrip with NaN, tiny flux (1e-9), and large pressure (101325.25)
        cube = np.arange(1 * 6 * 32 * 48, dtype=np.float32).reshape(1, 6, 32, 48)
        cube[0, 0, 0, 0] = np.nan
        cube[0, 1, 5, 5] = 1.23456e-9
        cube[0, 2, 10, 10] = 101325.25
        cube[0, 5, 31, 47] = -98765.5

        assert dc.put_async(fv, (0, 0, 0, 0), (1, 6, 32, 48), cube, "float32", [1, 6, 32, 48]) is True
        dc.flush()

        hit = dc.get(fv, (0, 0, 0, 0), (1, 6, 32, 48))
        assert hit is not None
        got, dt, sh = hit
        assert dt == "float32" and sh == [1, 6, 32, 48]
        assert np.array_equal(got, cube, equal_nan=True)

        # 2. Direct fp.seek() contiguous 2D plane sub-slice hit out of cached 4D cube!
        sub_hit = dc.get(fv, (0, 2, 0, 0), (1, 1, 32, 48))
        assert sub_hit is not None
        sub_arr, sub_dt, sub_sh = sub_hit
        assert sub_dt == "float32" and sub_sh == [1, 1, 32, 48]
        assert np.array_equal(sub_arr, cube[:, 2:3, :, :], equal_nan=True)
        assert dc.status()["subsliceHits"] == 1

        # 3. Non-contiguous spatial crop sub-slice hit
        crop_hit = dc.get(fv, (0, 1, 4, 4), (1, 2, 10, 12))
        assert crop_hit is not None
        assert np.array_equal(crop_hit[0], cube[:, 1:3, 4:14, 4:16], equal_nan=True)

        # 4. Writing a redundant child slab when parent exists MUST be skipped
        assert dc.put_async(fv, (0, 2, 0, 0), (1, 1, 32, 48), sub_arr, "float32", [1, 1, 32, 48]) is False
        assert dc.status()["entryCount"] == 1

        # 5. Contiguous Z-slab tiling on NVMe + parent eviction of child slabs
        fv2 = disk_cache.make_file_var_sig((("/data/test2.nc", 999, 888, 0, 0),), "TEMP", "")
        s0 = np.full((1, 2, 64, 64), 11.5, dtype=np.float32)  # 32 KB > MIN_ENTRY_BYTES
        s1 = np.full((1, 2, 64, 64), 22.5, dtype=np.float32)
        s2 = np.full((1, 2, 64, 64), 33.5, dtype=np.float32)
        assert dc.put_async(fv2, (0, 0, 0, 0), (1, 2, 64, 64), s0, "float32", [1, 2, 64, 64]) is True
        assert dc.put_async(fv2, (0, 2, 0, 0), (1, 2, 64, 64), s1, "float32", [1, 2, 64, 64]) is True
        assert dc.put_async(fv2, (0, 4, 0, 0), (1, 2, 64, 64), s2, "float32", [1, 2, 64, 64]) is True
        dc.flush()
        assert dc.status()["entryCount"] == 4

        tiled = dc.get(fv2, (0, 0, 0, 0), (1, 6, 64, 64))
        assert tiled is not None
        t_arr, t_dt, t_sh = tiled
        assert t_dt == "float32" and t_sh == [1, 6, 64, 64]
        assert np.all(t_arr[:, 0:2] == 11.5)
        assert np.all(t_arr[:, 2:4] == 22.5)
        assert np.all(t_arr[:, 4:6] == 33.5)
        assert dc.status()["tilingHits"] == 1

        # Writing the full parent evicts all 3 child slabs cleanly
        assert dc.put_async(fv2, (0, 0, 0, 0), (1, 6, 64, 64), t_arr, "float32", [1, 6, 64, 64]) is True
        dc.flush()
        assert dc.status()["entryCount"] == 2  # cube + full parent (3 child slabs evicted!)

        # 6. Float64 precision roundtrip
        fv64 = disk_cache.make_file_var_sig((("/data/f64.nc", 77, 88, 0, 0),), "TIME_2D", "")
        arr64 = np.linspace(1e12, 1e12 + 100.0, 64 * 64, dtype=np.float64).reshape(64, 64)
        assert dc.put_async(fv64, (0, 0), (64, 64), arr64, "float64", [64, 64]) is True
        dc.flush()
        h64 = dc.get(fv64, (0, 0), (64, 64))
        assert h64 is not None and h64[1] == "float64"
        assert np.array_equal(h64[0], arr64)
    finally:
        dc.shutdown()


def test_cross_session_persistence_lru_eviction_and_corruption_recovery(tmp_path):
    cache_dir = tmp_path / "disk_cache"
    fv = disk_cache.make_file_var_sig((("/data/persist.nc", 100, 200, 0, 0),), "SALT", "")
    # Each blob is 256 KB + 64B header
    arrs = [np.full((1, 256, 256), float(i + 1), dtype=np.float32) for i in range(6)]

    # Cap at ~850 KB -> holds at most 3 blobs (3 * 262208 = 786,624 <= 870,400 < 4 * 262208)
    dc1 = disk_cache.DiskL2Cache(cache_dir=cache_dir, max_gb=0.00081, enabled=True)
    for i, a in enumerate(arrs):
        assert dc1.put_async(fv, (i, 0, 0), (1, 256, 256), a, "float32", [1, 256, 256]) is True
        dc1.flush()
    st1 = dc1.status()
    assert st1["entryCount"] == 3
    assert st1["usedBytes"] <= st1["maxBytes"]
    # Oldest 0, 1, 2 evicted; newest 3, 4, 5 survive
    assert dc1.get(fv, (0, 0, 0), (1, 256, 256)) is None
    assert dc1.get(fv, (5, 0, 0), (1, 256, 256)) is not None
    dc1.shutdown()

    # Drop an orphan .tmp and an orphan .pgl2 to simulate mid-crash residue
    orphan_dir = cache_dir / "blobs" / "ff"
    orphan_dir.mkdir(parents=True, exist_ok=True)
    orphan_tmp = orphan_dir / "deadbeef.123.tmp"
    orphan_blob = orphan_dir / "ffffffffffffffffffffffffffffffff.pgl2"
    orphan_tmp.write_bytes(b"partial")
    orphan_blob.write_bytes(b"orphan")

    # Reopen in a brand new instance: survivors persist, orphans cleaned automatically!
    dc2 = disk_cache.DiskL2Cache(cache_dir=cache_dir, max_gb=0.00081, enabled=True)
    try:
        assert not orphan_tmp.exists()
        assert not orphan_blob.exists()
        assert dc2.status()["entryCount"] == 3
        got4 = dc2.get(fv, (4, 0, 0), (1, 256, 256))
        assert got4 is not None and np.all(got4[0] == 5.0)

        # Corrupt blob 4 on disk (flip header byte) -> get() must detect CRC mismatch, return None, and purge it!
        k4 = disk_cache.make_entry_key(fv, (4, 0, 0), (1, 256, 256))
        bp4 = cache_dir / "blobs" / k4[:2] / f"{k4}.pgl2"
        assert bp4.is_file()
        raw = bytearray(bp4.read_bytes())
        raw[10] ^= 0xFF
        bp4.write_bytes(bytes(raw))
        assert dc2.get(fv, (4, 0, 0), (1, 256, 256)) is None
        assert not bp4.exists()
        assert dc2.status()["entryCount"] == 2
    finally:
        dc2.shutdown()


def test_safe_directory_isolation_never_deletes_user_files(tmp_path):
    user_dir = tmp_path / "MyScienceData"
    user_dir.mkdir()
    precious = user_dir / "important_paper.nc"
    precious.write_bytes(b"do not touch")

    resolved = disk_cache.resolve_safe_cache_dir(str(user_dir))
    assert resolved == user_dir / "PelagicDiskCache"

    dc = disk_cache.DiskL2Cache(cache_dir=user_dir, max_gb=0.5, enabled=True)
    try:
        fv = disk_cache.make_file_var_sig((("/a.nc", 1, 2, 0, 0),), "V", "")
        dc.put_async(fv, (0, 0), (64, 64), np.ones((64, 64), dtype=np.float32), "float32", [64, 64])
        dc.flush()
        dc.clear()
        assert precious.is_file() and precious.read_bytes() == b"do not touch"
    finally:
        dc.shutdown()


def test_concurrent_read_write_evict_clear_stress(tmp_path):
    dc = disk_cache.DiskL2Cache(cache_dir=tmp_path / "stress_cache", max_gb=0.004, enabled=True)
    fv = disk_cache.make_file_var_sig((("/stress.nc", 10, 20, 0, 0),), "OXY", "")
    errors: list[BaseException] = []
    stop_flag = threading.Event()

    def writer(wid: int):
        try:
            for k in range(25):
                idx = wid * 25 + k
                arr = np.full((1, 128, 128), float(idx), dtype=np.float32)  # 64 KB
                dc.put_async(fv, (idx, 0, 0), (1, 128, 128), arr, "float32", [1, 128, 128])
                if k % 11 == 0:
                    time.sleep(0.002)
        except BaseException as exc:
            errors.append(exc)

    def reader():
        try:
            i = 0
            while not stop_flag.is_set():
                got = dc.get(fv, (i % 75, 0, 0), (1, 128, 128))
                if got is not None:
                    assert got[0].shape == (1, 128, 128)
                i += 1
        except BaseException as exc:
            errors.append(exc)

    try:
        r_threads = [threading.Thread(target=reader) for _ in range(3)]
        for rt in r_threads:
            rt.start()
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            futs = [pool.submit(writer, w) for w in range(3)]
            time.sleep(0.05)
            dc.clear()
            for f in futs:
                f.result(timeout=15.0)
        dc.flush()
        stop_flag.set()
        for rt in r_threads:
            rt.join(timeout=5.0)
        assert not errors, f"Concurrency errors: {errors}"
    finally:
        dc.shutdown()


def test_http_api_multi_to_single_sharing_and_source_mtime_invalidation(tmp_path, monkeypatch):
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    (out_dir / "index.html").write_text("<html>ok</html>", encoding="utf-8")

    # Isolated Disk L2 instance patched onto nc_server
    l2_dir = tmp_path / "disk_l2"
    dc = disk_cache.DiskL2Cache(cache_dir=l2_dir, max_gb=1.0, enabled=True)
    monkeypatch.setattr(nc_server, "DISK_L2_CACHE", dc)

    # Create 3 multi-file 4D NetCDF files (>= 16 KB per frame so Disk L2 caches them)
    paths: list[str] = []
    for m in range(3):
        fp = tmp_path / f"do_2023{m + 1:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", 4)
            ds.createDimension("lat", 40)
            ds.createDimension("lon", 60)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 2023-01-01"
            tv[:] = [m * 30.0]
            ds.createVariable("depth", "f4", ("depth",))[:] = [1, 50, 200, 500]
            ds.createVariable("lat", "f4", ("lat",))[:] = np.linspace(-60, 60, 40)
            ds.createVariable("lon", "f4", ("lon",))[:] = np.linspace(-180, 180, 60)
            v = ds.createVariable("oxy", "f4", ("time", "depth", "lat", "lon"), zlib=True)
            v[:] = np.full((1, 4, 40, 60), 100.0 + m * 25.0, dtype=np.float32)  # 38.4 KB
        paths.append(str(fp))

    token = "disk-l2-test-token"
    store = nc_server.SessionStore()
    srv = nc_server.FastTCPServer(("127.0.0.1", 0), nc_server.BrowzarrHandler, out_dir, token, store)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        # 1. Check /api/nc/disk_cache/status
        st, _, raw = _post_json(port, token, "/api/nc/disk_cache/status", {})
        assert st == 200
        info = json.loads(raw)
        assert info["ok"] is True and info["enabled"] is True and info["entryCount"] == 0

        # 2. Open multi-file session and read timestep 1 -> populates Disk L2!
        st, _, raw = _post_json(port, token, "/api/nc/open_multi", {"paths": paths})
        assert st == 200
        sid_multi = json.loads(raw)["sessionId"]
        st, hdr, buf = _post_json(
            port,
            token,
            "/api/nc/slice",
            {"sessionId": sid_multi, "variable": "oxy", "starts": [1, 0, 0, 0], "counts": [1, 4, 40, 60]},
        )
        assert st == 200 and hdr.get("X-Cache") == "MISS"
        arr_multi = np.frombuffer(buf, dtype=np.float32).reshape(1, 4, 40, 60)
        assert arr_multi[0, 0, 0, 0] == pytest.approx(125.0)
        dc.flush()
        assert dc.status()["entryCount"] == 1

        # 3. Close multi-file session, open file #1 standalone -> MUST HIT DISK L2 (X-Cache: HIT, zero HDF5 read!)
        _post_json(port, token, "/api/nc/close", {"sessionId": sid_multi})
        st, _, raw = _post_json(port, token, "/api/nc/open", {"path": paths[1]})
        assert st == 200
        sid_single = json.loads(raw)["sessionId"]

        orig_read = nc_server._read_entry_ds_var
        hdf5_calls = 0

        def counting_read(*a, **kw):
            nonlocal hdf5_calls
            hdf5_calls += 1
            return orig_read(*a, **kw)

        monkeypatch.setattr(nc_server, "_read_entry_ds_var", counting_read)
        st, hdr, buf = _post_json(
            port,
            token,
            "/api/nc/slice",
            {"sessionId": sid_single, "variable": "oxy", "starts": [0, 0, 0, 0], "counts": [1, 4, 40, 60]},
        )
        assert st == 200 and hdr.get("X-Cache") == "HIT"
        assert hdf5_calls == 0, "Expected Disk L2 hit with ZERO HDF5 reads!"
        assert dc.status()["hits"] >= 1
        assert np.frombuffer(buf, dtype=np.float32)[0] == pytest.approx(125.0)

        # 4. Modify source file #1 on disk (changes mtime_ns) -> reopen MUST invalidate Disk L2 and read new value!
        _post_json(port, token, "/api/nc/close", {"sessionId": sid_single})
        time.sleep(0.05)
        with nc.Dataset(paths[1], "r+") as ds:
            ds.variables["oxy"][:] = np.full((1, 4, 40, 60), 999.0, dtype=np.float32)
        # Ensure mtime advances even on coarse filesystem timestamps
        cur_st = os.stat(paths[1])
        os.utime(paths[1], ns=(cur_st.st_atime_ns, cur_st.st_mtime_ns + 2_000_000_000))

        st, _, raw = _post_json(port, token, "/api/nc/open", {"path": paths[1]})
        sid_mod = json.loads(raw)["sessionId"]
        st, hdr, buf = _post_json(
            port,
            token,
            "/api/nc/slice",
            {"sessionId": sid_mod, "variable": "oxy", "starts": [0, 0, 0, 0], "counts": [1, 4, 40, 60]},
        )
        assert st == 200 and hdr.get("X-Cache") == "MISS"
        assert hdf5_calls == 1
        assert np.frombuffer(buf, dtype=np.float32)[0] == pytest.approx(999.0)

        # 5. Live config & clear via HTTP endpoints + strict type validation
        st, _, raw = _post_json(port, token, "/api/nc/disk_cache/config", {"maxGB": True})
        assert st == 400
        st, _, raw = _post_json(port, token, "/api/nc/disk_cache/config", {"enabled": "yes"})
        assert st == 400
        st, _, raw = _post_json(port, token, "/api/nc/disk_cache/config", {"dir": r"\\evil-server\share\cache"})
        assert st == 400

        st, _, raw = _post_json(port, token, "/api/nc/disk_cache/config", {"maxGB": 15, "enabled": True})
        assert st == 200 and json.loads(raw)["maxGB"] == pytest.approx(15.0)
        assert nc_server._active_bin_slice_cache_max_bytes() in (256 * 1024 * 1024, 384 * 1024 * 1024)
        assert nc_server._active_bin_slice_cache_max_bytes() < nc_server.BIN_SLICE_CACHE_MAX_BYTES_NO_L2

        # Toggling Disk L2 OFF must restore full Python L1 RAM cap!
        st, _, raw = _post_json(port, token, "/api/nc/disk_cache/config", {"enabled": False})
        assert st == 200 and json.loads(raw)["enabled"] is False
        assert nc_server._active_bin_slice_cache_max_bytes() == nc_server.BIN_SLICE_CACHE_MAX_BYTES_NO_L2

        st, _, raw = _post_json(port, token, "/api/nc/disk_cache/config", {"enabled": True})
        assert st == 200 and json.loads(raw)["enabled"] is True
        dc.flush()
        st, _, raw = _post_json(port, token, "/api/nc/disk_cache/clear", {})
        assert st == 200
        cleared = json.loads(raw)
        assert cleared["cleared"] is True and cleared["status"]["entryCount"] == 0
    finally:
        dc.shutdown()
        srv.shutdown()
        srv.server_close()
        store.close_all()


def test_audit_hardening_security_isolation_sentinels_and_fast_shutdown(tmp_path, monkeypatch):
    # 1. Unsafe directory guards: UNC, OS system dirs, NUL bytes
    for bad in (r"\\server\share\pelagic", "//server/share/pelagic", "C:\\Windows\\Temp\\cache", "C:\\Program Files\\Pelagic", "bad\x00path"):
        with pytest.raises(ValueError):
            disk_cache.resolve_safe_cache_dir(bad)

    # 2. Tampered pelagic_l2_index.json with path-traversal key & corrupt record must NOT touch external files
    #    and must preserve valid entries!
    cache_dir = tmp_path / "sec_cache"
    outside_victim = tmp_path / "victim.pgl2"
    outside_victim.write_bytes(b"precious-outside-file")

    dc1 = disk_cache.DiskL2Cache(cache_dir=cache_dir, max_gb=0.5, enabled=True)
    fv = disk_cache.make_file_var_sig((("/data/sent.nc", 500, 600, 0, 0),), "OXY", "dt:float32")
    arr = np.full((1, 64, 64), 42.0, dtype=np.float32)
    assert dc1.put_async(fv, (0, 0, 0), (1, 64, 64), arr, "float32", [1, 64, 64], sentinels=(-9999.0, 9.96921e36)) is True
    dc1.flush()
    dc1.shutdown()

    idx_path = cache_dir / disk_cache.INDEX_FILENAME
    idx_data = json.loads(idx_path.read_text(encoding="utf-8"))
    idx_data["entries"].append({
        "key": "../../victim",
        "fv": fv,
        "starts": [0, 0, 0],
        "counts": [1, 64, 64],
        "dtype": "float32",
        "shape": [1, 64, 64],
        "bytes": 12345,
        "ts": 1.0,
    })
    idx_data["entries"].append({"key": "not-hex-garbage", "starts": "corrupt"})
    idx_path.write_text(json.dumps(idx_data), encoding="utf-8")

    dc2 = disk_cache.DiskL2Cache(cache_dir=cache_dir, max_gb=0.5, enabled=True)
    try:
        assert dc2.status()["entryCount"] == 1
        assert outside_victim.is_file() and outside_victim.read_bytes() == b"precious-outside-file"
        # Sentinels persisted across restart!
        assert dc2.get_sentinels(fv) == {-9999.0, 9.96921e36}

        # 3. Expected dtype mismatch isolation: requesting float64 when float32 is stored MUST miss!
        assert dc2.get(fv, (0, 0, 0), (1, 64, 64), expected_dtype="float64") is None
        hit32 = dc2.get(fv, (0, 0, 0), (1, 64, 64), expected_dtype="float32")
        assert hit32 is not None and hit32[1] == "float32"

        # 4. Overview stride & target dtype isolation in _build_disk_cache_spec
        fp = tmp_path / "dummy.nc"
        fp.write_bytes(b"0123456789")
        monkeypatch.setattr(nc_server, "DISK_L2_CACHE", dc2)
        base_entry = {"paths": [str(fp)], "overview": {}, "lruLock": threading.Lock()}
        ov_entry = {"paths": [str(fp)], "overview": {"v": {"strides": [1, 2, 2]}}, "lruLock": threading.Lock()}
        sp_full_f32 = nc_server._build_disk_cache_spec(base_entry, "v", [1, 64, 64], [0, 0, 0], [1, 64, 64], False, None, expected_dtype="float32")
        sp_full_f64 = nc_server._build_disk_cache_spec(base_entry, "v", [1, 64, 64], [0, 0, 0], [1, 64, 64], False, None, expected_dtype="float64")
        sp_ov_f32 = nc_server._build_disk_cache_spec(ov_entry, "v", [1, 64, 64], [0, 0, 0], [1, 64, 64], False, None, expected_dtype="float32")
        assert sp_full_f32 is not None and sp_full_f64 is not None and sp_ov_f32 is not None
        assert sp_full_f32[0] != sp_full_f64[0]
        assert sp_full_f32[0] != sp_ov_f32[0]

        # 5. Fast shutdown drops queued unstarted writes cleanly well under 1.5s
        t0 = time.perf_counter()
        for k in range(10):
            dc2.put_async(fv, (k + 1, 0, 0), (1, 128, 128), np.ones((1, 128, 128), dtype=np.float32), "float32", [1, 128, 128])
        dc2.shutdown(timeout=1.5)
        assert (time.perf_counter() - t0) < 1.5
    finally:
        dc2.shutdown()


def test_volume_frame_endpoint_bit_exact_parity_and_2thread_zero_drops(tmp_path, monkeypatch):
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    (out_dir / "index.html").write_text("<html>ok</html>", encoding="utf-8")

    # 1. Parallel 2-thread burst of 30 blobs -> ZERO writeDrops!
    burst_dir = tmp_path / "burst_l2"
    dc_burst = disk_cache.DiskL2Cache(cache_dir=burst_dir, max_gb=1.0, enabled=True)
    try:
        for i in range(30):
            fv_i = disk_cache.make_file_var_sig(((f"/data/m{i:02d}.nc", 1000 + i, 2000 + i, 0, 0),), "OXY", "dt:float32")
            slab = np.full((1, 4, 64, 64), float(i + 1), dtype=np.float32)  # 64 KB
            assert dc_burst.put_async(fv_i, (0, 0, 0, 0), (1, 4, 64, 64), slab, "float32", [1, 4, 64, 64]) is True
        dc_burst.flush(timeout=10.0)
        st_b = dc_burst.status()
        assert st_b["writeDrops"] == 0
        assert st_b["entryCount"] == 30
    finally:
        dc_burst.shutdown()

    # 2. Live HTTP /api/nc/volume_frame parity (uint8 + float16, NaN, out-of-range, scalingFactor, span==0)
    #    + Disk L2 single-blob caching + cross-view O(1) fp.seek() 2D plane sub-slice reuse!
    l2_dir = tmp_path / "vol_l2"
    dc = disk_cache.DiskL2Cache(cache_dir=l2_dir, max_gb=1.0, enabled=True)
    monkeypatch.setattr(nc_server, "DISK_L2_CACHE", dc)

    # Synthetic 4D cube with tricky edge values: NaN, below minVal, exact minVal, midpoints, exact maxVal, above maxVal
    nz, ny, nx = 4, 32, 48
    base_cube = np.linspace(-50.0, 450.0, nz * ny * nx, dtype=np.float32).reshape(1, nz, ny, nx)
    base_cube[0, 0, 0, 0] = np.nan
    base_cube[0, 1, 5, 5] = 0.0
    base_cube[0, 2, 10, 10] = 400.0
    base_cube[0, 3, 20, 20] = 9999.0

    paths: list[str] = []
    for m in range(2):
        fp = tmp_path / f"vol_{m:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", nz)
            ds.createDimension("lat", ny)
            ds.createDimension("lon", nx)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 2023-01-01"
            tv[:] = [m * 30.0]
            ds.createVariable("depth", "f4", ("depth",))[:] = [1, 50, 200, 500]
            ds.createVariable("lat", "f4", ("lat",))[:] = np.linspace(-60, 60, ny)
            ds.createVariable("lon", "f4", ("lon",))[:] = np.linspace(-180, 180, nx)
            v = ds.createVariable("oxy", "f4", ("time", "depth", "lat", "lon"), zlib=True)
            v[:] = base_cube + (m * 10.0)
        paths.append(str(fp))

    token = "vol-frame-token"
    store = nc_server.SessionStore()
    srv = nc_server.FastTCPServer(("127.0.0.1", 0), nc_server.BrowzarrHandler, out_dir, token, store)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        st, _, raw = _post_json(port, token, "/api/nc/open_multi", {"paths": paths})
        assert st == 200
        sid = json.loads(raw)["sessionId"]

        # Exact reference matching frontend TextureMakers.tsx writeNormalizedIntoBuffer
        def js_ref_u8(arr_f32: np.ndarray, min_v: float, max_v: float, sf: float) -> np.ndarray:
            span = max_v - min_v
            inv_range = 0.0 if span == 0.0 else 1.0 / span
            raw_to_scaled = (10.0 ** (-sf)) if sf else 1.0
            scale = 254.0 * inv_range
            flat = arr_f32.ravel().astype(np.float64)
            out = np.empty(flat.size, dtype=np.uint8)
            for i, x in enumerate(flat):
                sc = (x * raw_to_scaled - min_v) * scale
                if np.isnan(sc):
                    out[i] = 255
                elif sc < 0.0:
                    out[i] = 0
                elif sc > 254.0:
                    out[i] = 254
                else:
                    out[i] = int(sc)
            return out

        # A. Cold uint8 volume_frame (scalingFactor=0, min=0, max=400) -> bit-exact 0 LSB match + persists full float32 cube to Disk L2!
        st, hdr, buf = _post_json(
            port,
            token,
            "/api/nc/volume_frame",
            {
                "sessionId": sid,
                "variable": "oxy",
                "starts": [0, 0, 0, 0],
                "counts": [1, nz, ny, nx],
                "minVal": 0.0,
                "maxVal": 400.0,
                "scalingFactor": 0,
                "outDtype": "uint8",
            },
        )
        assert st == 200 and hdr.get("X-Dtype") == "uint8" and hdr.get("X-Cache") == "MISS"
        got_u8 = np.frombuffer(buf, dtype=np.uint8)
        exp_u8 = js_ref_u8(base_cube, 0.0, 400.0, 0.0)
        assert np.array_equal(got_u8, exp_u8), "uint8 volume_frame must match TextureMakers.tsx bit-for-bit!"
        assert got_u8[0] == 255  # NaN -> 255
        dc.flush()
        assert dc.status()["entryCount"] == 1

        # B. Repeat call with DIFFERENT min/max & non-zero scalingFactor + float16 -> MUST HIT DISK L2 (ZERO HDF5 reads!)
        orig_read = nc_server._read_entry_ds_var
        hdf5_calls = 0

        def counting_read(*a, **kw):
            nonlocal hdf5_calls
            hdf5_calls += 1
            return orig_read(*a, **kw)

        monkeypatch.setattr(nc_server, "_read_entry_ds_var", counting_read)

        # Clear Python L1 to prove Disk L2 serves it directly
        entry = store.get(sid)
        with entry["lock"]:
            entry["binSliceCache"].clear()
            entry["binSliceCacheBytes"] = 0

        st, hdr, buf_sf = _post_json(
            port,
            token,
            "/api/nc/volume_frame",
            {
                "sessionId": sid,
                "variable": "oxy",
                "starts": [0, 0, 0, 0],
                "counts": [1, nz, ny, nx],
                "minVal": 0.0,
                "maxVal": 4.0,
                "scalingFactor": 2,
                "outDtype": "uint8",
            },
        )
        assert st == 200 and hdr.get("X-Cache") == "HIT"
        assert hdf5_calls == 0
        assert np.array_equal(np.frombuffer(buf_sf, dtype=np.uint8), js_ref_u8(base_cube, 0.0, 4.0, 2.0))

        # C. float16 volume_frame parity + NaN preservation
        st, hdr, buf_f16 = _post_json(
            port,
            token,
            "/api/nc/volume_frame",
            {
                "sessionId": sid,
                "variable": "oxy",
                "starts": [0, 0, 0, 0],
                "counts": [1, nz, ny, nx],
                "minVal": 0.0,
                "maxVal": 400.0,
                "scalingFactor": 0,
                "outDtype": "float16",
            },
        )
        assert st == 200 and hdr.get("X-Dtype") == "float16" and hdf5_calls == 0
        got_f16 = np.frombuffer(buf_f16, dtype=np.dtype("<f2"))
        assert np.isnan(got_f16[0])
        assert float(got_f16[1 * ny * nx + 5 * nx + 5]) == pytest.approx(0.0)
        assert float(got_f16[2 * ny * nx + 10 * nx + 10]) == pytest.approx(1.0)

        # D. span == 0 edge case (minVal == maxVal): finite -> 0, NaN -> 255
        st, hdr, buf_zero = _post_json(
            port,
            token,
            "/api/nc/volume_frame",
            {
                "sessionId": sid,
                "variable": "oxy",
                "starts": [0, 0, 0, 0],
                "counts": [1, nz, ny, nx],
                "minVal": 50.0,
                "maxVal": 50.0,
                "scalingFactor": 0,
                "outDtype": "uint8",
            },
        )
        assert st == 200
        got_z = np.frombuffer(buf_zero, dtype=np.uint8)
        assert got_z[0] == 255
        assert np.all(got_z[1:] == 0)

        # E. Cross-view reuse: requesting a single 2D plane via /api/nc/slice hits the SAME Disk L2 3D blob via fp.seek()!
        with entry["lock"]:
            entry["binSliceCache"].clear()
            entry["binSliceCacheBytes"] = 0
        st, hdr, buf_2d = _post_json(
            port,
            token,
            "/api/nc/slice",
            {"sessionId": sid, "variable": "oxy", "starts": [0, 2, 0, 0], "counts": [1, 1, ny, nx]},
        )
        assert st == 200 and hdr.get("X-Cache") == "HIT" and hdf5_calls == 0
        assert dc.status()["subsliceHits"] >= 1
        assert np.array_equal(np.frombuffer(buf_2d, dtype=np.float32).reshape(1, 1, ny, nx), base_cube[:, 2:3, :, :], equal_nan=True)
    finally:
        dc.shutdown()
        srv.shutdown()
        srv.server_close()
        store.close_all()
