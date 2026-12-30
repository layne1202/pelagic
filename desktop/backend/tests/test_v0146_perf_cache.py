"""
Comprehensive tests for Pelagic v0.14.6 backend performance, caching, priority preemption,
thread safety, vectorized compute, binary export, and desktop shell fixes (Track A).
"""

from __future__ import annotations

import concurrent.futures
import http.client
import json
import math
import os
import re
import struct
import sys
import threading
import time
import urllib.parse
import zlib
from pathlib import Path

import netCDF4 as nc
import numpy as np
import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import mat_reader  # noqa: E402
import nc_server  # noqa: E402


def _post_raw(
    port: int,
    token: str,
    path: str,
    body_bytes: bytes,
    extra_headers: dict[str, str] | None = None,
    content_type: str = "application/json",
) -> tuple[int, dict[str, str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        headers = {
            "X-Browzarr-Token": token,
            "Content-Type": content_type,
            "Content-Length": str(len(body_bytes)),
        }
        if extra_headers:
            headers.update(extra_headers)
        conn.request("POST", path, body=body_bytes, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        hdrs = {k: v for k, v in resp.getheaders()}
        return resp.status, hdrs, raw
    finally:
        conn.close()


def _post_json(
    port: int,
    token: str,
    path: str,
    payload: dict,
    extra_headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    data = json.dumps(payload).encode("utf-8")
    return _post_raw(port, token, path, data, extra_headers=extra_headers, content_type="application/json")


@pytest.fixture(scope="module")
def server_ctx(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("pelagic_v0146")
    out_dir = tmp / "out"
    out_dir.mkdir()
    (out_dir / "index.html").write_text("<html>ok</html>", encoding="utf-8")

    token = "test-v0146-token"
    store = nc_server.SessionStore()
    srv = nc_server.FastTCPServer(("127.0.0.1", 0), nc_server.BrowzarrHandler, out_dir, token, store)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        yield {"port": port, "token": token, "store": store, "tmp": tmp, "srv": srv}
    finally:
        srv.shutdown()
        srv.server_close()
        store.close_all()


# ---------------------------------------------------------------------------
# 1. Priority Preemption, Dedicated BG Pool & Prefetch Deduplication
# ---------------------------------------------------------------------------

def test_priority_preemption_and_bg_executor_and_pf_dedup(server_ctx, monkeypatch):
    # Dedicated 2-worker background executor distinct from foreground executor
    bg_ex = nc_server._get_h5_bg_executor()
    fg_ex = nc_server._get_h5_executor()
    assert isinstance(nc_server._H5_BG_EXECUTOR, concurrent.futures.ThreadPoolExecutor)
    assert bg_ex is not fg_ex
    assert getattr(bg_ex, "_max_workers", None) == 2
    assert nc_server.FastTCPServer.request_queue_size == 64
    assert nc_server.H5_LRU_MAX_OPEN == 128

    # Create a chunked 3D dataset with > 20 chunks so mini-batch preemption (every 16 chunks) is exercised
    p = server_ctx["tmp"] / "chunked_preempt.nc"
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 6)
        ds.createDimension("lat", 24)
        ds.createDimension("lon", 32)
        t_v = ds.createVariable("time", "f8", ("time",))
        t_v.units = "days since 2020-01-01"
        t_v[:] = np.arange(6, dtype=np.float64) * 30.0
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = np.linspace(-60, 60, 24)
        lo[:] = np.linspace(-180, 180, 32)
        # chunksizes=(1, 4, 4) -> 6 * 8 = 48 chunks per timestep (>16 chunks!)
        var = ds.createVariable("temp", "f4", ("time", "lat", "lon"), zlib=True, chunksizes=(1, 4, 4))
        var.units = "degC"
        for ti in range(6):
            var[ti, :, :] = (10.0 + ti + np.arange(24 * 32, dtype=np.float32).reshape(24, 32) * 0.01)

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Direct preemption test: while _foreground_request() is held, _read_h5py_direct_chunks(..., is_background=True)
    # MUST immediately raise _PrefetchPreempted!
    with nc_server._foreground_request():
        assert nc_server._FG_ACTIVE >= 1
        assert not nc_server._FG_IDLE_EVENT.is_set()
        with pytest.raises(nc_server._PrefetchPreempted):
            nc_server._read_h5py_direct_chunks(
                entry, 0, "temp", [0, 0, 0], [1, 24, 32], False, is_background=True
            )
    assert nc_server._FG_ACTIVE == 0
    assert nc_server._FG_IDLE_EVENT.is_set()

    # HTTP X-Priority: background yields while foreground is active, waits cleanly, and still returns 200!
    bg_result: dict[str, object] = {}
    fg_entered = threading.Event()
    release_fg = threading.Event()

    def _hold_fg():
        with nc_server._foreground_request():
            fg_entered.set()
            release_fg.wait(timeout=3.0)

    def _run_bg_http():
        fg_entered.wait(timeout=2.0)
        t0 = time.perf_counter()
        st_b, hdr_b, buf_b = _post_json(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/slice",
            {"sessionId": sid, "variable": "temp", "starts": [1, 0, 0], "counts": [1, 24, 32]},
            extra_headers={"X-Priority": "background"},
        )
        bg_result["elapsed"] = time.perf_counter() - t0
        bg_result["status"] = st_b
        bg_result["buf"] = buf_b
        bg_result["hdr"] = hdr_b

    th_fg = threading.Thread(target=_hold_fg)
    th_bg = threading.Thread(target=_run_bg_http)
    th_fg.start()
    th_bg.start()
    fg_entered.wait(timeout=2.0)
    time.sleep(0.18)
    release_fg.set()
    th_fg.join(timeout=5.0)
    th_bg.join(timeout=5.0)

    assert bg_result["status"] == 200
    assert float(bg_result["elapsed"]) >= 0.14  # waited for foreground before completing
    arr_bg = np.frombuffer(bg_result["buf"], dtype=np.float32).reshape(1, 24, 32)
    assert arr_bg[0, 0, 0] == pytest.approx(11.0, abs=1e-4)

    # Prefetch deduplication: enqueue while foreground holds _FG_IDLE_EVENT so worker waits cleanly
    with nc_server._foreground_request():
        res1 = nc_server.enqueue_prefetch_slices(
            entry,
            "temp",
            [
                {"starts": [1, 0, 0], "counts": [1, 24, 32]},  # already cached!
                {"starts": [2, 0, 0], "counts": [1, 24, 32]},
                {"starts": [2, 0, 0], "counts": [1, 24, 32]},  # duplicate in same call!
                {"starts": [3, 0, 0], "counts": [1, 24, 32]},
            ],
        )
        assert res1["alreadyCached"] == 1
        assert res1["queued"] == 2

        # Re-enqueuing the same slices while queued in pf_queue_set MUST skip them!
        res2 = nc_server.enqueue_prefetch_slices(
            entry,
            "temp",
            [
                {"starts": [2, 0, 0], "counts": [1, 24, 32]},
                {"starts": [3, 0, 0], "counts": [1, 24, 32]},
                {"starts": [4, 0, 0], "counts": [1, 24, 32]},
            ],
        )
        assert res2["queued"] == 1
        assert len(entry["prefetchQueue"]) == 3
        assert len(entry["prefetchQueueSet"]) == 3

    # Once foreground finishes, background worker drains queue into binSliceCache
    deadline = time.perf_counter() + 5.0
    while time.perf_counter() < deadline:
        if nc_server._bin_cache_has(entry, ("temp", (4, 0, 0), (1, 24, 32))):
            break
        time.sleep(0.05)
    assert nc_server._bin_cache_has(entry, ("temp", (2, 0, 0), (1, 24, 32)))
    assert nc_server._bin_cache_has(entry, ("temp", (4, 0, 0), (1, 24, 32)))
    assert not entry.get("inFlightSlices")

    # Verify /api/nc/var_info alias works alongside /api/nc/varinfo
    st_vi, _, raw_vi = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/var_info", {"sessionId": sid, "variable": "temp"}
    )
    assert st_vi == 200
    assert json.loads(raw_vi)["info"]["name"] == "temp"


# ---------------------------------------------------------------------------
# 2. /api/nc/slice_batch Endpoint (Multi-File, Stride, Cache Speedup & Partial Errors)
# ---------------------------------------------------------------------------

def test_slice_batch_multi_file_correctness_stride_and_errors(server_ctx):
    paths = []
    for m in range(1, 13):
        fp = server_ctx["tmp"] / f"batch_2022{m:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("lat", 12)
            ds.createDimension("lon", 16)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 2022-01-01"
            tv[:] = [(m - 1) * 30.0]
            ds.createVariable("lat", "f4", ("lat",))[:] = np.linspace(-55, 55, 12)
            ds.createVariable("lon", "f4", ("lon",))[:] = np.linspace(0, 350, 16)
            v = ds.createVariable("o2", "f4", ("time", "lat", "lon"), zlib=True, chunksizes=(1, 6, 8))
            arr = np.full((1, 12, 16), 200.0 + m * 5.0, dtype=np.float32)
            arr[0, 0, 0] = np.nan
            arr[0, 11, 15] = 300.0 + m
            v[:] = arr
        paths.append(str(fp))

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    req_slices = [{"start": [i, 0, 0], "count": [1, 12, 16]} for i in range(12)]
    t0 = time.perf_counter()
    st_b, hdr_b, buf_b = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice_batch",
        {"sessionId": sid, "varPath": "o2", "slices": req_slices},
        extra_headers={"X-Priority": "background"},
    )
    t_cold = time.perf_counter() - t0
    assert st_b == 200
    assert hdr_b["Content-Type"] == "application/octet-stream"
    metas = json.loads(hdr_b["X-Batch-Meta"])
    assert len(metas) == 12
    for i, m_item in enumerate(metas):
        assert m_item["error"] is None
        assert m_item["shape"] == [1, 12, 16]
        assert m_item["byteLength"] == 12 * 16 * 4
        assert m_item["nanCount"] == 1
        assert m_item["min"] == pytest.approx(200.0 + (i + 1) * 5.0, abs=1e-4)
        assert m_item["max"] == pytest.approx(300.0 + (i + 1), abs=1e-4)
        sl_bytes = buf_b[m_item["byteOffset"] : m_item["byteOffset"] + m_item["byteLength"]]
        sl_arr = np.frombuffer(sl_bytes, dtype="<f4").reshape(1, 12, 16)
        assert np.isnan(sl_arr[0, 0, 0])
        assert sl_arr[0, 5, 5] == pytest.approx(200.0 + (i + 1) * 5.0, abs=1e-4)
        assert sl_arr[0, 11, 15] == pytest.approx(300.0 + (i + 1), abs=1e-4)

    # Second call hits binSliceCache instantaneously
    t1 = time.perf_counter()
    st_b2, hdr_b2, buf_b2 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice_batch",
        {"sessionId": sid, "varPath": "o2", "slices": req_slices},
    )
    t_warm = time.perf_counter() - t1
    assert st_b2 == 200
    assert buf_b2 == buf_b
    assert t_warm <= max(0.25, t_cold * 1.5)

    # Strided slice + partial out-of-bounds error in one batch
    st_s, hdr_s, buf_s = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice_batch",
        {
            "sessionId": sid,
            "varPath": "o2",
            "slices": [
                {"start": [0, 0, 0], "count": [1, 12, 16], "step": [1, 2, 2]},
                {"start": [999, 0, 0], "count": [1, 12, 16]},
            ],
        },
    )
    assert st_s == 200
    ms = json.loads(hdr_s["X-Batch-Meta"])
    assert ms[0]["error"] is None and ms[0]["shape"] == [1, 6, 8]
    assert ms[1]["error"] is not None and ms[1]["byteLength"] == 0

    # Reject >32 slices
    st_ov, _, _ = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice_batch",
        {"sessionId": sid, "varPath": "o2", "slices": [{"start": [0, 0, 0], "count": [1, 1, 1]}] * 33},
    )
    assert st_ov == 400


# ---------------------------------------------------------------------------
# 3. _InFlightSlot Sharing, sentinel_set Concurrency, Sub-Slice LRU, Hardlink Fallback
# ---------------------------------------------------------------------------

def test_inflight_slot_dedup_large_slice_and_error_propagation(server_ctx, monkeypatch):
    p = server_ctx["tmp"] / "inflight_slot.nc"
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 16)
        ds.createDimension("lon", 16)
        ds.createVariable("lat", "f4", ("lat",))[:] = np.arange(16)
        ds.createVariable("lon", "f4", ("lon",))[:] = np.arange(16)
        v = ds.createVariable("v", "f4", ("lat", "lon"))
        v[:] = np.arange(256, dtype=np.float32).reshape(16, 16)

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Force slice (1024 bytes) to exceed BIN_SLICE_MAX_ENTRY_BYTES so waiters MUST receive leader's slot.result directly!
    monkeypatch.setattr(nc_server, "BIN_SLICE_MAX_ENTRY_BYTES", 64)
    read_calls = 0
    read_lock = threading.Lock()
    orig_read = nc_server._read_entry_ds_var

    def slow_read(*args, **kwargs):
        nonlocal read_calls
        with read_lock:
            read_calls += 1
        time.sleep(0.15)
        return orig_read(*args, **kwargs)

    monkeypatch.setattr(nc_server, "_read_entry_ds_var", slow_read)

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futs = [
            pool.submit(nc_server._read_var_array_binary_ex, entry, "v", [0, 0], [16, 16])
            for _ in range(4)
        ]
        results = [f.result(timeout=5.0) for f in futs]

    assert read_calls == 1, f"Expected leader-only read via _InFlightSlot, got {read_calls}"
    for arr, dt, sh, _hit in results:
        assert dt == "float32" and sh == [16, 16]
        assert np.allclose(arr, np.arange(256, dtype=np.float32).reshape(16, 16))
    assert not entry.get("inFlightSlices")

    # Verify exception propagation to all waiters when leader raises
    def failing_read(*args, **kwargs):
        time.sleep(0.08)
        raise RuntimeError("simulated disk read failure")

    monkeypatch.setattr(nc_server, "_read_entry_ds_var", failing_read)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futs_err = [
            pool.submit(nc_server._read_var_array_binary_ex, entry, "v", [0, 0], [8, 8])
            for _ in range(3)
        ]
        for f in futs_err:
            with pytest.raises(RuntimeError, match="simulated disk read failure"):
                f.result(timeout=5.0)
    assert not entry.get("inFlightSlices")


def test_sentinel_cache_thread_safety_and_subslice_lru_touch(server_ctx):
    p = server_ctx["tmp"] / "sentinel_race.nc"
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("depth", 4)
        ds.createDimension("lat", 16)
        ds.createDimension("lon", 16)
        ds.createVariable("depth", "f4", ("depth",))[:] = [5, 20, 50, 100]
        ds.createVariable("lat", "f4", ("lat",))[:] = np.linspace(-40, 40, 16)
        ds.createVariable("lon", "f4", ("lon",))[:] = np.linspace(0, 350, 16)
        sst = ds.createVariable("sst", "f4", ("depth", "lat", "lon"), zlib=True, chunksizes=(1, 8, 8))
        sst.units = "degC"
        data = np.full((4, 16, 16), 21.5, dtype=np.float32)
        data[0, 0, 0] = -1000.0
        data[1, 1, 1] = np.float32(9.96921e36)
        data[2, 2, 2] = 1e9
        data[3, 3, 3] = -9999.0
        sst[:] = data

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Hammer concurrent reads across all 4 depth layers with 8 threads to verify zero sentinel_set race
    def _worker(k: int):
        d_idx = k % 4
        arr, _ = nc_server._read_entry_ds_var(entry, 0, "sst", [d_idx, 0, 0], [1, 16, 16], False)
        return d_idx, arr

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        outs = list(pool.map(_worker, range(32)))

    for d_idx, arr in outs:
        assert np.isnan(arr[0, d_idx, d_idx])
        assert arr[0, 10, 10] == pytest.approx(21.5, abs=1e-4)

    snap = nc_server._get_sentinel_snapshot(entry, "sst")
    assert {-1000.0, 1e9, -9999.0}.issubset(snap)

    # Sub-slice parent cache hit MUST move parent key to MRU end!
    nc_server._bin_cache_put(entry, ("sst", (0, 0, 0), (4, 16, 16)), np.ones((4, 16, 16), dtype=np.float32), "float32", [4, 16, 16])
    nc_server._bin_cache_put(entry, ("other", (0,), (4,)), np.ones((4,), dtype=np.float32), "float32", [4])
    assert list(entry["binSliceCache"].keys())[-1][0] == "other"
    sub_hit = nc_server._bin_cache_get(entry, ("sst", (2, 0, 0), (1, 16, 16)))
    assert sub_hit is not None
    assert list(entry["binSliceCache"].keys())[-1] == ("sst", (0, 0, 0), (4, 16, 16))


def test_h5_ntfs_hardlink_fallback_and_cleanup(server_ctx, monkeypatch):
    if os.name != "nt" or not nc_server.H5PY_AVAILABLE:
        pytest.skip("Windows NTFS hardlink fallback test requires Windows + h5py")

    uni_dir = server_ctx["tmp"] / "中文目录_test"
    uni_dir.mkdir(exist_ok=True)
    ascii_tmp = server_ctx["tmp"] / "ascii_src_for_hardlink.nc"
    fp = uni_dir / "海洋数据_01.nc"
    with nc.Dataset(ascii_tmp, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 8)
        ds.createDimension("lon", 8)
        ds.createVariable("lat", "f4", ("lat",))[:] = np.arange(8)
        ds.createVariable("lon", "f4", ("lon",))[:] = np.arange(8)
        v = ds.createVariable("sal", "f4", ("lat", "lon"), zlib=True, chunksizes=(4, 4))
        v[:] = np.full((8, 8), 35.0, dtype=np.float32)
    os.replace(ascii_tmp, fp)

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Simulate h5py failing on non-ASCII path + no 8.3 short path -> forces NTFS hardlink fallback
    real_h5_file = nc_server.h5py.File

    def fake_h5_file(path_arg, mode="r", *args, **kwargs):
        if not str(path_arg).isascii():
            raise OSError("Simulated ANSI fopen failure on non-ASCII path")
        return real_h5_file(path_arg, mode, *args, **kwargs)

    monkeypatch.setattr(nc_server.h5py, "File", fake_h5_file)
    monkeypatch.setattr(nc_server, "_win_short_path", lambda _p: None)

    with nc_server.NC_GLOBAL_LOCK:
        h5f = nc_server._open_h5_for_entry_locked(entry, 0)
    assert h5f is not None
    link_path = entry.get("h5Links", {}).get(0)
    assert link_path and os.path.exists(link_path)

    # Verify chunk read works via hardlink
    res = nc_server._read_h5py_direct_chunks(entry, 0, "sal", [0, 0], [8, 8], False)
    assert res is not None
    assert float(res[0][3, 3]) == pytest.approx(35.0, abs=1e-4)

    # Closing session MUST unlink temporary hardlink cleanly
    server_ctx["store"].close(sid)
    assert not os.path.exists(link_path)


# ---------------------------------------------------------------------------
# 4. open_multi: timeCalendar Returned & Exact Timestamps for 65-120 Non-Dated Files
# ---------------------------------------------------------------------------

def test_open_multi_returns_time_calendar_and_exact_timestamps_70_nondated_files(server_ctx):
    sub = server_ctx["tmp"] / "nondated70"
    sub.mkdir(exist_ok=True)
    # 70 non-dated files with irregular spacing (e.g. 31/28/31/30 days + a 50-day gap at index 35)
    expected_times = []
    cur = 100.0
    paths = []
    for i in range(70):
        step = [31.0, 28.0, 31.0, 30.0][i % 4]
        if i == 35:
            step = 50.0  # Breaks naive linear extrapolation!
        if i > 0:
            cur += step
        expected_times.append(cur)
        fp = sub / f"sim_step_{i:03d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("lat", 4)
            ds.createDimension("lon", 4)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 2000-01-01"
            tv.calendar = "noleap"
            tv[:] = [cur]
            ds.createVariable("lat", "f4", ("lat",))[:] = [-30, -10, 10, 30]
            ds.createVariable("lon", "f4", ("lon",))[:] = [0, 90, 180, 270]
            v = ds.createVariable("temp", "f4", ("time", "lat", "lon"))
            v[:] = np.full((1, 4, 4), float(i), dtype=np.float32)
        paths.append(str(fp))

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    resp = json.loads(raw)
    assert resp["timeCalendar"] == "noleap"
    assert resp["multiFileCount"] == 70
    sid = resp["sessionId"]

    st_t, hdr_t, buf_t = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "time"}
    )
    assert st_t == 200
    assert hdr_t["X-Dtype"] == "float64"
    got_times = np.frombuffer(buf_t, dtype=np.float64)
    assert got_times.size == 70
    assert np.allclose(got_times, np.asarray(expected_times, dtype=np.float64), atol=1e-6)


# ---------------------------------------------------------------------------
# 5. Lock-Free _build_curvilinear_lookup Verification
# ---------------------------------------------------------------------------

def test_curvilinear_jfa_runs_outside_nc_global_lock(server_ctx, monkeypatch):
    p = server_ctx["tmp"] / "curv_lockfree.nc"
    ny, nx = 20, 30
    lat1d = np.linspace(-40.0, 40.0, ny)
    lon1d = np.linspace(-60.0, 60.0, nx)
    lon2d, lat2d = np.meshgrid(lon1d, lat1d)
    lat2d = lat2d + 0.5 * np.sin(np.deg2rad(lon2d * 3.0))
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("j", ny)
        ds.createDimension("i", nx)
        vla = ds.createVariable("TLAT", "f4", ("j", "i"))
        vlo = ds.createVariable("TLONG", "f4", ("j", "i"))
        vla.units = "degrees_north"
        vlo.units = "degrees_east"
        vla[:] = lat2d
        vlo[:] = lon2d
        vt = ds.createVariable("TEMP", "f4", ("j", "i"))
        vt.coordinates = "TLONG TLAT"
        vt[:] = (15.0 + 0.1 * lat2d).astype(np.float32)

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # Spy on _build_curvilinear_lookup_from_arrays and verify another thread CAN acquire NC_GLOBAL_LOCK while it runs!
    lock_free_verified = False
    orig_from_arr = nc_server._build_curvilinear_lookup_from_arrays

    def spy_jfa(la2, lo2, spec):
        nonlocal lock_free_verified
        acquired_on_other_thread = []

        def _probe():
            ok = nc_server.NC_GLOBAL_LOCK.acquire(timeout=0.5)
            acquired_on_other_thread.append(ok)
            if ok:
                nc_server.NC_GLOBAL_LOCK.release()

        th = threading.Thread(target=_probe)
        th.start()
        th.join(timeout=1.0)
        lock_free_verified = bool(acquired_on_other_thread and acquired_on_other_thread[0])
        return orig_from_arr(la2, lo2, spec)

    monkeypatch.setattr(nc_server, "_build_curvilinear_lookup_from_arrays", spy_jfa)
    st_s, _, _ = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "TEMP"}
    )
    assert st_s == 200
    assert lock_free_verified, "NC_GLOBAL_LOCK was held during JFA+1 curvilinear lookup!"


# ---------------------------------------------------------------------------
# 6. Vectorized _theil_sen_mk_chunk Parity, _t_crit_95_vec, Multi-File Chunk Grouping & BBox Region Stats
# ---------------------------------------------------------------------------

def _reference_theil_sen_mk(
    y_mat: np.ndarray, x_vec: np.ndarray, months_vec: np.ndarray | None = None
) -> tuple[np.ndarray, np.ndarray]:
    t_len, m_cols = y_mat.shape
    slope_ref = np.full(m_cols, np.nan, dtype=np.float64)
    sig_ref = np.zeros(m_cols, dtype=np.uint8)
    for col in range(m_cols):
        y = y_mat[:, col]
        if int(np.sum(np.isfinite(y))) < 6:
            continue
        slopes = []
        s_val = 0.0
        for i in range(t_len):
            if not math.isfinite(y[i]):
                continue
            for j in range(i + 1, t_len):
                if not math.isfinite(y[j]):
                    continue
                dx = float(x_vec[j] - x_vec[i])
                if dx <= 1e-12:
                    continue
                if months_vec is not None and (months_vec[i] != months_vec[j] or not (1 <= months_vec[i] <= 12)):
                    continue
                dy = float(y[j] - y[i])
                slopes.append(dy / dx)
                if dy > 0.0:
                    s_val += 1.0
                elif dy < 0.0:
                    s_val -= 1.0
        if not slopes:
            continue
        slope_ref[col] = float(np.median(slopes)) * 10.0
        if months_vec is None:
            fin_vals = y[np.isfinite(y)]
            n = float(fin_vals.size)
            var_num = n * (n - 1.0) * (2.0 * n + 5.0)
            _, cnts = np.unique(fin_vals, return_counts=True)
            for tp in cnts[cnts > 1]:
                tpf = float(tp)
                var_num -= tpf * (tpf - 1.0) * (2.0 * tpf + 5.0)
        else:
            var_num = 0.0
            for mo in range(1, 13):
                ym = y[months_vec == mo]
                fin_m = ym[np.isfinite(ym)]
                nm = float(fin_m.size)
                if nm >= 2.0:
                    var_num += nm * (nm - 1.0) * (2.0 * nm + 5.0)
                    _, cnts = np.unique(fin_m, return_counts=True)
                    for tp in cnts[cnts > 1]:
                        tpf = float(tp)
                        var_num -= tpf * (tpf - 1.0) * (2.0 * tpf + 5.0)
        var_s = max(0.0, var_num / 18.0)
        z = 0.0
        if var_s > 0.0:
            sd = math.sqrt(var_s)
            if s_val > 0.0:
                z = (s_val - 1.0) / sd
            elif s_val < 0.0:
                z = (s_val + 1.0) / sd
        sig_ref[col] = 1 if abs(z) > 1.96 else 0
    return slope_ref, sig_ref


def test_theil_sen_mk_vectorized_parity_and_speed():
    rng = np.random.default_rng(2026)
    t_len = 36
    x = np.arange(t_len, dtype=np.float64) / 12.0
    months = (np.arange(t_len, dtype=np.int32) % 12) + 1

    # Construct diverse test columns: complete linear, noisy, partial NaNs, heavy ties, all-tied, large offset, too few valid
    cols = []
    # 0: clean strong positive trend
    cols.append(20.0 + 1.5 * x)
    # 1: clean negative trend with large Kelvin/pressure-like offset
    cols.append(101325.0 - 0.8 * x)
    # 2: partial NaNs (odd/even valid pairs) + noise
    c2 = 10.0 + 0.6 * x + rng.normal(0, 0.1, t_len)
    c2[[0, 5, 11, 22, 35]] = np.nan
    cols.append(c2)
    # 3: heavy ties (quantized steps) + positive drift
    c3 = np.round(5.0 + 0.5 * x)
    cols.append(c3)
    # 4: ties + NaNs mixed, tie at boundary
    c4 = np.round(12.0 - 0.4 * x)
    c4[0] = c4[1]
    c4[-1] = c4[-2]
    c4[[7, 14, 21]] = np.nan
    cols.append(c4)
    # 5: all constant (100% ties -> var_s == 0 -> sig == 0)
    cols.append(np.full(t_len, 42.0))
    # 6: fewer than 6 valid values -> NaN / 0
    c6 = np.full(t_len, np.nan)
    c6[:5] = [1, 2, 3, 4, 5]
    cols.append(c6)
    # 7..26: random mixed columns with ties and NaNs
    for _ in range(20):
        c = 15.0 + rng.uniform(-2.0, 2.0) * x + rng.normal(0, 0.5, t_len)
        if rng.random() < 0.5:
            c = np.round(c * 2.0) / 2.0
        if rng.random() < 0.6:
            nan_idx = rng.choice(t_len, size=int(rng.integers(1, 10)), replace=False)
            c[nan_idx] = np.nan
        cols.append(c)

    y_mat = np.column_stack(cols)

    # Non-seasonal parity
    sl_fast, sg_fast = nc_server._theil_sen_mk_chunk(y_mat, x, months_vec=None)
    sl_ref, sg_ref = _reference_theil_sen_mk(y_mat, x, months_vec=None)
    np.testing.assert_allclose(sl_fast, sl_ref, rtol=1e-5, atol=1e-5, equal_nan=True)
    np.testing.assert_array_equal(sg_fast, sg_ref)

    # Seasonal parity
    sl_sf, sg_sf = nc_server._theil_sen_mk_chunk(y_mat, x, months_vec=months)
    sl_sr, sg_sr = _reference_theil_sen_mk(y_mat, x, months_vec=months)
    np.testing.assert_allclose(sl_sf, sl_sr, rtol=1e-5, atol=1e-5, equal_nan=True)
    np.testing.assert_array_equal(sg_sf, sg_sr)

    # Speed benchmark on (T=60, M=2000) with partial NaNs and ties
    y_bench = 20.0 + rng.normal(0, 1.0, size=(60, 2000))
    y_bench[:, 1000:] = np.round(y_bench[:, 1000:] * 2.0) / 2.0
    y_bench[0, 500:1500] = np.nan
    y_bench[30, 700:1200] = np.nan
    x_bench = np.arange(60, dtype=np.float64) / 12.0
    t0 = time.perf_counter()
    sl_b, sg_b = nc_server._theil_sen_mk_chunk(y_bench, x_bench)
    elapsed = time.perf_counter() - t0
    assert sl_b.shape == (2000,) and sg_b.shape == (2000,)
    assert np.all(np.isfinite(sl_b))
    assert elapsed < 3.0, f"Vectorized Theil-Sen/MK took unexpectedly long: {elapsed:.2f}s"

    # _t_crit_95_vec exact parity against scalar _t_crit_95
    dfs = np.arange(0, 260, dtype=np.int32)
    vec_vals = nc_server._t_crit_95_vec(dfs)
    scalar_vals = np.asarray([nc_server._t_crit_95(int(k)) for k in dfs], dtype=np.float64)
    np.testing.assert_allclose(vec_vals, scalar_vals, rtol=0.0, atol=1e-14)


def test_multi_file_t_per_file_chunk_grouping_and_bbox_region_stats(server_ctx, monkeypatch):
    # 3 yearly files, each with t_per_file=12 packed into ONE chunk along time (chunksizes=(12, 8, 8))
    paths = []
    for yr in (2020, 2021, 2022):
        fp = server_ctx["tmp"] / f"grouped_{yr}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 12)
            ds.createDimension("lat", 16)
            ds.createDimension("lon", 16)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 2020-01-01"
            base_d = (yr - 2020) * 365.0
            tv[:] = [base_d + m * 30.0 for m in range(12)]
            ds.createVariable("lat", "f4", ("lat",))[:] = np.linspace(-75, 75, 16)
            ds.createVariable("lon", "f4", ("lon",))[:] = np.linspace(-170, 170, 16)
            v = ds.createVariable("chl", "f4", ("time", "lat", "lon"), zlib=True, chunksizes=(12, 8, 8))
            for m in range(12):
                v[m, :, :] = np.float32(1.0 + (yr - 2020) * 1.2 + m * 0.1)
        paths.append(str(fp))

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Count _decode_h5_chunk_bytes calls during 36-step point_timeseries across 3 files (each 12 steps in 1 chunk!)
    decode_calls = 0
    orig_decode = nc_server._decode_h5_chunk_bytes

    def spy_decode(*args, **kwargs):
        nonlocal decode_calls
        decode_calls += 1
        return orig_decode(*args, **kwargs)

    monkeypatch.setattr(nc_server, "_decode_h5_chunk_bytes", spy_decode)
    res_pt = nc_server.compute_point_timeseries(entry, "chl", 4, 4)
    assert len(res_pt["values"]) == 36
    assert res_pt["values"][0] == pytest.approx(1.0, abs=1e-4)
    assert res_pt["values"][-1] == pytest.approx(1.0 + 2.4 + 1.1, abs=1e-4)
    assert decode_calls == 3, f"Expected 3 grouped chunk decodes (1 per file), got {decode_calls}"

    # Count _decode_h5_chunk_bytes calls during 36-step region_timeseries over a small 1-chunk bbox
    decode_calls = 0
    res_rg = nc_server.compute_region_timeseries(
        entry, "chl", mode="bbox", bbox=[-75.0, -20.0, -170.0, -30.0]
    )
    assert len(res_rg["values"]) == 36
    assert res_rg["values"][0] == pytest.approx(1.0, abs=1e-4)
    assert decode_calls == 3, f"Expected 3 grouped region chunk decodes (1 per file), got {decode_calls}"

    # Test compute_region_stats bbox slicing (verify it slices ONLY bbox counts, NOT full 16x16 globe, AND works on 1x1 cell!)
    monkeypatch.setattr(nc_server, "_decode_h5_chunk_bytes", orig_decode)
    recorded_counts = []
    orig_bin = nc_server.read_var_array_binary

    def spy_bin(ent, vp, starts, counts):
        if vp == "chl" and counts is not None:
            recorded_counts.append(list(counts))
        return orig_bin(ent, vp, starts, counts)

    monkeypatch.setattr(nc_server, "read_var_array_binary", spy_bin)
    # Single-cell bbox around lat=-75, lon=-170
    rstats = nc_server.compute_region_stats(
        entry,
        {"variable": "chl", "latMin": -76.0, "latMax": -74.0, "lonMin": -171.0, "lonMax": -169.0, "timeIdx": 0},
    )
    assert rstats["validCount"] == 1
    assert rstats["mean"] == pytest.approx(1.0, abs=1e-4)
    assert all(c == [1, 1, 1] for c in recorded_counts), f"Expected 1x1 bbox slicing, got {recorded_counts}"


# ---------------------------------------------------------------------------
# 7. Binary /api/nc/export_nc Roundtrip, grid_slice Stats Cache, mat_reader Zero-Copy
# ---------------------------------------------------------------------------

def test_binary_export_nc_roundtrip_and_grid_slice_stats_cache(server_ctx):
    p = server_ctx["tmp"] / "export_src.nc"
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 6)
        ds.createDimension("lon", 8)
        ds.createVariable("lat", "f8", ("lat",))[:] = np.linspace(-25, 25, 6)
        ds.createVariable("lon", "f8", ("lon",))[:] = np.linspace(100, 170, 8)
        v = ds.createVariable("sst", "f4", ("lat", "lon"))
        v.units = "degC"
        arr = np.arange(48, dtype=np.float32).reshape(6, 8)
        arr[0, 0] = np.nan
        v[:] = arr

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Binary POST /api/nc/export_nc with UTF-8 URL-encoded X-Export-Meta + raw Float32Array + Uint8Array sigMask
    derived = (np.arange(48, dtype="<f4").reshape(6, 8) * 0.25 - 2.0)
    derived[1, 2] = np.float32(np.nan)
    sig_mask = (np.arange(48, dtype=np.uint8).reshape(6, 8) % 2)
    out_nc = server_ctx["tmp"] / "derived_binary_out.nc"
    meta_obj = {
        "sessionId": sid,
        "variable": "sst",
        "outPath": str(out_nc),
        "shape": [6, 8],
        "dataByteLength": int(derived.nbytes),
        "sigMaskByteLength": int(sig_mask.nbytes),
        "operation": "trend",
        "title": "温度趋势 Binary 导出测试",
        "unit": "degC/decade",
    }
    meta_hdr = urllib.parse.quote(json.dumps(meta_obj, ensure_ascii=False))
    raw_payload = derived.tobytes() + sig_mask.tobytes()

    st_e, _, raw_e = _post_raw(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_nc",
        raw_payload,
        extra_headers={"X-Export-Meta": meta_hdr},
        content_type="application/octet-stream",
    )
    assert st_e == 200, raw_e.decode("utf-8", errors="replace")
    je = json.loads(raw_e)
    assert je["ok"] is True and je["hasSigMask"] is True and je["shape"] == [6, 8]

    with nc.Dataset(out_nc, "r") as dst:
        assert dst.title == "温度趋势 Binary 导出测试"
        got_d = np.asarray(dst.variables["sst"][:], dtype=np.float32)
        got_s = np.asarray(dst.variables["significant_p05"][:], dtype=np.int8)
        np.testing.assert_allclose(got_d, derived, equal_nan=True)
        np.testing.assert_array_equal(got_s, sig_mask.astype(np.int8))

    # Also verify /api/nc/export_derived_nc works identically with binary application/octet-stream without sigMask
    out_nc2 = server_ctx["tmp"] / "derived_binary_nosig.nc"
    meta_obj2 = {
        "sessionId": sid,
        "variable": "sst",
        "outPath": str(out_nc2),
        "shape": [6, 8],
        "dataByteLength": int(derived.nbytes),
        "sigMaskByteLength": 0,
        "operation": "mean",
    }
    st_e2, _, raw_e2 = _post_raw(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        derived.tobytes(),
        extra_headers={"X-Export-Meta": urllib.parse.quote(json.dumps(meta_obj2))},
        content_type="application/octet-stream",
    )
    assert st_e2 == 200
    assert json.loads(raw_e2)["hasSigMask"] is False

    # grid_slice stats caching on pagination
    st_g1, _, raw_g1 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/grid_slice",
        {"sessionId": sid, "variable": "sst", "rowStart": 0, "colStart": 0, "rowCount": 3, "colCount": 4},
    )
    assert st_g1 == 200
    g1 = json.loads(raw_g1)
    assert len(entry.get("gridStatsCache", {})) == 1

    st_g2, _, raw_g2 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/grid_slice",
        {"sessionId": sid, "variable": "sst", "rowStart": 3, "colStart": 4, "rowCount": 3, "colCount": 4},
    )
    assert st_g2 == 200
    g2 = json.loads(raw_g2)
    assert g2["stats"] == g1["stats"]
    assert g2["stats"]["nanCount"] == 1
    assert g2["stats"]["min"] == pytest.approx(1.0)
    assert g2["stats"]["max"] == pytest.approx(47.0)


def test_mat_v5_reader_zero_copy_read_only_safety(tmp_path):
    """Build a minimal valid MATLAB v5 compressed .mat file and verify zero-copy parsing is safe."""
    def _tag_elem(dtype: int, payload: bytes) -> bytes:
        pad = (-len(payload)) % 8
        return struct.pack("<II", dtype, len(payload)) + payload + (b"\x00" * pad)

    def _make_mi_matrix(name: str, arr_f: np.ndarray) -> bytes:
        flags = _tag_elem(6, struct.pack("<II", 6, 0))  # mxDOUBLE_CLASS = 6
        dims_b = _tag_elem(5, struct.pack(f"<{arr_f.ndim}i", *arr_f.shape))
        name_b = _tag_elem(1, name.encode("ascii"))
        real_b = _tag_elem(9, np.asarray(arr_f, dtype="<f8").tobytes(order="F"))
        body = flags + dims_b + name_b + real_b
        return _tag_elem(14, body)

    lat_v = np.linspace(-30.0, 30.0, 6)
    lon_v = np.linspace(0.0, 300.0, 8)
    sst_v = np.arange(48, dtype="<f8").reshape(6, 8)
    hdr = b"MATLAB 5.0 MAT-file test".ljust(116, b" ") + (b"\x00" * 8) + struct.pack("<H", 0x0100) + b"IM"
    comp1 = zlib.compress(_make_mi_matrix("lat", lat_v.reshape(6, 1)))
    comp2 = zlib.compress(_make_mi_matrix("lon", lon_v.reshape(1, 8)))
    comp3 = zlib.compress(_make_mi_matrix("sst", sst_v))
    mat_bytes = (
        hdr
        + struct.pack("<II", 15, len(comp1)) + comp1
        + struct.pack("<II", 15, len(comp2)) + comp2
        + struct.pack("<II", 15, len(comp3)) + comp3
    )
    mat_path = tmp_path / "tiny_v5.mat"
    mat_path.write_bytes(mat_bytes)

    adapter = mat_reader.MatDatasetAdapter(str(mat_path))
    try:
        assert "sst" in adapter.variables
        got = np.asarray(adapter.variables["sst"][:])
        np.testing.assert_allclose(got, sst_v)
        # Verify repeated slicing never mutates underlying buffer
        assert not adapter.variables["sst"]._source.flags.writeable
    finally:
        adapter.close()


# ---------------------------------------------------------------------------
# 8. desktop/main.js Shell Fixes
# ---------------------------------------------------------------------------

def test_desktop_main_js_v0146_fixes():
    main_js = (BACKEND_DIR.parent / "main.js").read_text(encoding="utf-8")

    # 1) MAX_BZPROJ_BYTES === 16 * 1024 * 1024
    assert re.search(r"const\s+MAX_BZPROJ_BYTES\s*=\s*16\s*\*\s*1024\s*\*\s*1024\s*;", main_js)
    assert "16 MB" in main_js

    # 2) second-instance accepts workingDirectory and resolves relative paths via path.resolve(workingDirectory, arg)
    assert re.search(
        r'app\.on\(\s*"second-instance"\s*,\s*\(\s*_event\s*,\s*argv\s*,\s*workingDirectory\s*\)\s*=>',
        main_js,
    )
    assert re.search(r"extractFileArg\(\s*argv\s*,\s*workingDirectory\s*\)", main_js)
    assert re.search(r"path\.resolve\(\s*workingDirectory\s*,\s*arg\s*\)", main_js)

    # 3) macOS no-window handling in promptOpenMultiFiles & promptOpenProject
    m_multi = re.search(r"async function promptOpenMultiFiles\b.*?\n\}", main_js, flags=re.S)
    assert m_multi is not None
    multi_src = m_multi.group(0)
    assert "createWindow(null)" in multi_src
    assert 'did-finish-load' in multi_src
    assert 'browzarr:open-multi' in multi_src

    m_proj = re.search(r"async function promptOpenProject\b.*?\n\}", main_js, flags=re.S)
    assert m_proj is not None
    proj_src = m_proj.group(0)
    assert "createWindow(" in proj_src
    assert "BZPROJ_EXT_RE.test(" in proj_src


# ---------------------------------------------------------------------------
# 9. binSliceCache Contiguous Slab Tiling & Parent/Child Deduplication
# ---------------------------------------------------------------------------

def test_bin_cache_contiguous_slab_tiling_and_dedup():
    entry: dict = {}
    # Insert 3 contiguous Z-slabs covering z=[0..6) of a 4D [t=1, z=6, y=4, x=5] cube
    s0 = np.full((1, 2, 4, 5), 10.0, dtype=np.float32)
    s1 = np.full((1, 2, 4, 5), 20.0, dtype=np.float32)
    s2 = np.full((1, 2, 4, 5), 30.0, dtype=np.float32)
    nc_server._bin_cache_put(entry, ("OXY", (0, 0, 0, 0), (1, 2, 4, 5)), s0, "float32", [1, 2, 4, 5])
    nc_server._bin_cache_put(entry, ("OXY", (0, 2, 0, 0), (1, 2, 4, 5)), s1, "float32", [1, 2, 4, 5])
    nc_server._bin_cache_put(entry, ("OXY", (0, 4, 0, 0), (1, 2, 4, 5)), s2, "float32", [1, 2, 4, 5])

    full_key = ("OXY", (0, 0, 0, 0), (1, 6, 4, 5))
    # Full Z-cube must hit via contiguous Z-slab tiling (no disk re-read!)
    assert nc_server._bin_cache_has(entry, full_key) is True
    got = nc_server._bin_cache_get(entry, full_key)
    assert got is not None
    stitched, dt, sh = got
    assert dt == "float32" and sh == [1, 6, 4, 5]
    assert np.all(stitched[:, 0:2] == 10.0)
    assert np.all(stitched[:, 2:4] == 20.0)
    assert np.all(stitched[:, 4:6] == 30.0)

    # Partial range spanning slabs 0 & 1 ([1..4)) must also assemble accurately
    mid_got = nc_server._bin_cache_get(entry, ("OXY", (0, 1, 0, 0), (1, 3, 4, 5)))
    assert mid_got is not None
    mid_arr, _, mid_sh = mid_got
    assert mid_sh == [1, 3, 4, 5]
    assert np.all(mid_arr[:, 0:1] == 10.0)
    assert np.all(mid_arr[:, 1:3] == 20.0)

    # Inserting a strictly larger parent cube must evict the 3 redundant child slabs!
    nc_server._bin_cache_put(entry, full_key, stitched, "float32", [1, 6, 4, 5])
    assert len(entry["binSliceCache"]) == 1
    assert full_key in entry["binSliceCache"]
    assert entry["binSliceCacheBytes"] == stitched.nbytes

    # Inserting a smaller child sub-slab while parent is cached must be skipped (no duplicate RAM!)
    nc_server._bin_cache_put(entry, ("OXY", (0, 2, 0, 0), (1, 2, 4, 5)), s1, "float32", [1, 2, 4, 5])
    assert len(entry["binSliceCache"]) == 1
    assert entry["binSliceCacheBytes"] == stitched.nbytes

