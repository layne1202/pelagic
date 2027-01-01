"""
Comprehensive regression tests for all 12 Pelagic v0.14.10 backend audit fixes:
  1. [P0-2]  nc_server.py: anomaly_period_target calendar-month deseasonalization & targetStep / anomalyTargetMode
  2. [P1-10] nc_server.py: compute_region_profile epoch_mean / fullPeriod / epochMean across all timesteps
  3. [P1-19] nc_server.py: 0..360 prime-meridian crossing crop & [-180..180] dateline crop/hovmoller without 540°E
  4. [P1-20] nc_server.py: _ymd_to_frac_year CF calendar support (360_day, noleap, all_leap, standard, julian)
  5. [P1-22] nc_server.py & mat_reader.py: virtual leading time axis, inspect_multi spatial shape,
             >32/>120 variable-length file probing, curv_2d_pairs, 2D depth/time collision, v7.3 3D meshgrid,
             v7.3 square/unmatched Fortran transpose, v7.3 complex compound dtype
  6. [P1-23] disk_cache.py & nc_server.py: re-enable index adoption, clear()+put_async generation race & _active_reads,
             string sentinel ('huge_1e20') persistence across PGL2 index roundtrip
  7. [P2-1]  nc_server.py: _dates_to_cf_nums & _advance_calendar_days zero drift (noleap/360_day) + >48 daily cadence
  8. [P2-2]  nc_server.py: open_file / open_multi validate before closing replaceSessionId
  9. [P2-3]  disk_cache.py: find_best_ssd_cache_dir C: SSD fallback + real temp-file writability probe
 10. [P2-17] nc_server.py: kPa/kilopascals & full pressure/length depth-to-meters unit table
 11. [P2-18] nc_server.py: derived NetCDF binary export accepts both sigMaskByteLength and sigBytes
 12. [P3-1]  mat_reader.py: MATLAB datenum Unix epoch base 719529 (0-day offset) & MAT v5 miUTF8 variable names
"""
from __future__ import annotations

import http.client
import json
import os
import struct
import sys
import threading
import time
import urllib.parse
import zlib
from pathlib import Path
from types import SimpleNamespace

import h5py
import netCDF4 as nc
import numpy as np
import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import disk_cache  # noqa: E402
import mat_reader  # noqa: E402
import nc_server  # noqa: E402


@pytest.fixture()
def server_ctx(tmp_path: Path):
    store = nc_server.SessionStore()
    token = "audit-v01410-test-token"
    srv = nc_server.FastTCPServer(("127.0.0.1", 0), nc_server.BrowzarrHandler, tmp_path, token, store)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        yield {"port": port, "token": token, "store": store, "tmp": tmp_path}
    finally:
        store.close_all()
        srv.shutdown()
        srv.server_close()


def _post_json(port: int, token: str, path: str, payload: dict) -> tuple[int, dict[str, str], bytes]:
    body = json.dumps(payload).encode("utf-8")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request(
            "POST",
            path,
            body=body,
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "X-Browzarr-Token": token,
            },
        )
        resp = conn.getresponse()
        return resp.status, dict(resp.getheaders()), resp.read()
    finally:
        conn.close()


def _post_binary(
    port: int, token: str, path: str, meta: dict, raw_bytes: bytes
) -> tuple[int, dict[str, str], bytes]:
    encoded_meta = urllib.parse.quote(json.dumps(meta))
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request(
            "POST",
            path,
            body=raw_bytes,
            headers={
                "Content-Type": "application/octet-stream",
                "Content-Length": str(len(raw_bytes)),
                "X-Browzarr-Token": token,
                "X-Export-Meta": encoded_meta,
            },
        )
        resp = conn.getresponse()
        return resp.status, dict(resp.getheaders()), resp.read()
    finally:
        conn.close()


def _pack_mat_v5_elem(dtype: int, payload: bytes) -> bytes:
    pad = (-len(payload)) % 8
    return struct.pack("<II", dtype, len(payload)) + payload + (b"\x00" * pad)


def _build_mat_v5_numeric(
    name: str,
    arr: np.ndarray,
    *,
    name_mi_type: int = mat_reader._MI_INT8,
    compress: bool = False,
) -> bytes:
    """Build a valid MATLAB Level 5 miMATRIX numeric element (supports custom name miType like miUTF8=16)."""
    arr_f = np.asfortranarray(arr, dtype="<f8")
    flags = _pack_mat_v5_elem(mat_reader._MI_UINT32, struct.pack("<II", mat_reader._MX_DOUBLE_CLASS, 0))
    dims = _pack_mat_v5_elem(mat_reader._MI_INT32, struct.pack(f"<{arr_f.ndim}i", *arr_f.shape))
    name_elem = _pack_mat_v5_elem(name_mi_type, name.encode("utf-8"))
    data_elem = _pack_mat_v5_elem(mat_reader._MI_DOUBLE, arr_f.tobytes(order="F"))
    body = flags + dims + name_elem + data_elem
    mat_elem = struct.pack("<II", mat_reader._MI_MATRIX, len(body)) + body
    if compress:
        comp = zlib.compress(mat_elem)
        return struct.pack("<II", mat_reader._MI_COMPRESSED, len(comp)) + comp
    return mat_elem


def _mat_v5_header() -> bytes:
    return b"MATLAB 5.0 MAT-file, Pelagic audit test".ljust(116, b" ") + b"\x00" * 8 + struct.pack("<H2s", 0x0100, b"IM")


# ---------------------------------------------------------------------------
# 1. [P0-2 backend] anomaly_period_target deseasonalization & single-step modes
# ---------------------------------------------------------------------------

def test_01_p0_2_anomaly_period_deseasonalized_and_step_modes(server_ctx):
    tmp = server_ctx["tmp"] / "p0_2_anom"
    tmp.mkdir()
    paths: list[str] = []
    # Baseline years 2000..2003 (all 12 months): 15.0 + 10*sin(2*pi*(m-1)/12) + 0.5*(yr - 2000) + depth_k
    # Partial target year 2004 (ONLY Jan..Jun, 6 months!): baseline_mean_yr(1.5) + 2.5 warming => exact +2.5 vs 2000..2003!
    # Notice Jan..Jun average of 10*sin(2*pi*(m-1)/12) is +6.22°C -> old pooled subtraction leaked +6.22°C!
    for yr in range(2000, 2005):
        months = range(1, 13) if yr <= 2003 else range(1, 7)
        for mo in months:
            fp = tmp / f"sst_{yr}{mo:02d}.nc"
            with nc.Dataset(fp, "w", format="NETCDF4") as ds:
                ds.createDimension("time", 1)
                ds.createDimension("depth", 2)
                ds.createDimension("lat", 2)
                ds.createDimension("lon", 3)
                tv = ds.createVariable("time", "f8", ("time",))
                tv.units = f"days since {yr}-{mo:02d}-15"
                tv[:] = [0.0]
                ds.createVariable("depth", "f4", ("depth",))[:] = [5.0, 100.0]
                ds.createVariable("lat", "f4", ("lat",))[:] = [-10.0, 10.0]
                ds.createVariable("lon", "f4", ("lon",))[:] = [100.0, 120.0, 140.0]
                v = ds.createVariable("sst", "f4", ("time", "depth", "lat", "lon"))
                season = 10.0 * np.sin(2.0 * np.pi * (mo - 1) / 12.0)
                if yr <= 2003:
                    val0 = 15.0 + season + 0.5 * (yr - 2000)  # mean over 2000..2003 is 15.75 + season
                    val1 = 10.0 + season + 0.5 * (yr - 2000)
                else:
                    val0 = 15.75 + season + 2.5  # exact +2.5 above 2000..2003 monthly climatology
                    val1 = 10.75 + season + 4.0  # exact +4.0 above 2000..2003 monthly climatology
                arr = np.empty((1, 2, 2, 3), dtype=np.float32)
                arr[0, 0] = val0
                arr[0, 1] = val1
                v[:] = arr
            paths.append(str(fp))

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1a) Partial-year 2004 (Jan..Jun) period anomaly vs 2000..2003 full-year baseline: ZERO seasonal leak!
    st1, hdr1, buf1 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "anomaly",
            "depthStart": 0,
            "depthEnd": 1,
            "targetYearStart": 2004,
            "targetYearEnd": 2004,
            "baselineYearStart": 2000,
            "baselineYearEnd": 2003,
        },
    )
    assert st1 == 200
    meta1 = json.loads(hdr1["X-Meta"])
    assert meta1["deseasonalizedBaseline"] is True
    assert meta1["shape"] == [2, 2, 3]
    arr1 = np.frombuffer(buf1, dtype=np.float32).reshape(2, 2, 3)
    assert np.allclose(arr1[0], 2.5, atol=1e-4), f"Seasonal cycle leaked into surface anomaly: {arr1[0]}"
    assert np.allclose(arr1[1], 4.0, atol=1e-4), f"Seasonal cycle leaked into depth-1 anomaly: {arr1[1]}"

    # 1b) Sub-period targetYearStart==yearStart with no custom baseline promotes baseline to full record (non-zero!)
    st2, hdr2, buf2 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "anomaly",
            "depthIdx": 0,
            "yearStart": 2004,
            "yearEnd": 2004,
            "targetYearStart": 2004,
            "targetYearEnd": 2004,
        },
    )
    assert st2 == 200
    arr2 = np.frombuffer(buf2, dtype=np.float32).reshape(2, 3)
    # 5 years (4 baseline + 1 target) for Jan..Jun -> target exceeds 5-year mean by 4/5 * 2.5 = 2.0!
    assert np.allclose(arr2, 2.0, atol=1e-4)

    # 1c) Single-step anomaly when target years == baseline years with explicit `targetStep` / `anomalyTargetMode='step'`
    # Step 0 is 2000-01: val = 15.0 + 0 = 15.0; 2000..2003 Jan clim = 15.75 -> exact -0.75!
    st3, _, buf3 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "anomaly",
            "depthIdx": 0,
            "targetStep": 0,
            "anomalyTargetMode": "step",
            "targetYearStart": 2000,
            "targetYearEnd": 2003,
            "baselineYearStart": 2000,
            "baselineYearEnd": 2003,
        },
    )
    assert st3 == 200
    arr3 = np.frombuffer(buf3, dtype=np.float32).reshape(2, 3)
    assert np.allclose(arr3, -0.75, atol=1e-4)

    # 1d) Annual cadence fallback uses overall baseline mean cleanly
    tmp_ann = server_ctx["tmp"] / "p0_2_annual"
    tmp_ann.mkdir()
    ann_paths = []
    for yr in range(2000, 2005):
        fp = tmp_ann / f"ann_{yr}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 2000-01-01"
            tv[:] = [(yr - 2000) * 365.0 + 180.0]
            ds.createVariable("lat", "f4", ("lat",))[:] = [-5.0, 5.0]
            ds.createVariable("lon", "f4", ("lon",))[:] = [10.0, 20.0]
            v = ds.createVariable("temp", "f4", ("time", "lat", "lon"))
            v[:] = np.full((1, 2, 2), 10.0 if yr <= 2002 else 13.5, dtype=np.float32)
        ann_paths.append(str(fp))
    _, _, raw_a = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": ann_paths})
    sid_a = json.loads(raw_a)["sessionId"]
    st_a, hdr_a, buf_a = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid_a,
            "variable": "temp",
            "mode": "anomaly",
            "targetYearStart": 2003,
            "targetYearEnd": 2004,
            "baselineYearStart": 2000,
            "baselineYearEnd": 2002,
        },
    )
    assert st_a == 200
    assert json.loads(hdr_a["X-Meta"])["deseasonalizedBaseline"] is False
    assert np.allclose(np.frombuffer(buf_a, dtype=np.float32), 3.5, atol=1e-4)


# ---------------------------------------------------------------------------
# 2. [P1-10 backend] Depth profile full-period / epoch_mean averaging
# ---------------------------------------------------------------------------

def test_02_p1_10_depth_profile_epoch_mean_all_timesteps(server_ctx):
    fp = server_ctx["tmp"] / "prof_4d.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 6)
        ds.createDimension("depth", 3)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        tv = ds.createVariable("time", "f8", ("time",))
        tv.units = "days since 2010-01-01"
        tv[:] = [0.0, 365.0, 730.0, 1095.0, 1460.0, 1825.0]
        dv = ds.createVariable("depth", "f4", ("depth",))
        dv.units = "m"
        dv[:] = [10.0, 100.0, 500.0]
        ds.createVariable("lat", "f4", ("lat",))[:] = [-10.0, 10.0]
        ds.createVariable("lon", "f4", ("lon",))[:] = [120.0, 140.0]
        v = ds.createVariable("o2", "f4", ("time", "depth", "lat", "lon"))
        # Value(t, k) = (200 - 20*k) + 2*t -> t=0 is [200, 180, 160], mean(0..5) is [205, 185, 165], t=3 is [206, 186, 166]
        for ti in range(6):
            for ki in range(3):
                v[ti, ki, :, :] = 200.0 - 20.0 * ki + 2.0 * ti

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 2a) mode == "epoch_mean" with omitted yearStart/yearEnd -> averages ALL 6 timesteps!
    st1, _, raw1 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_profile",
        {"sessionId": sid, "variable": "o2", "mode": "epoch_mean"},
    )
    assert st1 == 200
    r1 = json.loads(raw1)
    assert r1["stepCount"] == 6
    assert r1["values"] == pytest.approx([205.0, 185.0, 165.0], abs=1e-4)

    # 2b) fullPeriod == True with omitted yearStart/yearEnd -> averages ALL 6 timesteps!
    st2, _, raw2 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_profile",
        {"sessionId": sid, "variable": "o2", "mode": "global", "fullPeriod": True},
    )
    assert st2 == 200
    r2 = json.loads(raw2)
    assert r2["stepCount"] == 6
    assert r2["values"] == pytest.approx([205.0, 185.0, 165.0], abs=1e-4)

    # 2c) epochMean == True on singlePoint with empty yearStart/yearEnd -> averages ALL 6 timesteps!
    st3, _, raw3 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_profile",
        {
            "sessionId": sid,
            "variable": "o2",
            "mode": "global",
            "epochMean": True,
            "singlePoint": True,
            "pointLat": 10.0,
            "pointLon": 120.0,
            "yearStart": "",
            "yearEnd": None,
        },
    )
    assert st3 == 200
    r3 = json.loads(raw3)
    assert r3["stepCount"] == 6
    assert r3["values"] == pytest.approx([205.0, 185.0, 165.0], abs=1e-4)

    # 2d) Standard single-step mode preserves explicit timeIdx=3!
    st4, _, raw4 = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_profile",
        {"sessionId": sid, "variable": "o2", "mode": "global", "timeIdx": 3},
    )
    assert st4 == 200
    r4 = json.loads(raw4)
    assert r4["stepCount"] == 1
    assert r4["values"] == pytest.approx([206.0, 186.0, 166.0], abs=1e-4)


# ---------------------------------------------------------------------------
# 3. [P1-19] 0..360 prime-meridian crop & [-180..180] dateline crop/hovmoller
# ---------------------------------------------------------------------------

def test_03_p1_19_crop_and_hovmoller_prime_meridian_and_no_540_dateline(server_ctx):
    tmp = server_ctx["tmp"]

    # 3a) 0..360 grid prime-meridian crossing crop (Mediterranean / N. Atlantic: lonMin=-10, lonMax=40)
    p360 = tmp / "grid_0_360.nc"
    lons360 = np.arange(5.0, 360.0, 10.0, dtype=np.float64)  # 5, 15, ..., 355
    lats = np.array([-20.0, 0.0, 20.0, 40.0], dtype=np.float64)
    with nc.Dataset(p360, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 2)
        ds.createDimension("lat", len(lats))
        ds.createDimension("lon", len(lons360))
        tv = ds.createVariable("time", "f8", ("time",))
        tv.units = "days since 2020-01-01"
        tv[:] = [0.0, 31.0]
        ds.createVariable("lat", "f4", ("lat",))[:] = lats
        ds.createVariable("lon", "f4", ("lon",))[:] = lons360
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        signed_lon = np.where(lons360 >= 180.0, lons360 - 360.0, lons360)
        for ti in range(2):
            v[ti] = np.broadcast_to(signed_lon[None, :], (len(lats), len(lons360))).astype(np.float32) + ti

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p360)})
    assert st == 200
    sid360 = json.loads(raw)["sessionId"]

    for lon_min, lon_max in ((-10.0, 40.0), (350.0, 40.0)):
        out_med = tmp / f"med_{int(lon_min)}_{int(lon_max)}.nc"
        st_c, _, _ = _post_json(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/crop_export",
            {
                "sessionId": sid360,
                "variable": "sst",
                "latMin": -5.0,
                "latMax": 45.0,
                "lonMin": lon_min,
                "lonMax": lon_max,
                "outPath": str(out_med),
            },
        )
        assert st_c == 200 and out_med.is_file()
        with nc.Dataset(out_med, "r") as dst:
            out_lon = np.asarray(dst.variables["lon"][:], dtype=np.float64)
            vals0 = np.asarray(dst.variables["sst"][0, 0, :], dtype=np.float32)
            assert np.all(np.diff(out_lon) > 0), f"Non-monotonic prime-meridian crop: {out_lon}"
            assert np.all(np.diff(out_lon) < 20.0), f"Gap in prime-meridian crop: {out_lon}"
            assert out_lon.tolist() == pytest.approx([-5.0, 5.0, 15.0, 25.0, 35.0], abs=1e-4)
            assert vals0.tolist() == pytest.approx([-5.0, 5.0, 15.0, 25.0, 35.0], abs=1e-3)

    # 3b) [-180..180] grid INCLUDING +180.0 endpoint -> dateline crop & hovmoller MUST NEVER emit 540.0°E!
    p180 = tmp / "grid_neg180_pos180.nc"
    lons180 = np.linspace(-180.0, 180.0, 37, dtype=np.float64)  # -180, -170, ..., +170, +180!
    with nc.Dataset(p180, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 2)
        ds.createDimension("lat", 3)
        ds.createDimension("lon", len(lons180))
        tv = ds.createVariable("time", "f8", ("time",))
        tv.units = "days since 2020-01-01"
        tv[:] = [0.0, 31.0]
        ds.createVariable("lat", "f4", ("lat",))[:] = [-10.0, 0.0, 10.0]
        ds.createVariable("lon", "f4", ("lon",))[:] = lons180
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        for ti in range(2):
            v[ti] = np.broadcast_to((lons180 % 360.0)[None, :], (3, len(lons180))).astype(np.float32)

    st2, _, raw2 = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p180)})
    assert st2 == 200
    sid180 = json.loads(raw2)["sessionId"]

    out_dl = tmp / "dateline_no540.nc"
    st_dl, _, _ = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/crop_export",
        {
            "sessionId": sid180,
            "variable": "sst",
            "latMin": -15.0,
            "latMax": 15.0,
            "lonMin": 160.0,
            "lonMax": -150.0,
            "outPath": str(out_dl),
        },
    )
    assert st_dl == 200
    with nc.Dataset(out_dl, "r") as dst:
        dl_lon = np.asarray(dst.variables["lon"][:], dtype=np.float64)
        assert float(np.max(dl_lon)) <= 210.0 + 1e-4, f"Double-shifted 540°E bug detected: {dl_lon}"
        assert float(dl_lon[-1] - dl_lon[0]) <= 360.0
        assert np.all(np.diff(dl_lon) >= 0.0), f"Dateline crop not monotonic: {dl_lon}"
        assert dl_lon.tolist() == pytest.approx([160.0, 170.0, 180.0, 180.0, 190.0, 200.0, 210.0], abs=1e-4)

    # Identical check on /api/nc/hovmoller (lon_time + dateline bbox)
    st_h, _, raw_h = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/hovmoller",
        {
            "sessionId": sid180,
            "variable": "sst",
            "kind": "lon_time",
            "mode": "bbox",
            "bbox": [-15.0, 15.0, 160.0, -150.0],
        },
    )
    assert st_h == 200
    hov = json.loads(raw_h)
    hx = np.asarray(hov["xValues"], dtype=np.float64)
    assert float(np.max(hx)) <= 210.0 + 1e-4, f"Hovmoller 540°E bug detected: {hx}"
    assert np.all(np.diff(hx) >= 0.0)
    assert hx.tolist() == pytest.approx([160.0, 170.0, 180.0, 180.0, 190.0, 200.0, 210.0], abs=1e-4)


# ---------------------------------------------------------------------------
# 4. [P1-20 backend] _ymd_to_frac_year CF calendar support & threading
# ---------------------------------------------------------------------------

def test_04_p1_20_ymd_to_frac_year_calendars_and_360_day_session(server_ctx):
    # 4a) 360_day: Feb 28, Feb 29, Feb 30, Mar 1 MUST be strictly distinct with exact 1/360 spacing!
    f28 = nc_server._ymd_to_frac_year(2000, 2, 28, 0.0, calendar="360_day")
    f29 = nc_server._ymd_to_frac_year(2000, 2, 29, 0.0, calendar="360_day")
    f30 = nc_server._ymd_to_frac_year(2000, 2, 30, 0.0, calendar="360_day")
    m01 = nc_server._ymd_to_frac_year(2000, 3, 1, 0.0, calendar="360_day")
    assert f28 == pytest.approx(2000.0 + 57.0 / 360.0, abs=1e-12)
    assert f29 == pytest.approx(2000.0 + 58.0 / 360.0, abs=1e-12)
    assert f30 == pytest.approx(2000.0 + 59.0 / 360.0, abs=1e-12)
    assert m01 == pytest.approx(2000.0 + 60.0 / 360.0, abs=1e-12)
    # Also verify midpoint (day_frac=None) & positional calendar arg
    assert nc_server._ymd_to_frac_year(2000, 2, 30, "360_day") > nc_server._ymd_to_frac_year(2000, 2, 29, "360_day")
    assert nc_server._ymd_to_frac_year(2000, 2, 29, calendar="360_day") - nc_server._ymd_to_frac_year(2000, 2, 28, calendar="360_day") == pytest.approx(1.0 / 360.0, abs=1e-12)

    # 4b) noleap / 365_day: Gregorian leap year 2000 still uses 365 days
    assert nc_server._ymd_to_frac_year(2000, 3, 1, 0.0, calendar="noleap") == pytest.approx(2000.0 + 59.0 / 365.0, abs=1e-12)
    assert nc_server._ymd_to_frac_year(2000, 12, 31, 0.0, calendar="365_day") == pytest.approx(2000.0 + 364.0 / 365.0, abs=1e-12)

    # 4c) all_leap / 366_day: non-leap year 2001 uses 366 days & supports Feb 29
    assert nc_server._ymd_to_frac_year(2001, 2, 29, 0.0, calendar="all_leap") == pytest.approx(2001.0 + 59.0 / 366.0, abs=1e-12)
    assert nc_server._ymd_to_frac_year(2001, 3, 1, 0.0, calendar="366_day") == pytest.approx(2001.0 + 60.0 / 366.0, abs=1e-12)

    # 4d) standard vs julian on year 1900 (non-leap in Gregorian, leap in Julian)
    assert nc_server._ymd_to_frac_year(1900, 3, 1, 0.0, calendar="standard") == pytest.approx(1900.0 + 59.0 / 365.0, abs=1e-12)
    assert nc_server._ymd_to_frac_year(1900, 3, 1, 0.0, calendar="julian") == pytest.approx(1900.0 + 60.0 / 366.0, abs=1e-12)

    # 4e) End-to-end NetCDF 360_day dataset across Feb 27..30 & Mar 1 -> strictly unique fracYears!
    fp = server_ctx["tmp"] / "cmip6_360day.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 5)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        tv = ds.createVariable("time", "f8", ("time",))
        tv.units = "days since 2000-01-01 00:00:00"
        tv.calendar = "360_day"
        tv[:] = [56.0, 57.0, 58.0, 59.0, 60.0]  # Feb 27, Feb 28, Feb 29, Feb 30, Mar 1
        ds.createVariable("lat", "f4", ("lat",))[:] = [0.0, 10.0]
        ds.createVariable("lon", "f4", ("lon",))[:] = [0.0, 10.0]
        v = ds.createVariable("tas", "f4", ("time", "lat", "lon"))
        v[:] = np.arange(5, dtype=np.float32)[:, None, None]

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    entry = server_ctx["store"].get(json.loads(raw)["sessionId"])
    recs = nc_server._get_session_time_records(entry)
    assert [r["label"] for r in recs] == ["2000-02-27", "2000-02-28", "2000-02-29", "2000-02-30", "2000-03-01"]
    fracs = [r["fracYear"] for r in recs]
    assert len(set(fracs)) == 5
    assert np.allclose(np.diff(fracs), 1.0 / 360.0, atol=1e-10)


# ---------------------------------------------------------------------------
# 5. [P1-22 backend] Multi-file virtual time, inspect_multi, variable lengths & mat_reader
# ---------------------------------------------------------------------------

def test_05a_p1_22_open_multi_virtual_time_no_time_dim(server_ctx):
    tmp = server_ctx["tmp"] / "virt_2d"
    tmp.mkdir()
    paths = []
    for mo in range(1, 5):
        fp = tmp / f"snap_2022{mo:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("lat", 3)
            ds.createDimension("lon", 4)
            ds.createVariable("lat", "f4", ("lat",))[:] = [-20.0, 0.0, 20.0]
            ds.createVariable("lon", "f4", ("lon",))[:] = [100.0, 120.0, 140.0, 160.0]
            v = ds.createVariable("chl", "f4", ("lat", "lon"))
            v[:] = np.full((3, 4), float(mo * 10), dtype=np.float32)
        paths.append(str(fp))

    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    info = json.loads(raw)
    sid = info["sessionId"]
    meta_map = {m["name"]: m for m in info["fullMetadata"]}
    assert meta_map["chl"]["dimensions"] == ["time", "lat", "lon"]
    assert meta_map["chl"]["shape"] == [4, 3, 4]

    # Slice all 4 timesteps across all 4 files (files 1..3 MUST NOT be discarded!)
    st_s, _, buf_s = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "chl", "starts": [0, 0, 0], "counts": [4, 3, 4]},
    )
    assert st_s == 200
    arr = np.frombuffer(buf_s, dtype=np.float32).reshape(4, 3, 4)
    for ti in range(4):
        assert np.allclose(arr[ti], float((ti + 1) * 10))

    # Point timeseries & temporal_field work seamlessly on virtual time!
    st_ts, _, raw_ts = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_timeseries",
        {"sessionId": sid, "variable": "chl", "latIdx": 1, "lonIdx": 2},
    )
    assert st_ts == 200
    assert json.loads(raw_ts)["values"] == pytest.approx([10.0, 20.0, 30.0, 40.0])

    st_tf, _, buf_tf = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "chl", "mode": "annual"},
    )
    assert st_tf == 200
    assert np.allclose(np.frombuffer(buf_tf, dtype=np.float32), 25.0, atol=1e-4)


def test_05b_p1_22_inspect_multi_true_spatial_shape(server_ctx):
    tmp = server_ctx["tmp"] / "insp_spatial"
    tmp.mkdir()

    # Case 1: 2D files with NO time dimension and differing lat counts (10 vs 15) -> gridConsistent MUST be False!
    no_t_paths = []
    for idx, nlat in enumerate((10, 15)):
        fp = tmp / f"notime_20200{idx + 1}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("lat", nlat)
            ds.createDimension("lon", 20)
            ds.createVariable("sst", "f4", ("lat", "lon"))[:] = np.zeros((nlat, 20), dtype=np.float32)
        no_t_paths.append(str(fp))
    res1 = nc_server.inspect_multi_files(no_t_paths)
    assert res1["gridConsistent"] is False

    # Case 2: 3D files where `time` is axis 2 (NOT axis 0) with differing time lengths (31 vs 28) -> gridConsistent MUST be True!
    t_last_paths = []
    for idx, nt in enumerate((31, 28)):
        fp = tmp / f"tlast_20200{idx + 1}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("lat", 10)
            ds.createDimension("lon", 20)
            ds.createDimension("time", nt)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = f"days since 2020-0{idx + 1}-01"
            tv[:] = np.arange(nt, dtype=np.float64)
            ds.createVariable("sst", "f4", ("lat", "lon", "time"))[:] = np.zeros((10, 20, nt), dtype=np.float32)
        t_last_paths.append(str(fp))
    res2 = nc_server.inspect_multi_files(t_last_paths)
    assert res2["gridConsistent"] is True


def test_05c_p1_22_variable_length_multi_file_over_32_and_over_120(server_ctx):
    # 1) 40 files mixing 1-step (file 0) and 3-step (file 25) -> totalTime MUST be 42 (not 40!)
    tmp40 = server_ctx["tmp"] / "varlen_40"
    tmp40.mkdir()
    p40 = []
    for i in range(40):
        nt = 3 if i == 25 else 1
        fp = tmp40 / f"mix_{i:03d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", nt)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 2000-01-01"
            tv[:] = np.arange(nt, dtype=np.float64) + i * 10.0
            ds.createVariable("lat", "f4", ("lat",))[:] = [0.0, 1.0]
            ds.createVariable("lon", "f4", ("lon",))[:] = [0.0, 1.0]
            v = ds.createVariable("v", "f4", ("time", "lat", "lon"))
            for k in range(nt):
                v[k] = float(i * 100 + k)
        p40.append(str(fp))

    st40, _, raw40 = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": p40})
    assert st40 == 200
    info40 = json.loads(raw40)
    sid40 = info40["sessionId"]
    m40 = {m["name"]: m for m in info40["fullMetadata"]}
    assert m40["v"]["shape"] == [42, 2, 2]
    # Step 25+2 = 27 is the 3rd step inside file 25 (value 2502.0), step 41 is file 39 (value 3900.0)
    st_s, _, buf_s = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid40, "variable": "v", "starts": [27, 0, 0], "counts": [1, 2, 2]},
    )
    assert st_s == 200 and np.allclose(np.frombuffer(buf_s, dtype=np.float32), 2502.0)

    # 2) 125 files with alternating lengths 2 and 3 (total = 63*2 + 62*3 = 312) -> zero truncation/OOB!
    tmp125 = server_ctx["tmp"] / "varlen_125"
    tmp125.mkdir()
    p125 = []
    expected_total = 0
    for i in range(125):
        nt = 2 if (i % 2 == 0) else 3
        expected_total += nt
        yr = 1900 + i // 12
        mo = (i % 12) + 1
        fp = tmp125 / f"seq_{yr}{mo:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF3_CLASSIC") as ds:
            ds.createDimension("time", nt)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 1900-01-01"
            tv[:] = np.arange(nt, dtype=np.float64) + i * 30.0
            ds.createVariable("lat", "f4", ("lat",))[:] = [0.0, 1.0]
            ds.createVariable("lon", "f4", ("lon",))[:] = [0.0, 1.0]
            v = ds.createVariable("v", "f4", ("time", "lat", "lon"))
            for k in range(nt):
                v[k] = float(i * 10 + k)
        p125.append(str(fp))

    st125, _, raw125 = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": p125})
    assert st125 == 200
    info125 = json.loads(raw125)
    sid125 = info125["sessionId"]
    m125 = {m["name"]: m for m in info125["fullMetadata"]}
    assert m125["v"]["shape"] == [expected_total, 2, 2]
    # Read very last timestep (file 124, localT=1 -> value 1241.0)
    st_last, _, buf_last = _post_json(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid125, "variable": "v", "starts": [expected_total - 1, 0, 0], "counts": [1, 2, 2]},
    )
    assert st_last == 200 and np.allclose(np.frombuffer(buf_last, dtype=np.float32), 1241.0)


def test_05d_p1_22_mat_reader_curvilinear_collision_meshgrid_transpose_complex(server_ctx):
    tmp = server_ctx["tmp"] / "mat_fixes"
    tmp.mkdir()

    # 1) Curvilinear 2D lat/lon pair wired to data variable + recognized by nc_server
    p_curv = tmp / "curv_v73.mat"
    ny, nx = 10, 12
    jj, ii = np.meshgrid(np.arange(ny), np.arange(nx), indexing="ij")
    # Rotated curvilinear grid (non-rectilinear: both lat & lon vary along both axes!)
    lat2d = 20.0 + 0.5 * jj + 0.2 * ii
    lon2d = 120.0 + 0.15 * jj + 0.6 * ii
    with nc.Dataset(p_curv, "w", format="NETCDF4") as ds:
        ds.createDimension("d0", ny)
        ds.createDimension("d1", nx)
        ds.createVariable("nav_lat", "f8", ("d0", "d1"))[:] = lat2d
        ds.createVariable("nav_lon", "f8", ("d0", "d1"))[:] = lon2d
        ds.createVariable("temp", "f8", ("d0", "d1"))[:] = 18.0 + 0.1 * jj + 0.01 * ii

    ds_curv = mat_reader.MatDatasetAdapter(str(p_curv))
    try:
        assert "temp" in ds_curv.variables
        coords_attr = ds_curv.variables["temp"].getncattr("coordinates")
        assert "nav_lon" in coords_attr and "nav_lat" in coords_attr
        assert ds_curv.variables["temp"].dimensions == ds_curv.variables["nav_lat"].dimensions
    finally:
        ds_curv.close()

    st_c, _, raw_c = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_curv)})
    assert st_c == 200
    meta_c = {m["name"]: m for m in json.loads(raw_c)["fullMetadata"]}
    assert meta_c["temp"]["gridType"] == "curvilinear_regridded"

    # 2) 2D data variable named `depth` MUST NOT overwrite genuine 1D `depth` coordinate!
    p_col = tmp / "depth_collision.mat"
    with nc.Dataset(p_col, "w", format="NETCDF4") as ds:
        ds.createDimension("nz", 4)
        ds.createDimension("ny", 6)
        ds.createDimension("nx", 8)
        ds.createDimension("one", 1)
        ds.createVariable("z", "f8", ("nz", "one"))[:] = np.array([5.0, 20.0, 100.0, 500.0])[:, None]
        ds.createVariable("lat", "f8", ("ny", "one"))[:] = np.linspace(-30.0, 30.0, 6)[:, None]
        ds.createVariable("lon", "f8", ("nx", "one"))[:] = np.linspace(100.0, 170.0, 8)[:, None]
        # 2D seafloor bathymetry literally named `depth` AND 3D `temp` using 1D `z`!
        ds.createVariable("depth", "f8", ("nx", "ny"))[:] = np.full((8, 6), 3200.0)
        ds.createVariable("temp", "f8", ("nz", "nx", "ny"))[:] = np.full((4, 8, 6), 15.0)
    ds_col = mat_reader.MatDatasetAdapter(str(p_col))
    try:
        assert "depth" in ds_col.variables and ds_col.variables["depth"].ndim == 1
        assert ds_col.variables["depth"][:].tolist() == pytest.approx([5.0, 20.0, 100.0, 500.0])
        assert "depth_data" in ds_col.variables and ds_col.variables["depth_data"].shape == (6, 8)
        assert ds_col.variables["temp"].dimensions == ("depth", "lat", "lon")
    finally:
        ds_col.close()

    # 3) v7.3 3D rectilinear meshgrid coordinates (LON, LAT, DEPTH) extracted lazily!
    p_mg3 = tmp / "meshgrid_3d_v73.mat"
    with nc.Dataset(p_mg3, "w", format="NETCDF4") as ds:
        ds.createDimension("nz", 3)
        ds.createDimension("nx", 5)
        ds.createDimension("ny", 4)
        lat_v = np.linspace(-15.0, 15.0, 4)
        lon_v = np.linspace(110.0, 150.0, 5)
        dep_v = np.array([10.0, 50.0, 200.0])
        # Broadcast to 3D meshgrids (nz, nx, ny)
        ds.createVariable("LAT", "f8", ("nz", "nx", "ny"))[:] = np.broadcast_to(lat_v[None, None, :], (3, 5, 4))
        ds.createVariable("LON", "f8", ("nz", "nx", "ny"))[:] = np.broadcast_to(lon_v[None, :, None], (3, 5, 4))
        ds.createVariable("DEPTH", "f8", ("nz", "nx", "ny"))[:] = np.broadcast_to(dep_v[:, None, None], (3, 5, 4))
        ds.createVariable("O2", "f8", ("nz", "nx", "ny"))[:] = np.full((3, 5, 4), 210.0)
    ds_mg3 = mat_reader.MatDatasetAdapter(str(p_mg3))
    try:
        assert ds_mg3.variables["O2"].dimensions == ("depth", "lat", "lon")
        assert ds_mg3.variables["O2"].shape == (3, 4, 5)
        assert ds_mg3.variables["lat"][:].tolist() == pytest.approx(lat_v.tolist())
        assert ds_mg3.variables["lon"][:].tolist() == pytest.approx(lon_v.tolist())
        assert ds_mg3.variables["depth"][:].tolist() == pytest.approx(dep_v.tolist())
    finally:
        ds_mg3.close()

    # 4) v7.3 square (N, N) Fortran transpose + unmatched (5, 3) -> (3, 5) + complex compound dtype!
    p_sq = tmp / "square_and_complex_v73.mat"
    n_sq = 6
    # MATLAB matrix A(ilat, ilon) = 100*ilat + ilon -> HDF5 stores reversed A_h5[ilon, ilat] = 100*ilat + ilon!
    matlab_sq = 100.0 * np.arange(n_sq)[:, None] + np.arange(n_sq)[None, :]
    h5_sq = matlab_sq.T  # Fortran-reversed in HDF5
    matlab_unmatched = np.arange(15, dtype=np.float64).reshape(3, 5)
    h5_unmatched = matlab_unmatched.T  # shape (5, 3) in HDF5
    complex_dt = np.dtype([("real", "<f8"), ("imag", "<f8")])
    complex_arr = np.empty((n_sq, n_sq), dtype=complex_dt)
    complex_arr["real"] = h5_sq + 0.5
    complex_arr["imag"] = -99.0

    with h5py.File(p_sq, "w") as h5f:
        h5f.create_dataset("lat", data=np.linspace(-25.0, 25.0, n_sq)[:, None])
        h5f.create_dataset("lon", data=np.linspace(100.0, 150.0, n_sq)[:, None])
        h5f.create_dataset("sq_sst", data=h5_sq)
        h5f.create_dataset("raw_mat", data=h5_unmatched)
        h5f.create_dataset("psi_complex", data=complex_arr)

    ds_sq = mat_reader.MatDatasetAdapter(str(p_sq))
    try:
        # Square matrix properly transposed from HDF5 (lon, lat) -> canonical (lat, lon)
        assert ds_sq.variables["sq_sst"].dimensions == ("lat", "lon")
        np.testing.assert_allclose(ds_sq.variables["sq_sst"][:], matlab_sq, atol=1e-5)

        # Unmatched matrix reversed from HDF5 (5, 3) -> MATLAB (3, 5)
        assert ds_sq.variables["raw_mat"].shape == (3, 5)
        np.testing.assert_allclose(ds_sq.variables["raw_mat"][:], matlab_unmatched, atol=1e-5)

        # Complex compound dtype NOT dropped, extracted as float32 real part with note!
        assert "psi_complex" in ds_sq.variables
        assert ds_sq.variables["psi_complex"].dtype == np.dtype(np.float32)
        assert "real" in ds_sq.variables["psi_complex"].getncattr("pelagic_complex_part").lower()
        np.testing.assert_allclose(ds_sq.variables["psi_complex"][:], matlab_sq + 0.5, atol=1e-4)
    finally:
        ds_sq.close()


# ---------------------------------------------------------------------------
# 6. [P1-23] Disk L2 re-enable adoption, clear()/put_async race, string sentinels
# ---------------------------------------------------------------------------

def test_06_p1_23_disk_l2_reenable_clear_race_and_string_sentinels(server_ctx, monkeypatch):
    tmp = server_ctx["tmp"]

    # 6a) Start disabled -> re-enable via configure() MUST adopt existing blobs & enforce max_gb!
    l2_dir = tmp / "l2_reenable"
    fv = disk_cache.make_file_var_sig((("/data/x.nc", 10, 20, 0, 0),), "OXY", "dt:float32")
    dc1 = disk_cache.DiskL2Cache(cache_dir=l2_dir, max_gb=1.0, enabled=True)
    for i in range(4):
        arr = np.full((1, 256, 256), float(i + 1), dtype=np.float32)  # 256 KB each
        assert dc1.put_async(fv, (i, 0, 0), (1, 256, 256), arr, "float32", [1, 256, 256], sentinels=("huge_1e20", -9999.0))
    dc1.flush()
    assert dc1.status()["entryCount"] == 4
    dc1.shutdown()

    # Start disabled (index NOT loaded yet), then re-enable with tight cap (~600 KB -> fits at most 2 blobs!)
    dc2 = disk_cache.DiskL2Cache(cache_dir=l2_dir, max_gb=1.0, enabled=False)
    try:
        assert dc2.status()["enabled"] is False
        assert dc2.status()["entryCount"] == 0
        st_re = dc2.configure(enabled=True, max_gb=0.00058)  # ~622 KB -> keeps 2 newest blobs, evicts 2 oldest!
        assert st_re["enabled"] is True
        assert st_re["entryCount"] == 2
        assert st_re["usedBytes"] <= st_re["maxBytes"]
        # Verify on-disk .pgl2 count matches adopted entries (ZERO orphaned blobs!)
        blobs_on_disk = list((l2_dir / "blobs").rglob("*.pgl2"))
        assert len(blobs_on_disk) == 2
        # Verify string sentinel 'huge_1e20' survived restart & index reload!
        assert dc2.get_sentinels(fv) == {"huge_1e20", -9999.0}
        # Verify read_mapped_exact returns 'huge_1e20' too!
        mapped = dc2.read_mapped_exact(fv, (3, 0, 0), (1, 256, 256), lambda view, _dt, _sh: float(view[0, 0, 0]))
        assert mapped is not None
        assert mapped[0] == pytest.approx(4.0)
        assert "huge_1e20" in mapped[1]
    finally:
        dc2.shutdown()

    # 6b) Generation counter blocks stale pre-clear writer from overwriting/deleting post-clear blob!
    race_dir = tmp / "l2_race"
    dc_r = disk_cache.DiskL2Cache(cache_dir=race_dir, max_gb=1.0, enabled=True)
    try:
        key_r = disk_cache.make_entry_key(fv, (0, 0, 0), (1, 128, 128))
        old_arr = np.full((1, 128, 128), 111.0, dtype=np.float32)
        new_arr = np.full((1, 128, 128), 999.0, dtype=np.float32)
        old_gen = dc_r._generation
        dc_r.clear()
        assert dc_r._generation == old_gen + 1

        # Post-clear write commits 999.0 under new generation
        assert dc_r.put_async(fv, (0, 0, 0), (1, 128, 128), new_arr, "float32", [1, 128, 128])
        dc_r.flush()
        assert dc_r.get(fv, (0, 0, 0), (1, 128, 128))[0][0, 0, 0] == pytest.approx(999.0)

        # Now a delayed pre-clear _write_one_sync with stale `old_gen` executes!
        dc_r._write_one_sync(race_dir, old_gen, key_r, fv, (0, 0, 0), (1, 128, 128), old_arr, "float32", [1, 128, 128])
        # Post-clear blob MUST still exist and still hold 999.0, with zero leftover .tmp files!
        hit_after = dc_r.get(fv, (0, 0, 0), (1, 128, 128))
        assert hit_after is not None and hit_after[0][0, 0, 0] == pytest.approx(999.0)
        assert list((race_dir / "blobs").rglob("*.tmp")) == []

        # Active reader protection during clear(): hold _active_reads[key_r] = 1
        bp_r = dc_r._blob_path(key_r)
        assert bp_r.is_file()
        with dc_r._lock:
            dc_r._active_reads[key_r] = 1
        dc_r.clear()
        # File MUST NOT be unlinked while active reader holds it!
        assert bp_r.is_file()
        with dc_r._lock:
            dc_r._dec_read_locked(key_r)
        dc_r._retry_deferred_deletes()
        assert not bp_r.exists()
    finally:
        dc_r.shutdown()

    # 6c) End-to-end nc_server + Disk L2 string sentinel 'huge_1e20' propagation
    l2_e2e = disk_cache.DiskL2Cache(cache_dir=tmp / "l2_e2e_sent", max_gb=1.0, enabled=True)
    monkeypatch.setattr(nc_server, "DISK_L2_CACHE", l2_e2e)
    fp_s = tmp / "huge_1e20.nc"
    with nc.Dataset(fp_s, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 64)
        ds.createDimension("lon", 64)
        ds.createVariable("lat", "f4", ("lat",))[:] = np.linspace(-60, 60, 64)
        ds.createVariable("lon", "f4", ("lon",))[:] = np.linspace(-180, 180, 64)
        v = ds.createVariable("co2", "f4", ("lat", "lon"))
        data = np.full((64, 64), 350.0, dtype=np.float32)
        data[0, 0] = np.float32(1e20)  # undocumented 1e20 sentinel
        v[:] = data
    try:
        st_o1, _, raw_o1 = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp_s)})
        sid1 = json.loads(raw_o1)["sessionId"]
        st_s1, _, buf1 = _post_json(
            server_ctx["port"], server_ctx["token"], "/api/nc/slice",
            {"sessionId": sid1, "variable": "co2", "starts": [0, 0], "counts": [64, 64]},
        )
        assert st_s1 == 200
        assert np.isnan(np.frombuffer(buf1, dtype=np.float32).reshape(64, 64)[0, 0])
        l2_e2e.flush()
        _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/close", {"sessionId": sid1})

        # Reopen in fresh session -> Disk L2 hit restores 'huge_1e20' into entry sentinelCache!
        st_o2, _, raw_o2 = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp_s)})
        sid2 = json.loads(raw_o2)["sessionId"]
        st_s2, hdr_s2, _ = _post_json(
            server_ctx["port"], server_ctx["token"], "/api/nc/slice",
            {"sessionId": sid2, "variable": "co2", "starts": [0, 0], "counts": [64, 64]},
        )
        assert st_s2 == 200 and hdr_s2.get("X-Cache") == "HIT"
        entry2 = server_ctx["store"].get(sid2)
        assert "huge_1e20" in nc_server._get_sentinel_snapshot(entry2, "co2")
    finally:
        l2_e2e.shutdown()


# ---------------------------------------------------------------------------
# 7. [P2-1] Zero-drift noleap/360_day calendars & >48-file daily cadence
# ---------------------------------------------------------------------------

def test_07_p2_1_zero_drift_calendars_and_over_48_daily_cadence(server_ctx):
    # 7a) _dates_to_cf_nums zero annual drift over 100 years!
    noleap_nums = nc_server._dates_to_cf_nums([(2000, 1, 1), (2001, 1, 1), (2100, 1, 1)], "days since 2000-01-01", "noleap")
    assert noleap_nums == pytest.approx([0.0, 365.0, 36500.0], abs=1e-9)

    c360_nums = nc_server._dates_to_cf_nums([(2000, 1, 1), (2000, 2, 30), (2001, 1, 1), (2100, 1, 1)], "days since 2000-01-01", "360_day")
    assert c360_nums == pytest.approx([0.0, 59.0, 360.0, 36000.0], abs=1e-9)

    # 7b) _advance_calendar_days zero drift for noleap & 360_day + no day-28 clamping on standard!
    assert nc_server._advance_calendar_days(2000, 1, 1, 365, calendar="noleap") == (2001, 1, 1)
    assert nc_server._advance_calendar_days(2000, 2, 28, 1, calendar="noleap") == (2000, 3, 1)
    assert nc_server._advance_calendar_days(2000, 1, 1, 36500, calendar="noleap") == (2100, 1, 1)
    assert nc_server._advance_calendar_days(2000, 1, 1, 360, calendar="360_day") == (2001, 1, 1)
    assert nc_server._advance_calendar_days(2000, 2, 28, 1, calendar="360_day") == (2000, 2, 29)
    assert nc_server._advance_calendar_days(2000, 2, 28, 2, calendar="360_day") == (2000, 2, 30)
    assert nc_server._advance_calendar_days(2000, 2, 28, 3, calendar="360_day") == (2000, 3, 1)
    assert nc_server._advance_calendar_days(2020, 1, 30, 2, calendar="standard") == (2020, 2, 1)

    # 7c) >48 daily files MUST be classified as cadence="daily" (not "monthly"!)
    tmp_d = server_ctx["tmp"] / "daily_55"
    tmp_d.mkdir()
    d_paths = []
    for k in range(55):
        y, mo, day = nc_server._advance_calendar_days(2020, 1, 1, k, calendar="standard")
        fp = tmp_d / f"oisst_{y:04d}{mo:02d}{day:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF3_CLASSIC") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            tv = ds.createVariable("time", "f8", ("time",))
            tv.units = "days since 2020-01-01"
            tv[:] = [float(k)]
            ds.createVariable("lat", "f4", ("lat",))[:] = [0.0, 1.0]
            ds.createVariable("lon", "f4", ("lon",))[:] = [0.0, 1.0]
            ds.createVariable("sst", "f4", ("time", "lat", "lon"))[:] = np.full((1, 2, 2), float(k), dtype=np.float32)
        d_paths.append(str(fp))

    st_d, _, raw_d = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": d_paths})
    assert st_d == 200
    info_d = json.loads(raw_d)
    assert info_d["cadence"] == "daily"
    assert info_d["dateStart"] == "2020-01-01"
    assert info_d["dateEnd"] == "2020-02-24"


# ---------------------------------------------------------------------------
# 8. [P2-2] open_file / open_multi keep replaceSessionId alive on failure
# ---------------------------------------------------------------------------

def test_08_p2_2_replace_session_preserved_on_failed_open(server_ctx):
    tmp = server_ctx["tmp"]
    valid1 = tmp / "valid1.nc"
    valid2 = tmp / "valid2.nc"
    corrupt = tmp / "corrupt.nc"
    corrupt2 = tmp / "corrupt2.nc"
    for fp, val in ((valid1, 42.0), (valid2, 84.0)):
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            ds.createVariable("lat", "f4", ("lat",))[:] = [0.0, 1.0]
            ds.createVariable("lon", "f4", ("lon",))[:] = [0.0, 1.0]
            ds.createVariable("sst", "f4", ("lat", "lon"))[:] = np.full((2, 2), val, dtype=np.float32)
    corrupt.write_bytes(b"NOT A VALID NETCDF FILE AT ALL")
    corrupt2.write_bytes(b"ALSO CORRUPT")

    # Open valid1
    st1, _, raw1 = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(valid1)})
    assert st1 == 200
    sid1 = json.loads(raw1)["sessionId"]

    # Attempt replaceSessionId=sid1 with missing file -> fails, sid1 MUST remain alive!
    st_miss, _, _ = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/open",
        {"path": str(tmp / "does_not_exist.nc"), "replaceSessionId": sid1},
    )
    assert st_miss >= 400
    st_chk1, _, buf_chk1 = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid1, "variable": "sst", "starts": [0, 0], "counts": [2, 2]},
    )
    assert st_chk1 == 200 and np.allclose(np.frombuffer(buf_chk1, dtype=np.float32), 42.0)

    # Attempt replaceSessionId=sid1 with corrupt file -> fails, sid1 MUST remain alive!
    st_cor, _, _ = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/open",
        {"path": str(corrupt), "replaceSessionId": sid1},
    )
    assert st_cor >= 400
    st_chk2, _, _ = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid1, "variable": "sst", "starts": [0, 0], "counts": [2, 2]},
    )
    assert st_chk2 == 200

    # Attempt open_multi with corrupt files and replaceSessionId=sid1 -> fails, sid1 MUST remain alive!
    st_cm, _, _ = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/open_multi",
        {"paths": [str(corrupt), str(corrupt2)], "replaceSessionId": sid1},
    )
    assert st_cm >= 400
    st_chk3, _, _ = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid1, "variable": "sst", "starts": [0, 0], "counts": [2, 2]},
    )
    assert st_chk3 == 200

    # Finally succeed replacing sid1 with valid2 -> sid2 works AND sid1 is closed!
    st2, _, raw2 = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/open",
        {"path": str(valid2), "replaceSessionId": sid1},
    )
    assert st2 == 200
    sid2 = json.loads(raw2)["sessionId"]
    st_old, _, _ = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid1, "variable": "sst"})
    assert st_old in (400, 404)
    st_new, _, buf_new = _post_json(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid2, "variable": "sst", "starts": [0, 0], "counts": [2, 2]},
    )
    assert st_new == 200 and np.allclose(np.frombuffer(buf_new, dtype=np.float32), 84.0)


# ---------------------------------------------------------------------------
# 9. [P2-3] find_best_ssd_cache_dir C: SSD fallback & real writability probe
# ---------------------------------------------------------------------------

def test_09_p2_3_find_best_ssd_cache_dir_priority_and_writability_probe(tmp_path, monkeypatch):
    # 9a) Real temp-file writability probe leaves zero leftover files & detects read-only failures
    assert disk_cache._probe_dir_writable(tmp_path / "PelagicDiskCache") is True
    assert list(tmp_path.glob(".pelagic_write_probe_*.tmp")) == []

    real_open = open

    def _deny_probe(file, *a, **kw):
        if ".pelagic_write_probe_" in str(file):
            raise PermissionError("ACL denied")
        return real_open(file, *a, **kw)

    monkeypatch.setattr("builtins.open", _deny_probe)
    assert disk_cache._probe_dir_writable(tmp_path / "PelagicDiskCache") is False
    monkeypatch.undo()

    # 9b) Tiered selection priority on Windows: non-system SSD > C: SSD > non-system HDD > None
    monkeypatch.setattr(disk_cache.os, "name", "nt")

    class _FakeDriveTypeFn:
        def __init__(self, fixed_drives: set[str]):
            self._fixed = fixed_drives
            self.argtypes = None
            self.restype = None

        def __call__(self, root: str) -> int:
            return 3 if root[:2].upper() in self._fixed else 1

    fake_ctypes = SimpleNamespace(
        c_wchar_p=disk_cache.ctypes.c_wchar_p,
        c_uint32=disk_cache.ctypes.c_uint32,
        windll=SimpleNamespace(kernel32=SimpleNamespace(GetDriveTypeW=_FakeDriveTypeFn({"C:", "D:", "E:"}))),
    )
    monkeypatch.setattr(disk_cache, "ctypes", fake_ctypes)
    gb = 1024 ** 3
    monkeypatch.setattr(disk_cache.shutil, "disk_usage", lambda root: SimpleNamespace(total=500 * gb, used=100 * gb, free=200 * gb))
    monkeypatch.setattr(disk_cache, "_c_drive_cache_candidates", lambda: [Path("C:\\Users\\Test\\AppData\\Local\\Pelagic\\PelagicDiskCache")])

    # Case 1: C: SSD, D: SSD, E: HDD -> MUST prefer non-system SSD D:
    ssd_map = {"C:": True, "D:": True, "E:": False}
    writable_drvs = {"C:", "D:", "E:"}
    monkeypatch.setattr(disk_cache, "is_path_on_ssd", lambda p: ssd_map.get(str(p)[:2].upper()))
    monkeypatch.setattr(disk_cache, "_probe_dir_writable", lambda p: str(p)[:2].upper() in writable_drvs)
    assert disk_cache.find_best_ssd_cache_dir(min_free_gb=15.0) == "D:\\PelagicDiskCache"

    # Case 2: Non-system SSD D: is NOT writable (ACL denied), C: IS writable SSD -> MUST fall back to C: SSD!
    writable_drvs = {"C:", "E:"}
    res_c = disk_cache.find_best_ssd_cache_dir(min_free_gb=15.0, current_dir=Path("E:\\PelagicDiskCache"))
    assert res_c is not None and res_c.upper().startswith("C:\\")

    # Case 3: ONLY C: is SSD, D: and E: are HDDs -> MUST pick C: SSD!
    ssd_map = {"C:": True, "D:": False, "E:": False}
    writable_drvs = {"C:", "D:", "E:"}
    res_c2 = disk_cache.find_best_ssd_cache_dir(min_free_gb=15.0, current_dir=Path("D:\\PelagicDiskCache"))
    assert res_c2 is not None and res_c2.upper().startswith("C:\\")

    # Case 4: No SSDs at all (all HDD), current_dir=None -> picks non-system HDD (D: or E:)!
    ssd_map = {"C:": False, "D:": False, "E:": False}
    res_hdd = disk_cache.find_best_ssd_cache_dir(min_free_gb=15.0, current_dir=None)
    assert res_hdd in ("D:\\PelagicDiskCache", "E:\\PelagicDiskCache")


# ---------------------------------------------------------------------------
# 10. [P2-17 backend] kPa/kilopascals & full depth-to-meters unit conversion
# ---------------------------------------------------------------------------

def test_10_p2_17_depth_to_meters_kpa_and_all_units():
    cases = [
        ("kPa", 1000.0, 100.0, 0.1),
        ("kilopascals", 1000.0, 100.0, 0.1),
        ("kilopascal", 250.0, 25.0, 0.1),
        ("Pa", 100000.0, 10.0, 1e-4),
        ("pascals", 100000.0, 10.0, 1e-4),
        ("hPa", 1000.0, 10.0, 0.01),
        ("mbar", 1000.0, 10.0, 0.01),
        ("dbar", 100.0, 100.0, 1.0),
        ("bar", 10.0, 100.0, 10.0),
        ("cm", 5000.0, 50.0, 0.01),
        ("km", 1.5, 1500.0, 1000.0),
        ("m", 50.0, 50.0, 1.0),
    ]
    for unit, raw_val, expected_m, expected_scale in cases:
        z_m, order, scale = nc_server._depths_to_meters_and_order(np.array([raw_val], dtype=np.float64), unit)
        assert scale == pytest.approx(expected_scale, rel=1e-9), f"Wrong scale for {unit}: {scale}"
        assert z_m[0] == pytest.approx(expected_m, rel=1e-9), f"Wrong meters for {unit}: {z_m[0]}"
        assert order.tolist() == [0]
    assert nc_server._is_depth_dim("pres_lvl", "kPa") is True
    assert nc_server._is_depth_dim("pres_lvl", "kilopascals") is True


# ---------------------------------------------------------------------------
# 11. [P2-18 backend] Derived NetCDF export accepts sigMaskByteLength & sigBytes
# ---------------------------------------------------------------------------

def test_11_p2_18_derived_nc_export_accepts_sigbytes_and_sigmaskbytelength(server_ctx):
    tmp = server_ctx["tmp"]
    src_nc = tmp / "derived_src.nc"
    with nc.Dataset(src_nc, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 3)
        ds.createVariable("lat", "f4", ("lat",))[:] = [-10.0, 10.0]
        ds.createVariable("lon", "f4", ("lon",))[:] = [100.0, 120.0, 140.0]
        ds.createVariable("sst", "f4", ("lat", "lon"))[:] = np.ones((2, 3), dtype=np.float32)

    st_o, _, raw_o = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(src_nc)})
    assert st_o == 200
    sid = json.loads(raw_o)["sessionId"]

    data_arr = np.array([[1.5, 2.5, 3.5], [4.5, 5.5, 6.5]], dtype="<f4")
    sig_arr = np.array([[1, 0, 1], [0, 1, 0]], dtype=np.uint8)
    raw_bin = data_arr.tobytes() + sig_arr.tobytes()

    # 11a) Frontend `dataBytes` + `sigBytes` keys
    out1 = tmp / "exp_sigbytes.nc"
    st1, _, r1 = _post_binary(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "sst",
            "outPath": str(out1),
            "shape": [2, 3],
            "operation": "trend",
            "dataBytes": data_arr.nbytes,
            "sigBytes": sig_arr.nbytes,
        },
        raw_bin,
    )
    assert st1 == 200, f"Export with sigBytes failed: {r1}"
    j1 = json.loads(r1)
    assert j1["hasSigMask"] is True
    with nc.Dataset(out1, "r") as dst:
        assert "significant_p05" in dst.variables
        np.testing.assert_array_equal(np.asarray(dst.variables["significant_p05"][:]), sig_arr.astype(np.int8))

    # 11b) Legacy `dataByteLength` + `sigMaskByteLength` keys
    out2 = tmp / "exp_sigmasklen.nc"
    st2, _, r2 = _post_binary(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "sst",
            "outPath": str(out2),
            "shape": [2, 3],
            "operation": "trend",
            "dataByteLength": data_arr.nbytes,
            "sigMaskByteLength": sig_arr.nbytes,
        },
        raw_bin,
    )
    assert st2 == 200
    assert json.loads(r2)["hasSigMask"] is True
    with nc.Dataset(out2, "r") as dst:
        assert "significant_p05" in dst.variables
        np.testing.assert_array_equal(np.asarray(dst.variables["significant_p05"][:]), sig_arr.astype(np.int8))

    # 11c) Conflicting sigMaskByteLength vs sigBytes MUST return 400
    st3, _, _ = _post_binary(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "sst",
            "outPath": str(tmp / "exp_bad.nc"),
            "shape": [2, 3],
            "operation": "trend",
            "dataByteLength": data_arr.nbytes,
            "sigMaskByteLength": sig_arr.nbytes,
            "sigBytes": 0,
        },
        raw_bin,
    )
    assert st3 == 400


# ---------------------------------------------------------------------------
# 12. [P3-1] mat_reader.py MATLAB datenum base 719529 & MAT v5 miUTF8 names
# ---------------------------------------------------------------------------

def test_12_p3_1_mat_datenum_epoch_719529_and_miutf8_var_names(server_ctx):
    tmp = server_ctx["tmp"] / "p3_1_mat"
    tmp.mkdir()

    # MATLAB datenum(1970,1,1)=719529, datenum(2000,1,1)=730486, datenum(2023,7,15)=739082
    mat_datenum = np.array([[719529.0, 730486.0, 739082.0]], dtype=np.float64)
    lats = np.array([[-20.0, 0.0, 20.0]], dtype=np.float64)
    lons = np.array([[100.0, 120.0, 140.0, 160.0]], dtype=np.float64)
    sst = np.arange(3 * 3 * 4, dtype=np.float64).reshape(3, 3, 4)

    # Encode variable name using miUTF8 (type 16) — previously silently dropped!
    p5 = tmp / "datenum_utf8.mat"
    content = (
        _mat_v5_header()
        + _build_mat_v5_numeric("time", mat_datenum, name_mi_type=mat_reader._MI_UTF8)
        + _build_mat_v5_numeric("lat", lats, name_mi_type=mat_reader._MI_UTF8)
        + _build_mat_v5_numeric("lon", lons, name_mi_type=mat_reader._MI_UTF8)
        + _build_mat_v5_numeric("temp_utf8", sst, name_mi_type=mat_reader._MI_UTF8, compress=True)
        + _build_mat_v5_numeric("海表温度", sst, name_mi_type=mat_reader._MI_UTF8)
    )
    p5.write_bytes(content)

    # Verify miUTF8 variable names decoded cleanly
    arrays, _, _ = mat_reader.load_mat_v5_v4(str(p5))
    assert "temp_utf8" in arrays
    assert "海表温度" in arrays
    assert arrays["temp_utf8"].shape == (3, 3, 4)

    # Verify MATLAB datenum normalized to exact Unix-epoch CF days (0-day offset!)
    ds = mat_reader.MatDatasetAdapter(str(p5))
    try:
        t_var = ds.variables["time"]
        assert t_var.getncattr("units") == "days since 1970-01-01 00:00:00"
        t_vals = np.asarray(t_var[:], dtype=np.float64)
        assert t_vals.tolist() == pytest.approx([0.0, 10957.0, 19553.0], abs=1e-9)
        decoded = nc_server._decode_time_values(t_vals.tolist(), t_var.getncattr("units"), "standard")
        assert decoded == ["1970-01-01", "2000-01-01", "2023-07-15"]
    finally:
        ds.close()

    # End-to-end via HTTP /api/nc/open -> exact dates in _get_session_time_records!
    st, _, raw = _post_json(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p5)})
    assert st == 200
    entry = server_ctx["store"].get(json.loads(raw)["sessionId"])
    recs = nc_server._get_session_time_records(entry)
    assert [r["label"] for r in recs] == ["1970-01-01", "2000-01-01", "2023-07-15"]
