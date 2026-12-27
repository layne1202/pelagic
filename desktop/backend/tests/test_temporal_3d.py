"""Unit tests for multi-file 3D depth-range streaming temporal statistics in nc_server.py."""
from __future__ import annotations

import http.client
import json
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

import nc_server  # noqa: E402


@pytest.fixture()
def server_ctx(tmp_path: Path):
    store = nc_server.SessionStore()
    token = "test-3d-temporal-token"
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


def _post(port: int, token: str, path: str, payload: dict) -> tuple[int, dict, bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    body = json.dumps(payload).encode("utf-8")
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
    raw = resp.read()
    headers = dict(resp.getheaders())
    conn.close()
    return resp.status, headers, raw


def _make_multi_4d_series(
    tmp: Path,
    *,
    years=(2000, 2001),
    months=(1, 4, 7, 10),
    depths=(5.0, 50.0, 200.0, 500.0, 1000.0),
    ny=6,
    nx=8,
    axis_order=("time", "depth", "lat", "lon"),
) -> list[str]:
    """Create synthetic 4D monthly NetCDF files with known exact per-depth mean, seasonal, and linear trend."""
    paths: list[str] = []
    lat_vals = np.linspace(-50, 50, ny, dtype=np.float32)
    lon_vals = np.linspace(-140, 140, nx, dtype=np.float32)
    dep_vals = np.asarray(depths, dtype=np.float32)

    t_origin_year = years[0]
    for yr in years:
        for mo in months:
            p = tmp / f"ocean_{yr}{mo:02d}.nc"
            with nc.Dataset(p, "w", format="NETCDF4") as ds:
                ds.createDimension("time", 1)
                ds.createDimension("depth", len(depths))
                ds.createDimension("lat", ny)
                ds.createDimension("lon", nx)

                vt = ds.createVariable("time", "f8", ("time",))
                # Days since 2000-01-01 (middle of month)
                days = (yr - t_origin_year) * 365.25 + (mo - 1) * 30.4375 + 15.0
                vt[:] = [days]
                vt.units = f"days since {t_origin_year}-01-01 00:00:00"

                vd = ds.createVariable("depth", "f4", ("depth",))
                vd[:] = dep_vals
                vd.units = "metres"

                vlat = ds.createVariable("lat", "f4", ("lat",))
                vlat[:] = lat_vals
                vlat.units = "degrees_north"

                vlon = ds.createVariable("lon", "f4", ("lon",))
                vlon[:] = lon_vals
                vlon.units = "degrees_east"

                # Construct exact deterministic field:
                # val(t, k, j, i) = (20 - 2*k) + (0.5 * (k + 1)) * (fracYear - 2000) + seasonal(mo) + 0.1*j + 0.01*i
                # with a bathymetry land mask at bottom-right cell for deep layers k >= 3
                frac_year = yr + (mo - 0.5) / 12.0
                seasonal = {1: -2.0, 4: 0.0, 7: 2.0, 10: 0.0}.get(mo, 0.0)
                base = np.zeros((1, len(depths), ny, nx), dtype=np.float32)
                for k in range(len(depths)):
                    slope_yr = 0.5 * (k + 1)  # 5.0 * (k + 1) per decade!
                    for j in range(ny):
                        for i in range(nx):
                            base[0, k, j, i] = (20.0 - 2.0 * k) + slope_yr * (frac_year - 2000.0) + seasonal + 0.1 * j + 0.01 * i
                    if k >= 3:
                        base[0, k, ny - 1, nx - 1] = np.nan

                std_axes = ("time", "depth", "lat", "lon")
                perm = [std_axes.index(a) for a in axis_order]
                data_ordered = np.transpose(base, perm)

                var = ds.createVariable("temp", "f4", axis_order, fill_value=np.float32(np.nan))
                var[:] = data_ordered
                var.units = "degC"
            paths.append(str(p))
    return paths


def test_3d_depth_range_annual_trend_anomaly_detrended_and_batch_equivalence(server_ctx, monkeypatch):
    paths = _make_multi_4d_series(server_ctx["tmp"], years=(2000, 2001, 2002), months=(1, 4, 7, 10))
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    info = json.loads(raw)
    assert info["ok"] is True
    sid = info["sessionId"]

    # 1) 3D Annual Mean over depth subset [1..4] (50m..1000m, 4 layers)
    st, hdrs, buf = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "temp",
            "mode": "annual",
            "depthStart": 1,
            "depthEnd": 4,
            "yearStart": 2000,
            "yearEnd": 2002,
            "stride": 1,
        },
    )
    assert st == 200
    meta = json.loads(hdrs["X-Meta"])
    assert meta["is3D"] is True
    assert meta["shape"] == [4, 6, 8]
    assert meta["depthStartIdx"] == 1
    assert meta["depthEndIdx"] == 4
    assert meta["depthCount"] == 4
    assert np.isclose(meta["depthStart"], 50.0)
    assert np.isclose(meta["depthEnd"], 1000.0)
    arr_mean = np.frombuffer(buf, dtype=np.float32).reshape(4, 6, 8)
    # Bathymetry NaN at original k >= 3 => subset index >= 2, cell (5, 7)
    assert np.isfinite(arr_mean[1, 5, 7])
    assert np.isnan(arr_mean[2, 5, 7])
    assert np.isnan(arr_mean[3, 5, 7])

    # 2) Verify reversed depthStart > depthEnd swaps cleanly and hits identical values
    st, hdrs2, buf2 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "temp",
            "mode": "annual",
            "depthStart": 4,
            "depthEnd": 1,
            "yearStart": 2000,
            "yearEnd": 2002,
        },
    )
    assert st == 200
    meta2 = json.loads(hdrs2["X-Meta"])
    assert meta2["depthStartIdx"] == 1 and meta2["depthEndIdx"] == 4
    assert meta2["cached"] is True
    arr_mean2 = np.frombuffer(buf2, dtype=np.float32).reshape(4, 6, 8)
    np.testing.assert_allclose(arr_mean, arr_mean2, equal_nan=True)

    # 3) 3D Linear Trend (/10yr) over depth [0..4] (all 5 layers) via async job endpoint
    st, _, start_raw = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field_start",
        {
            "sessionId": sid,
            "variable": "temp",
            "mode": "trend",
            "depthStart": 0,
            "depthEnd": 4,
            "yearStart": 2000,
            "yearEnd": 2002,
        },
    )
    assert st == 200
    jid = json.loads(start_raw)["jobId"]
    for _ in range(50):
        _, _, s_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/temporal_field_status", {"jobId": jid})
        sj = json.loads(s_raw)
        if sj["status"] == "done":
            break
        assert sj["status"] == "running"
        time.sleep(0.05)
    st, hdrs_t, buf_t = _post(server_ctx["port"], server_ctx["token"], "/api/nc/temporal_field_result", {"jobId": jid})
    assert st == 200
    meta_t = json.loads(hdrs_t["X-Meta"])
    assert meta_t["shape"] == [5, 6, 8]
    sig_bytes = int(meta_t["sigBytes"])
    assert sig_bytes == 5 * 6 * 8
    arr_trend = np.frombuffer(buf_t[: len(buf_t) - sig_bytes], dtype=np.float32).reshape(5, 6, 8)
    sig_mask = np.frombuffer(buf_t[len(buf_t) - sig_bytes :], dtype=np.uint8).reshape(5, 6, 8)
    # Compare against exact NumPy OLS slope per decade across the 12 sampled timestamps
    entry = server_ctx["store"].get(sid)
    recs = nc_server._get_session_time_records(entry)
    xs = np.array([r["fracYear"] for r in recs], dtype=np.float64)
    for k in range(5):
        slope_yr = 0.5 * (k + 1)
        ys = np.array(
            [
                (20.0 - 2.0 * k)
                + slope_yr * (r["year"] + (r["month"] - 0.5) / 12.0 - 2000.0)
                + {1: -2.0, 4: 0.0, 7: 2.0, 10: 0.0}[r["month"]]
                for r in recs
            ],
            dtype=np.float64,
        )
        expected_dec = float(np.polyfit(xs, ys, 1)[0] * 10.0)
        assert abs(float(arr_trend[k, 0, 0]) - expected_dec) < 1e-4
    assert np.isnan(arr_trend[3, 5, 7])
    assert sig_mask[4, 0, 0] == 1

    # 4) Force tiny RAM cap (batch_layers = 1) and verify multi-batch streaming equals single-batch bit-for-bit!
    monkeypatch.setattr(nc_server, "TEMPORAL_ACC_MAX_BYTES", 512)
    entry.pop("temporalCache", None)
    entry.pop("climCache", None)
    arr_trend_batched, sig_batched, _ = nc_server.compute_temporal_field(
        entry, "temp", "trend", year_start=2000, year_end=2002, depth_start=0, depth_end=4
    )
    np.testing.assert_allclose(arr_trend_batched, arr_trend, rtol=1e-5, atol=1e-5, equal_nan=True)
    np.testing.assert_array_equal(sig_batched, sig_mask)

    # 5) 3D Anomaly & 3D Detrended residual at targetTimeIdx=0
    arr_anom, _, meta_a = nc_server.compute_temporal_field(
        entry, "temp", "anomaly", target_time_idx=0, year_start=2000, year_end=2002, depth_start=0, depth_end=2
    )
    assert meta_a["shape"] == [3, 6, 8]
    # First year Jan (2000-01) minus 3-year Jan mean (2000, 2001, 2002) = -1.0 * slope_yr
    for k in range(3):
        assert np.isclose(float(arr_anom[k, 0, 0]), -0.5 * (k + 1), atol=0.1)

    arr_det, _, meta_d = nc_server.compute_temporal_field(
        entry, "temp", "detrended", target_time_idx=0, year_start=2000, year_end=2002, depth_start=0, depth_end=2
    )
    assert meta_d["shape"] == [3, 6, 8]
    assert np.all(np.isfinite(arr_det[:, 0, 0]))

    # 6) Legacy single-layer call (depthIdx=2 only) still returns 2D [ny, nx]
    arr_2d, _, meta_2d = nc_server.compute_temporal_field(
        entry, "temp", "annual", depth_idx=2, year_start=2000, year_end=2002
    )
    assert meta_2d["is3D"] is False
    assert meta_2d["shape"] == [6, 8]
    np.testing.assert_allclose(arr_2d, arr_mean[1], rtol=1e-5, atol=1e-5, equal_nan=True)


def test_3d_temporal_nonstandard_axis_order(server_ctx):
    """Verify (time, lat, lon, depth) axis ordering produces exact canonical (depth, lat, lon) 3D result."""
    paths = _make_multi_4d_series(
        server_ctx["tmp"],
        years=(2000, 2001),
        months=(1, 7),
        depths=(10.0, 100.0, 500.0),
        ny=4,
        nx=5,
        axis_order=("time", "lat", "lon", "depth"),
    )
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)
    arr, _, meta = nc_server.compute_temporal_field(
        entry, "temp", "annual", year_start=2000, year_end=2001, depth_start=0, depth_end=2
    )
    assert meta["shape"] == [3, 4, 5]
    # Depth k=0 is warmer than k=2 by ~4 degC (20 - 2*k)
    assert float(arr[0, 0, 0]) > float(arr[1, 0, 0]) > float(arr[2, 0, 0])
    # Latitude increases along axis 1 (+0.1 * j)
    assert np.isclose(float(arr[0, 3, 0] - arr[0, 0, 0]), 0.3, atol=1e-4)
    # Longitude increases along axis 2 (+0.01 * i)
    assert np.isclose(float(arr[0, 0, 4] - arr[0, 0, 0]), 0.04, atol=1e-4)


def test_annual_cadence_cm_depth_and_seasonal_rejection(server_ctx):
    """CESM1.2-style annual files without YYYYMM in filename + z_t in centimeters."""
    tmp = server_ctx["tmp"] / "cesm_annual"
    tmp.mkdir()
    paths = []
    depths_cm = np.array([500.0, 1500.0, 5000.0, 10000.0], dtype=np.float32)
    lats = np.linspace(-40, 40, 4, dtype=np.float32)
    lons = np.linspace(0, 300, 5, dtype=np.float32)
    for yr in range(2201, 2206):
        p = tmp / f"b40.pop.h.{yr}.nc"
        with nc.Dataset(p, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("z_t", len(depths_cm))
            ds.createDimension("lat", len(lats))
            ds.createDimension("lon", len(lons))
            vt = ds.createVariable("time", "f8", ("time",))
            vt[:] = [(yr - 2200) * 365.0 + 196.0]
            vt.units = "days since 2200-01-01 00:00:00"
            vt.calendar = "noleap"
            vd = ds.createVariable("z_t", "f4", ("z_t",))
            vd[:] = depths_cm
            vd.units = "centimeters"
            vla = ds.createVariable("lat", "f4", ("lat",))
            vla[:] = lats
            vla.units = "degrees_north"
            vlo = ds.createVariable("lon", "f4", ("lon",))
            vlo[:] = lons
            vlo.units = "degrees_east"
            v = ds.createVariable("TEMP", "f4", ("time", "z_t", "lat", "lon"), fill_value=np.float32(np.nan))
            arr = np.zeros((1, len(depths_cm), len(lats), len(lons)), dtype=np.float32)
            for k in range(len(depths_cm)):
                arr[0, k, :, :] = (18.0 - 2.0 * k) + 0.2 * (yr - 2201)
            v[:] = arr
            v.units = "degC"
        paths.append(str(p))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    info = json.loads(raw)
    assert info["yearMin"] == 2201
    assert info["yearMax"] == 2205
    assert info["cadence"] == "annual"
    sid = info["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Seasonal / monthly climatology MUST be rejected on annual cadence
    for bad_mode in ("jja", "djf", "climatology"):
        with pytest.raises(ValueError, match="Annual"):
            nc_server.compute_temporal_field(entry, "TEMP", bad_mode, year_start=2201, year_end=2205, depth_idx=0)

    # 3D Annual mean preserves centimeters unit in label (never falsely labels as 'm')
    arr_3d, _, meta_3d = nc_server.compute_temporal_field(
        entry, "TEMP", "annual", year_start=2201, year_end=2205, depth_start=0, depth_end=2
    )
    assert meta_3d["shape"] == [3, 4, 5]
    assert "cm" in meta_3d["labelEn"] and "500–5000cm" in meta_3d["labelEn"]
    assert np.isclose(float(arr_3d[0, 0, 0]), 18.4, atol=1e-4)

    # Anomaly on annual data uses period-mean baseline (non-zero!)
    arr_anom, _, meta_a = nc_server.compute_temporal_field(
        entry, "TEMP", "anomaly", target_time_idx=0, year_start=2201, year_end=2205, depth_idx=0
    )
    assert np.isclose(float(arr_anom[0, 0]), -0.4, atol=1e-4)


def test_single_year_monthly_anomaly_fallback_and_single_file_4d_timeseries(server_ctx):
    """Single-year monthly series falls back to period-mean anomaly instead of all-zero; single-file 4D TS works."""
    tmp = server_ctx["tmp"] / "single_yr"
    tmp.mkdir()
    paths = _make_multi_4d_series(tmp, years=(1900,), months=(1, 4, 7, 10), depths=(5.0, 100.0), ny=3, nx=4)
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    info = json.loads(raw)
    assert info["cadence"] == "monthly"
    sid = info["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Only 1 January exists, so anomaly must subtract period mean (not self -> 0!)
    arr_anom, _, meta_a = nc_server.compute_temporal_field(
        entry, "temp", "anomaly", target_time_idx=0, year_start=1900, year_end=1900, depth_idx=0
    )
    assert "全期距平" in meta_a["labelZh"]
    assert abs(float(arr_anom[0, 0])) > 1.0  # Jan (-2.0) minus mean (0.0) ~= -2.0!

    # Single-file 4D time series extraction
    p4d = server_ctx["tmp"] / "single_4d.nc"
    with nc.Dataset(p4d, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 6)
        ds.createDimension("depth", 3)
        ds.createDimension("lat", 3)
        ds.createDimension("lon", 4)
        vt = ds.createVariable("time", "f8", ("time",))
        vt[:] = [0, 365, 730, 1095, 1460, 1825]
        vt.units = "days since 2010-01-01 00:00:00"
        vd = ds.createVariable("depth", "f4", ("depth",))
        vd[:] = [10.0, 100.0, 500.0]
        vd.units = "m"
        vla = ds.createVariable("lat", "f4", ("lat",))
        vla[:] = [-20.0, 0.0, 20.0]
        vla.units = "degrees_north"
        vlo = ds.createVariable("lon", "f4", ("lon",))
        vlo[:] = [100.0, 120.0, 140.0, 160.0]
        vlo.units = "degrees_east"
        vv = ds.createVariable("o2", "f4", ("time", "depth", "lat", "lon"), fill_value=np.float32(np.nan))
        data = np.zeros((6, 3, 3, 4), dtype=np.float32)
        for t in range(6):
            for k in range(3):
                data[t, k, :, :] = 200.0 - 20.0 * k + 1.5 * t
        vv[:] = data
        vv.units = "umol/kg"

    st, _, raw4 = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p4d)})
    assert st == 200
    sid4 = json.loads(raw4)["sessionId"]
    st, _, raw_ts = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_timeseries",
        {"sessionId": sid4, "variable": "o2", "latIdx": 1, "lonIdx": 2, "depthIdx": 2},
    )
    assert st == 200
    ts = json.loads(raw_ts)
    assert ts["validCount"] == 6
    assert np.isclose(ts["depth"], 500.0)
    assert np.allclose(ts["values"], [160.0, 161.5, 163.0, 164.5, 166.0, 167.5], atol=1e-4)
    assert ts["trend"] is not None and np.isclose(ts["trend"]["slopePerDecade"], 15.0, atol=0.2)

