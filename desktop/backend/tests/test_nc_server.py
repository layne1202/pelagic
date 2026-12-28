"""Comprehensive pytest regression suite for Pelagic's native NetCDF backend (nc_server.py)."""
from __future__ import annotations

import http.client
import json
import os
import sys
import threading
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
    token = "test-secret-token-123"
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
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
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


def _make_2d_nc(path: Path) -> Path:
    with nc.Dataset(path, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 10)
        ds.createDimension("lon", 20)
        lat = ds.createVariable("lat", "f4", ("lat",))
        lon = ds.createVariable("lon", "f4", ("lon",))
        lat[:] = np.linspace(-45, 45, 10)
        lon[:] = np.linspace(-171, 171, 20)
        lat.units = "degrees_north"
        lon.units = "degrees_east"
        sst = ds.createVariable("sst", "f4", ("lat", "lon"), fill_value=np.float32(-9999.0))
        data = np.arange(200, dtype=np.float32).reshape(10, 20) * 0.1
        data[0, 0] = -9999.0
        sst[:] = data
        sst.units = "degC"
    return path


def test_2d_open_and_slice_and_bounds(server_ctx):
    p = _make_2d_nc(server_ctx["tmp"] / "test2d.nc")
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    info = json.loads(raw)
    assert info["ok"] is True
    sid = info["sessionId"]

    st, hdrs, buf = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "sst", "starts": [0, 0], "counts": [10, 20]},
    )
    assert st == 200
    arr = np.frombuffer(buf, dtype=np.float32).reshape(10, 20)
    assert np.isnan(arr[0, 0])
    assert np.isclose(arr[0, 1], 0.1, atol=1e-4)

    # Out-of-bounds slice must return 400
    st, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "sst", "starts": [0, 0], "counts": [99, 20]},
    )
    assert st == 400


def test_invalid_content_length_and_auth(server_ctx):
    # Missing token -> 403
    st, _, _ = _post(server_ctx["port"], "wrong", "/api/nc/open", {"path": "x"})
    assert st == 403

    # Invalid / negative Content-Length -> 400
    conn = http.client.HTTPConnection("127.0.0.1", server_ctx["port"], timeout=5)
    conn.putrequest("POST", "/api/nc/open")
    conn.putheader("X-Browzarr-Token", server_ctx["token"])
    conn.putheader("Content-Length", "-5")
    conn.endheaders()
    resp = conn.getresponse()
    resp.read()
    conn.close()
    assert resp.status == 400


def test_hadisst_ifremer_sentinels_and_ohc_preserved(server_ctx):
    p = server_ctx["tmp"] / "sentinels.nc"
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 4)
        ds.createDimension("lon", 4)
        lat = ds.createVariable("lat", "f4", ("lat",))
        lon = ds.createVariable("lon", "f4", ("lon",))
        lat[:] = [-30, -10, 10, 30]
        lon[:] = [0, 90, 180, 270]
        # HadISST-style -1000 sea-ice sentinel alongside explicit _FillValue=-1e30
        sst = ds.createVariable("sst", "f4", ("lat", "lon"), fill_value=np.float32(-1e30))
        arr_sst = np.full((4, 4), 20.0, dtype=np.float32)
        arr_sst[0, 0] = -1000.0
        arr_sst[0, 1] = -1e30
        sst[:] = arr_sst
        # IFREMER MLD-style 1e+9 alongside missing_value=-9999.0
        mld = ds.createVariable("mld", "f4", ("lat", "lon"))
        mld.setncattr("missing_value", np.float32(-9999.0))
        arr_mld = np.full((4, 4), 50.0, dtype=np.float32)
        arr_mld[1, 1] = 1e9
        arr_mld[1, 2] = -9999.0
        mld[:] = arr_mld
        # High-magnitude valid Ocean Heat Content (~2.5e22 J) MUST survive!
        ohc = ds.createVariable("ohc", "f8", ("lat", "lon"))
        ohc[:] = np.full((4, 4), 2.5e22, dtype=np.float64)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    _, _, b_sst = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "sst"})
    s = np.frombuffer(b_sst, dtype=np.float32).reshape(4, 4)
    assert np.isnan(s[0, 0]) and np.isnan(s[0, 1]) and np.isclose(s[2, 2], 20.0)

    _, _, b_mld = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "mld"})
    m = np.frombuffer(b_mld, dtype=np.float32).reshape(4, 4)
    assert np.isnan(m[1, 1]) and np.isnan(m[1, 2]) and np.isclose(m[2, 2], 50.0)

    _, hdr_ohc, b_ohc = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "ohc"})
    dt_ohc = np.float64 if hdr_ohc.get("X-Dtype") == "float64" else np.float32
    o = np.frombuffer(b_ohc, dtype=dt_ohc).reshape(4, 4)
    assert np.all(np.isfinite(o)) and np.isclose(o[0, 0], 2.5e22, rtol=1e-4)


def test_vlen_strings_and_4d_and_year0001(server_ctx):
    p = server_ctx["tmp"] / "complex4d.nc"
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 3)
        ds.createDimension("depth", 2)
        ds.createDimension("lat", 4)
        ds.createDimension("lon", 5)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 0001-01-01 00:00:00"
        t.calendar = "proleptic_gregorian"
        t[:] = [0.0, 31.0, 59.0]
        d = ds.createVariable("depth", "f4", ("depth",))
        d[:] = [5.0, 100.0]
        d.units = "m"
        lat = ds.createVariable("lat", "f4", ("lat",))
        lat[:] = [-20, 0, 20, 40]
        lon = ds.createVariable("lon", "f4", ("lon",))
        lon[:] = [0, 90, 180, 270, 350]
        v = ds.createVariable("thetao", "f4", ("time", "depth", "lat", "lon"))
        v[:] = np.ones((3, 2, 4, 5), dtype=np.float32) * 15.0
        # VLEN string variable must not crash open/summary
        sv = ds.createVariable("station_name", str, ("time",))
        sv[0] = "A"
        sv[1] = "B"
        sv[2] = "C"

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    data = json.loads(raw)
    assert data["ok"] is True
    assert "thetao" in data["variables"]
    sid = data["sessionId"]
    st_v, _, raw_v = _post(server_ctx["port"], server_ctx["token"], "/api/nc/varinfo", {"sessionId": sid, "variable": "thetao"})
    assert st_v == 200
    assert json.loads(raw_v)["info"]["shape"] == [3, 2, 4, 5]

    st, _, raw_t = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/decode_time",
        {"values": [0.0, 31.0, 59.0], "units": "days since 0001-01-01 00:00:00", "calendar": "proleptic_gregorian"},
    )
    assert st == 200
    labels = json.loads(raw_t)["labels"]
    assert labels[0].startswith("0001-01")


def test_non_monotonic_lon_wrap_and_socat_sparse(server_ctx):
    """Test true lonWrap (>=20 lons, including exact +180.0) and sparse SOCAT values."""
    p = server_ctx["tmp"] / "wrap_sparse.nc"
    # 24 longitudes: [0, 15, ..., 165, 180, -165, -150, ..., -15] (triggers >= 20 lonWrap threshold!)
    raw_lons = np.concatenate([np.arange(0.0, 181.0, 15.0), np.arange(-165.0, 0.0, 15.0)]).astype(np.float32)
    assert len(raw_lons) == 24
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 2)
        ds.createDimension("lat", 4)
        ds.createDimension("lon", 24)
        lon = ds.createVariable("lon", "f4", ("lon",))
        lon[:] = raw_lons
        lon.units = "degrees_east"
        lat = ds.createVariable("lat", "f4", ("lat",))
        lat[:] = [-15, -5, 5, 15]
        lat.units = "degrees_north"
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 2020-01-01"
        t[:] = [0, 31]
        fco2 = ds.createVariable("fco2_ave_weighted", "f4", ("time", "lat", "lon"), fill_value=np.float32(np.nan))
        arr = np.full((2, 4, 24), np.nan, dtype=np.float32)
        # Raw index 12 is +180.0 (wraps to exposed index 0 -> -180.0)
        arr[0, 1, 12] = 410.0
        # Raw index 1 is +15.0 (wraps to exposed index 13)
        arr[1, 2, 1] = 425.0
        fco2[:] = arr

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    # Verify lonWrap was genuinely triggered and +180.0 normalized to -180.0 at index 0
    st_l, hdr_l, buf_l = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "lon"})
    assert st_l == 200
    dt_l = np.float64 if hdr_l.get("X-Dtype") == "float64" else np.float32
    lon_wrapped = np.frombuffer(buf_l, dtype=dt_l)
    assert lon_wrapped[0] == pytest.approx(-180.0, abs=1e-4)
    assert np.all(np.diff(lon_wrapped) > 0), f"lon not strictly monotonic: {lon_wrapped}"

    st, _, buf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "fco2_ave_weighted"})
    assert st == 200
    arr = np.frombuffer(buf, dtype=np.float32).reshape(2, 4, 24)
    assert int(np.isfinite(arr).sum()) == 2
    assert arr[0, 1, 0] == pytest.approx(410.0, abs=1e-3)
    assert arr[1, 2, 13] == pytest.approx(425.0, abs=1e-3)


def test_slice_512mb_guard():
    fake_info = {"shape": [200, 1000, 1000], "dimensions": ["t", "y", "x"], "dtype": "float32"}
    with pytest.raises(ValueError):
        nc_server._validate_slice_bounds(fake_info, [0, 0, 0], [200, 1000, 1000], False)


def test_inspect_multi_region_stats_and_crop_export(server_ctx):
    tmp = server_ctx["tmp"]
    files = []
    # Create 2023-01, 2023-02, 2023-04 (missing 2023-03) + unrelated summary file
    for idx, ym in enumerate(["202301", "202302", "202304"]):
        fp = tmp / f"obs_sst_{ym}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("lat", 10)
            ds.createDimension("lon", 12)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = "days since 2023-01-01"
            t[:] = [idx * 31.0]
            lat = ds.createVariable("lat", "f4", ("lat",))
            lat[:] = np.linspace(-20, 25, 10)
            lat.units = "degrees_north"
            lon = ds.createVariable("lon", "f4", ("lon",))
            lon[:] = np.linspace(120, 230, 12)  # crosses dateline in 0..360 space
            lon.units = "degrees_east"
            v = ds.createVariable("sst", "f4", ("time", "lat", "lon"), fill_value=np.float32(np.nan))
            v[:] = np.full((1, 10, 12), 20.0 + idx * 2.0, dtype=np.float32)
            v.units = "degC"
        files.append(str(fp))
    extra = tmp / "summary_anom_mean.nc"
    _make_2d_nc(extra)
    files.append(str(extra))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/inspect_multi", {"paths": files})
    assert st == 200
    insp = json.loads(raw)
    assert insp["keptCount"] == 3
    assert "summary_anom_mean.nc" in insp["skippedFiles"]
    assert "2023-03" in insp["missingMonths"]
    assert insp["gridConsistent"] is True

    # Open multi & test region_stats across antimeridian (170E to 150W)
    st, _, raw_m = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": insp["keptPaths"]})
    assert st == 200
    sid = json.loads(raw_m)["sessionId"]

    st, _, raw_rs = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_stats",
        {"sessionId": sid, "variable": "sst", "latMin": -10, "latMax": 10, "lonMin": 170, "lonMax": -150},
    )
    assert st == 200
    rs = json.loads(raw_rs)
    assert rs["ok"] is True
    assert rs["validCount"] > 0
    assert np.isclose(rs["mean"], 20.0, atol=1e-3)
    assert len(rs["seriesValues"]) == 3

    # Test crop_export writes valid CF-1.8 NetCDF4
    out_nc = tmp / "cropped_out.nc"
    st, _, raw_ce = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/crop_export",
        {
            "sessionId": sid,
            "variable": "sst",
            "latMin": -10,
            "latMax": 10,
            "lonMin": 170,
            "lonMax": -150,
            "outPath": str(out_nc),
        },
    )
    assert st == 200
    ce = json.loads(raw_ce)
    assert ce["bytesWritten"] > 0
    assert out_nc.exists()
    with nc.Dataset(out_nc, "r") as dst:
        assert dst.Conventions == "CF-1.8"
        assert "sst" in dst.variables
        assert dst.variables["sst"].shape[0] == 3
        assert np.all(np.isfinite(dst.variables["sst"][0, :, :]))


def test_finite_or_none_never_emits_nan():
    assert nc_server._finite_or_none(float("nan")) is None
    assert nc_server._finite_or_none(float("inf")) is None
    assert nc_server._finite_or_none(float("-inf")) is None
    assert nc_server._finite_or_none(1.2345678, 3) == 1.235


def test_security_origin_and_crop_export_guards(server_ctx):
    # Cross-origin browser request must be rejected with 403
    conn = http.client.HTTPConnection("127.0.0.1", server_ctx["port"], timeout=5)
    body = json.dumps({"path": "x"}).encode("utf-8")
    conn.request(
        "POST",
        "/api/nc/open",
        body=body,
        headers={
            "Content-Type": "application/json",
            "Content-Length": str(len(body)),
            "X-Browzarr-Token": server_ctx["token"],
            "Origin": "https://evil.example",
        },
    )
    resp = conn.getresponse()
    resp.read()
    conn.close()
    assert resp.status == 403

    # crop_export must refuse non-.nc extension & Windows device paths
    p = _make_2d_nc(server_ctx["tmp"] / "sec.nc")
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    sid = json.loads(raw)["sessionId"]
    st_bad, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/crop_export",
        {"sessionId": sid, "variable": "sst", "latMin": -10, "latMax": 10, "lonMin": -10, "lonMax": 10, "outPath": str(server_ctx["tmp"] / "evil.exe")},
    )
    assert st_bad == 400
    with pytest.raises(ValueError):
        nc_server._validate_safe_nc_path("\\\\.\\pipe\\test", must_exist=False)
    with pytest.raises(ValueError):
        nc_server._validate_safe_nc_path("C:\\tmp\\CON.nc", must_exist=False)


def test_temporal_field_centered_trend_cache_and_async_job(server_ctx):
    # Create 8 monthly single-step files (2020-01 .. 2020-08) with exact linear warming +0.5/yr (+5.0/decade)
    paths = []
    for m in range(1, 9):
        p = server_ctx["tmp"] / f"trend_2020{m:02d}.nc"
        ds = nc.Dataset(str(p), "w")
        ds.createDimension("time", 1)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 3)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = f"months since 2020-{m:02d}-01"
        t[:] = [0.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        la[:] = [-10.0, 10.0]
        lo = ds.createVariable("lon", "f4", ("lon",))
        lo[:] = [100.0, 120.0, 140.0]
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        frac_yr = (m - 1) / 12.0
        v[:] = np.full((1, 2, 3), 20.0 + 0.5 * frac_yr, dtype=np.float32)
        ds.close()
        paths.append(str(p))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # Async job start -> poll -> result
    st, _, raw = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field_start",
        {"sessionId": sid, "variable": "sst", "mode": "trend"},
    )
    assert st == 200
    job_id = json.loads(raw)["jobId"]

    final_status = None
    for _ in range(50):
        st_p, _, raw_p = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/temporal_field_status",
            {"jobId": job_id},
        )
        assert st_p == 200
        info = json.loads(raw_p)
        if info["status"] == "done":
            final_status = info
            break
    assert final_status is not None
    assert final_status["pct"] == 100

    st_r, hdrs, raw_r = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field_result",
        {"jobId": job_id},
    )
    assert st_r == 200
    meta = json.loads(hdrs["X-Meta"])
    assert meta["cached"] is False
    # Exact +0.5/yr -> +5.0/decade
    assert meta["minVal"] == pytest.approx(5.0, abs=0.05)

    # Repeat query should hit per-session LRU result cache instantaneously
    st_2, hdrs_2, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "trend"},
    )
    assert st_2 == 200
    meta_2 = json.loads(hdrs_2["X-Meta"])
    assert meta_2["cached"] is True

    # Anomaly reuses climatology cache on repeat target month
    st_a1, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "anomaly", "targetTimeIdx": 0},
    )
    assert st_a1 == 200
    st_a2, hdrs_a2, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "anomaly", "targetTimeIdx": 0},
    )
    assert st_a2 == 200
    assert json.loads(hdrs_a2["X-Meta"])["cached"] is True


def test_curvilinear_pop2_regrid_and_zt_depth(server_ctx):
    """Simulate a CESM1.2 POP2 curvilinear dataset with 2D TLONG/TLAT + ULONG/ULAT + z_t(cm) + noleap time."""
    p = server_ctx["tmp"] / "pop2_synthetic.nc"
    ny, nx, nz = 90, 120, 4
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 1)
        ds.createDimension("z_t", nz)
        ds.createDimension("nlat", ny)
        ds.createDimension("nlon", nx)

        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 0000-01-01 00:00:00"
        t.calendar = "noleap"
        t[:] = [839696.9166666666]  # 2300-07-16 in noleap

        zt = ds.createVariable("z_t", "f4", ("z_t",))
        zt.units = "centimeters"
        zt.positive = "down"
        zt[:] = [500.0, 1500.0, 5000.0, 20000.0]

        lat1 = np.linspace(-78.0, 88.0, ny)
        lon1 = np.linspace(0.5, 359.5, nx)
        lon2d, lat2d = np.meshgrid(lon1, lat1)
        # Apply gentle pole displacement warp in northern hemisphere like POP2
        warp = np.clip((lat2d - 40.0) / 50.0, 0.0, 1.0)
        lon2d = (lon2d + warp * 12.0 * np.sin(np.deg2rad(lon2d))) % 360.0

        tlong = ds.createVariable("TLONG", "f8", ("nlat", "nlon"))
        tlong.units = "degrees_east"
        tlong[:] = lon2d
        tlat = ds.createVariable("TLAT", "f8", ("nlat", "nlon"))
        tlat.units = "degrees_north"
        tlat[:] = lat2d

        ulong = ds.createVariable("ULONG", "f8", ("nlat", "nlon"))
        ulong.units = "degrees_east"
        ulong[:] = (lon2d + 0.5) % 360.0
        ulat = ds.createVariable("ULAT", "f8", ("nlat", "nlon"))
        ulat.units = "degrees_north"
        ulat[:] = np.clip(lat2d + 0.3, -89.5, 89.5)

        temp = ds.createVariable("TEMP", "f4", ("time", "z_t", "nlat", "nlon"), fill_value=np.float32(9.96921e36))
        temp.units = "degC"
        temp.coordinates = "TLONG TLAT z_t time"
        # Known spatial-depth function: T = 30 - 0.3*|lat| - 2*k
        field = np.empty((1, nz, ny, nx), dtype=np.float32)
        for k in range(nz):
            field[0, k] = (30.0 - 0.3 * np.abs(lat2d) - 2.0 * k).astype(np.float32)
        # Mask out fake continent box (lat 10..30, lon 80..110)
        land = (lat2d >= 10) & (lat2d <= 30) & (lon2d >= 80) & (lon2d <= 110)
        field[:, :, land] = np.float32(9.96921e36)
        temp[:] = field

        uvel = ds.createVariable("UVEL", "f4", ("time", "z_t", "nlat", "nlon"), fill_value=np.float32(9.96921e36))
        uvel.units = "centimeter/s"
        uvel.coordinates = "ULONG ULAT z_t time"
        uvel[:] = np.ones((1, nz, ny, nx), dtype=np.float32) * 5.0

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    opened = json.loads(raw)
    sid = opened["sessionId"]
    meta_map = {m["name"]: m for m in opened["fullMetadata"]}
    assert "TEMP" in meta_map
    assert meta_map["TEMP"]["gridType"] == "curvilinear_regridded"
    assert meta_map["TEMP"]["dimensions"] == ["time", "z_t", "lat", "lon"]
    assert meta_map["TEMP"]["shape"] == [1, nz, 180, 360]
    assert meta_map["UVEL"]["dimensions"] == ["time", "z_t", "lat", "lon"]
    assert meta_map["lat"]["shape"] == [180]
    assert meta_map["lon"]["shape"] == [360]
    # POP2 noleap time year 2300 decoded accurately
    assert opened["detectedTime"]["year"] == 2300

    # Full slice regrid check
    st, hdrs, buf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "TEMP"})
    assert st == 200
    assert json.loads(hdrs["X-Shape"]) == [1, nz, 180, 360]
    arr = np.frombuffer(buf, dtype=np.float32).reshape(1, nz, 180, 360)
    # Equator ocean (lat=0.5 -> j=90, lon=-159.5 -> i=20) should be ~30 - 0.15 = 29.85 degC
    assert arr[0, 0, 90, 20] == pytest.approx(29.85, abs=0.6)
    # Deep level k=3 should be ~6 degC colder than surface
    assert arr[0, 3, 90, 20] == pytest.approx(arr[0, 0, 90, 20] - 6.0, abs=0.1)
    # Antarctica south of -81 should be cleanly NaN
    assert np.all(np.isnan(arr[0, 0, :5, :]))
    # Masked continent interior (lat=20 -> j=110, lon=95 -> i=275) should be NaN
    assert np.isnan(arr[0, 0, 110, 275])

    # Point depth profile on z_t (centimeters) normalizes to ascending positive-down meters while keeping raw_depths!
    st_p, _, raw_p = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_profile",
        {"sessionId": sid, "variable": "TEMP", "latIdx": 90, "lonIdx": 20, "timeIdx": 0},
    )
    assert st_p == 200
    prof = json.loads(raw_p)
    assert prof["depths"] == [5.0, 15.0, 50.0, 200.0]
    assert prof["depthUnit"] == "m"
    assert prof["depth_unit"] == "m"
    assert prof["raw_depths"] == [500.0, 1500.0, 5000.0, 20000.0]
    assert prof["raw_depth_unit"] == "centimeters"
    assert prof["validCount"] == nz

    # Region stats works natively on regridded curvilinear field!
    st_r, _, raw_r = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_stats",
        {"sessionId": sid, "variable": "TEMP", "latMin": -10, "latMax": 10, "lonMin": -170, "lonMax": -120},
    )
    assert st_r == 200
    rs = json.loads(raw_r)
    assert rs["validCount"] > 100
    assert 26.0 < rs["mean"] < 30.5


def test_cli_token_env_var_fallback(monkeypatch):
    monkeypatch.setenv("PELAGIC_API_TOKEN", "env-secret-token-xyz")
    parser = nc_server._build_arg_parser()
    args = parser.parse_args(["--out-dir", "."])
    assert args.token == "env-secret-token-xyz"
    # Explicit --token overrides env var
    args2 = parser.parse_args(["--out-dir", ".", "--token", "cli-override"])
    assert args2.token == "cli-override"


def test_concurrent_crop_export_and_slice_no_deadlock(server_ctx):
    """Regression for P0-11: concurrent multi-file crop_export + slice/profile/region_stats must never AB-BA deadlock."""
    tmp = server_ctx["tmp"]
    paths = []
    for m in range(1, 5):
        fp = tmp / f"conc_2022{m:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", 3)
            ds.createDimension("lat", 8)
            ds.createDimension("lon", 12)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = "days since 2022-01-01"
            t[:] = [(m - 1) * 30.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = [5.0, 50.0, 200.0]
            lat = ds.createVariable("lat", "f4", ("lat",))
            lat.units = "degrees_north"
            lat[:] = np.linspace(-35, 35, 8)
            lon = ds.createVariable("lon", "f4", ("lon",))
            lon.units = "degrees_east"
            lon[:] = np.linspace(-170, 170, 12)
            v = ds.createVariable("thetao", "f4", ("time", "depth", "lat", "lon"))
            v[:] = np.full((1, 3, 8, 12), 10.0 + m, dtype=np.float32)
        paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    errors: list[str] = []

    def worker_crop(idx: int) -> None:
        out_p = tmp / f"conc_out_{idx}.nc"
        try:
            st_c, _, raw_c = _post(
                server_ctx["port"],
                server_ctx["token"],
                "/api/nc/crop_export",
                {"sessionId": sid, "variable": "thetao", "latMin": -20, "latMax": 20, "lonMin": -100, "lonMax": 100, "outPath": str(out_p)},
            )
            if st_c != 200:
                errors.append(f"crop {idx}: status {st_c} {raw_c}")
        except Exception as exc:
            errors.append(f"crop {idx}: {exc}")

    def worker_slice(idx: int) -> None:
        try:
            for t_i in range(4):
                st_s, _, _ = _post(
                    server_ctx["port"],
                    server_ctx["token"],
                    "/api/nc/slice",
                    {"sessionId": sid, "variable": "thetao", "starts": [t_i, 0, 0, 0], "counts": [1, 3, 8, 12]},
                )
                if st_s != 200:
                    errors.append(f"slice {idx}/{t_i}: status {st_s}")
                st_p, _, _ = _post(
                    server_ctx["port"],
                    server_ctx["token"],
                    "/api/nc/point_profile",
                    {"sessionId": sid, "variable": "thetao", "latIdx": 2, "lonIdx": 3, "timeIdx": t_i},
                )
                if st_p != 200:
                    errors.append(f"profile {idx}/{t_i}: status {st_p}")
        except Exception as exc:
            errors.append(f"slice {idx}: {exc}")

    threads = [threading.Thread(target=worker_crop, args=(i,)) for i in range(3)]
    threads += [threading.Thread(target=worker_slice, args=(i,)) for i in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=15.0)
        assert not t.is_alive(), "Deadlock detected during concurrent crop_export + slice!"
    assert not errors, f"Concurrent errors: {errors}"


def test_zero_inode_cross_session_eviction_and_lazy_reopen(tmp_path, monkeypatch):
    """Regression for P0-12: st_ino==0 sessions on same st_dev must evict prior session's handle and lazily reopen."""
    fa = tmp_path / "zero_a.nc"
    fb = tmp_path / "zero_b.nc"
    for fp, fill_v in ((fa, 11.5), (fb, 22.5)):
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("lat", 3)
            ds.createDimension("lon", 3)
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = [-10, 0, 10]
            lo[:] = [0, 10, 20]
            v = ds.createVariable("sst", "f4", ("lat", "lon"))
            v[:] = np.full((3, 3), fill_v, dtype=np.float32)

    monkeypatch.setattr(nc_server, "_detect_path_inode_info", lambda _p: (True, 999999))
    store = nc_server.SessionStore()
    try:
        res_a = store.open_file(str(fa))
        entry_a = store.get(res_a["sessionId"])
        assert entry_a["zeroInode"] is True
        assert entry_a["ds"] is not None

        # Opening B on the same zero-inode st_dev MUST close A's open HDF5 handle first!
        res_b = store.open_file(str(fb))
        entry_b = store.get(res_b["sessionId"])
        assert entry_a["ds"] is None
        assert entry_b["ds"] is not None

        # Reading from A lazily reopens A, closes B, and returns A's exact data!
        arr_a, _, _ = nc_server.read_var_array_binary(entry_a, "sst", None, None)
        assert entry_a["ds"] is not None
        assert entry_b["ds"] is None
        assert float(arr_a[0, 0]) == pytest.approx(11.5)

        # Reading from B lazily reopens B, closes A, and returns B's exact data!
        arr_b, _, _ = nc_server.read_var_array_binary(entry_b, "sst", None, None)
        assert entry_b["ds"] is not None
        assert entry_a["ds"] is None
        assert float(arr_b[0, 0]) == pytest.approx(22.5)
    finally:
        store.close_all()


def test_transposed_curvilinear_grid_1x1_bbox_and_unique_inodes_false(server_ctx, monkeypatch):
    """Regression for P0-13 & P1-22: transposed 2D lat/lon coords, 1x1 single-point bbox read, and uniqueInodes=False on file 1."""
    tmp = server_ctx["tmp"]
    ny, nx = 24, 36  # Non-square so double-swap would 100% crash!
    paths = []
    lat1 = np.linspace(-60.0, 60.0, ny)
    lon1 = np.linspace(-175.0, 175.0, nx)
    lon2d, lat2d = np.meshgrid(lon1, lat1)  # shape (ny, nx)

    for m in (1, 2):
        fp = tmp / f"trans_curv_2023{m:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("y", ny)
            ds.createDimension("x", nx)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = "days since 2023-01-01"
            t[:] = [(m - 1) * 31.0]
            # Deliberately store 2D lat/lon with TRANSPOSED dims (x, y) while data var uses (time, y, x)
            tlat = ds.createVariable("TLAT", "f8", ("x", "y"))
            tlat.units = "degrees_north"
            tlat[:] = lat2d.T
            tlong = ds.createVariable("TLONG", "f8", ("x", "y"))
            tlong.units = "degrees_east"
            tlong[:] = lon2d.T
            temp = ds.createVariable("TEMP", "f4", ("time", "y", "x"))
            temp.coordinates = "TLONG TLAT time"
            # Spatial signature: 20 + 0.1*lat + 0.01*lon + m
            temp[0, :, :] = (20.0 + 0.1 * lat2d + 0.01 * lon2d + m).astype(np.float32)
        paths.append(str(fp))

    # Open single transposed file first and verify accuracy + 1x1 single-point source bbox
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": paths[0]})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    st_s, hdr_s, buf_s = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "TEMP"})
    assert st_s == 200
    shp = json.loads(hdr_s["X-Shape"])
    arr = np.frombuffer(buf_s, dtype=np.float32).reshape(shp)
    # Check equator, lon ~0 (t_lat[90]=0.5, t_lon[180]=0.5 -> expected ~21.05)
    assert arr[0, 90, 180] == pytest.approx(21.05, abs=0.6)

    # Spy on _read_single_ds_var to verify single-point curvilinear slice reads a 1x1 raw bbox!
    recorded_counts = []
    orig_read = nc_server._read_single_ds_var

    def spy_read(ds, var_path, starts, counts, is_coord_full, sentinel_set=None):
        if var_path == "TEMP" and counts is not None:
            recorded_counts.append(list(counts))
        return orig_read(ds, var_path, starts, counts, is_coord_full, sentinel_set=sentinel_set)

    monkeypatch.setattr(nc_server, "_read_single_ds_var", spy_read)
    st_1, _, buf_1 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "TEMP", "starts": [0, 90, 180], "counts": [1, 1, 1]},
    )
    assert st_1 == 200
    assert recorded_counts == [[1, 1, 1]], f"Expected 1x1 bbox read, got {recorded_counts}"
    assert np.frombuffer(buf_1, dtype=np.float32)[0] == pytest.approx(arr[0, 90, 180], abs=1e-5)

    # Multi-file transposed curvilinear with uniqueInodes=False reading file_idx=1 FIRST must not crash!
    monkeypatch.setattr(nc_server, "_read_single_ds_var", orig_read)
    monkeypatch.setattr(nc_server, "_detect_unique_inodes", lambda _ps: False)
    st_m, _, raw_m = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st_m == 200
    sid_m = json.loads(raw_m)["sessionId"]
    st_f1, _, buf_f1 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid_m, "variable": "TEMP", "starts": [1, 90, 180], "counts": [1, 1, 1]},
    )
    assert st_f1 == 200
    # Month 2 is +1.0 warmer than month 1
    assert np.frombuffer(buf_f1, dtype=np.float32)[0] == pytest.approx(arr[0, 90, 180] + 1.0, abs=1e-4)


def test_lon_wrap_all_five_paths_including_pos180(server_ctx):
    """Regression for P1-18: lonWrap must apply consistently across coords, partial slices, temporal_field, point_ts, point_profile, region_stats & crop_export."""
    tmp = server_ctx["tmp"]
    # 24 lons with exact +180.0: [0, 15, ..., 165, 180, -165, ..., -15]
    raw_lons = np.concatenate([np.arange(0.0, 181.0, 15.0), np.arange(-165.0, 0.0, 15.0)]).astype(np.float64)
    lats_v = np.array([-20.0, 0.0, 20.0], dtype=np.float64)
    paths = []
    for m in range(1, 5):
        fp = tmp / f"lw_multi_2021{m:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", 2)
            ds.createDimension("lat", 3)
            ds.createDimension("lon", 24)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = "days since 2021-01-01"
            t[:] = [(m - 1) * 30.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = [5.0, 100.0]
            la = ds.createVariable("lat", "f8", ("lat",))
            la.units = "degrees_north"
            la[:] = lats_v
            lo = ds.createVariable("lon", "f8", ("lon",))
            lo.units = "degrees_east"
            lo[:] = raw_lons
            # Encode exact wrapped longitude into data value: val = wrapped_lon + 1000*k + 10*m
            wrapped_vals = np.where(raw_lons == 180.0, -180.0, raw_lons)
            v = ds.createVariable("sst", "f4", ("time", "depth", "lat", "lon"))
            for k in range(2):
                for j in range(3):
                    v[0, k, j, :] = (wrapped_vals + 1000.0 * k + 10.0 * m).astype(np.float32)
        paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Path 1: _get_cached_coord_1d is strictly monotonic starting at -180.0
    c_lon = nc_server._get_cached_coord_1d(entry, "lon", 24)
    assert c_lon[0] == pytest.approx(-180.0)
    assert c_lon[12] == pytest.approx(0.0)
    assert np.all(np.diff(c_lon) > 0)

    # Path 2: partial lon slice crossing wrapped seam (exposed indices 10..14 -> lons [-30, -15, 0, 15, 30])
    st_p, _, buf_p = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "sst", "starts": [0, 0, 1, 10], "counts": [1, 1, 1, 5]},
    )
    assert st_p == 200
    part = np.frombuffer(buf_p, dtype=np.float32)
    assert np.allclose(part, [-30 + 10, -15 + 10, 0 + 10, 15 + 10, 30 + 10], atol=1e-3)

    # Path 3: compute_temporal_field (annual mean of m=1..4 -> +25.0 offset)
    st_tf, _, buf_tf = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "annual", "depthIdx": 0},
    )
    assert st_tf == 200
    tf = np.frombuffer(buf_tf, dtype=np.float32).reshape(3, 24)
    assert tf[1, 0] == pytest.approx(-180.0 + 25.0, abs=1e-2)
    assert tf[1, 12] == pytest.approx(0.0 + 25.0, abs=1e-2)

    # Path 4: compute_point_timeseries at exposed lonIdx=0 (-180.0) and lonIdx=13 (+15.0)
    st_ts, _, raw_ts = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_timeseries",
        {"sessionId": sid, "variable": "sst", "latIdx": 1, "lonIdx": 0, "depthIdx": 0},
    )
    assert st_ts == 200
    ts = json.loads(raw_ts)
    assert ts["lon"] == pytest.approx(-180.0)
    assert ts["values"][0] == pytest.approx(-180.0 + 10.0, abs=1e-2)

    # Path 5: compute_point_profile at exposed lonIdx=13 (+15.0)
    st_pr, _, raw_pr = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_profile",
        {"sessionId": sid, "variable": "sst", "latIdx": 1, "lonIdx": 13, "timeIdx": 0},
    )
    assert st_pr == 200
    pr = json.loads(raw_pr)
    assert pr["lon"] == pytest.approx(15.0)
    assert pr["values"] == pytest.approx([15.0 + 10.0, 15.0 + 1010.0], abs=1e-2)

    # Region stats on [-30, 30] (lons [-30,-15,0,15,30], mean lon = 0 -> mean value at t=0 is 10.0)
    st_rs, _, raw_rs = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_stats",
        {"sessionId": sid, "variable": "sst", "latMin": -5, "latMax": 5, "lonMin": -30, "lonMax": 30, "depthIdx": 0, "timeIdx": 0},
    )
    assert st_rs == 200
    assert json.loads(raw_rs)["mean"] == pytest.approx(10.0, abs=1e-2)


def test_single_file_yearly_and_daily_region_trend_and_cf_calendars(server_ctx):
    """Regression for P1-19: single-file real time records (yearly + daily), CF calendars (months/years since, 360_day & noleap year-0)."""
    # 1) Single-file yearly series (10 years, +0.5/yr -> +5.0/decade, NOT 12x inflated!)
    p_yr = server_ctx["tmp"] / "single_yearly.nc"
    with nc.Dataset(p_yr, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 10)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "years since 2000-01-01"
        t[:] = np.arange(10, dtype=np.float64)
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-5.0, 5.0]
        lo[:] = [10.0, 20.0]
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        for k in range(10):
            v[k, :, :] = 15.0 + 0.5 * k
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_yr)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    st_r, _, raw_r = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_stats",
        {"sessionId": sid, "variable": "sst", "latMin": -10, "latMax": 10, "lonMin": 0, "lonMax": 30},
    )
    assert st_r == 200
    rs = json.loads(raw_r)
    assert rs["trendPerDecade"] == pytest.approx(5.0, abs=0.05)
    assert rs["pValue"] < 1e-3
    assert rs["seriesLabels"][0].startswith("2000-01")

    # 2) Single-file daily series within a single month (20 days in Jan 2020, +1.0/yr -> +10.0/decade!)
    p_dy = server_ctx["tmp"] / "single_daily.nc"
    with nc.Dataset(p_dy, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 20)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 2020-01-01"
        t[:] = np.arange(20, dtype=np.float64)
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-5.0, 5.0]
        lo[:] = [10.0, 20.0]
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        for k in range(20):
            v[k, :, :] = 20.0 + 1.0 * (k / 366.0)
    st2, _, raw2 = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_dy)})
    sid2 = json.loads(raw2)["sessionId"]
    st_r2, _, raw_r2 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_stats",
        {"sessionId": sid2, "variable": "sst", "latMin": -10, "latMax": 10, "lonMin": 0, "lonMax": 30},
    )
    assert st_r2 == 200
    rs2 = json.loads(raw_r2)
    assert rs2["trendPerDecade"] == pytest.approx(10.0, abs=0.05)

    # 3) CF calendars: 360_day year-0 has exact 360-day years (zero 5.24-day/yr drift!)
    dec_360 = nc_server._decode_time_values([360.0 * 2000 + 30.0 * 5 + 14.0], "days since 0000-01-01", "360_day")
    assert dec_360 == ["2000-06-15"]
    # Round-trip _dates_to_cf_nums for months since, years since, noleap year-0, 360_day year-0
    nums_m = nc_server._dates_to_cf_nums([(2020, 1, 1), (2021, 1, 1)], "months since 2020-01-01", "standard")
    assert nums_m == pytest.approx([0.0, 12.0], abs=1e-6)
    nums_nl = nc_server._dates_to_cf_nums([(2000, 1, 1), (2001, 1, 1)], "days since 0000-01-01", "noleap")
    assert nums_nl == pytest.approx([2000 * 365.0, 2001 * 365.0], abs=1e-6)
    assert nc_server._decode_single_year_month(12.0, "months since 2020-01-01", "standard") == (2021, 1, 1)


def test_multi_file_valid_time_time_counter_and_variable_t_per_file(server_ctx):
    """Regression for P1-19: ERA5 valid_time, NEMO time_counter, variable t_per_file (e.g. 2 vs 3 vs 1 steps), and >120 files."""
    tmp = server_ctx["tmp"]
    # ERA5 valid_time with variable t_per_file: file0=2 steps, file1=3 steps, file2=1 step (total=6)
    paths_vt = []
    step_counts = [2, 3, 1]
    day_offset = 0
    for idx, n_t in enumerate(step_counts):
        fp = tmp / f"era5_2020{idx + 1:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("valid_time", n_t)
            ds.createDimension("depth", 2)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            vt = ds.createVariable("valid_time", "i8", ("valid_time",))
            vt.units = "seconds since 1970-01-01"
            base_epoch = 1577836800  # 2020-01-01T00:00:00Z
            vt[:] = [base_epoch + (day_offset + k) * 86400 for k in range(n_t)]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = [10.0, 50.0]
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = [-10.0, 10.0]
            lo[:] = [0.0, 10.0]
            v = ds.createVariable("t2m", "f4", ("valid_time", "depth", "lat", "lon"))
            for k in range(n_t):
                v[k, :, :, :] = float(day_offset + k)
        day_offset += n_t
        paths_vt.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths_vt})
    assert st == 200
    opened = json.loads(raw)
    assert opened["timeDim"] == "valid_time"
    sid = opened["sessionId"]
    meta_t2m = {m["name"]: m for m in opened["fullMetadata"]}["t2m"]
    assert meta_t2m["shape"] == [6, 2, 2, 2]

    # Slice across variable-length file boundaries (steps 1..4 spans file0[1], file1[0..2])
    st_s, _, buf_s = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "t2m", "starts": [1, 0, 0, 0], "counts": [4, 1, 1, 1]},
    )
    assert st_s == 200
    assert np.allclose(np.frombuffer(buf_s, dtype=np.float32), [1.0, 2.0, 3.0, 4.0])

    # point_profile on valid_time at timeIdx=5 (file2[0]) works!
    st_p, _, raw_p = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_profile",
        {"sessionId": sid, "variable": "t2m", "latIdx": 0, "lonIdx": 0, "timeIdx": 5},
    )
    assert st_p == 200
    assert json.loads(raw_p)["values"] == [5.0, 5.0]

    # Test total_files > 120 with t_per_file = 12 advances months cleanly instead of duplicating YYYY-01
    fake_entry = {
        "lock": threading.RLock(),
        "closed": False,
        "paths": [f"f_{1900 + i}.nc" for i in range(125)],
        "multi": {
            "timeDim": "time",
            "tPerFile": 12,
            "fileLengths": [12] * 125,
            "offsets": [i * 12 for i in range(126)],
            "totalTime": 125 * 12,
            "fileDates": [(1900 + i, 1, 15) for i in range(125)],
            "timeUnits": "days since 1900-01-01",
            "timeCalendar": "standard",
        },
        "metaByName": {},
    }
    recs = nc_server._get_session_time_records(fake_entry)
    assert len(recs) == 125 * 12
    assert [recs[k]["label"] for k in range(12)] == [f"1900-{m:02d}" for m in range(1, 13)]
    assert recs[12]["label"] == "1901-01"
    assert all(recs[k + 1]["fracYear"] > recs[k]["fracYear"] for k in range(24))


def test_coord_float64_precision_unpacked_valid_range_and_small_slice_sentinels(server_ctx):
    """Regression for P1-20: int32 YYYYMMDD & int64 POSIX coords stay float64, float valid_range unpacked, <16 sentinels."""
    p = server_ctx["tmp"] / "precision_pack.nc"
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 3)
        ds.createDimension("depth", 2)
        ds.createDimension("lat", 4)
        ds.createDimension("lon", 5)

        t_ymd = ds.createVariable("time", "i4", ("time",))
        t_ymd[:] = np.array([20240115, 20240215, 20240315], dtype=np.int32)

        t_posix = ds.createVariable("valid_time", "i8", ("time",))
        t_posix.units = "seconds since 1970-01-01"
        t_posix[:] = np.array([1705276800, 1707955200, 1710460800], dtype=np.int64)

        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep[:] = [5.0, 50.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-15, -5, 5, 15]
        lo[:] = [0, 10, 20, 30, 40]

        # Packed int16 SST with float32 valid_range in UNPACKED physical space [-1.8, 40.5] + out-of-range missing_value=-99999
        sst = ds.createVariable("sst_packed", "i2", ("lat", "lon"), fill_value=np.int16(-32767))
        sst.scale_factor = np.float32(0.01)
        sst.add_offset = np.float32(0.0)
        sst.setncattr("valid_range", np.array([-1.8, 40.5], dtype=np.float32))
        sst.setncattr("missing_value", np.float32(-99999.0))  # out of int16 bounds: must not wrap or crash!
        sst.set_auto_maskandscale(False)
        raw_grid = np.full((4, 5), 2500, dtype=np.int16)  # unpacked = 25.00 degC
        raw_grid[0, 0] = -32767  # fill
        raw_grid[0, 1] = 5000  # unpacked = 50.00 degC > valid_range max 40.5 -> NaN!
        sst[:] = raw_grid

        # HadISST -1000 sentinel + NC_FILL_FLOAT (9.96921e36) on 4D grid for small-slice test
        had = ds.createVariable("sst", "f4", ("time", "depth", "lat", "lon"))
        had.units = "degC"
        arr_h = np.full((3, 2, 4, 5), 22.0, dtype=np.float32)
        arr_h[:, 0, 0, 0] = -1000.0
        arr_h[:, 1, 0, 0] = np.float32(9.96921e36)
        had[:] = arr_h

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) int32 YYYYMMDD preserves exact 20240115 in float64 (NOT rounded to 20240116!)
    st_t, hdr_t, buf_t = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "time"})
    assert st_t == 200
    assert hdr_t["X-Dtype"] == "float64"
    assert np.frombuffer(buf_t, dtype=np.float64).tolist() == [20240115.0, 20240215.0, 20240315.0]

    # 2) int64 POSIX timestamp preserves exact seconds in float64
    st_p, hdr_p, buf_p = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "valid_time"})
    assert st_p == 200
    assert hdr_p["X-Dtype"] == "float64"
    assert np.frombuffer(buf_p, dtype=np.float64).tolist() == [1705276800.0, 1707955200.0, 1710460800.0]

    # 3) Packed int16 with float valid_range keeps 25.00 degC intact and masks fill + >40.0
    st_s, _, buf_s = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "sst_packed"})
    assert st_s == 200
    sp = np.frombuffer(buf_s, dtype=np.float32).reshape(4, 5)
    assert np.isnan(sp[0, 0]) and np.isnan(sp[0, 1])
    assert sp[2, 2] == pytest.approx(25.0, abs=1e-3)

    # 4) 1-element slice unconditionally masks 9.96921e36 even BEFORE any large slice!
    st_nc, _, buf_nc = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "sst", "starts": [0, 1, 0, 0], "counts": [1, 1, 1, 1]},
    )
    assert st_nc == 200
    assert np.isnan(np.frombuffer(buf_nc, dtype=np.float32)[0])

    # 5) After viewing a 2D slice (>=16 elems) of HadISST sst, shallow 2-level point_profile caches & masks -1000.0!
    st_2d, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "sst", "starts": [0, 0, 0, 0], "counts": [1, 1, 4, 5]},
    )
    assert st_2d == 200
    st_pr, _, raw_pr = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_profile",
        {"sessionId": sid, "variable": "sst", "latIdx": 0, "lonIdx": 0, "timeIdx": 0},
    )
    assert st_pr == 200
    assert json.loads(raw_pr)["values"] == [None, None]


def test_antimeridian_narrow_mask_neg180_crop_and_unicode_export(server_ctx):
    """Regression for P1-21: narrow [179.8, -179.8] mask, [-180, 180] antimeridian monotonic crop, and Unicode output path."""
    # 1) Narrow antimeridian band [179.8, -179.8] must NOT expand to full globe!
    test_lons = np.linspace(-179.9, 179.9, 3599)
    mask = nc_server._normalize_lon_mask(test_lons, 179.8, -179.8)
    assert 0 < int(mask.sum()) < 10, f"Narrow antimeridian band expanded to {int(mask.sum())} points!"

    # 2) [-180, 180] grid antimeridian crop + non-ASCII output path
    p = server_ctx["tmp"] / "global_neg180.nc"
    lons = np.linspace(-175.0, 175.0, 36)  # step 10 deg
    lats = np.linspace(-25.0, 25.0, 6)
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 2)
        ds.createDimension("lat", 6)
        ds.createDimension("lon", 36)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 2023-01-01"
        t[:] = [0.0, 31.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = lats
        lo[:] = lons
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        # Store wrapped-positive longitude as value so we can verify east-to-west spatial order!
        for ti in range(2):
            for j in range(6):
                v[ti, j, :] = (lons % 360.0).astype(np.float32) + ti

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    sid = json.loads(raw)["sessionId"]
    out_nc = server_ctx["tmp"] / "裁剪导出_跨日界线.nc"
    st_c, _, raw_c = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/crop_export",
        {"sessionId": sid, "variable": "sst", "latMin": -15, "latMax": 15, "lonMin": 160, "lonMax": -150, "outPath": str(out_nc)},
    )
    assert st_c == 200
    assert out_nc.exists()
    # Read back through _open_nc_unicode_safe (netCDF-C on Windows fails direct ANSI open on Chinese paths!)
    handle = nc_server._open_nc_unicode_safe(str(out_nc))
    try:
        dst = handle[0]
        out_lon = np.asarray(dst.variables["lon"][:], dtype=np.float64)
        # Expected: [165, 175, 185, 195, 205] — strictly monotonic CF-compliant!
        assert np.all(np.diff(out_lon) > 0), f"Exported antimeridian lon not monotonic: {out_lon}"
        assert out_lon.tolist() == pytest.approx([165.0, 175.0, 185.0, 195.0, 205.0], abs=1e-4)
        vals0 = np.asarray(dst.variables["sst"][0, 0, :], dtype=np.float32)
        assert vals0.tolist() == pytest.approx([165.0, 175.0, 185.0, 195.0, 205.0], abs=1e-3)
    finally:
        nc_server._close_cached_handle(handle)


def test_curvilinear_regional_180_boundary_not_folded(server_ctx):
    """Regression for P1-21: regional curvilinear grid ending at +180.0 must not fold eastern edge to -180.0."""
    p = server_ctx["tmp"] / "reg_180.nc"
    ny, nx = 20, 24
    lat1 = np.linspace(10.0, 30.0, ny)
    lon1 = np.linspace(140.0, 180.0, nx)
    lon2d, lat2d = np.meshgrid(lon1, lat1)
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("y", ny)
        ds.createDimension("x", nx)
        la = ds.createVariable("lat_rho", "f8", ("y", "x"))
        lo = ds.createVariable("lon_rho", "f8", ("y", "x"))
        la.units = "degrees_north"
        lo.units = "degrees_east"
        la[:] = lat2d
        lo[:] = lon2d
        v = ds.createVariable("salt", "f4", ("y", "x"))
        v.coordinates = "lon_rho lat_rho"
        v[:] = lon2d.astype(np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    st_l, _, buf_l = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "lon"})
    assert st_l == 200
    t_lon = np.frombuffer(buf_l, dtype=np.float64)
    assert t_lon[0] == pytest.approx(140.0, abs=0.5)
    assert t_lon[-1] == pytest.approx(180.0, abs=0.5)


def test_leading_slash_var_path_unknown_reject_and_prune_fix(server_ctx):
    """Regression for P1-22: leading-slash normalization, unknown var rejection, session close cache clear, and prune skip running."""
    p = _make_2d_nc(server_ctx["tmp"] / "slash.nc")
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    sid = json.loads(raw)["sessionId"]

    # Leading slash "/sst" normalizes cleanly AND respects bounds check!
    st_ok, _, buf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "/sst"})
    assert st_ok == 200
    assert np.frombuffer(buf, dtype=np.float32).size == 200
    st_oob, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "/sst", "starts": [0, 0], "counts": [99, 20]},
    )
    assert st_oob == 400
    # Unknown variable must return 404
    st_unk, _, _ = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "/does_not_exist"})
    assert st_unk == 404

    # Closing session clears caches & rejects subsequent access
    entry = server_ctx["store"].get(sid)
    st_cl, _, _ = _post(server_ctx["port"], server_ctx["token"], "/api/nc/close", {"sessionId": sid})
    assert st_cl == 200
    assert entry.get("closed") is True
    st_after, _, _ = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "sst"})
    assert st_after == 404

    # _prune_temporal_jobs_locked must skip a leading running job and prune finished jobs beyond _TEMPORAL_JOB_MAX!
    with nc_server._TEMPORAL_JOBS_LOCK:
        nc_server._TEMPORAL_JOBS.clear()
        now = nc_server._time.perf_counter()
        nc_server._TEMPORAL_JOBS["run_0"] = {"status": "running", "updatedAt": now}
        for i in range(25):
            nc_server._TEMPORAL_JOBS[f"done_{i}"] = {"status": "done", "updatedAt": now}
        nc_server._prune_temporal_jobs_locked()
        assert "run_0" in nc_server._TEMPORAL_JOBS
        assert len(nc_server._TEMPORAL_JOBS) == nc_server._TEMPORAL_JOB_MAX
        nc_server._TEMPORAL_JOBS.clear()


def test_temporal_field_yt_ocean_perfect_trend_ohc_centering_and_smooth_p(server_ctx):
    """Regression for P2-08: yt_ocean/xt_ocean axes, zero-noise perfect trend sig=1, high-mean OHC centering, smooth df=30 p-value."""
    # Smooth _approx_two_tailed_p at df=30 (true Student-t two-tailed p for t=2.0, df=30 is ~0.0546, NOT 0.0455!)
    p30 = nc_server._approx_two_tailed_p(2.0, 30)
    assert 0.052 < p30 < 0.058, f"Discontinuous p-value at df=30: {p30}"
    assert nc_server._approx_two_tailed_p(float("inf"), 10) == 0.0

    # MOM5-style yt_ocean / xt_ocean with high-mean OHC (~2.5e22 + exact +1e18/yr linear trend!)
    paths = []
    for yr in range(2010, 2018):
        fp = server_ctx["tmp"] / f"ohc_mom_{yr}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("yt_ocean", 2)
            ds.createDimension("xt_ocean", 3)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = "days since 2000-01-01"
            t[:] = [(yr - 2000) * 365.25]
            yt = ds.createVariable("yt_ocean", "f8", ("yt_ocean",))
            xt = ds.createVariable("xt_ocean", "f8", ("xt_ocean",))
            yt.units = "degrees_north"
            xt.units = "degrees_east"
            yt[:] = [-10.0, 10.0]
            xt[:] = [120.0, 140.0, 160.0]
            v = ds.createVariable("ohc", "f8", ("time", "yt_ocean", "xt_ocean"))
            # Use f8 data: centered y accumulator avoids catastrophic cancellation on 2.5e22!
            v[:] = np.full((1, 2, 3), 2.5e22 + 1.0e18 * (yr - 2010), dtype=np.float64)
        paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    st_tf, hdr_tf, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "ohc", "mode": "trend"},
    )
    assert st_tf == 200
    meta = json.loads(hdr_tf["X-Meta"])
    assert meta["shape"] == [2, 3]
    assert meta["sigPct"] == pytest.approx(100.0, abs=1e-3)


def test_profile_table_1d_depth_qc_shallowest_surface_and_subgroups(server_ctx):
    """Regression for P2-09: 1D depth section, QC filtering, ascending Argo shallowest surface, and NetCDF4 subgroup coords."""
    # 1) Profile table with 1D depth, ascending depths, TEMP_QC, and POSITION_QC
    p_prof = server_ctx["tmp"] / "argo_prof.nc"
    with nc.Dataset(p_prof, "w", format="NETCDF4") as ds:
        ds.createDimension("N_PROF", 4)
        ds.createDimension("N_LEVELS", 4)
        lon = ds.createVariable("LONGITUDE", "f8", ("N_PROF",))
        lat = ds.createVariable("LATITUDE", "f8", ("N_PROF",))
        lon[:] = [120.0, 130.0, 140.0, 150.0]
        lat[:] = [10.0, 15.0, 20.0, 25.0]
        pos_qc = ds.createVariable("POSITION_QC", "S1", ("N_PROF",))
        pos_qc[:] = np.array([b"1", b"1", b"4", b"1"], dtype="S1")  # station 2 has bad position!
        # 1D standard depth levels stored DEEP -> SHALLOW (ascending float order!)
        dep = ds.createVariable("DEPTH", "f4", ("N_LEVELS",))
        dep.units = "m"
        dep[:] = [3000.0, 1000.0, 100.0, 5.0]
        temp = ds.createVariable("TEMP", "f4", ("N_PROF", "N_LEVELS"))
        temp.units = "degC"
        # Deep=2C, 1000m=5C, 100m=18C, surface(5m)=28C; mark station 0 surface as bad QC='4' -> shallowest valid is 18C!
        temp[:] = np.array([
            [2.0, 5.0, 18.0, 99.0],
            [2.0, 5.0, 18.0, 28.0],
            [2.0, 5.0, 18.0, 27.0],
            [2.0, 5.0, 18.0, 26.0],
        ], dtype=np.float32)
        tqc = ds.createVariable("TEMP_QC", "S1", ("N_PROF", "N_LEVELS"))
        tqc[:] = np.array([
            [b"1", b"1", b"1", b"4"],
            [b"1", b"1", b"1", b"1"],
            [b"1", b"1", b"1", b"1"],
            [b"1", b"1", b"1", b"1"],
        ], dtype="S1")

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_prof)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # Summary with default filterQc=True: excludes station 2 (bad POSITION_QC), excludes 99.0 (bad TEMP_QC), picks shallowest depth!
    st_sum, _, raw_sum = _post(server_ctx["port"], server_ctx["token"], "/api/nc/profile_table", {"sessionId": sid, "action": "summary", "variable": "TEMP"})
    assert st_sum == 200
    res_sum = json.loads(raw_sum)
    st_by_idx = {s["idx"]: s for s in res_sum["stations"]}
    assert 2 not in st_by_idx  # filtered by POSITION_QC='4'
    assert st_by_idx[0]["val"] == pytest.approx(18.0, abs=1e-3)  # 99.0 filtered by TEMP_QC='4'; next shallowest is 100m -> 18.0
    assert st_by_idx[1]["val"] == pytest.approx(28.0, abs=1e-3)  # shallowest 5m -> 28.0 (NOT index 0 deep 2.0!)

    # Summary with filterQc=False keeps all 4 stations and raw 99.0 at 5m
    st_nof, _, raw_nof = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/profile_table",
        {"sessionId": sid, "action": "summary", "variable": "TEMP", "filterQc": False},
    )
    assert st_nof == 200
    st_nof_map = {s["idx"]: s for s in json.loads(raw_nof)["stations"]}
    assert 2 in st_nof_map
    assert st_nof_map[0]["val"] == pytest.approx(99.0, abs=1e-3)

    # Section with 1D DEPTH uses actual [5.0 .. 3000.0] m range, NOT [0 .. 3]!
    st_sec, _, raw_sec = _post(server_ctx["port"], server_ctx["token"], "/api/nc/profile_table", {"sessionId": sid, "action": "section", "variable": "TEMP"})
    assert st_sec == 200
    sec = json.loads(raw_sec)
    assert sec["zGrid"][0] == pytest.approx(5.0, abs=1e-2)
    assert sec["zGrid"][-1] == pytest.approx(3000.0, abs=1e-2)

    # 2) NetCDF4 subgroup coordinates resolved via dim["id"] + resolve_group_and_var
    p_grp = server_ctx["tmp"] / "subgroup.nc"
    with nc.Dataset(p_grp, "w", format="NETCDF4") as ds:
        g = ds.createGroup("ocean")
        g.createDimension("lat", 4)
        g.createDimension("lon", 4)
        la = g.createVariable("lat", "f4", ("lat",))
        lo = g.createVariable("lon", "f4", ("lon",))
        la.units = "degrees_north"
        lo.units = "degrees_east"
        la[:] = [10.0, 20.0, 30.0, 40.0]
        lo[:] = [110.0, 120.0, 130.0, 140.0]
        v = g.createVariable("sst", "f4", ("lat", "lon"))
        v[:] = np.full((4, 4), 24.5, dtype=np.float32)

    st_g, _, raw_g = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_grp)})
    assert st_g == 200
    sid_g = json.loads(raw_g)["sessionId"]
    st_gr, _, raw_gr = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_stats",
        {"sessionId": sid_g, "variable": "ocean/sst", "latMin": 15.0, "latMax": 35.0, "lonMin": 115.0, "lonMax": 135.0},
    )
    assert st_gr == 200
    gr = json.loads(raw_gr)
    assert gr["gridRows"] == 2 and gr["gridCols"] == 2
    assert gr["mean"] == pytest.approx(24.5, abs=1e-3)


def test_http_hardening_host_static_json_and_grid_slice(server_ctx):
    """Regression for P2-10: strict Host regex, _serve_static backslash/colon rejection, non-dict JSON 400, grid_slice cap & float64 mean."""
    port = server_ctx["port"]
    token = server_ctx["token"]

    # 1) Strict Host header check rejects "localhost:evil.com"
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.putrequest("GET", "/__health", skip_host=True)
    conn.putheader("Host", "localhost:evil.com")
    conn.endheaders()
    resp = conn.getresponse()
    resp.read()
    conn.close()
    assert resp.status == 403

    # 2) _serve_static rejects encoded backslash UNC and colon BEFORE resolve()
    for bad_url in ("/%5c%5chost%5cshare", "/foo:bar.txt"):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", bad_url)
        r = conn.getresponse()
        r.read()
        conn.close()
        assert r.status == 400, f"Expected 400 for {bad_url}, got {r.status}"

    # 3) _read_json rejects non-dict JSON bodies (list / number) with 400
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    raw_body = b"[1, 2, 3]"
    conn.request("POST", "/api/nc/open", body=raw_body, headers={"Content-Length": str(len(raw_body)), "X-Browzarr-Token": token})
    r = conn.getresponse()
    r.read()
    conn.close()
    assert r.status == 400

    # 4) /api/nc/grid_slice caps rowCount*colCount <= 25000 AND computes mean in float64 without float32 overflow
    p_big = server_ctx["tmp"] / "grid_big.nc"
    with nc.Dataset(p_big, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 200)
        ds.createDimension("lon", 200)
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = np.linspace(-90, 90, 200)
        lo[:] = np.linspace(-180, 180, 200)
        v = ds.createVariable("huge", "f4", ("lat", "lon"))
        # 40,000 * 1e36 overflows float32 sum (>3.4e38) -> float64 mean stays finite!
        v[:] = np.full((200, 200), 1e36, dtype=np.float32)

    st, _, raw = _post(port, token, "/api/nc/open", {"path": str(p_big)})
    sid = json.loads(raw)["sessionId"]
    st_cap, _, _ = _post(
        port,
        token,
        "/api/nc/grid_slice",
        {"sessionId": sid, "variable": "huge", "rowStart": 0, "colStart": 0, "rowCount": 200, "colCount": 200},
    )
    assert st_cap == 400

    st_ok, _, raw_ok = _post(
        port,
        token,
        "/api/nc/grid_slice",
        {"sessionId": sid, "variable": "huge", "rowStart": 0, "colStart": 0, "rowCount": 10, "colCount": 10},
    )
    assert st_ok == 200
    gs = json.loads(raw_ok)
    assert gs["stats"]["mean"] == pytest.approx(1e36, rel=1e-4)


def test_nemo_time_counter_and_profile_2d_depth_beyond_24_and_jfa_pole(server_ctx):
    """Extra coverage for NEMO time_counter multi-file, 2D depth scan beyond station 24, and JFA displaced-pole gap."""
    tmp = server_ctx["tmp"]

    # 1) NEMO time_counter multi-file merge
    nemo_paths = []
    for idx in range(3):
        fp = tmp / f"nemo_20220{idx + 1}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time_counter", 1)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            tc = ds.createVariable("time_counter", "f8", ("time_counter",))
            tc.units = "days since 2022-01-01"
            tc[:] = [idx * 30.0]
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = [-5.0, 5.0]
            lo[:] = [0.0, 10.0]
            v = ds.createVariable("tos", "f4", ("time_counter", "lat", "lon"))
            v[:] = np.full((1, 2, 2), 18.0 + idx, dtype=np.float32)
        nemo_paths.append(str(fp))
    st_n, _, raw_n = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": nemo_paths})
    assert st_n == 200
    opened_n = json.loads(raw_n)
    assert opened_n["timeDim"] == "time_counter"
    assert {m["name"]: m for m in opened_n["fullMetadata"]}["tos"]["shape"] == [3, 2, 2]

    # 2) Profile table with 2D PRES where station 28 (beyond first 24!) reaches 4500 dbar
    p_deep = tmp / "deep_2d_prof.nc"
    with nc.Dataset(p_deep, "w", format="NETCDF4") as ds:
        ds.createDimension("N_PROF", 30)
        ds.createDimension("N_LEVELS", 4)
        lon = ds.createVariable("LONGITUDE", "f8", ("N_PROF",))
        lat = ds.createVariable("LATITUDE", "f8", ("N_PROF",))
        lon[:] = np.linspace(120.0, 150.0, 30)
        lat[:] = np.linspace(0.0, 30.0, 30)
        pres = ds.createVariable("PRES", "f4", ("N_PROF", "N_LEVELS"))
        pres.units = "dbar"
        p_mat = np.tile(np.array([5.0, 100.0, 500.0, 1000.0], dtype=np.float32), (30, 1))
        p_mat[28, :] = [5.0, 500.0, 2000.0, 4500.0]  # deep cast at station 28!
        pres[:] = p_mat
        temp = ds.createVariable("TEMP", "f4", ("N_PROF", "N_LEVELS"))
        temp[:] = np.full((30, 4), 10.0, dtype=np.float32)

    st_d, _, raw_d = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_deep)})
    assert st_d == 200
    sid_d = json.loads(raw_d)["sessionId"]
    st_s, _, raw_s = _post(server_ctx["port"], server_ctx["token"], "/api/nc/profile_table", {"sessionId": sid_d, "action": "section", "variable": "TEMP"})
    assert st_s == 200
    sec = json.loads(raw_s)
    assert sec["zGrid"][-1] == pytest.approx(4500.0, abs=1.0)

    # 3) Curvilinear JFA fills across a 10+ pixel target gap (exceeding old 6-pass ±1 limit!)
    p_jfa = tmp / "jfa_coarse.nc"
    ny, nx = 45, 72  # ~4 deg spacing mapped onto 1 deg global grid (cells ~4-5 px apart; near pole lon stretch > 10 px!)
    lat1 = np.linspace(-82.0, 86.0, ny)
    lon1 = np.linspace(-177.5, 177.5, nx)
    lon2d, lat2d = np.meshgrid(lon1, lat1)
    with nc.Dataset(p_jfa, "w", format="NETCDF4") as ds:
        ds.createDimension("nlat", ny)
        ds.createDimension("nlon", nx)
        tlat = ds.createVariable("TLAT", "f8", ("nlat", "nlon"))
        tlon = ds.createVariable("TLONG", "f8", ("nlat", "nlon"))
        tlat.units = "degrees_north"
        tlon.units = "degrees_east"
        tlat[:] = lat2d
        tlon[:] = lon2d
        v = ds.createVariable("TEMP", "f4", ("nlat", "nlon"))
        v.coordinates = "TLONG TLAT"
        v[:] = np.full((ny, nx), 12.0, dtype=np.float32)
    st_j, _, raw_j = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_jfa)})
    assert st_j == 200
    sid_j = json.loads(raw_j)["sessionId"]
    st_js, _, buf_j = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid_j, "variable": "TEMP"})
    assert st_js == 200
    arr_j = np.frombuffer(buf_j, dtype=np.float32).reshape(180, 360)
    # Arctic band lat 80..86 (rows 170..176) must have ZERO NaN holes thanks to JFA!
    assert np.all(np.isfinite(arr_j[170:176, :]))


def test_ioapi_lcc_projected_grid_and_tflag(server_ctx):
    """IOAPI-3.1 LCC grid (GDTYP=2) auto-synthesizes lat/lon/TSTEP and regrids onto Sphere-ready regular lat/lon."""
    p = server_ctx["tmp"] / "metcro2d_lcc.nc"
    nt, nl, ny, nx = 3, 1, 16, 20
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.IOAPI_VERSION = "ioapi-3.1"
        ds.GDTYP = np.int32(2)  # Lambert Conformal Conic
        ds.P_ALP = np.float64(25.0)
        ds.P_BET = np.float64(45.0)
        ds.P_GAM = np.float64(110.0)
        ds.XCENT = np.float64(110.0)
        ds.YCENT = np.float64(35.0)
        ds.XORIG = np.float64(-360000.0)
        ds.YORIG = np.float64(-288000.0)
        ds.XCELL = np.float64(36000.0)
        ds.YCELL = np.float64(36000.0)
        ds.SDATE = np.int32(2023003)
        ds.STIME = np.int32(0)
        ds.TSTEP = np.int32(10000)
        ds.VGLVLS = np.asarray([1.0, 0.995], dtype=np.float32)

        ds.createDimension("TSTEP", nt)
        ds.createDimension("DATE-TIME", 2)
        ds.createDimension("LAY", nl)
        ds.createDimension("VAR", 1)
        ds.createDimension("ROW", ny)
        ds.createDimension("COL", nx)

        tflag = ds.createVariable("TFLAG", "i4", ("TSTEP", "VAR", "DATE-TIME"))
        for t in range(nt):
            tflag[t, 0, 0] = 2023003
            tflag[t, 0, 1] = t * 10000

        temp = ds.createVariable("TEMP2", "f4", ("TSTEP", "LAY", "ROW", "COL"))
        temp.units = "K"
        temp[:] = 285.0 + np.arange(nt, dtype=np.float32)[:, None, None, None]

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    body = json.loads(raw)
    sid = body["sessionId"]
    meta = {m["name"]: m for m in body["fullMetadata"]}
    assert "TEMP2" in meta
    assert meta["TEMP2"]["dimensions"] == ["TSTEP", "LAY", "lat", "lon"]
    t_dim_meta = meta["TEMP2"]["dims"][0]
    assert "hours since 2023-01-03" in str(t_dim_meta.get("units", ""))
    assert t_dim_meta.get("id") in meta

    st_lat, _, b_lat = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "lat"})
    st_lon, _, b_lon = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "lon"})
    assert st_lat == 200 and st_lon == 200
    lats = np.frombuffer(b_lat, dtype=np.float64)
    lons = np.frombuffer(b_lon, dtype=np.float64)
    assert 30.0 < float(lats.mean()) < 40.0
    assert 105.0 < float(lons.mean()) < 115.0

    st_s, _, b_s = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid, "variable": "TEMP2", "starts": [0, 0, 0, 0], "counts": [nt, 1, len(lats), len(lons)]},
    )
    assert st_s == 200
    arr = np.frombuffer(b_s, dtype=np.float32).reshape(nt, 1, len(lats), len(lons))
    assert np.isfinite(arr).any()
    assert abs(float(np.nanmean(arr[0])) - 285.0) < 0.2
    assert abs(float(np.nanmean(arr[2])) - 287.0) < 0.2


def test_cf_grid_mapping_polar_stereographic(server_ctx):
    """CF grid_mapping=polar_stereographic with 1D x/y meters auto-synthesizes lat/lon and regrids cleanly."""
    p = server_ctx["tmp"] / "cf_polar.nc"
    ny, nx = 16, 16
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("y", ny)
        ds.createDimension("x", nx)
        yv = ds.createVariable("y", "f8", ("y",))
        xv = ds.createVariable("x", "f8", ("x",))
        yv.units = "m"
        xv.units = "m"
        yv[:] = np.linspace(-800000.0, 800000.0, ny)
        xv[:] = np.linspace(-800000.0, 800000.0, nx)
        gm = ds.createVariable("crs", "i4")
        gm.grid_mapping_name = "polar_stereographic"
        gm.latitude_of_projection_origin = 90.0
        gm.straight_vertical_longitude_from_pole = 0.0
        gm.standard_parallel = 70.0
        sic = ds.createVariable("sic", "f4", ("y", "x"))
        sic.grid_mapping = "crs"
        sic.units = "percent"
        sic[:] = np.full((ny, nx), 82.5, dtype=np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    body = json.loads(raw)
    sid = body["sessionId"]
    meta = {m["name"]: m for m in body["fullMetadata"]}
    assert meta["sic"]["dimensions"] == ["lat", "lon"]
    st_lat, _, b_lat = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "lat"})
    lats = np.frombuffer(b_lat, dtype=np.float64)
    assert st_lat == 200 and float(lats.max()) > 85.0


def _build_mat_v5_numeric(name: str, arr: np.ndarray, compress: bool = False) -> bytes:
    """Build a minimal valid MATLAB Level-5 MAT-file containing one numeric double array."""
    import struct
    import zlib

    def pad8(b: bytes) -> bytes:
        rem = len(b) % 8
        return b if rem == 0 else b + b"\x00" * (8 - rem)

    def tag_elem(dtype_code: int, payload: bytes) -> bytes:
        return struct.pack("<II", dtype_code, len(payload)) + pad8(payload)

    # Array flags (miUINT32 = 6, class mxDOUBLE_CLASS = 6)
    flags = tag_elem(6, struct.pack("<II", 6, 0))
    # Dimensions array (miINT32 = 5)
    dims = tag_elem(5, struct.pack(f"<{len(arr.shape)}i", *arr.shape))
    # Array name (miINT8 = 1)
    name_b = tag_elem(1, name.encode("ascii"))
    # Real part in Fortran column-major order (miDOUBLE = 9)
    data_b = tag_elem(9, np.asfortranarray(arr, dtype="<f8").tobytes())
    matrix_body = flags + dims + name_b + data_b
    matrix_elem = struct.pack("<II", 14, len(matrix_body)) + matrix_body  # miMATRIX = 14
    if compress:
        comp = zlib.compress(matrix_elem)
        elem = struct.pack("<II", 15, len(comp)) + comp  # miCOMPRESSED = 15
    else:
        elem = matrix_elem
    return elem


def test_mat_v5_and_v73_and_replace_session(server_ctx):
    """Universal .mat v5 (compressed + inferred global grid transpose) and v7.3 HDF5 open cleanly, and replaceSessionId closes old session."""
    import struct

    # 1. Compressed MATLAB v5 with inferred global (180, 91) -> transposed to (91, 180) (lat, lon)
    p5 = server_ctx["tmp"] / "esst_v5.mat"
    header = b"MATLAB 5.0 MAT-file, Pelagic test".ljust(116, b" ") + b"\x00" * 8 + struct.pack("<H2s", 0x0100, b"IM")
    grid_lon_lat = np.full((180, 91), 19.5, dtype="<f8")  # Fortran/MATLAB [lon=180, lat=91]
    elem = _build_mat_v5_numeric("Temp_eSST", grid_lon_lat, compress=True)
    p5.write_bytes(header + elem)

    st1, _, raw1 = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p5)})
    assert st1 == 200
    body1 = json.loads(raw1)
    sid1 = body1["sessionId"]
    meta1 = {m["name"]: m for m in body1["fullMetadata"]}
    assert "Temp_eSST" in meta1
    assert meta1["Temp_eSST"]["dimensions"] == ["lat", "lon"]
    assert meta1["Temp_eSST"]["shape"] == [91, 180]
    st_s1, _, buf1 = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid1, "variable": "Temp_eSST", "starts": [0, 0], "counts": [91, 180]},
    )
    assert st_s1 == 200
    a1 = np.frombuffer(buf1, dtype=np.float32).reshape(91, 180)
    assert abs(float(np.nanmean(a1)) - 19.5) < 1e-4

    # 2. MATLAB v7.3 (HDF5) with explicit lat, lon, time & atomic replaceSessionId=sid1
    p73 = server_ctx["tmp"] / "ocean_v73.mat"
    with nc.Dataset(p73, "w", format="NETCDF4") as ds:
        ds.createDimension("nt", 4)
        ds.createDimension("nx", 12)
        ds.createDimension("ny", 6)
        ds.createDimension("one", 1)
        v_lat = ds.createVariable("lat", "f8", ("ny", "one"))
        v_lon = ds.createVariable("lon", "f8", ("nx", "one"))
        v_yr = ds.createVariable("year", "f8", ("nt", "one"))
        v_lat[:] = np.linspace(-75.0, 75.0, 6)[:, None]
        v_lon[:] = np.linspace(15.0, 345.0, 12)[:, None]
        v_yr[:] = np.asarray([2000.0, 2001.0, 2002.0, 2003.0])[:, None]
        # MATLAB v7.3 HDF5 stores C-order reversed from MATLAB: (nt, nx, ny)
        v_sst = ds.createVariable("sst", "f8", ("nt", "nx", "ny"))
        v_sst[:] = 22.0 + np.arange(4, dtype=np.float64)[:, None, None]

    st2, _, raw2 = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/open",
        {"path": str(p73), "replaceSessionId": sid1},
    )
    assert st2 == 200
    body2 = json.loads(raw2)
    sid2 = body2["sessionId"]
    meta2 = {m["name"]: m for m in body2["fullMetadata"]}
    assert meta2["sst"]["dimensions"] == ["time", "lat", "lon"]
    assert meta2["sst"]["shape"] == [4, 6, 12]

    # Verify old session sid1 was atomically evicted before opening sid2
    st_old, _, _ = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid1, "variable": "Temp_eSST"})
    assert st_old in (400, 404)

    st_s2, _, buf2 = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid2, "variable": "sst", "starts": [0, 0, 0], "counts": [4, 6, 12]},
    )
    assert st_s2 == 200
    a2 = np.frombuffer(buf2, dtype=np.float32).reshape(4, 6, 12)
    assert abs(float(np.nanmean(a2[0])) - 22.0) < 1e-4
    assert abs(float(np.nanmean(a2[3])) - 25.0) < 1e-4


def test_roms_companion_grid_and_boundary_curtain(server_ctx):
    """ROMS forcing without embedded coords auto-discovers companion *grd*.nc; ROMS boundary file classifies as boundary_curtain."""
    grd = server_ctx["tmp"] / "pac_grd.nc"
    ny, nx = 12, 16
    lat1 = np.linspace(-20.0, 20.0, ny)
    lon1 = np.linspace(140.0, 220.0, nx)
    lon2d, lat2d = np.meshgrid(lon1, lat1)
    with nc.Dataset(grd, "w", format="NETCDF4") as ds:
        ds.createDimension("eta_rho", ny)
        ds.createDimension("xi_rho", nx)
        ds.createVariable("lat_rho", "f8", ("eta_rho", "xi_rho"))[:] = lat2d
        ds.createVariable("lon_rho", "f8", ("eta_rho", "xi_rho"))[:] = lon2d

    frc = server_ctx["tmp"] / "pac_frc_2019.nc"
    with nc.Dataset(frc, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 2)
        ds.createDimension("eta_rho", ny)
        ds.createDimension("xi_rho", nx)
        t = ds.createVariable("ocean_time", "f8", ("time",))
        t.units = "days since 2019-01-01"
        t[:] = [0.0, 1.0]
        sw = ds.createVariable("swrad", "f4", ("time", "eta_rho", "xi_rho"))
        sw.units = "W m-2"
        sw[:] = np.full((2, ny, nx), 210.0, dtype=np.float32)
        ds.createDimension("xi_u", nx - 1)
        u_var = ds.createVariable("u", "f4", ("time", "eta_rho", "xi_u"))
        u_var.units = "m s-1"
        u_var[:] = np.full((2, ny, nx - 1), 0.35, dtype=np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(frc)})
    assert st == 200
    body = json.loads(raw)
    sid = body["sessionId"]
    meta = {m["name"]: m for m in body["fullMetadata"]}
    assert meta["swrad"]["dimensions"] == ["time", "lat", "lon"]
    assert meta["u"]["gridType"] == "curvilinear_regridded"
    assert "days since 2019-01-01" in str(meta["swrad"]["dims"][0].get("units", ""))
    assert meta["swrad"]["dims"][0].get("id") == "ocean_time"

    # Boundary curtain file (time, s_rho, xi_rho)
    bry = server_ctx["tmp"] / "pac_bgcbry_2019.nc"
    with nc.Dataset(bry, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 2)
        ds.createDimension("s_rho", 5)
        ds.createDimension("xi_rho", nx)
        bt = ds.createVariable("bry_time", "f8", ("time",))
        bt.units = "days since 2019-01-01"
        bt[:] = [0.0, 1.0]
        no3 = ds.createVariable("NO3_south", "f4", ("time", "s_rho", "xi_rho"))
        no3[:] = np.full((2, 5, nx), 15.0, dtype=np.float32)

    st_b, _, raw_b = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/open",
        {"path": str(bry), "replaceSessionId": sid},
    )
    assert st_b == 200
    body_b = json.loads(raw_b)
    meta_b = {m["name"]: m for m in body_b["fullMetadata"]}
    assert meta_b["NO3_south"]["gridType"] == "boundary_curtain"
    assert meta_b["NO3_south"]["dims"][1]["id"] == "pelagic_s_rho"
    assert meta_b["NO3_south"]["dims"][2]["id"] == "pelagic_bry_south"


def test_shifted_lon_over_360_and_skinny_2d_overview(server_ctx):
    """Shifted longitudes >360 deg (e.g. OCMIP2 180.5..539.5) normalize to [-179.5..179.5],
    and tall/skinny 2D matrices keep their small axis intact during overview striding."""
    p = server_ctx["tmp"] / "ocmip_shifted.nc"
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("LAT", 18)
        ds.createDimension("LON", 36)
        la = ds.createVariable("LAT", "f8", ("LAT",))
        lo = ds.createVariable("LON", "f8", ("LON",))
        la.units = "degrees_north"
        lo.units = "degrees_east"
        la[:] = np.linspace(-85.0, 85.0, 18)
        lo[:] = np.linspace(185.0, 535.0, 36)
        fice = ds.createVariable("FICE", "f4", ("LAT", "LON"))
        fice[:] = np.full((18, 36), 0.5, dtype=np.float32)

        # Skinny 2D matrix (20000 x 64)
        ds.createDimension("rows", 20000)
        ds.createDimension("cols", 64)
        mat = ds.createVariable("table2d", "f4", ("rows", "cols"))
        mat[:] = np.ones((20000, 64), dtype=np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    body = json.loads(raw)
    sid = body["sessionId"]
    meta = {m["name"]: m for m in body["fullMetadata"]}
    # Skinny matrix must stride rows only, preserving all 64 columns!
    assert meta["table2d"]["shape"][1] == 64
    assert meta["table2d"]["shape"][0] <= 4096

    st_lo, _, b_lo = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "LON"})
    assert st_lo == 200
    lons = np.frombuffer(b_lo, dtype=np.float64)
    assert float(lons.min()) < -170.0 and float(lons.max()) > 170.0


def test_h5py_parallel_chunk_reader_parity_edge_chunks_unallocated_and_strides(server_ctx):
    """Verify h5py parallel direct-chunk reader matches netCDF4 bit-for-bit across zlib+shuffle,
    scale_factor/add_offset, _FillValue/valid_range, partial edge chunks, unallocated chunks, and strides."""
    assert nc_server.H5PY_AVAILABLE, "h5py must be installed for parallel direct-chunk tests"
    p = server_ctx["tmp"] / "h5py_parity.nc"
    nz, ny, nx = 17, 25, 33  # Deliberately non-multiples of chunks (4, 10, 12) -> edge chunks on all 3 axes!
    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("depth", nz)
        ds.createDimension("lat", ny)
        ds.createDimension("lon", nx)
        dep = ds.createVariable("depth", "f4", ("depth",))
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        dep[:] = np.linspace(0, 1600, nz)
        la[:] = np.linspace(-60, 60, ny)
        lo[:] = np.linspace(-160, 160, nx)

        v = ds.createVariable(
            "oxy",
            "i2",
            ("depth", "lat", "lon"),
            zlib=True,
            complevel=4,
            shuffle=True,
            chunksizes=(4, 10, 12),
            fill_value=np.int16(32767),
        )
        v.scale_factor = np.float32(0.02)
        v.add_offset = np.float32(1.5)
        v.valid_min = np.int16(0)
        v.valid_max = np.int16(20000)
        v.set_auto_maskandscale(False)
        rng = np.random.default_rng(42)
        raw = rng.integers(-500, 21000, size=(nz, ny, nx), dtype=np.int16)
        raw[0, 0, 0] = 32767
        # Leave chunks covering z in [12..15] unwritten (unallocated sparse HDF5 chunks!)
        v[:12, :, :] = raw[:12, :, :]
        v[16:, :, :] = raw[16:, :, :]

    with nc.Dataset(p, "r") as ds_ref:
        ref_full = np.ma.filled(ds_ref.variables["oxy"][:], np.nan).astype(np.float32)

    st, _, raw_open = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    sid = json.loads(raw_open)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # 1. Full 3D direct-chunk read
    arr_h5, dt = nc_server._read_h5py_direct_chunks(entry, 0, "oxy", None, None, False)
    assert dt == np.float32
    assert arr_h5.shape == (nz, ny, nx)
    assert np.array_equal(np.isnan(ref_full), np.isnan(arr_h5))
    assert np.allclose(ref_full, arr_h5, rtol=1e-6, atol=1e-6, equal_nan=True)
    # Unallocated chunks z=12..15 must be NaN (matching _FillValue=32767)
    assert np.all(np.isnan(arr_h5[12:16, :, :]))

    # 2. Sub-slice spanning chunk boundaries
    arr_sub, _ = nc_server._read_h5py_direct_chunks(entry, 0, "oxy", [2, 7, 10], [12, 13, 19], False)
    ref_sub = ref_full[2:14, 7:20, 10:29]
    assert np.array_equal(np.isnan(ref_sub), np.isnan(arr_sub))
    assert np.allclose(ref_sub, arr_sub, rtol=1e-6, atol=1e-6, equal_nan=True)

    # 3. Strided slice (including stride > chunk_size on axis 0)
    arr_st, _ = nc_server._read_h5py_direct_chunks(entry, 0, "oxy", [1, 2, 3], [16, 22, 29], False, strides=[5, 3, 2])
    ref_st = ref_full[1:17:5, 2:24:3, 3:32:2]
    assert arr_st.shape == ref_st.shape
    assert np.array_equal(np.isnan(ref_st), np.isnan(arr_st))
    assert np.allclose(ref_st, arr_st, rtol=1e-6, atol=1e-6, equal_nan=True)


def test_h5py_geoxygen_real_file_parity_and_prefetch(server_ctx):
    """Real-data parity & speed smoke test on E:\\Data\\GEOXYGEN\\GLOBAL_DO_19600115_0p5deg_v1.nc (skipped if absent)."""
    sample = Path(r"E:\Data\GEOXYGEN\GLOBAL_DO_19600115_0p5deg_v1.nc")
    sample2 = Path(r"E:\Data\GEOXYGEN\GLOBAL_DO_19600215_0p5deg_v1.nc")
    if not sample.is_file() or not sample2.is_file():
        pytest.skip("Local GEOXYGEN dataset not present")
    # Open as 2-file multi-session so full native resolution (1, 176, 545, 720) is exposed without single-file overview stride
    st, _, raw_open = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/open_multi",
        {"paths": [str(sample), str(sample2)]},
    )
    assert st == 200
    sid = json.loads(raw_open)["sessionId"]

    # Full 3D slice via HTTP /api/nc/slice (first call MISS, second HIT, sub-slice HIT!)
    st1, hdr1, buf1 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "OXY", "starts": [0, 0, 0, 0], "counts": [1, 176, 545, 720]},
    )
    assert st1 == 200
    assert hdr1.get("X-Cache") == "MISS"
    arr_3d = np.frombuffer(buf1, dtype=np.float32).reshape(1, 176, 545, 720)

    # Bit-for-bit parity against netCDF4
    with nc.Dataset(str(sample), "r") as ds_ref:
        ref = np.ma.filled(ds_ref.variables["OXY"][:], np.nan).astype(np.float32)
    assert np.array_equal(np.isnan(ref), np.isnan(arr_3d))
    assert np.allclose(ref, arr_3d, rtol=1e-6, atol=1e-6, equal_nan=True)

    # Sub-slice single depth layer hits the cached 3D frame in RAM (X-Cache: HIT)!
    st_sub, hdr_sub, buf_sub = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "OXY", "starts": [0, 12, 0, 0], "counts": [1, 1, 545, 720]},
    )
    assert st_sub == 200
    assert hdr_sub.get("X-Cache") == "HIT"
    arr_sub = np.frombuffer(buf_sub, dtype=np.float32).reshape(1, 1, 545, 720)
    assert np.allclose(ref[:, 12:13], arr_sub, rtol=1e-6, atol=1e-6, equal_nan=True)

    # Single-file open (with auto-overview stride) ALSO uses h5py direct-chunk strided fast path accurately!
    st_ov, _, raw_ov = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(sample)})
    assert st_ov == 200
    ov_data = json.loads(raw_ov)
    ov_meta = {m["name"]: m for m in ov_data["fullMetadata"]}["OXY"]
    ov_strides = ov_meta.get("overviewStrides") or [1, 1, 1, 1]
    st_ovs, _, buf_ovs = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": ov_data["sessionId"], "variable": "OXY", "starts": [0, 0, 0, 0], "counts": ov_meta["shape"]},
    )
    assert st_ovs == 200
    arr_ov = np.frombuffer(buf_ovs, dtype=np.float32).reshape(ov_meta["shape"])
    ref_ov = ref[::ov_strides[0], ::ov_strides[1], ::ov_strides[2], ::ov_strides[3]]
    assert np.array_equal(np.isnan(ref_ov), np.isnan(arr_ov))
    assert np.allclose(ref_ov, arr_ov, rtol=1e-6, atol=1e-6, equal_nan=True)


def test_prefetch_endpoint_and_multi_file_point_timeseries_parity(server_ctx):
    """Verify /api/nc/prefetch warms backend RAM cache to X-Cache=HIT and multi-file h5py point_timeseries matches netCDF4."""
    tmp = server_ctx["tmp"]
    paths = []
    for m in range(1, 11):
        fp = tmp / f"pf_2022{m:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", 4)
            ds.createDimension("lat", 12)
            ds.createDimension("lon", 16)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = f"months since 2022-{m:02d}-15"
            t[:] = [0.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = [5.0, 25.0, 100.0, 500.0]
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = np.linspace(-55, 55, 12)
            lo[:] = np.linspace(-170, 170, 16)
            v = ds.createVariable(
                "oxy", "i2", ("time", "depth", "lat", "lon"),
                zlib=True, shuffle=True, chunksizes=(1, 2, 6, 8), fill_value=np.int16(32767),
            )
            v.scale_factor = np.float32(0.05)
            v.add_offset = np.float32(0.0)
            v.units = "umol kg-1"
            v.set_auto_maskandscale(False)
            raw = np.full((1, 4, 12, 16), 4000 + m * 100, dtype=np.int16)
            raw[0, 1, 3, 4] = 32767  # land/fill cell
            v[:] = raw
        paths.append(str(fp))

    st, _, raw_m = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw_m)["sessionId"]

    # Enqueue prefetch for timesteps 1, 2, 3
    st_pf, _, raw_pf = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/prefetch",
        {
            "sessionId": sid,
            "variable": "oxy",
            "slices": [
                {"starts": [1, 0, 0, 0], "counts": [1, 4, 12, 16]},
                {"starts": [2, 0, 0, 0], "counts": [1, 4, 12, 16]},
                {"starts": [3, 0, 0, 0], "counts": [1, 4, 12, 16]},
            ],
            "replaceQueue": True,
        },
    )
    assert st_pf == 200
    assert json.loads(raw_pf)["queued"] == 3

    # Wait briefly for background prefetch worker to populate RAM cache
    hit_seen = False
    for _ in range(40):
        st_s, hdr_s, buf_s = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/slice",
            {"sessionId": sid, "variable": "oxy", "starts": [2, 0, 0, 0], "counts": [1, 4, 12, 16]},
        )
        assert st_s == 200
        if hdr_s.get("X-Cache") == "HIT":
            hit_seen = True
            arr = np.frombuffer(buf_s, dtype=np.float32).reshape(1, 4, 12, 16)
            assert arr[0, 0, 0, 0] == pytest.approx((4000 + 3 * 100) * 0.05, abs=1e-3)
            assert np.isnan(arr[0, 1, 3, 4])
            break
        nc_server._time.sleep(0.05)
    assert hit_seen, "Prefetched slice did not hit RAM cache"

    # Multi-file batched h5py point_timeseries verification
    st_ts, _, raw_ts = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_timeseries",
        {"sessionId": sid, "variable": "oxy", "latIdx": 5, "lonIdx": 6, "depthIdx": 0},
    )
    assert st_ts == 200
    ts = json.loads(raw_ts)
    expected_vals = [(4000 + m * 100) * 0.05 for m in range(1, 11)]
    assert ts["validCount"] == 10
    assert ts["values"] == pytest.approx(expected_vals, abs=1e-3)
    assert ts["trend"] is not None and ts["trend"]["r2"] == pytest.approx(1.0, abs=1e-3)


def test_region_timeseries_global_basin_bbox_antimeridian_and_flip_y(server_ctx):
    """Verify /api/nc/region_timeseries cos(lat) weighting, Fay & McKinley ocean basin mask (0..360 & flipY),
    antimeridian bbox wrap-around, and exact OLS trend across multi-file AND single-file datasets."""
    tmp = server_ctx["tmp"]
    # 1. Multi-file global grid with reversed latitudes (flipY: +85..-85) & 0..360 longitudes!
    lats = np.linspace(80.0, -80.0, 33)  # step 5 deg, descending!
    lons = np.linspace(2.5, 357.5, 72)   # 0..360 deg!
    paths = []
    for yr in range(2000, 2008):
        fp = tmp / f"rts_global_{yr}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", 2)
            ds.createDimension("lat", len(lats))
            ds.createDimension("lon", len(lons))
            t = ds.createVariable("time", "f8", ("time",))
            t.units = f"years since {yr}-01-01"
            t[:] = [0.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = [10.0, 200.0]
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la.units = "degrees_north"
            lo.units = "degrees_east"
            la[:] = lats
            lo[:] = lons
            v = ds.createVariable(
                "sst", "f4", ("time", "depth", "lat", "lon"),
                zlib=True, shuffle=True, chunksizes=(1, 1, 17, 36), fill_value=np.float32(np.nan),
            )
            v.units = "degC"
            # Value = 30 - 0.3*|lat| + 0.5*(yr - 2000) - 5*depth_idx (strong lat gradient so cos(lat) != unweighted!)
            lat_col = (30.0 - 0.3 * np.abs(lats))[:, None]
            for k in range(2):
                v[0, k, :, :] = (lat_col + 0.5 * (yr - 2000) - 5.0 * k).astype(np.float32)
        paths.append(str(fp))

    st, _, raw_m = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw_m)["sessionId"]

    # Mode 1: Global cos(lat)-weighted mean + exact +5.0/decade trend
    st_g, _, raw_g = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_timeseries",
        {"sessionId": sid, "variable": "sst", "mode": "global", "depthIdx": 0},
    )
    assert st_g == 200
    rg = json.loads(raw_g)
    assert rg["mode"] == "global"
    assert rg["label"] == "Global Ocean"
    assert rg["depth"] == pytest.approx(10.0)
    assert rg["depthUnit"] == "m"
    assert rg["unit"] == "degC"
    assert rg["validCount"] == 8
    assert rg["cellCount"] == len(lats) * len(lons)
    # Verify exact cos(lat)-weighted mean vs unweighted mean (cos-weighted is warmer because tropics have larger weight!)
    w = np.cos(np.deg2rad(lats))
    expected_yr0 = float(np.sum((30.0 - 0.3 * np.abs(lats)) * w) / np.sum(w))
    unweighted_yr0 = float(np.mean(30.0 - 0.3 * np.abs(lats)))
    assert abs(expected_yr0 - unweighted_yr0) > 2.0
    assert rg["values"][0] == pytest.approx(expected_yr0, abs=1e-3)
    assert rg["trend"]["slopePerYear"] == pytest.approx(0.5, abs=0.02)
    assert rg["trend"]["slopePerDecade"] == pytest.approx(5.0, abs=0.2)
    assert rg["trend"]["r2"] == pytest.approx(1.0, abs=1e-3)
    assert rg["trend"]["pValue"] < 0.005

    # Mode 2: Ocean Basin (North Pacific basinId=2 & Southern Ocean basinId=5) on 0..360 + flipY grid!
    st_np, _, raw_np = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_timeseries",
        {"sessionId": sid, "variable": "sst", "mode": "basin", "basinId": 2, "depthIdx": 1},
    )
    assert st_np == 200
    rnp = json.loads(raw_np)
    assert rnp["mode"] == "basin"
    assert rnp["label"] == "North Pacific"
    assert rnp["depth"] == pytest.approx(200.0)
    assert rnp["cellCount"] > 100
    assert rnp["validCount"] == 8
    assert rnp["trend"]["slopePerDecade"] == pytest.approx(5.0, abs=0.2)

    st_so, _, raw_so = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_timeseries",
        {"sessionId": sid, "variable": "sst", "mode": "basin", "basinId": 5, "depthIdx": 0},
    )
    assert st_so == 200
    rso = json.loads(raw_so)
    assert rso["label"] == "Southern Ocean"
    assert rso["cellCount"] > 100
    # Southern Ocean (high southern latitudes) must be much colder than North Pacific (mid/low latitudes) at depth 0!
    assert rso["values"][0] < expected_yr0 - 5.0

    # Mode 3: Antimeridian-wrapping bbox (lon 150E to 120W -> 90 deg wide across 180)
    st_bb, _, raw_bb = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_timeseries",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "bbox",
            "bbox": [-10.0, 10.0, 150.0, -120.0],
            "depthIdx": 0,
            "yearStart": 2002,
            "yearEnd": 2006,
        },
    )
    assert st_bb == 200
    rbb = json.loads(raw_bb)
    assert rbb["mode"] == "bbox"
    assert rbb["validCount"] == 5  # 2002..2006 inclusive
    # 5 lat rows (-10,-5,0,5,10) x 18 lon cols (152.5..237.5 every 5 deg) = 90 cells
    assert rbb["cellCount"] == 90
    assert rbb["values"][0] > 27.0  # tropical band + 0.5*2

    # Invalid basinId -> HTTP 400
    st_err, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_timeseries",
        {"sessionId": sid, "variable": "sst", "mode": "basin", "basinId": 99},
    )
    assert st_err == 400

    # Single-file 3D dataset support for /api/nc/region_timeseries
    p_single = tmp / "rts_single.nc"
    with nc.Dataset(p_single, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 6)
        ds.createDimension("lat", 5)
        ds.createDimension("lon", 6)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "years since 2010-01-01"
        t[:] = np.arange(6, dtype=np.float64)
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-60.0, -30.0, 0.0, 30.0, 60.0]
        lo[:] = [-150.0, -90.0, -30.0, 30.0, 90.0, 150.0]
        v = ds.createVariable("temp", "f4", ("time", "lat", "lon"))
        for k in range(6):
            v[k, :, :] = 10.0 + 1.0 * k
    st_s1, _, raw_s1 = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_single)})
    sid_s1 = json.loads(raw_s1)["sessionId"]
    st_rs1, _, raw_rs1 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_timeseries",
        {"sessionId": sid_s1, "variable": "temp", "mode": "global"},
    )
    assert st_rs1 == 200
    rs1 = json.loads(raw_rs1)
    assert rs1["values"] == pytest.approx([10.0, 11.0, 12.0, 13.0, 14.0, 15.0], abs=1e-4)
    assert rs1["trend"]["slopePerDecade"] == pytest.approx(10.0, abs=0.05)


def test_student_t_exact_p_values_against_scipy():
    """Verify zero-SciPy exact regularized incomplete beta Student-t p-values against scipy.stats.t."""
    from scipy import stats as sp_stats

    dfs = np.array([0.8, 1.0, 1.5, 2.3, 5.7, 14.2, 30.0, 120.5, 500.0], dtype=np.float64)
    ts = np.array([0.0, 0.5, 1.96, 2.5, 4.0, 15.0], dtype=np.float64)
    t_grid, df_grid = np.meshgrid(ts, dfs)
    got = nc_server._student_t_two_tailed_p_vec(t_grid, df_grid)
    expected = sp_stats.t.sf(np.abs(t_grid), df_grid) * 2.0
    assert np.allclose(got, expected, atol=1e-10, rtol=1e-9)
    assert nc_server._student_t_two_tailed_p(float("inf"), 12.3) == 0.0
    assert nc_server._student_t_two_tailed_p(0.0, 12.3) == 1.0
    assert nc_server._student_t_two_tailed_p(2.5, 0.0) == 1.0


def test_temporal_anomaly_independent_baseline(server_ctx):
    """Verify anomaly relative to independent [baselineYearStart, baselineYearEnd] for single-step and period targets."""
    tmp = server_ctx["tmp"]
    paths = []
    # 6 years (2000..2005) monthly: baseline 2000..2002 = 10 + season(m), 2003..2005 = 13 + season(m) (+3.0 shift)
    for yr in range(2000, 2006):
        for mo in range(1, 13):
            fp = tmp / f"base_{yr}{mo:02d}.nc"
            with nc.Dataset(fp, "w", format="NETCDF4") as ds:
                ds.createDimension("time", 1)
                ds.createDimension("lat", 2)
                ds.createDimension("lon", 2)
                t = ds.createVariable("time", "f8", ("time",))
                t.units = f"days since {yr}-{mo:02d}-15"
                t[:] = [0.0]
                la = ds.createVariable("lat", "f4", ("lat",))
                lo = ds.createVariable("lon", "f4", ("lon",))
                la[:] = [-10.0, 10.0]
                lo[:] = [100.0, 120.0]
                v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
                season = 5.0 * np.sin(2.0 * np.pi * (mo - 1) / 12.0)
                shift = 3.0 if yr >= 2003 else 0.0
                v[:] = np.full((1, 2, 2), 10.0 + season + shift, dtype=np.float32)
            paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) Single target step (2004-07 => index 4*12 + 6 = 54) relative to baseline [2000, 2002] => exact +3.0!
    st1, hdr1, buf1 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "anomaly",
            "targetTimeIdx": 54,
            "baselineYearStart": 2000,
            "baselineYearEnd": 2002,
        },
    )
    assert st1 == 200
    m1 = json.loads(hdr1["X-Meta"])
    arr1 = np.frombuffer(buf1, dtype=np.float32).reshape(2, 2)
    assert m1["baselineYearStart"] == 2000
    assert m1["baselineYearEnd"] == 2002
    assert np.allclose(arr1, 3.0, atol=1e-4)

    # 2) Period anomaly [2003, 2005] vs independent baseline [2000, 2002] (no targetTimeIdx) => exact +3.0!
    st2, hdr2, buf2 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "anomaly",
            "yearStart": 2003,
            "yearEnd": 2005,
            "baselineYearStart": 2000,
            "baselineYearEnd": 2002,
        },
    )
    assert st2 == 200
    m2 = json.loads(hdr2["X-Meta"])
    arr2 = np.frombuffer(buf2, dtype=np.float32).reshape(2, 2)
    assert m2["baselineYearStart"] == 2000
    assert m2["baselineYearEnd"] == 2002
    assert np.allclose(arr2, 3.0, atol=1e-4)

    # 3) Non-overlapping baseline returns 400
    st3, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "anomaly",
            "targetTimeIdx": 0,
            "baselineYearStart": 1950,
            "baselineYearEnd": 1960,
        },
    )
    assert st3 == 400


def test_temporal_epoch_diff_welch_t_test_2d_and_3d(server_ctx):
    """Exact verification of epoch_diff Welford accumulators + Welch's t-test (Satterthwaite df) against scipy."""
    from scipy import stats as sp_stats

    tmp = server_ctx["tmp"]
    # Epoch A: 2000..2009 (10 yrs), Epoch B: 2010..2019 (10 yrs)
    a00 = np.array([10, 11, 9, 10, 12, 8, 10, 11, 9, 10], dtype=np.float64)
    b00 = np.array([14, 15, 13, 14, 16, 12, 14, 15, 13, 14], dtype=np.float64)  # diff=+4, highly sig
    a01 = np.array([5, 15, 2, 18, 4, 16, 3, 17, 6, 14], dtype=np.float64)
    b01 = np.array([6, 16, 3, 19, 5, 17, 4, 18, 7, 15], dtype=np.float64)  # diff=+1, huge variance => NOT sig
    a10 = np.array([20.0, np.nan, 21.0, np.nan, 19.0, 20.5, 19.5, np.nan, 20.0, 20.0], dtype=np.float64)  # n=7
    b10 = np.array([23.0, 26.0, 22.0, 27.0, 24.0, 25.0, 23.5, 26.5, 24.5, 25.5], dtype=np.float64)  # n=10, unequal var

    p00 = float(sp_stats.ttest_ind(b00, a00, equal_var=False).pvalue)
    p01 = float(sp_stats.ttest_ind(b01, a01, equal_var=False).pvalue)
    p10 = float(sp_stats.ttest_ind(b10, a10[np.isfinite(a10)], equal_var=False).pvalue)
    assert p00 < 0.05 and p01 >= 0.05 and p10 < 0.05

    paths = []
    for idx, yr in enumerate(range(2000, 2020)):
        fp = tmp / f"ep_{yr}.nc"
        is_b = yr >= 2010
        j = idx - 10 if is_b else idx
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", 3)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = f"years since {yr}-01-01"
            t[:] = [0.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = [10.0, 100.0, 500.0]
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = [-15.0, 15.0]
            lo[:] = [120.0, 150.0]
            v = ds.createVariable("temp", "f4", ("time", "depth", "lat", "lon"), fill_value=np.float32(np.nan))
            v.units = "degC"
            for k in range(3):
                # Shift level k by constant +k*2 (leaves diff & Welch t invariant!)
                arr = np.array(
                    [
                        [b00[j] if is_b else a00[j], b01[j] if is_b else a01[j]],
                        [b10[j] if is_b else a10[j], np.nan],
                    ],
                    dtype=np.float32,
                ) + np.float32(2.0 * k)
                v[0, k, :, :] = arr
        paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 2D single depth
    st2d, hdr2d, buf2d = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "temp",
            "mode": "epoch_diff",
            "depthIdx": 0,
            "epochAStart": 2000,
            "epochAEnd": 2009,
            "epochBStart": 2010,
            "epochBEnd": 2019,
        },
    )
    assert st2d == 200
    m2d = json.loads(hdr2d["X-Meta"])
    sig_bytes = int(m2d["sigBytes"])
    diff2d = np.frombuffer(buf2d[: len(buf2d) - sig_bytes], dtype=np.float32).reshape(2, 2)
    sig2d = np.frombuffer(buf2d[len(buf2d) - sig_bytes :], dtype=np.uint8).reshape(2, 2)

    assert m2d["epochACount"] == 10
    assert m2d["epochBCount"] == 10
    assert "labelZh" in m2d and "labelEn" in m2d
    assert diff2d[0, 0] == pytest.approx(4.0, abs=1e-4)
    assert diff2d[0, 1] == pytest.approx(1.0, abs=1e-4)
    assert diff2d[1, 0] == pytest.approx(float(b10.mean() - np.nanmean(a10)), abs=1e-4)
    assert np.isnan(diff2d[1, 1])
    assert sig2d[0, 0] == 1
    assert sig2d[0, 1] == 0
    assert sig2d[1, 0] == 1
    assert sig2d[1, 1] == 0
    assert m2d["sigPct"] == pytest.approx(200.0 / 3.0, abs=0.1)

    # 3D depth range [0..2] via async job start/status/result
    st_s, _, raw_s = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field_start",
        {
            "sessionId": sid,
            "variable": "temp",
            "mode": "epoch_diff",
            "depthStart": 0,
            "depthEnd": 2,
            "epochAStart": 2000,
            "epochAEnd": 2009,
            "epochBStart": 2010,
            "epochBEnd": 2019,
        },
    )
    assert st_s == 200
    jid = json.loads(raw_s)["jobId"]
    for _ in range(50):
        _, _, st_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/temporal_field_status", {"jobId": jid})
        if json.loads(st_raw)["status"] == "done":
            break
    st_r, hdr_r, buf_r = _post(server_ctx["port"], server_ctx["token"], "/api/nc/temporal_field_result", {"jobId": jid})
    assert st_r == 200
    m3d = json.loads(hdr_r["X-Meta"])
    assert m3d["shape"] == [3, 2, 2]
    assert m3d["is3D"] is True
    sb3 = int(m3d["sigBytes"])
    diff3d = np.frombuffer(buf_r[: len(buf_r) - sb3], dtype=np.float32).reshape(3, 2, 2)
    sig3d = np.frombuffer(buf_r[len(buf_r) - sb3 :], dtype=np.uint8).reshape(3, 2, 2)
    for k in range(3):
        assert diff3d[k, 0, 0] == pytest.approx(4.0, abs=1e-4)
        assert sig3d[k, 0, 0] == 1 and sig3d[k, 0, 1] == 0 and sig3d[k, 1, 0] == 1


def test_temporal_trend_deseasonalize_ar1_and_theil_sen_mk(server_ctx):
    """Verify deseasonalization, AR(1) effective sample size adjustment, and Theil-Sen + Mann-Kendall tie correction."""
    tmp = server_ctx["tmp"]
    n_months = 48  # 4 years monthly (2020-01 .. 2023-12)
    t_yr = np.arange(n_months, dtype=np.float64) / 12.0
    months = (np.arange(n_months) % 12) + 1

    # Pixel (0, 0): huge seasonal cycle (amp=10) + exact gentle linear trend +0.25/yr (+2.5/decade)
    p00 = 20.0 + 10.0 * np.sin(2.0 * np.pi * (months - 1) / 12.0) + 0.25 * t_yr

    # Pixel (0, 1): strong AR(1) red-noise residuals (r1 ~ 0.85) + modest linear trend that passes naive OLS
    # but fails AR(1)-adjusted significance!
    rng = np.random.default_rng(42)
    ar1 = np.zeros(n_months, dtype=np.float64)
    eps = rng.normal(0.0, 1.0, size=n_months)
    for i in range(1, n_months):
        ar1[i] = 0.88 * ar1[i - 1] + eps[i]
    # Remove any accidental trend from ar1, normalize std, then add exact slope so naive OLS t ~ 2.8 (p<0.01) while AR1 t ~ 1.0 (p>0.3)
    ar1 -= np.polyval(np.polyfit(t_yr, ar1, 1), t_yr)
    ar1 = ar1 / np.std(ar1) * 1.5
    p01 = 15.0 + 0.55 * t_yr + ar1

    # Pixel (1, 0): exact linear trend +0.5/yr (+5.0/decade) corrupted by two huge outliers!
    p10 = 10.0 + 0.5 * t_yr
    p10[5] += 500.0
    p10[30] -= 400.0

    # Pixel (1, 1): mostly tied constant value with small symmetric oscillation (no significant trend)
    p11 = np.full(n_months, 5.0, dtype=np.float64)
    p11[::4] = 5.5
    p11[1::4] = 4.5

    fp = tmp / "robust_trends_48m.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", n_months)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 2020-01-15"
        # Use exact 365.25/12 day spacing so fracYear matches t_yr
        t[:] = np.arange(n_months, dtype=np.float64) * (365.25 / 12.0)
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-5.0, 5.0]
        lo[:] = [100.0, 110.0]
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        arr = np.empty((n_months, 2, 2), dtype=np.float32)
        arr[:, 0, 0] = p00
        arr[:, 0, 1] = p01
        arr[:, 1, 0] = p10
        arr[:, 1, 1] = p11
        v[:] = arr

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    def _run_trend(extra: dict):
        st_t, hdr_t, buf_t = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/temporal_field",
            {"sessionId": sid, "variable": "sst", "mode": "trend", **extra},
        )
        assert st_t == 200
        meta = json.loads(hdr_t["X-Meta"])
        sb = int(meta["sigBytes"])
        sl = np.frombuffer(buf_t[: len(buf_t) - sb], dtype=np.float32).reshape(2, 2)
        sg = np.frombuffer(buf_t[len(buf_t) - sb :], dtype=np.uint8).reshape(2, 2)
        return sl, sg, meta

    sl_ols, sg_ols, _ = _run_trend({"trendMethod": "ols", "deseasonalize": False})
    sl_ds, sg_ds, m_ds = _run_trend({"trendMethod": "ols", "deseasonalize": True})
    sl_ar1, sg_ar1, m_ar1 = _run_trend({"trendMethod": "ols_ar1", "deseasonalize": False})
    sl_ts, sg_ts, m_ts = _run_trend({"trendMethod": "theil_sen", "deseasonalize": False})
    sl_ts_ds, sg_ts_ds, _ = _run_trend({"trendMethod": "theil_sen", "deseasonalize": True})

    # 1) Deseasonalization removes seasonal bias (Frisch-Waugh-Lovell) & reveals exact +2.5/decade trend on p00
    assert m_ds["deseasonalize"] is True
    assert sg_ols[0, 0] == 0  # massive seasonal variance masks gentle trend without deseasonalization!
    assert sl_ds[0, 0] == pytest.approx(2.5, abs=0.05)
    assert sg_ds[0, 0] == 1
    assert sl_ts_ds[0, 0] == pytest.approx(2.5, abs=0.05)
    assert sg_ts_ds[0, 0] == 1

    # 2) AR(1) effective sample size adjustment suppresses false positive on red noise p01 while preserving slope
    assert m_ar1["trendMethod"] == "ols_ar1"
    assert sl_ar1[0, 1] == pytest.approx(sl_ols[0, 1], abs=1e-4)
    assert sg_ols[0, 1] == 1
    assert sg_ar1[0, 1] == 0

    # 3) Theil-Sen + Mann-Kendall resists huge outliers on p10 and handles ties cleanly on p11
    assert m_ts["trendMethod"] == "theil_sen"
    assert abs(float(sl_ols[1, 0]) - 5.0) > 20.0  # OLS wrecked by +500 / -400 outliers
    assert sl_ts[1, 0] == pytest.approx(5.0, abs=0.1)
    assert sg_ts[1, 0] == 1
    assert sl_ts[1, 1] == pytest.approx(0.0, abs=1e-3)
    assert sg_ts[1, 1] == 0

    # 4) Verify T > 180 graceful downsampling in Theil-Sen
    fp_long = tmp / "long_200m.nc"
    with nc.Dataset(fp_long, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 200)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 2000-01-15"
        t[:] = np.arange(200, dtype=np.float64) * 30.4375
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [0.0, 10.0]
        lo[:] = [0.0, 10.0]
        v = ds.createVariable("x", "f4", ("time", "lat", "lon"))
        vals = 10.0 + 0.3 * (np.arange(200, dtype=np.float64) / 12.0)
        v[:] = np.broadcast_to(vals[:, None, None], (200, 2, 2)).astype(np.float32)
    st_l, _, raw_l = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp_long)})
    sid_l = json.loads(raw_l)["sessionId"]
    st_lt, hdr_lt, buf_lt = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid_l, "variable": "x", "mode": "trend", "trendMethod": "theil_sen"},
    )
    assert st_lt == 200
    m_lt = json.loads(hdr_lt["X-Meta"])
    sb_lt = int(m_lt["sigBytes"])
    sl_lt = np.frombuffer(buf_lt[: len(buf_lt) - sb_lt], dtype=np.float32).reshape(2, 2)
    sg_lt = np.frombuffer(buf_lt[len(buf_lt) - sb_lt :], dtype=np.uint8).reshape(2, 2)
    assert np.allclose(sl_lt, 3.0, atol=0.1)
    assert np.all(sg_lt == 1)


def test_export_derived_nc_roundtrip_2d_3d_and_security(server_ctx):
    """Verify CF-1.8 derived NetCDF4 export (2D + sigMask, 3D depth slice, Unicode path) and security guards."""
    import base64

    tmp = server_ctx["tmp"]
    src_p = tmp / "src_3d_export.nc"
    with nc.Dataset(src_p, "w", format="NETCDF4") as ds:
        ds.createDimension("depth", 4)
        ds.createDimension("lat", 3)
        ds.createDimension("lon", 4)
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep.positive = "down"
        dep[:] = [5.0, 50.0, 200.0, 1000.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la.units = "degrees_north"
        lo.units = "degrees_east"
        la[:] = [-20.0, 0.0, 20.0]
        lo[:] = [120.0, 130.0, 140.0, 150.0]
        v = ds.createVariable("o2", "f4", ("depth", "lat", "lon"))
        v.units = "umol/kg"
        v[:] = np.ones((4, 3, 4), dtype=np.float32) * 180.0

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(src_p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) 2D export with sigMask & non-ASCII filename (verified via Unicode-safe backend open!)
    arr2d = np.arange(12, dtype="<f4").reshape(3, 4) * 0.5
    arr2d[0, 0] = np.nan
    sig2d = np.array([[0, 1, 1, 0], [1, 0, 1, 1], [0, 0, 1, 0]], dtype=np.uint8)
    out_2d = tmp / "derived_趋势_2d.nc"
    st_2, _, raw_2 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(out_2d),
            "dataB64": base64.b64encode(arr2d.tobytes()).decode("ascii"),
            "shape": [3, 4],
            "sigMaskB64": base64.b64encode(sig2d.tobytes()).decode("ascii"),
            "operation": "trend_ols_ar1",
            "title": "O2 Decadal Trend (AR1)",
            "unit": "umol/kg/decade",
        },
    )
    assert st_2 == 200
    res_2 = json.loads(raw_2)
    assert res_2["hasSigMask"] is True
    assert out_2d.exists()
    dst, _mbuf, _lpath = nc_server._open_nc_unicode_safe(str(out_2d))
    try:
        assert dst.Conventions == "CF-1.8"
        assert "export_derived_nc" in dst.history
        assert "src_3d_export.nc" in dst.source
        assert np.allclose(dst.variables["lat"][:], [-20.0, 0.0, 20.0])
        assert np.allclose(dst.variables["lon"][:], [120.0, 130.0, 140.0, 150.0])
        got = np.ma.filled(dst.variables["o2"][:], np.nan)
        assert np.isnan(got[0, 0])
        assert np.allclose(got[np.isfinite(arr2d)], arr2d[np.isfinite(arr2d)], atol=1e-5)
        assert dst.variables["o2"].units == "umol/kg/decade"
        assert dst.variables["o2"].pelagic_operation == "trend_ols_ar1"
        vsig = dst.variables["significant_p05"]
        assert vsig.dtype == np.int8
        assert list(vsig.flag_values) == [0, 1]
        assert vsig.flag_meanings == "not_significant significant_p_lt_0_05"
        assert np.array_equal(np.asarray(vsig[:]), sig2d.astype(np.int8))
    finally:
        dst.close()
        if _lpath and os.path.exists(_lpath):
            os.unlink(_lpath)

    # 2) 3D export copying depthStartIdx..depthEndIdx = 1..2 ([50, 200] m)
    arr3d = np.arange(24, dtype="<f4").reshape(2, 3, 4)
    out_3d = tmp / "derived_3d.nc"
    st_3, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(out_3d),
            "dataB64": base64.b64encode(arr3d.tobytes()).decode("ascii"),
            "shape": [2, 3, 4],
            "operation": "epoch_diff",
            "title": "3D Epoch Diff",
            "unit": "umol/kg",
            "depthStartIdx": 1,
            "depthEndIdx": 2,
        },
    )
    assert st_3 == 200
    with nc.Dataset(out_3d, "r") as dst:
        assert np.allclose(dst.variables["depth"][:], [50.0, 200.0])
        assert dst.variables["depth"].units == "m"
        assert dst.variables["o2"].shape == (2, 3, 4)
        assert np.allclose(np.asarray(dst.variables["o2"][:]), arr3d)

    # 3) Security rejections: path traversal, non-.nc, mismatched length, oversized shape
    bad_payloads = [
        {"outPath": str(tmp / ".." / "escape.nc"), "dataB64": base64.b64encode(arr2d.tobytes()).decode(), "shape": [3, 4]},
        {"outPath": str(tmp / "malware.exe"), "dataB64": base64.b64encode(arr2d.tobytes()).decode(), "shape": [3, 4]},
        {"outPath": str(tmp / "badlen.nc"), "dataB64": base64.b64encode(arr2d[:2].tobytes()).decode(), "shape": [3, 4]},
        {
            "outPath": str(tmp / "badsig.nc"),
            "dataB64": base64.b64encode(arr2d.tobytes()).decode(),
            "shape": [3, 4],
            "sigMaskB64": base64.b64encode(b"\x01\x00").decode(),
        },
        {"outPath": str(tmp / "huge.nc"), "dataB64": "AAAA", "shape": [100, 1000, 1000]},
    ]
    for bp in bad_payloads:
        st_b, _, _ = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/export_derived_nc",
            {"sessionId": sid, "variable": "o2", "operation": "test", **bp},
        )
        assert st_b == 400, f"Expected 400 for bad payload {bp}, got {st_b}"


def test_region_profile_single_and_multi_epoch_weighted_std(server_ctx):
    """Verify /api/nc/region_profile exact cos(lat)-weighted mean & spatial +/-1sigma std across single step and epoch."""
    tmp = server_ctx["tmp"]
    lats = np.array([-60.0, 0.0, 60.0], dtype=np.float64)  # cos(lat) = [0.5, 1.0, 0.5]
    lons = np.array([140.0, 160.0], dtype=np.float64)
    paths = []
    for idx, yr in enumerate(range(2000, 2004)):
        fp = tmp / f"rprof_{yr}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", 3)
            ds.createDimension("lat", 3)
            ds.createDimension("lon", 2)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = f"years since {yr}-01-01"
            t[:] = [0.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = [10.0, 100.0, 500.0]
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = lats
            lo[:] = lons
            v = ds.createVariable("temp", "f4", ("time", "depth", "lat", "lon"), fill_value=np.float32(np.nan))
            v.units = "degC"
            # Base spatial field per lat: [-60: 10, 0: 22, +60: 10] - 3*k + 2*idx
            for k in range(3):
                col = np.array([10.0, 22.0, 10.0])[:, None] - 3.0 * k + 2.0 * idx
                v[0, k, :, :] = np.broadcast_to(col, (3, 2)).astype(np.float32)
        paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # Analytical cos-weighted mean at yr=2000, k=0: (0.5*10 + 1.0*22 + 0.5*10) / 2.0 = 32/2 = 16.0
    # Weighted variance: (0.5*(10-16)^2 + 1.0*(22-16)^2 + 0.5*(10-16)^2) / 2.0 = (18 + 36 + 18) / 2 = 36 -> std = 6.0!
    st1, _, raw1 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_profile",
        {"sessionId": sid, "variable": "temp", "mode": "global", "timeIdx": 0},
    )
    assert st1 == 200
    rp1 = json.loads(raw1)
    assert rp1["stepCount"] == 1
    assert rp1["totalCells"] == 6
    assert rp1["depths"] == [10.0, 100.0, 500.0]
    assert rp1["values"] == pytest.approx([16.0, 13.0, 10.0], abs=1e-4)
    assert rp1["stds"] == pytest.approx([6.0, 6.0, 6.0], abs=1e-4)
    assert rp1["validCounts"] == [6, 6, 6]

    # Epoch average over [2001, 2003] (idx 1, 2, 3 => mean time shift = +4.0)
    st2, _, raw2 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_profile",
        {"sessionId": sid, "variable": "temp", "mode": "global", "yearStart": 2001, "yearEnd": 2003},
    )
    assert st2 == 200
    rp2 = json.loads(raw2)
    assert rp2["stepCount"] == 3
    assert rp2["values"] == pytest.approx([20.0, 17.0, 14.0], abs=1e-4)
    assert rp2["stds"] == pytest.approx([6.0, 6.0, 6.0], abs=1e-4)


def test_vertical_diag_all_metrics_units_and_descending_depths(server_ctx):
    """Verify exact trapezoidal column_inventory, vertical_mean, piecewise-linear iso_*, min/max_depth,
    cm->m conversion, and negative descending depth handling."""
    tmp = server_ctx["tmp"]

    def _make_vert_file(fname: str, depths_raw: list[float], dep_unit: str, positive: str, reverse_data: bool) -> Path:
        fp = tmp / fname
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("depth", 5)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = dep_unit
            dep.positive = positive
            dep[:] = depths_raw
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = [-5.0, 5.0]
            lo[:] = [120.0, 130.0]
            v = ds.createVariable("o2", "f4", ("depth", "lat", "lon"), fill_value=np.float32(np.nan))
            v.units = "umol/kg"
            # Columns at z_m = [0, 100, 300, 600, 1000]:
            # (0,0): [220, 100, 20, 40, 140] -> OMZ <=60 spans [200, 680] (thick=480m), min at 300m, max at 0m
            # (0,1): [250, 240, 230, 220, 210] -> well oxygenated, iso_thickness=0, iso_upper=NaN
            # (1,0): [10, NaN, 40, NaN, NaN] -> interior NaN bridged (0->300 linear 10->40)
            # (1,1): all NaN (land)
            cube = np.zeros((5, 2, 2), dtype=np.float32)
            cube[:, 0, 0] = [220.0, 100.0, 20.0, 40.0, 140.0]
            cube[:, 0, 1] = [250.0, 240.0, 230.0, 220.0, 210.0]
            cube[:, 1, 0] = [10.0, np.nan, 40.0, np.nan, np.nan]
            cube[:, 1, 1] = np.nan
            if reverse_data:
                cube = cube[::-1]
            v[:] = cube
        return fp

    # File A: centimeters ascending [0, 10000, 30000, 60000, 100000]
    p_cm = _make_vert_file("vert_cm.nc", [0.0, 10000.0, 30000.0, 60000.0, 100000.0], "centimeters", "down", False)
    # File B: negative descending meters [-1000, -600, -300, -100, 0] with positive="up"
    p_neg = _make_vert_file("vert_neg.nc", [-1000.0, -600.0, -300.0, -100.0, 0.0], "m", "up", True)

    for fp in (p_cm, p_neg):
        st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
        assert st == 200
        sid = json.loads(raw)["sessionId"]

        def _vd(payload: dict):
            stv, hdr, buf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/vertical_diag", {"sessionId": sid, "variable": "o2", **payload})
            assert stv == 200
            meta = json.loads(hdr["X-Meta"])
            return np.frombuffer(buf, dtype=np.float32).reshape(2, 2), meta

        # Analytical column inventory on (0,0) over [50, 450] m:
        # [50, 100]: c(50)=160, c(100)=100 -> 0.5*(160+100)*50 = 6500
        # [100, 300]: 0.5*(100+20)*200 = 12000
        # [300, 450]: c(300)=20, c(450)=30 -> 0.5*(20+30)*150 = 3750
        # Total = 22250.0, vertical_mean = 22250 / 400 = 55.625
        inv, m_inv = _vd({"metric": "column_inventory", "depthMin": 50.0, "depthMax": 450.0})
        assert inv[0, 0] == pytest.approx(22250.0, abs=1e-2)
        # (1,0) bridges (0,10)->(300,40), clipped to [50, 300]: c(50)=15, c(300)=40 -> 0.5*(15+40)*250 = 6875.0
        assert inv[1, 0] == pytest.approx(6875.0, abs=1e-2)
        assert np.isnan(inv[1, 1])
        assert "umol/kg" in m_inv["unit"]

        vmean, _ = _vd({"metric": "vertical_mean", "depthMin": 50.0, "depthMax": 450.0})
        assert vmean[0, 0] == pytest.approx(55.625, abs=1e-3)
        assert vmean[1, 0] == pytest.approx(27.5, abs=1e-3)
        assert np.isnan(vmean[1, 1])

        iso_u, _ = _vd({"metric": "iso_upper_depth", "threshold": 60.0, "compare": "le"})
        iso_l, _ = _vd({"metric": "iso_lower_depth", "threshold": 60.0, "compare": "le"})
        iso_t, _ = _vd({"metric": "iso_thickness", "threshold": 60.0, "compare": "le"})
        assert iso_u[0, 0] == pytest.approx(200.0, abs=1e-3)
        assert iso_l[0, 0] == pytest.approx(680.0, abs=1e-3)
        assert iso_t[0, 0] == pytest.approx(480.0, abs=1e-3)
        assert np.isnan(iso_u[0, 1]) and np.isnan(iso_l[0, 1]) and iso_t[0, 1] == pytest.approx(0.0, abs=1e-4)
        assert np.isnan(iso_t[1, 1])

        # compare="eq" first crossing of 160 on (0,0): between (0, 220) and (100, 100) => 50.0 m
        iso_eq, _ = _vd({"metric": "iso_upper_depth", "threshold": 160.0, "compare": "eq"})
        assert iso_eq[0, 0] == pytest.approx(50.0, abs=1e-3)

        # compare="ge" >= 100 on (0,0): [0, 100] (100m) + [840, 1000] (160m) = 260m
        iso_ge, _ = _vd({"metric": "iso_thickness", "threshold": 100.0, "compare": "ge"})
        assert iso_ge[0, 0] == pytest.approx(260.0, abs=1e-3)

        mind, _ = _vd({"metric": "min_depth"})
        maxd, _ = _vd({"metric": "max_depth"})
        assert mind[0, 0] == pytest.approx(300.0, abs=1e-3)
        assert maxd[0, 0] == pytest.approx(0.0, abs=1e-3)
        assert np.isnan(mind[1, 1]) and np.isnan(maxd[1, 1])


def test_omz_volume_series_spherical_shell_exact(server_ctx):
    """Verify exact spherical-shell OMZ volume (km^3), area (km^2), and decadal trend on full global & bbox grids."""
    tmp = server_ctx["tmp"]
    lats = np.linspace(-85.0, 85.0, 18)  # 10-deg centers -> edges [-90, -80, ..., 90]
    lons = np.linspace(5.0, 355.0, 36)   # 10-deg centers -> full 360 deg
    r_earth = 6371.0088
    earth_area_km2 = 4.0 * np.pi * r_earth * r_earth

    paths = []
    # 5 annual files (2010..2014): uniform column where OMZ (o2 <= 60) thickness grows linearly:
    # z = [0, 100, 500, 1000] m. Set o2(0)=120, o2(100)=60 (upper=100m exact), o2(500)=20,
    # and o2(1000) chosen so lower crossing is at z_lower = 500 + 50*t -> thick = 400 + 50*t meters!
    # Check: linear from (500, 20) to (1000, c3) hits 60 at z = 500 + 500*(40/(c3-20)) = 500 + d_extra
    # => c3 = 20 + 40 * 500 / d_extra!
    for idx, yr in enumerate(range(2010, 2015)):
        d_extra = 100.0 + 50.0 * idx  # 100, 150, 200, 250, 300 m => total OMZ thickness = 500, 550, 600, 650, 700 m!
        c3 = 20.0 + 40.0 * 500.0 / d_extra
        fp = tmp / f"omz_{yr}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", 4)
            ds.createDimension("lat", len(lats))
            ds.createDimension("lon", len(lons))
            t = ds.createVariable("time", "f8", ("time",))
            t.units = f"years since {yr}-01-01"
            t[:] = [0.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = [0.0, 100.0, 500.0, 1000.0]
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = lats
            lo[:] = lons
            v = ds.createVariable("o2", "f4", ("time", "depth", "lat", "lon"))
            v.units = "umol/kg"
            prof = np.array([120.0, 60.0, 20.0, c3], dtype=np.float32)
            v[0, :, :, :] = np.broadcast_to(prof[:, None, None], (4, len(lats), len(lons)))
        paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    st_g, _, raw_g = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/omz_volume_series",
        {"sessionId": sid, "variable": "o2", "threshold": 60.0, "compare": "le", "mode": "global"},
    )
    assert st_g == 200
    res_g = json.loads(raw_g)
    assert res_g["validCount"] == 5
    # Area must equal exact Earth surface area 4*pi*R^2
    assert res_g["areaKm2"][0] == pytest.approx(earth_area_km2, rel=1e-5)
    # Volume at idx=0 (thickness 0.5 km) and idx=4 (thickness 0.7 km)
    assert res_g["volumeKm3"][0] == pytest.approx(earth_area_km2 * 0.5, rel=1e-4)
    assert res_g["volumeKm3"][4] == pytest.approx(earth_area_km2 * 0.7, rel=1e-4)
    assert len(res_g["inventory"]) == 5 and res_g["inventory"][0] > 0.0
    # Volume trend = +0.05 km/yr * earth_area * 10 yr/decade = +0.5 * earth_area km^3/decade
    assert res_g["volumeTrend"]["slopePerDecade"] == pytest.approx(earth_area_km2 * 0.5, rel=1e-2)
    assert res_g["volumeTrend"]["r2"] == pytest.approx(1.0, abs=1e-4)

    # Exact spherical-cap bbox test: lat [-30, 30] (centers -25..25 => edges -30..30), lon [0, 90] (centers 5..85 => width 90 deg)
    cap_area_km2 = (r_earth ** 2) * np.deg2rad(90.0) * (np.sin(np.deg2rad(30.0)) - np.sin(np.deg2rad(-30.0)))
    st_b, _, raw_b = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/omz_volume_series",
        {
            "sessionId": sid,
            "variable": "o2",
            "threshold": 60.0,
            "compare": "le",
            "mode": "bbox",
            "bbox": [-30.0, 30.0, 0.0, 90.0],
        },
    )
    assert st_b == 200
    res_b = json.loads(raw_b)
    assert res_b["areaKm2"][0] == pytest.approx(cap_area_km2, rel=1e-5)
    assert res_b["volumeKm3"][0] == pytest.approx(cap_area_km2 * 0.5, rel=1e-4)


def test_hovmoller_depth_time_lon_time_lat_time(server_ctx):
    """Verify /api/nc/hovmoller for depth_time (point & global), lon_time (default & antimeridian bbox), and lat_time."""
    tmp = server_ctx["tmp"]
    lats = np.array([-20.0, -5.0, 0.0, 5.0, 20.0], dtype=np.float64)
    lons = np.array([-150.0, -90.0, -30.0, 30.0, 90.0, 150.0], dtype=np.float64)
    depths = np.array([10.0, 100.0, 500.0], dtype=np.float64)

    paths = []
    for ti, yr in enumerate(range(2020, 2024)):
        fp = tmp / f"hov_{yr}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("depth", len(depths))
            ds.createDimension("lat", len(lats))
            ds.createDimension("lon", len(lons))
            t = ds.createVariable("time", "f8", ("time",))
            t.units = f"years since {yr}-01-01"
            t[:] = [0.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = "m"
            dep[:] = depths
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = lats
            lo[:] = lons
            v = ds.createVariable("temp", "f4", ("time", "depth", "lat", "lon"))
            v.units = "degC"
            # Separable value: 100*k + 10*ti + lat + 0.1*lon
            grid = (
                100.0 * np.arange(len(depths))[:, None, None]
                + 10.0 * ti
                + lats[None, :, None]
                + 0.1 * lons[None, None, :]
            )
            v[0] = grid.astype(np.float32)
        paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) depth_time at point (lat=0, lon=150 -> j=2, i=5 => lat+0.1*lon = 15.0)
    st_dt, _, raw_dt = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/hovmoller",
        {"sessionId": sid, "variable": "temp", "kind": "depth_time", "mode": "point", "lat": 0.2, "lon": 149.5},
    )
    assert st_dt == 200
    dt = json.loads(raw_dt)
    assert dt["xAxisName"] == "time" and dt["yAxisName"] == "depth"
    assert len(dt["data"]) == 3 and len(dt["data"][0]) == 4
    # k=1, ti=2 => 100 + 20 + 0 + 15 = 135.0
    assert dt["data"][1][2] == pytest.approx(135.0, abs=1e-3)

    # 2) depth_time global cos(lat)-weighted (symmetric lats & lons => lat and lon terms average to 0!)
    st_dtg, _, raw_dtg = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/hovmoller",
        {"sessionId": sid, "variable": "temp", "kind": "depth_time", "mode": "global", "depthMin": 50.0, "depthMax": 600.0},
    )
    assert st_dtg == 200
    dtg = json.loads(raw_dtg)
    assert dtg["yValues"] == [100.0, 500.0]
    assert dtg["data"][0][3] == pytest.approx(130.0, abs=1e-3)  # k=1 (100), ti=3 (+30)
    assert dtg["data"][1][0] == pytest.approx(200.0, abs=1e-3)  # k=2 (200), ti=0 (+0)

    # 3) lon_time global (equatorial band [-5, 5], symmetric around 0 => lat term cancels!)
    st_lt, _, raw_lt = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/hovmoller",
        {"sessionId": sid, "variable": "temp", "kind": "lon_time", "mode": "global", "depthIdx": 0},
    )
    assert st_lt == 200
    lt = json.loads(raw_lt)
    assert lt["xAxisName"] == "longitude" and lt["yAxisName"] == "time"
    assert len(lt["data"]) == 4 and len(lt["data"][0]) == 6
    # ti=2, lon=150 (col 5) => 0 + 20 + 0 + 15 = 35.0
    assert lt["data"][2][5] == pytest.approx(35.0, abs=1e-3)

    # 4) lon_time antimeridian bbox [lonMin=120, lonMax=-120] -> lons [150, 210(-150+360)]
    st_lta, _, raw_lta = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/hovmoller",
        {
            "sessionId": sid,
            "variable": "temp",
            "kind": "lon_time",
            "mode": "bbox",
            "bbox": [-5.0, 5.0, 120.0, -120.0],
            "depthIdx": 0,
        },
    )
    assert st_lta == 200
    lta = json.loads(raw_lta)
    assert lta["xValues"] == [150.0, 210.0]
    assert lta["data"][0][0] == pytest.approx(15.0, abs=1e-3)   # lon=150
    assert lta["data"][0][1] == pytest.approx(-15.0, abs=1e-3)  # lon=-150

    # 5) lat_time global (zonal mean over symmetric lons => lon term cancels!)
    st_lat, _, raw_lat = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/hovmoller",
        {"sessionId": sid, "variable": "temp", "kind": "lat_time", "mode": "global", "depthIdx": 0},
    )
    assert st_lat == 200
    lat_r = json.loads(raw_lat)
    assert lat_r["xAxisName"] == "time" and lat_r["yAxisName"] == "latitude"
    assert len(lat_r["data"]) == 5 and len(lat_r["data"][0]) == 4
    # lat=+20 (row 4), ti=1 => 0 + 10 + 20 + 0 = 30.0
    assert lat_r["data"][4][1] == pytest.approx(30.0, abs=1e-3)


def test_audit_fix4_export_derived_leading_axis_month_time_depth(server_ctx):
    """Regression for Fix #4: 3D derived .nc export auto-infers month/time/depth axes and supports explicit leadingAxis."""
    import base64

    tmp = server_ctx["tmp"]
    src_p = tmp / "src_4d_leading_axis.nc"
    with nc.Dataset(src_p, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 24)
        ds.createDimension("depth", 4)
        ds.createDimension("lat", 3)
        ds.createDimension("lon", 4)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "months since 2020-01-15"
        t.calendar = "standard"
        t[:] = np.arange(24, dtype=np.float64)
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep.positive = "down"
        dep[:] = [5.0, 50.0, 200.0, 1000.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-10.0, 0.0, 10.0]
        lo[:] = [120.0, 130.0, 140.0, 150.0]
        v = ds.createVariable("o2", "f4", ("time", "depth", "lat", "lon"))
        v.units = "umol/kg"
        v[:] = np.ones((24, 4, 3, 4), dtype=np.float32) * 150.0

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(src_p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) 3D climatology [12, 3, 4] on 4-depth dataset -> auto-inferred leadingAxis="month"
    arr_clim = np.arange(12 * 3 * 4, dtype="<f4").reshape(12, 3, 4)
    out_clim = tmp / "clim_12m.nc"
    st_c, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(out_clim),
            "dataB64": base64.b64encode(arr_clim.tobytes()).decode("ascii"),
            "shape": [12, 3, 4],
            "operation": "climatology",
        },
    )
    assert st_c == 200
    with nc.Dataset(out_clim, "r") as dst:
        assert dst.variables["o2"].dimensions == ("month", "lat", "lon")
        assert np.array_equal(dst.variables["month"][:], np.arange(1, 13))
        assert dst.variables["month"].units == "1"
        assert dst.variables["month"].axis == "T"
        assert dst.variables["month"].standard_name == "time"
        assert dst.variables["month"].long_name == "climatological month"
        assert np.allclose(np.asarray(dst.variables["o2"][:]), arr_clim)

    # 2) 3D anomaly [24, 3, 4] -> auto-inferred leadingAxis="time" copying dataset time values/units
    arr_anom = np.arange(24 * 3 * 4, dtype="<f4").reshape(24, 3, 4) * 0.1
    out_anom = tmp / "anom_24t.nc"
    st_a, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(out_anom),
            "dataB64": base64.b64encode(arr_anom.tobytes()).decode("ascii"),
            "shape": [24, 3, 4],
            "operation": "anomaly",
        },
    )
    assert st_a == 200
    with nc.Dataset(out_anom, "r") as dst:
        assert dst.variables["o2"].dimensions == ("time", "lat", "lon")
        assert np.allclose(dst.variables["time"][:], np.arange(24, dtype=np.float64))
        assert dst.variables["time"].units == "months since 2020-01-15"

    # 3) 3D detrended with nz != len(time) -> fallback time 0..nz-1
    arr_det = np.ones((6, 3, 4), dtype="<f4")
    out_det = tmp / "det_6t.nc"
    st_d, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(out_det),
            "dataB64": base64.b64encode(arr_det.tobytes()).decode("ascii"),
            "shape": [6, 3, 4],
            "operation": "detrended",
        },
    )
    assert st_d == 200
    with nc.Dataset(out_det, "r") as dst:
        assert dst.variables["o2"].dimensions == ("time", "lat", "lon")
        assert np.allclose(dst.variables["time"][:], np.arange(6, dtype=np.float64))

    # 4) Invalid leadingAxis -> 400
    st_bad, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(tmp / "bad_axis.nc"),
            "dataB64": base64.b64encode(arr_det.tobytes()).decode("ascii"),
            "shape": [6, 3, 4],
            "operation": "derived",
            "leadingAxis": "invalid_axis",
        },
    )
    assert st_bad == 400


def test_audit_fix5_json_nan_strict_types_and_export_path_guards(server_ctx):
    """Regression for Fix #5: reject NaN/Infinity JSON, coerce null/bad int types to 400 (never 500),
    reject bool shape & directory/POSIX system export paths."""
    import base64

    tmp = server_ctx["tmp"]
    fp = tmp / "fix5_4d.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 3)
        ds.createDimension("depth", 2)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 3)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "months since 2022-01-15"
        t[:] = [0.0, 1.0, 2.0]
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep[:] = [10.0, 100.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-10.0, 10.0]
        lo[:] = [120.0, 130.0, 140.0]
        v = ds.createVariable("o2", "f4", ("time", "depth", "lat", "lon"))
        v[:] = np.full((3, 2, 2, 3), 120.0, dtype=np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) Raw JSON containing NaN / Infinity must return 400
    for raw_json in (
        f'{{"sessionId": "{sid}", "variable": "o2", "metric": "vertical_mean", "threshold": NaN}}',
        f'{{"sessionId": "{sid}", "variable": "o2", "metric": "vertical_mean", "depthMin": Infinity}}',
        f'{{"sessionId": "{sid}", "variable": "o2", "metric": "vertical_mean", "depthMax": -Infinity}}',
    ):
        conn = http.client.HTTPConnection("127.0.0.1", server_ctx["port"], timeout=10)
        body_b = raw_json.encode("utf-8")
        conn.request(
            "POST",
            "/api/nc/vertical_diag",
            body=body_b,
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(body_b)),
                "X-Browzarr-Token": server_ctx["token"],
            },
        )
        resp = conn.getresponse()
        resp_body = resp.read()
        conn.close()
        assert resp.status == 400
        assert "Non-finite" in resp_body.decode("utf-8", errors="ignore")

    # 2) Explicit null for optional stride/depthIdx must succeed (HTTP 200, never 500!)
    st_rp, _, _ = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/region_profile",
        {"sessionId": sid, "variable": "o2", "mode": "global", "stride": None},
    )
    assert st_rp == 200
    st_vd, _, _ = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/vertical_diag",
        {"sessionId": sid, "variable": "o2", "metric": "vertical_mean", "stride": None},
    )
    assert st_vd == 200
    st_omz, _, _ = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/omz_volume_series",
        {"sessionId": sid, "variable": "o2", "threshold": 200.0, "mode": "global", "stride": None},
    )
    assert st_omz == 200
    st_hov, _, _ = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/hovmoller",
        {"sessionId": sid, "variable": "o2", "kind": "lon_time", "mode": "global", "depthIdx": None, "stride": None},
    )
    assert st_hov == 200
    st_tf, _, _ = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "o2", "mode": "annual", "depthIdx": None, "stride": None},
    )
    assert st_tf == 200

    # 3) Booleans & invalid types for stride/depthIdx/threshold -> 400 (never 500!)
    for endpoint, payload in (
        ("/api/nc/region_profile", {"sessionId": sid, "variable": "o2", "mode": "global", "stride": True}),
        ("/api/nc/vertical_diag", {"sessionId": sid, "variable": "o2", "metric": "vertical_mean", "stride": "bad"}),
        ("/api/nc/omz_volume_series", {"sessionId": sid, "variable": "o2", "threshold": True, "mode": "global"}),
        ("/api/nc/hovmoller", {"sessionId": sid, "variable": "o2", "kind": "lon_time", "mode": "global", "depthIdx": False}),
        ("/api/nc/temporal_field", {"sessionId": sid, "variable": "o2", "mode": "annual", "stride": [1]}),
    ):
        st_b, _, _ = _post(server_ctx["port"], server_ctx["token"], endpoint, payload)
        assert st_b == 400, f"Expected 400 for {endpoint} {payload}, got {st_b}"

    # 4) Bool elements in export_derived_nc shape -> 400
    b64_small = base64.b64encode(np.zeros((2, 3), dtype="<f4").tobytes()).decode("ascii")
    st_bool_sh, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(tmp / "bool_shape.nc"),
            "dataB64": b64_small,
            "shape": [True, 3],
            "operation": "test",
        },
    )
    assert st_bool_sh == 400

    # 5) Existing directory ending in .nc and POSIX system prefixes rejected cleanly
    dir_nc = tmp / "fake_dir.nc"
    dir_nc.mkdir()
    with pytest.raises(ValueError, match="directory"):
        nc_server._validate_safe_export_nc_path(str(dir_nc))
    for sys_p in ("/etc/out.nc", "/usr/local/out.nc", "/bin/out.nc", "/sbin/out.nc", "/System/out.nc", "/Library/out.nc", "/private/etc/out.nc", "/var/db/out.nc"):
        with pytest.raises(ValueError):
            nc_server._validate_safe_export_nc_path(sys_p)


def test_audit_fix6_depth_normalization_region_profile_hovmoller_and_interlevel_extrema(server_ctx):
    """Regression for Fix #6: ROMS negative, CESM cm, and descending depths normalize shallow-to-deep meters
    in region_profile & hovmoller depth_time; vertical_diag handles negative bounds & inter-level min/max_depth."""
    tmp = server_ctx["tmp"]

    def _make_depth_case(fname: str, raw_depths: list[float], dep_unit: str, positive: str, reverse_vals: bool) -> Path:
        fp = tmp / fname
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 2)
            ds.createDimension("depth", 4)
            ds.createDimension("lat", 2)
            ds.createDimension("lon", 2)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = "years since 2020-01-01"
            t[:] = [0.0, 1.0]
            dep = ds.createVariable("depth", "f4", ("depth",))
            dep.units = dep_unit
            dep.positive = positive
            dep[:] = raw_depths
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = [-10.0, 10.0]
            lo[:] = [120.0, 130.0]
            v = ds.createVariable("o2", "f4", ("time", "depth", "lat", "lon"))
            v.units = "umol/kg"
            # Shallow-to-deep true profile at z_m = [0, 100, 300, 600]:
            # t=0: [220, 100, 20, 40]; t=1: [230, 110, 30, 50]
            base = np.array([220.0, 100.0, 20.0, 40.0], dtype=np.float32)
            cube = np.empty((2, 4, 2, 2), dtype=np.float32)
            for ti in range(2):
                prof = (base + 10.0 * ti)[::-1] if reverse_vals else (base + 10.0 * ti)
                cube[ti] = np.broadcast_to(prof[:, None, None], (4, 2, 2))
            v[:] = cube
        return fp

    cases = [
        _make_depth_case("roms_neg.nc", [-600.0, -300.0, -100.0, 0.0], "m", "up", True),
        _make_depth_case("cesm_cm.nc", [0.0, 10000.0, 30000.0, 60000.0], "centimeters", "down", False),
        _make_depth_case("desc_m.nc", [600.0, 300.0, 100.0, 0.0], "m", "down", True),
    ]

    for fp in cases:
        st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
        assert st == 200
        sid = json.loads(raw)["sessionId"]

        # 1) region_profile must return shallow-to-deep positive meters with depthUnit="m"
        st_rp, _, raw_rp = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/region_profile",
            {"sessionId": sid, "variable": "o2", "mode": "global", "timeIdx": 0},
        )
        assert st_rp == 200
        rp = json.loads(raw_rp)
        assert rp["depthUnit"] == "m"
        assert rp["depths"] == [0.0, 100.0, 300.0, 600.0]
        assert rp["values"] == pytest.approx([220.0, 100.0, 20.0, 40.0], abs=1e-3)

        # 2) hovmoller depth_time with [depthMin=50, depthMax=400] -> selects 100 m & 300 m shallow-to-deep
        st_h, _, raw_h = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/hovmoller",
            {
                "sessionId": sid,
                "variable": "o2",
                "kind": "depth_time",
                "mode": "global",
                "depthMin": 50.0,
                "depthMax": 400.0,
            },
        )
        assert st_h == 200
        hv = json.loads(raw_h)
        assert hv["yUnit"] == "m"
        assert hv["yValues"] == [100.0, 300.0]
        assert hv["data"][0] == pytest.approx([100.0, 110.0], abs=1e-3)
        assert hv["data"][1] == pytest.approx([20.0, 30.0], abs=1e-3)

        # 3) vertical_diag inter-level window [120, 280] strictly between 100 m (100) and 300 m (20)
        # Also pass negative bounds (-280, -120) to verify abs() normalization!
        st_min, _, buf_min = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/vertical_diag",
            {
                "sessionId": sid,
                "variable": "o2",
                "metric": "min_depth",
                "depthMin": -280.0,
                "depthMax": -120.0,
                "timeIdx": 0,
            },
        )
        assert st_min == 200
        arr_min = np.frombuffer(buf_min, dtype=np.float32).reshape(2, 2)
        assert np.allclose(arr_min, 280.0, atol=1e-3)

        st_max, _, buf_max = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/vertical_diag",
            {
                "sessionId": sid,
                "variable": "o2",
                "metric": "max_depth",
                "depthMin": 120.0,
                "depthMax": 280.0,
                "timeIdx": 0,
            },
        )
        assert st_max == 200
        arr_max = np.frombuffer(buf_max, dtype=np.float32).reshape(2, 2)
        assert np.allclose(arr_max, 120.0, atol=1e-3)


def test_audit_fix7_climatology_independent_baseline(server_ctx):
    """Regression for Fix #7: independent baselineYearStart/baselineYearEnd works in multi-file climatology."""
    tmp = server_ctx["tmp"]
    paths = []
    # 6 years (2000..2005), 2 months per year (Jan & Jul):
    # 2000..2002: Jan=10, Jul=20
    # 2003..2005: Jan=30, Jul=40
    for yr in range(2000, 2006):
        for mo in (1, 7):
            fp = tmp / f"climbase_{yr}{mo:02d}.nc"
            with nc.Dataset(fp, "w", format="NETCDF4") as ds:
                ds.createDimension("time", 1)
                ds.createDimension("lat", 2)
                ds.createDimension("lon", 2)
                t = ds.createVariable("time", "f8", ("time",))
                t.units = f"days since {yr}-{mo:02d}-15"
                t[:] = [0.0]
                la = ds.createVariable("lat", "f4", ("lat",))
                lo = ds.createVariable("lon", "f4", ("lon",))
                la[:] = [-5.0, 5.0]
                lo[:] = [120.0, 130.0]
                v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
                val = (10.0 if mo == 1 else 20.0) + (0.0 if yr <= 2002 else 20.0)
                v[:] = np.full((1, 2, 2), val, dtype=np.float32)
            paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # Full-period Jan climatology = mean(10,10,10,30,30,30) = 20.0
    st_full, _, buf_full = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "climatology", "targetMonth": 1},
    )
    assert st_full == 200
    assert np.allclose(np.frombuffer(buf_full, dtype=np.float32), 20.0, atol=1e-4)

    # Baseline [2000, 2002] Jan climatology = 10.0 (even when yearStart/yearEnd covers 2000..2005!)
    st_base, hdr_base, buf_base = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "climatology",
            "targetMonth": 1,
            "yearStart": 2000,
            "yearEnd": 2005,
            "baselineYearStart": 2000,
            "baselineYearEnd": 2002,
        },
    )
    assert st_base == 200
    meta_base = json.loads(hdr_base["X-Meta"])
    assert meta_base["baselineYearStart"] == 2000
    assert meta_base["baselineYearEnd"] == 2002
    assert meta_base["baselineCount"] == 3
    assert np.allclose(np.frombuffer(buf_base, dtype=np.float32), 10.0, atol=1e-4)


def test_audit_fix15_omz_volume_series_step_autocap(server_ctx):
    """Regression for Fix #15: omz_volume_series caps excessive timesteps evenly and reports sampledCount."""
    tmp = server_ctx["tmp"]
    fp = tmp / "omz_25steps.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 25)
        ds.createDimension("depth", 3)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "years since 2000-01-01"
        t[:] = np.arange(25, dtype=np.float64)
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep[:] = [0.0, 100.0, 500.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-10.0, 10.0]
        lo[:] = [120.0, 140.0]
        v = ds.createVariable("o2", "f4", ("time", "depth", "lat", "lon"))
        v[:] = np.broadcast_to(np.array([120.0, 40.0, 120.0], dtype=np.float32)[None, :, None, None], (25, 3, 2, 2))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    st_o, _, raw_o = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/omz_volume_series",
        {"sessionId": sid, "variable": "o2", "threshold": 60.0, "mode": "global", "maxSteps": 10},
    )
    assert st_o == 200
    res = json.loads(raw_o)
    assert res["sampledCount"] == 10
    assert res["totalCount"] == 25
    assert len(res["labels"]) == 10
    assert res["labels"][0].startswith("2000")
    assert res["labels"][-1].startswith("2024")


# ==============================================================================
# Audit Regression Tests (P0-1, P0-3, P0-7, P1-2, P1-6..9, P2-1/3/4/5/11/12, P3)
# ==============================================================================


def test_p0_1_seasonal_djf_climatology_anomaly_ignore_monthly_stride(server_ctx):
    """P0-1: 240-step (20yr) DJF/climatology/anomaly with stride=3 must NEVER drop 2/3 of DJF months."""
    tmp = server_ctx["tmp"]
    n_months = 240  # 20 years (2000-01 .. 2019-12)
    fp = tmp / "p0_1_240m.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", n_months)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 2000-01-15"
        t[:] = np.arange(n_months, dtype=np.float64) * (365.25 / 12.0)
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-10.0, 10.0]
        lo[:] = [120.0, 140.0]
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        # Jan=0, Feb=30, Dec=30 (true DJF mean = 20.0; broken [::3] gave Jan-only = 0.0!); other months = 100.0
        arr = np.empty((n_months, 2, 2), dtype=np.float32)
        for ti in range(n_months):
            mo = (ti % 12) + 1
            yr = 2000 + ti // 12
            if mo == 1:
                val = 0.0
            elif mo in (2, 12):
                val = 30.0
            else:
                val = 100.0
            if yr == 2019 and mo == 2:
                val = 40.0  # +10 anomaly on last Feb (mean of 19x30 + 1x40 = 30.5 -> anom = +9.5)
            arr[ti] = val
        v[:] = arr

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) DJF with stride=3 MUST keep all 60 DJF months: (20*0 + 19*30 + 1*40 + 20*30) / 60 = 1210/60 = 20.1667
    st_djf, hdr_djf, buf_djf = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "djf", "stride": 3},
    )
    assert st_djf == 200
    m_djf = json.loads(hdr_djf["X-Meta"])
    assert m_djf["sampledCount"] == 60
    assert np.allclose(np.frombuffer(buf_djf, dtype=np.float32), 1210.0 / 60.0, atol=1e-3)

    # 2) Climatology for Feb with stride=3 MUST keep all 20 Februaries -> mean = 30.5
    st_cl, hdr_cl, buf_cl = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "climatology", "targetMonth": 2, "stride": 3},
    )
    assert st_cl == 200
    assert json.loads(hdr_cl["X-Meta"])["sampledCount"] == 20
    assert np.allclose(np.frombuffer(buf_cl, dtype=np.float32), 30.5, atol=1e-4)

    # 3) Anomaly for 2019-02 (index 19*12 + 1 = 229) with stride=3 MUST use all 20 Februaries -> 40.0 - 30.5 = 9.5
    st_an, hdr_an, buf_an = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "anomaly", "targetTimeIdx": 229, "stride": 3},
    )
    assert st_an == 200
    assert json.loads(hdr_an["X-Meta"])["sampledCount"] == 20
    assert np.allclose(np.frombuffer(buf_an, dtype=np.float32), 9.5, atol=1e-4)


def test_p0_3_point_profile_depth_normalization_cm_and_negative(server_ctx):
    """P0-3: point_profile normalizes cm & negative positive='up' depths to ascending positive-down meters."""
    tmp = server_ctx["tmp"]

    # Case A: POP2 centimeters descending [50000, 10000, 500]
    p_cm = tmp / "pp_cm_desc.nc"
    with nc.Dataset(p_cm, "w", format="NETCDF4") as ds:
        ds.createDimension("depth", 3)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "centimeters below sea surface"
        dep.positive = "down"
        dep[:] = [50000.0, 10000.0, 500.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-5.0, 5.0]
        lo[:] = [120.0, 130.0]
        v = ds.createVariable("temp", "f4", ("depth", "lat", "lon"))
        v.units = "degC"
        # Deep=4, Mid=12, Surface=26
        v[:, 0, 0] = [4.0, 12.0, 26.0]

    # Case B: ROMS negative meters positive="up" [-500, -100, -5]
    p_neg = tmp / "pp_neg_up.nc"
    with nc.Dataset(p_neg, "w", format="NETCDF4") as ds:
        ds.createDimension("depth", 3)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "meters"
        dep.positive = "up"
        dep[:] = [-500.0, -100.0, -5.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-5.0, 5.0]
        lo[:] = [120.0, 130.0]
        v = ds.createVariable("temp", "f4", ("depth", "lat", "lon"))
        v.units = "degC"
        v[:, 0, 0] = [4.0, 12.0, 26.0]

    for fp, exp_raw, exp_raw_u in (
        (p_cm, [500.0, 10000.0, 50000.0], "centimeters below sea surface"),
        (p_neg, [-5.0, -100.0, -500.0], "meters"),
    ):
        st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
        assert st == 200
        sid = json.loads(raw)["sessionId"]
        st_p, _, raw_p = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/point_profile",
            {"sessionId": sid, "variable": "temp", "latIdx": 0, "lonIdx": 0},
        )
        assert st_p == 200
        prof = json.loads(raw_p)
        assert prof["depths"] == [5.0, 100.0, 500.0]
        assert prof["depthUnit"] == "m"
        assert prof["depth_unit"] == "m"
        assert prof["raw_depths"] == exp_raw
        assert prof["raw_depth_unit"] == exp_raw_u
        assert prof["values"] == pytest.approx([26.0, 12.0, 4.0], abs=1e-4)
        assert prof["surfaceVal"] == pytest.approx(26.0, abs=1e-4)
        assert prof["bottomVal"] == pytest.approx(4.0, abs=1e-4)


def test_p0_7_nonblocking_slice_batch_layers_row_slice_and_fast_theilsen_cancel(server_ctx, monkeypatch):
    """P0-7: Streaming batch_layers sizing, non-blocking concurrent /api/nc/slice, row-sliced Theil-Sen reads, and <1s cancel."""
    import time

    # 1) Verify batch_layers scales cleanly for 774-file x 176-layer streaming ops (no 6192 B/voxel collapse!)
    b_mean = nc_server._compute_temporal_batch_layers("annual", "ols", False, 774, 176, 545, 720)
    b_deseas_1deg = nc_server._compute_temporal_batch_layers("trend", "ols_ar1", True, 774, 176, 180, 360)
    b_ar1_halfdeg = nc_server._compute_temporal_batch_layers("trend", "ols_ar1", False, 774, 176, 360, 720)
    assert b_mean >= 16, f"Expected >=16 layers/pass for annual mean, got {b_mean}"
    assert b_deseas_1deg >= 15, f"Expected >=15 layers/pass for 1-deg deseason+AR1, got {b_deseas_1deg}"
    assert b_ar1_halfdeg >= 10, f"Expected >=10 layers/pass for 0.5-deg AR1, got {b_ar1_halfdeg}"

    # 2) Multi-file dataset for concurrent slice non-blocking + row-sliced Theil-Sen + fast cancel
    tmp = server_ctx["tmp"]
    paths = []
    ny, nx = 16, 12
    for m in range(1, 13):
        fp = tmp / f"p0_7_2022{m:02d}.nc"
        with nc.Dataset(fp, "w", format="NETCDF4") as ds:
            ds.createDimension("time", 1)
            ds.createDimension("lat", ny)
            ds.createDimension("lon", nx)
            t = ds.createVariable("time", "f8", ("time",))
            t.units = f"days since 2022-{m:02d}-15"
            t[:] = [0.0]
            la = ds.createVariable("lat", "f4", ("lat",))
            lo = ds.createVariable("lon", "f4", ("lon",))
            la[:] = np.linspace(-30, 30, ny)
            lo[:] = np.linspace(100, 155, nx)
            v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
            v[:] = np.full((1, ny, nx), 15.0 + 0.25 * (m - 1), dtype=np.float32)
        paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # 2a) Row-sliced Theil-Sen reads: force row tiling via tiny _THEIL_SEN_CUBE_MAX_BYTES and spy on counts[lat_ax]!
    observed_lat_counts: list[int] = []
    orig_read_entry = nc_server._read_entry_ds_var

    def spy_read_entry(ent, ds_or_idx, vp, starts, counts, is_coord_full):
        if vp == "sst" and counts is not None and len(counts) == 3:
            observed_lat_counts.append(int(counts[1]))
        return orig_read_entry(ent, ds_or_idx, vp, starts, counts, is_coord_full)

    sl_full, sg_full, _ = nc_server.compute_temporal_field(entry, "sst", "trend", trend_method="theil_sen")
    entry.pop("temporalCache", None)
    monkeypatch.setattr(nc_server, "_THEIL_SEN_CUBE_MAX_BYTES", 12 * 4 * nx * 8)  # forces <=4 rows per tile
    monkeypatch.setattr(nc_server, "_read_entry_ds_var", spy_read_entry)
    sl_tiled, sg_tiled, _ = nc_server.compute_temporal_field(entry, "sst", "trend", trend_method="theil_sen")
    monkeypatch.setattr(nc_server, "_read_entry_ds_var", orig_read_entry)
    assert observed_lat_counts and max(observed_lat_counts) <= 4, f"Expected row-sliced reads <=4 rows, got {observed_lat_counts}"
    np.testing.assert_allclose(sl_tiled, sl_full, rtol=1e-5, atol=1e-5, equal_nan=True)
    np.testing.assert_array_equal(sg_tiled, sg_full)

    # 2b) Concurrent /api/nc/slice stays fast (<200ms) while heavy multi-file temporal job holds I/O loop!
    entered_io = threading.Event()

    def slow_read_entry(ent, ds_or_idx, vp, starts, counts, is_coord_full):
        res = orig_read_entry(ent, ds_or_idx, vp, starts, counts, is_coord_full)
        if vp == "sst" and counts == [1, ny, nx]:
            entered_io.set()
            time.sleep(0.06)
        return res

    entry.pop("temporalCache", None)
    monkeypatch.setattr(nc_server, "_read_entry_ds_var", slow_read_entry)
    st_s, _, raw_s = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field_start",
        {"sessionId": sid, "variable": "sst", "mode": "annual"},
    )
    assert st_s == 200
    jid = json.loads(raw_s)["jobId"]
    assert entered_io.wait(timeout=3.0), "Background temporal job never entered I/O loop"

    t0 = time.perf_counter()
    st_sl, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "sst", "starts": [0, 0, 0], "counts": [1, 2, 2]},
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert st_sl == 200
    assert elapsed_ms < 250.0, f"Concurrent /api/nc/slice stalled for {elapsed_ms:.1f}ms behind temporal job!"

    _post(server_ctx["port"], server_ctx["token"], "/api/nc/temporal_field_cancel", {"jobId": jid})
    monkeypatch.setattr(nc_server, "_read_entry_ds_var", orig_read_entry)

    # 2c) Fast cancel inside _theil_sen_mk_chunk aborts in <1s
    rng = np.random.default_rng(7)
    y_big = rng.normal(size=(80, 12000))
    x_big = np.arange(80, dtype=np.float64) / 12.0
    cancel_flag = {"hit": False, "calls": 0}

    def fast_cancel():
        cancel_flag["calls"] += 1
        if cancel_flag["calls"] >= 2:
            cancel_flag["hit"] = True
            return True
        return False

    t_c0 = time.perf_counter()
    with pytest.raises(nc_server._TemporalCancelledError):
        nc_server._theil_sen_mk_chunk(y_big, x_big, cancel_check=fast_cancel)
    assert (time.perf_counter() - t_c0) < 1.0
    assert cancel_flag["hit"] is True


def test_p1_2_fwl_deseasonalized_df_and_ar1_exact_against_analytic(server_ctx, monkeypatch):
    """P1-2: FWL deseasonalized OLS uses exact df = n - K - 1 (both in-memory & streaming) and rejects n <= K + 2."""
    from scipy import stats as sp_stats

    tmp = server_ctx["tmp"]
    n_months = 24  # 2 years monthly: K = 12, true df = 24 - 12 - 1 = 11 (vs wrong n - 2 = 22!)
    t_yr = np.arange(n_months, dtype=np.float64) / 12.0
    months = (np.arange(n_months) % 12) + 1

    # Construct orthogonal unit-norm noise residual after removing 12 month dummies and linear time
    # Design matrix X = [month dummies (12 cols), t_yr (1 col)] -> rank 13, residual space dim = 11
    X = np.zeros((n_months, 13), dtype=np.float64)
    for m in range(12):
        X[months == (m + 1), m] = 1.0
    X[:, 12] = t_yr
    rng = np.random.default_rng(123)
    raw_noise = rng.normal(size=n_months)
    coef_n, *_ = np.linalg.lstsq(X, raw_noise, rcond=None)
    eps = raw_noise - X @ coef_n
    eps = eps / np.sqrt(np.dot(eps, eps))  # ||eps||^2 = 1.0 exactly

    # Compute exact sxx after FWL month demeaning
    x_fwl = t_yr.copy()
    for mo in range(1, 13):
        idx = months == mo
        x_fwl[idx] -= x_fwl[idx].mean()
    sxx_fwl = float(np.dot(x_fwl, x_fwl))

    # Choose beta so t(df=11) = 2.13 (p_11 = 0.0566 > 0.05 -> NOT sig!) while wrong t(df=22) = 2.13*sqrt(2) = 3.01 (p_22 = 0.0064 < 0.05!)
    # With ||eps||^2 = 1.0: se_11 = sqrt((1/11)/sxx_fwl), so beta = 2.13 * se_11
    se_11 = np.sqrt((1.0 / 11.0) / sxx_fwl)
    beta_border = 2.13 * se_11
    p_exact_11 = float(sp_stats.t.sf(abs(beta_border) / se_11, df=11) * 2.0)
    se_22 = np.sqrt((1.0 / 22.0) / sxx_fwl)
    p_wrong_22 = float(sp_stats.t.sf(abs(beta_border) / se_22, df=22) * 2.0)
    assert p_exact_11 > 0.05 and p_wrong_22 < 0.05

    # Also choose beta_sig so t(df=11) = 2.35 (p_11 = 0.0385 < 0.05 -> SIG!)
    beta_sig = 2.35 * se_11
    assert float(sp_stats.t.sf(abs(beta_sig) / se_11, df=11) * 2.0) < 0.05

    season = 8.0 * np.sin(2.0 * np.pi * (months - 1) / 12.0)
    y_border = 15.0 + season + beta_border * t_yr + eps
    y_sig = 15.0 + season + beta_sig * t_yr + eps
    # Sparse pixel: only 14 finite points across all 12 calendar months (nf = 14 <= K + 2 = 14 -> must be NaN!)
    y_sparse = y_sig.copy()
    y_sparse[14:] = np.nan

    fp = tmp / "p1_2_fwl_24m.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", n_months)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 2020-01-15"
        t[:] = np.arange(n_months, dtype=np.float64) * (365.25 / 12.0)
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-5.0, 5.0]
        lo[:] = [100.0, 110.0]
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"), fill_value=np.float32(np.nan))
        cube = np.full((n_months, 2, 2), np.nan, dtype=np.float32)
        cube[:, 0, 0] = y_border
        cube[:, 0, 1] = y_sig
        cube[:, 1, 0] = y_sparse
        cube[:, 1, 1] = y_sig
        v[:] = cube

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]
    entry = server_ctx["store"].get(sid)

    # Test BOTH in-memory path and streaming multi-pass path (_TREND_CUBE_MAX_BYTES = 1)!
    for cube_cap in (192 * 1024 * 1024, 1):
        entry.pop("temporalCache", None)
        monkeypatch.setattr(nc_server, "_TREND_CUBE_MAX_BYTES", cube_cap)
        sl, sg, meta = nc_server.compute_temporal_field(
            entry, "sst", "trend", deseasonalize=True, trend_method="ols"
        )
        assert meta["deseasonalize"] is True
        assert sl[0, 0] == pytest.approx(beta_border * 10.0, rel=1e-2)
        assert sg[0, 0] == 0, f"Border pixel must NOT be sig with exact df=11 (cube_cap={cube_cap})"
        assert sl[0, 1] == pytest.approx(beta_sig * 10.0, rel=1e-2)
        assert sg[0, 1] == 1, f"Sig pixel must be sig with exact df=11 (cube_cap={cube_cap})"
        assert np.isnan(sl[1, 0]) and sg[1, 0] == 0, "Sparse pixel (n=14 <= K+2) must be rejected as NaN"

        # AR(1) deseasonalized path also runs cleanly and respects df = max(1, n_eff - K - 1)
        entry.pop("temporalCache", None)
        sl_ar, sg_ar, _ = nc_server.compute_temporal_field(
            entry, "sst", "trend", deseasonalize=True, trend_method="ols_ar1"
        )
        assert sl_ar[0, 0] == pytest.approx(beta_border * 10.0, rel=1e-2)
        assert sg_ar[0, 0] == 0
        assert np.isnan(sl_ar[1, 0])


def test_p1_6_closed_periodic_longitude_seam_exact_global_area():
    """P1-6: Closed periodic longitude seam (nx=361, -180..+180 or 0..360) equals 4*pi*R^2 to <1e-4."""
    r_earth = nc_server._EARTH_RADIUS_KM
    exact_area = 4.0 * np.pi * r_earth * r_earth

    # Closed periodic 1-deg grid: ny=181 (-90..+90), nx=361 (-180..+180)
    lats_181 = np.linspace(-90.0, 90.0, 181)
    lons_361 = np.linspace(-180.0, 180.0, 361)
    area_361 = float(nc_server._spherical_cell_area_km2(lats_181, lons_361).sum())
    assert area_361 == pytest.approx(exact_area, rel=1e-6)

    # Closed periodic 5-deg grid: nx=73 (0..360) — old bug had +1.39% bias!
    lats_37 = np.linspace(-90.0, 90.0, 37)
    lons_73 = np.linspace(0.0, 360.0, 73)
    area_73 = float(nc_server._spherical_cell_area_km2(lats_37, lons_73).sum())
    assert area_73 == pytest.approx(exact_area, rel=1e-6)

    # Open periodic grid: nx=360 (0.5..359.5) stays exact too!
    lats_180 = np.linspace(-89.5, 89.5, 180)
    lons_360 = np.linspace(0.5, 359.5, 360)
    area_360 = float(nc_server._spherical_cell_area_km2(lats_180, lons_360).sum())
    assert area_360 == pytest.approx(exact_area, rel=1e-6)


def test_p1_7_hovmoller_flipy_lat_time_and_0_360_cross_zero_lon_time(server_ctx):
    """P1-7: Hovmoller flips descending lat_time so North is at top & stitches 0..360 cross-0° lon_time."""
    tmp = server_ctx["tmp"]
    lats_desc = np.array([40.0, 20.0, 0.0, -20.0, -40.0], dtype=np.float64)  # descending flipY!
    lons_360 = np.arange(5.0, 360.0, 10.0, dtype=np.float64)  # 36 points: 5, 15, ..., 355

    fp = tmp / "hov_flipy_0360.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 3)
        ds.createDimension("lat", len(lats_desc))
        ds.createDimension("lon", len(lons_360))
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "years since 2020-01-01"
        t[:] = [0.0, 1.0, 2.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = lats_desc
        lo[:] = lons_360
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        # Value = lat + 0.1 * signed_lon_180 + 10 * t
        lon_signed = np.where(lons_360 >= 180.0, lons_360 - 360.0, lons_360)
        for ti in range(3):
            v[ti] = (lats_desc[:, None] + 0.1 * lon_signed[None, :] + 10.0 * ti).astype(np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) lat_time on descending lat grid -> yValues strictly ascending [-40..+40], North (+40) at top (row -1)!
    st_lat, _, raw_lat = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/hovmoller",
        {"sessionId": sid, "variable": "sst", "kind": "lat_time", "mode": "global"},
    )
    assert st_lat == 200
    lat_r = json.loads(raw_lat)
    assert lat_r["yValues"] == [-40.0, -20.0, 0.0, 20.0, 40.0]
    assert lat_r["data"][0][0] == pytest.approx(-40.0, abs=1e-3)   # South at index 0
    assert lat_r["data"][-1][0] == pytest.approx(40.0, abs=1e-3)   # North at top index -1
    assert lat_r["data"][-1][2] == pytest.approx(60.0, abs=1e-3)   # North + 20 (t=2)

    # 2) lon_time on 0..360 grid crossing 0° via BOTH [-30, 30] AND [330, 30]!
    for lon_min, lon_max in ((-30.0, 30.0), (330.0, 30.0)):
        st_lo, _, raw_lo = _post(
            server_ctx["port"],
            server_ctx["token"],
            "/api/nc/hovmoller",
            {
                "sessionId": sid,
                "variable": "sst",
                "kind": "lon_time",
                "mode": "bbox",
                "bbox": [-5.0, 5.0, lon_min, lon_max],
            },
        )
        assert st_lo == 200
        lo_r = json.loads(raw_lo)
        # West [335, 345, 355] -> [-25, -15, -5] on LEFT; East [5, 15, 25] on RIGHT!
        assert lo_r["xValues"] == [-25.0, -15.0, -5.0, 5.0, 15.0, 25.0]
        # At t=0, lat=0: value = 0.1 * signed_lon -> [-2.5, -1.5, -0.5, 0.5, 1.5, 2.5]
        assert lo_r["data"][0] == pytest.approx([-2.5, -1.5, -0.5, 0.5, 1.5, 2.5], abs=1e-3)


def test_p1_8_period_mean_anomaly_and_strict_empty_baseline_400(server_ctx):
    """P1-8: targetYearStart/targetYearEnd period-mean anomaly & HTTP 400 when target month has 0 baseline records."""
    tmp = server_ctx["tmp"]
    paths = []
    # 2000..2002: ONLY Jan & Feb (NO July!); 2003..2005: Jan, Feb & Jul
    for yr in range(2000, 2006):
        mos = (1, 2) if yr <= 2002 else (1, 2, 7)
        for mo in mos:
            fp = tmp / f"p1_8_{yr}{mo:02d}.nc"
            with nc.Dataset(fp, "w", format="NETCDF4") as ds:
                ds.createDimension("time", 1)
                ds.createDimension("lat", 2)
                ds.createDimension("lon", 2)
                t = ds.createVariable("time", "f8", ("time",))
                t.units = f"days since {yr}-{mo:02d}-15"
                t[:] = [0.0]
                la = ds.createVariable("lat", "f4", ("lat",))
                lo = ds.createVariable("lon", "f4", ("lon",))
                la[:] = [-5.0, 5.0]
                lo[:] = [120.0, 130.0]
                v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
                base = {1: 10.0, 2: 12.0, 7: 25.0}[mo]
                shift = 4.0 if yr >= 2003 else 0.0
                v[:] = np.full((1, 2, 2), base + shift, dtype=np.float32)
            paths.append(str(fp))

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": paths})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) Period-mean anomaly using targetYearStart/targetYearEnd + baselineYearStart/baselineYearEnd + targetMonth=1 -> exact +4.0!
    st1, hdr1, buf1 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "anomaly",
            "targetMonth": 1,
            "targetYearStart": 2003,
            "targetYearEnd": 2005,
            "baselineYearStart": 2000,
            "baselineYearEnd": 2002,
        },
    )
    assert st1 == 200
    m1 = json.loads(hdr1["X-Meta"])
    assert m1["targetYearStart"] == 2003 and m1["targetYearEnd"] == 2005
    assert m1["baselineYearStart"] == 2000 and m1["baselineYearEnd"] == 2002
    assert np.allclose(np.frombuffer(buf1, dtype=np.float32), 4.0, atol=1e-4)

    # 2) Single-step July anomaly (2003-07 -> index 6+2=8) against 2000..2002 baseline (which has 0 Julys!) MUST return HTTP 400!
    st2, _, raw2 = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "anomaly",
            "targetTimeIdx": 8,
            "baselineYearStart": 2000,
            "baselineYearEnd": 2002,
        },
    )
    assert st2 == 400
    assert "cross-season" in raw2.decode("utf-8", errors="ignore").lower() or "baseline" in raw2.decode("utf-8", errors="ignore").lower()


def test_p1_9_export_derived_sliced_coords_month_cf_reopen_and_var_collision(server_ctx):
    """P1-9: export_derived_nc supports latVals/lonVals/zVals, 3D month CF reopen as time axis, and var collision guard."""
    import base64

    tmp = server_ctx["tmp"]
    src_p = tmp / "p1_9_src.nc"
    with nc.Dataset(src_p, "w", format="NETCDF4") as ds:
        ds.createDimension("depth", 4)
        ds.createDimension("lat", 8)
        ds.createDimension("lon", 10)
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep[:] = [5.0, 50.0, 200.0, 1000.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = np.linspace(-35, 35, 8)
        lo[:] = np.linspace(100, 190, 10)
        v = ds.createVariable("o2", "f4", ("depth", "lat", "lon"))
        v[:] = np.ones((4, 8, 10), dtype=np.float32) * 180.0
        # Also create a variable named "p_value" to test safe_var collision guard
        vp = ds.createVariable("p_value", "f4", ("lat", "lon"))
        vp[:] = np.ones((8, 10), dtype=np.float32) * 0.01

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(src_p)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) Sliced/coarsened 3D export using latVals, lonVals, zVals smaller than source (4x8x10 -> 2x4x5)!
    sub3d = np.arange(40, dtype="<f4").reshape(2, 4, 5)
    out_sliced = tmp / "derived_sliced_coarsened.nc"
    st_s, _, raw_s = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(out_sliced),
            "dataB64": base64.b64encode(sub3d.tobytes()).decode("ascii"),
            "shape": [2, 4, 5],
            "latVals": [-20.0, -5.0, 5.0, 20.0],
            "lonVals": [110.0, 130.0, 150.0, 170.0, 190.0],
            "zVals": [50.0, 200.0],
            "operation": "trend_theil_sen",
            "effectiveSampledCount": 160,
            "mkVarianceMethod": "independent_months",
        },
    )
    assert st_s == 200
    with nc.Dataset(out_sliced, "r") as dst:
        assert np.allclose(dst.variables["lat"][:], [-20.0, -5.0, 5.0, 20.0])
        assert np.allclose(dst.variables["lon"][:], [110.0, 130.0, 150.0, 170.0, 190.0])
        assert np.allclose(dst.variables["depth"][:], [50.0, 200.0])
        assert int(dst.effective_sampled_count) == 160
        assert dst.mk_variance_method == "independent_months"

    # 2) 3D month climatology export -> reopen in Pelagic -> recognized as time axis!
    clim12 = np.arange(12 * 4 * 5, dtype="<f4").reshape(12, 4, 5)
    out_mo = tmp / "derived_month_cf.nc"
    st_m, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "o2",
            "outPath": str(out_mo),
            "dataB64": base64.b64encode(clim12.tobytes()).decode("ascii"),
            "shape": [12, 4, 5],
            "latVals": [-20.0, -5.0, 5.0, 20.0],
            "lonVals": [110.0, 130.0, 150.0, 170.0, 190.0],
            "operation": "climatology",
        },
    )
    assert st_m == 200
    st_reopen, _, raw_ro = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(out_mo)})
    assert st_reopen == 200
    sid_ro = json.loads(raw_ro)["sessionId"]
    ent_ro = server_ctx["store"].get(sid_ro)
    _la_ax, _lo_ax, t_ax, _d_ax, _, _, dims_ro = nc_server._find_spatial_axes(ent_ro, "o2")
    assert dims_ro == ["month", "lat", "lon"]
    assert t_ax == 0, f"Expected reopened 3D month axis to be recognized as time_ax=0, got {t_ax}"

    # 3) Reserved variable name collision guard ("p_value" -> "p_value_derived")
    arr2 = np.ones((8, 10), dtype="<f4")
    out_col = tmp / "derived_collision.nc"
    st_col, _, raw_col = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/export_derived_nc",
        {
            "sessionId": sid,
            "variable": "p_value",
            "outPath": str(out_col),
            "dataB64": base64.b64encode(arr2.tobytes()).decode("ascii"),
            "shape": [8, 10],
            "operation": "derived",
        },
    )
    assert st_col == 200
    assert json.loads(raw_col)["variable"] == "p_value_derived"


def test_p2_1_descriptive_cf_depth_units_and_mixed_sign_positive_up():
    """P2-1 & P3: Descriptive CF depth unit regexes and mixed-sign positive='up' handling."""
    raw = np.array([100.0, 500.0], dtype=np.float64)
    cases = [
        ("centimeters below sea surface", 0.01, [1.0, 5.0]),
        ("centimetres_below_surface", 0.01, [1.0, 5.0]),
        ("decimeters", 0.1, [10.0, 50.0]),
        ("dm", 0.1, [10.0, 50.0]),
        ("millimeters below mean sea level", 0.001, [0.1, 0.5]),
        ("kilometres", 1000.0, [100000.0, 500000.0]),
        ("decibars (dbar)", 1.0, [100.0, 500.0]),
        ("hectopascals", 0.01, [1.0, 5.0]),
        ("hPa", 0.01, [1.0, 5.0]),
        ("pascals", 1e-4, [0.01, 0.05]),
        ("Pa", 1e-4, [0.01, 0.05]),
        ("meters", 1.0, [100.0, 500.0]),
    ]
    for unit_s, exp_scale, exp_z in cases:
        zm, _ord, sc = nc_server._depths_to_meters_and_order(raw, unit_s, "down")
        assert sc == pytest.approx(exp_scale, rel=1e-9), f"Scale mismatch for {unit_s}"
        assert np.allclose(zm, exp_z, rtol=1e-6), f"Converted depths mismatch for {unit_s}"

    # Mixed-sign positive="up" (e.g. ocean elevation +2m above sea level down to -500m)
    zm_mix, ord_mix, _ = nc_server._depths_to_meters_and_order(np.array([-500.0, -100.0, 0.0, 2.0]), "m", "up")
    assert np.allclose(zm_mix, [-2.0, 0.0, 100.0, 500.0])
    assert list(ord_mix) == [3, 2, 1, 0]

    # All-non-negative positive="up" (height above ground) must stay positive!
    zm_h, _ord_h, _ = nc_server._depths_to_meters_and_order(np.array([0.0, 100.0, 500.0]), "m", "up")
    assert np.allclose(zm_h, [0.0, 100.0, 500.0])


def test_p2_3_and_p2_4_epoch_overlap_guard_and_theilsen_effective_count(server_ctx):
    """P2-3 & P2-4: Epoch overlapWarning + <2 file guard; Theil-Sen effectiveSampledCount=160 & mkVarianceMethod."""
    tmp = server_ctx["tmp"]
    fp = tmp / "p2_34_200m.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 200)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "days since 2000-01-15"
        t[:] = np.arange(200, dtype=np.float64) * (365.25 / 12.0)
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-5.0, 5.0]
        lo[:] = [120.0, 130.0]
        v = ds.createVariable("sst", "f4", ("time", "lat", "lon"))
        vals = 15.0 + 0.2 * (np.arange(200, dtype=np.float64) / 12.0)
        v[:] = np.broadcast_to(vals[:, None, None], (200, 2, 2)).astype(np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # 1) Overlapping epochs -> overlapWarning == True
    st_ov, hdr_ov, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "epoch_diff",
            "epochAStart": 2000,
            "epochAEnd": 2005,
            "epochBStart": 2004,
            "epochBEnd": 2009,
        },
    )
    assert st_ov == 200
    assert json.loads(hdr_ov["X-Meta"])["overlapWarning"] is True

    # 2) Disjoint epochs -> overlapWarning == False
    st_dj, hdr_dj, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "epoch_diff",
            "epochAStart": 2000,
            "epochAEnd": 2003,
            "epochBStart": 2005,
            "epochBEnd": 2008,
        },
    )
    assert st_dj == 200
    assert json.loads(hdr_dj["X-Meta"])["overlapWarning"] is False

    # 3) Epoch with <2 matching steps (e.g. targetMonth=1 in single year 2000 -> 1 step) -> HTTP 400!
    st_bad, _, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {
            "sessionId": sid,
            "variable": "sst",
            "mode": "epoch_diff",
            "targetMonth": 1,
            "epochAStart": 2000,
            "epochAEnd": 2000,
            "epochBStart": 2005,
            "epochBEnd": 2008,
        },
    )
    assert st_bad == 400

    # 4) Theil-Sen on T=200 reports sampledCount=200, effectiveSampledCount=160, totalFiles=1, mkVarianceMethod="independent_months"
    st_ts, hdr_ts, _ = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/temporal_field",
        {"sessionId": sid, "variable": "sst", "mode": "trend", "trendMethod": "theil_sen", "deseasonalize": True},
    )
    assert st_ts == 200
    m_ts = json.loads(hdr_ts["X-Meta"])
    assert m_ts["sampledCount"] == 200
    assert m_ts["effectiveSampledCount"] == 160
    assert m_ts["totalFiles"] == 1
    assert m_ts["mkVarianceMethod"] == "independent_months"


def test_p2_5_region_profile_single_point_exact_no_bleeding(server_ctx):
    """P2-5: region_profile with singlePoint=True picks strictly 1 nearest cell across epochs with stds=[None,...]."""
    tmp = server_ctx["tmp"]
    fp = tmp / "p2_5_single_pt.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 3)
        ds.createDimension("depth", 3)
        ds.createDimension("lat", 4)
        ds.createDimension("lon", 4)
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "years since 2020-01-01"
        t[:] = [0.0, 1.0, 2.0]
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep[:] = [10.0, 100.0, 500.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        # Tightly spaced non-uniform grid where small bbox would bleed across 2-4 cells!
        la[:] = [0.0, 0.2, 0.4, 2.0]
        lo[:] = [120.0, 120.2, 120.4, 122.0]
        v = ds.createVariable("o2", "f4", ("time", "depth", "lat", "lon"))
        arr = np.full((3, 3, 4, 4), 999.0, dtype=np.float32)  # neighbors = 999!
        # Exact target cell (iy=1 -> lat=0.2, ix=1 -> lon=120.2): [200, 100, 50] + 10*t
        for ti in range(3):
            arr[ti, :, 1, 1] = [200.0 + 10.0 * ti, 100.0 + 10.0 * ti, 50.0 + 10.0 * ti]
        v[:] = arr

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    st_p, _, raw_p = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/region_profile",
        {
            "sessionId": sid,
            "variable": "o2",
            "singlePoint": True,
            "pointLat": 0.22,
            "pointLon": 120.18,
            "yearStart": 2020,
            "yearEnd": 2022,
        },
    )
    assert st_p == 200
    rp = json.loads(raw_p)
    assert rp["totalCells"] == 1
    assert rp["stepCount"] == 3
    assert rp["validCounts"] == [1, 1, 1]
    assert rp["stds"] == [None, None, None]
    # Zero bleeding from 999.0 neighbors! Exact epoch mean across t=0,1,2 is +10.0 -> [210, 110, 60]
    assert rp["values"] == pytest.approx([210.0, 110.0, 60.0], abs=1e-4)


def test_p2_11_non_uniform_dlat_area_weighting(server_ctx):
    """P2-11: Non-uniform stretched latitude grid uses true cos(lat)*|dlat|*dlon area weights."""
    tmp = server_ctx["tmp"]
    # Dense equatorial cluster (spacing 1 deg) vs sparse mid-latitude (spacing 20 deg)
    lats = np.array([0.0, 1.0, 2.0, 3.0, 20.0, 40.0, 60.0], dtype=np.float64)
    lons = np.array([100.0, 120.0], dtype=np.float64)
    vals_lat = np.array([30.0, 30.0, 30.0, 30.0, 20.0, 10.0, 0.0], dtype=np.float64)

    fp = tmp / "p2_11_stretched.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 2)
        ds.createDimension("depth", 1)
        ds.createDimension("lat", len(lats))
        ds.createDimension("lon", len(lons))
        t = ds.createVariable("time", "f8", ("time",))
        t.units = "years since 2020-01-01"
        t[:] = [0.0, 1.0]
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep[:] = [5.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = lats
        lo[:] = lons
        v = ds.createVariable("sst", "f4", ("time", "depth", "lat", "lon"))
        v[:] = np.broadcast_to(vals_lat[None, None, :, None], (2, 1, len(lats), len(lons))).astype(np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    dlat = nc_server._lat_edge_widths_deg(lats)
    w_true = np.cos(np.deg2rad(lats)) * dlat
    expected_true = float(np.dot(vals_lat, w_true) / np.sum(w_true))
    w_naive = np.cos(np.deg2rad(lats))
    naive_wrong = float(np.dot(vals_lat, w_naive) / np.sum(w_naive))
    assert abs(expected_true - naive_wrong) > 5.0  # Huge difference on stretched grid!

    st_rp, _, raw_rp = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/region_profile",
        {"sessionId": sid, "variable": "sst", "mode": "global", "timeIdx": 0},
    )
    assert st_rp == 200
    assert json.loads(raw_rp)["values"][0] == pytest.approx(expected_true, abs=1e-3)

    st_rt, _, raw_rt = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/region_timeseries",
        {"sessionId": sid, "variable": "sst", "mode": "global", "depthIdx": 0},
    )
    assert st_rt == 200
    assert json.loads(raw_rt)["values"][0] == pytest.approx(expected_true, abs=1e-3)

    st_rs, _, raw_rs = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/region_stats",
        {"sessionId": sid, "variable": "sst", "latMin": -90.0, "latMax": 90.0, "lonMin": -180.0, "lonMax": 180.0},
    )
    assert st_rs == 200
    assert json.loads(raw_rs)["mean"] == pytest.approx(expected_true, abs=1e-3)


def test_p2_12_cancel_drops_payload_immediately_and_p3_math_polish(server_ctx):
    """P2-12 & P3: Cancel immediately frees payload; smooth _t_crit_95 >120; vertical_diag zLo==zHi & all-NaN."""
    from scipy import stats as sp_stats

    # 1) P2-12: Cancelling even a freshly completed job immediately drops its result payload
    fake_jid = "test_cancel_drop_payload_123"
    big_dummy = np.zeros((16, 16), dtype=np.float32)
    with nc_server._TEMPORAL_JOBS_LOCK:
        nc_server._TEMPORAL_JOBS[fake_jid] = {
            "jobId": fake_jid,
            "status": "done",
            "cancel": False,
            "result": (big_dummy, None, {"mode": "annual"}),
            "payload": big_dummy,
            "updatedAt": 0.0,
        }
    st_c, _, _ = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/temporal_field_cancel", {"jobId": fake_jid}
    )
    assert st_c == 200
    with nc_server._TEMPORAL_JOBS_LOCK:
        job_after = nc_server._TEMPORAL_JOBS.pop(fake_jid, None)
    assert job_after is not None
    assert job_after["result"] is None
    assert job_after["payload"] is None
    assert job_after["status"] == "cancelled"

    # 2) P3: Smooth _t_crit_95 above df=120 matches scipy.stats.t.ppf(0.975, df) cleanly with no step jump
    prev_val = nc_server._t_crit_95(120)
    for df_v in (121, 150, 250, 500, 2000):
        got = nc_server._t_crit_95(df_v)
        exp = float(sp_stats.t.ppf(0.975, df_v))
        assert got < prev_val, f"_t_crit_95 not strictly decreasing at df={df_v}"
        assert got == pytest.approx(exp, abs=1e-4)
        prev_val = got

    # 3) P3: Relative SE threshold handles tiny 1e-16-scale linear & noisy series without false zeroing
    xs_tiny = [float(i) for i in range(10)]
    ys_tiny = [1e-16 * x + 1e-18 * ((-1) ** i) for i, x in enumerate(xs_tiny)]
    tr_tiny = nc_server._compute_ols_trend(xs_tiny, ys_tiny)
    assert tr_tiny is not None
    assert tr_tiny["slopePerYear"] == pytest.approx(1e-16, rel=1e-2)
    assert tr_tiny["pValue"] < 1e-6
    # Pure alternating noise at 1e-16 scale must NOT falsely collapse SE to zero (p must stay non-significant!)
    ys_tiny_noise = [1e-16 * ((-1) ** i) for i in range(10)]
    tr_noise = nc_server._compute_ols_trend(xs_tiny, ys_tiny_noise)
    assert tr_noise is not None
    assert tr_noise["pValue"] > 0.2

    # 4) P3: compute_vertical_diag handles zLo == zHi (inter-level & on-level) and all-NaN cleanly
    tmp = server_ctx["tmp"]
    fp = tmp / "p3_vdiag.nc"
    with nc.Dataset(fp, "w", format="NETCDF4") as ds:
        ds.createDimension("depth", 3)
        ds.createDimension("lat", 2)
        ds.createDimension("lon", 2)
        dep = ds.createVariable("depth", "f4", ("depth",))
        dep.units = "m"
        dep[:] = [0.0, 100.0, 300.0]
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-5.0, 5.0]
        lo[:] = [120.0, 130.0]
        v = ds.createVariable("o2", "f4", ("depth", "lat", "lon"), fill_value=np.float32(np.nan))
        cube = np.full((3, 2, 2), np.nan, dtype=np.float32)
        # (0, 0) linear 200 -> 100 -> 0 (at z=200m, interpolated value = 50.0)
        cube[:, 0, 0] = [200.0, 100.0, 0.0]
        v[:] = cube
        vn = ds.createVariable("allnan", "f4", ("depth", "lat", "lon"), fill_value=np.float32(np.nan))
        vn[:] = np.full((3, 2, 2), np.nan, dtype=np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(fp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # zLo == zHi == 200.0 (strictly between levels 100m and 300m)
    st_vm, _, buf_vm = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/vertical_diag",
        {"sessionId": sid, "variable": "o2", "metric": "vertical_mean", "depthMin": 200.0, "depthMax": 200.0},
    )
    assert st_vm == 200
    vm = np.frombuffer(buf_vm, dtype=np.float32).reshape(2, 2)
    assert vm[0, 0] == pytest.approx(50.0, abs=1e-4)
    assert np.isnan(vm[1, 1])

    st_ci, _, buf_ci = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/vertical_diag",
        {"sessionId": sid, "variable": "o2", "metric": "column_inventory", "depthMin": 200.0, "depthMax": 200.0},
    )
    assert st_ci == 200
    ci = np.frombuffer(buf_ci, dtype=np.float32).reshape(2, 2)
    assert ci[0, 0] == pytest.approx(0.0, abs=1e-5)
    assert np.isnan(ci[1, 1])

    # All-NaN variable returns HTTP 200 with finite JSON metadata and all-NaN raster
    st_an, hdr_an, buf_an = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/vertical_diag",
        {"sessionId": sid, "variable": "allnan", "metric": "vertical_mean"},
    )
    assert st_an == 200
    m_an = json.loads(hdr_an["X-Meta"])
    assert m_an["minVal"] == 0.0 and m_an["maxVal"] == 1.0
    assert np.all(np.isnan(np.frombuffer(buf_an, dtype=np.float32)))






