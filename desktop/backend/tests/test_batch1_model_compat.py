"""Comprehensive Batch-1 numerical model compatibility & compression filter test suite."""
from __future__ import annotations

import http.client
import json
import math
import subprocess
import sys
import threading
from pathlib import Path

import h5py
import hdf5plugin
import netCDF4 as nc
import numpy as np
import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import geo_proj  # noqa: E402
import nc_server  # noqa: E402


@pytest.fixture()
def server_ctx(tmp_path: Path):
    store = nc_server.SessionStore()
    token = "batch1-test-token-789"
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


def _get(port: int, path: str) -> tuple[int, bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    conn.request("GET", path)
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    return resp.status, raw


# ---------------------------------------------------------------------------
# 1. Rotated Latitude-Longitude Projection (CORDEX EUR-11)
# ---------------------------------------------------------------------------

def test_01_rotated_latlon_cordex_eur11_math_and_session_regrid(server_ctx):
    # Canonical CORDEX EUR-11 ground truth:
    # grid_north_pole_latitude = 39.25, grid_north_pole_longitude = -162.0, north_pole_grid_longitude = 0.0
    lat0, lon0 = geo_proj.inv_rotated_latlon(0.0, 0.0, 39.25, -162.0, 0.0)
    assert abs(float(lat0) - 50.75) < 1e-5
    assert abs(float(lon0) - 18.0) < 1e-5

    lat_np, lon_np = geo_proj.inv_rotated_latlon(0.0, 90.0, 39.25, -162.0, 0.0)
    assert abs(float(lat_np) - 39.25) < 1e-5
    assert abs(float(lon_np) - (-162.0)) < 1e-5

    lat_sp, lon_sp = geo_proj.inv_rotated_latlon(0.0, -90.0, 39.25, -162.0, 0.0)
    assert abs(float(lat_sp) - (-39.25)) < 1e-5
    assert abs(float(lon_sp) - 18.0) < 1e-5

    # Non-zero north_pole_grid_longitude: true North Pole sits at (rlon=np_grid_lon, rlat=pole_lat)
    for np_gl in (45.0, 180.0, -30.0):
        la_true_np, _ = geo_proj.inv_rotated_latlon(np_gl, 39.25, 39.25, -162.0, np_gl)
        assert abs(float(la_true_np) - 90.0) < 1e-4
    # At np_grid_lon=180.0, (rlon=0, rlat=0) maps 90 deg south along pole_lon=-162
    la_180, lo_180 = geo_proj.inv_rotated_latlon(0.0, 0.0, 39.25, -162.0, 180.0)
    assert abs(float(la_180) - (-50.75)) < 1e-5
    assert abs(float(lo_180) - (-162.0)) < 1e-5

    # Create real NetCDF4 CORDEX EUR-11 file where rlat/rlon have units="degrees" and NO standard_name
    # (specifically guards against _has_valid_1d_geo_coord short-circuit bug!)
    p = server_ctx["tmp"] / "cordex_eur11.nc"
    ny, nx = 21, 25
    rlat_1d = np.linspace(-10.0, 10.0, ny)
    rlon_1d = np.linspace(-12.0, 12.0, nx)
    xx_r, yy_r = np.meshgrid(rlon_1d, rlat_1d)
    true_lat, true_lon = geo_proj.inv_rotated_latlon(xx_r, yy_r, 39.25, -162.0, 0.0)
    # Analytical field f(lat, lon) = lat + 0.25 * lon
    tas_field = (true_lat + 0.25 * true_lon).astype(np.float32)

    with nc.Dataset(p, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 1)
        ds.createDimension("rlat", ny)
        ds.createDimension("rlon", nx)
        tv = ds.createVariable("time", "f8", ("time",))
        tv[:] = [0.0]
        tv.units = "days since 2020-01-01"
        rlat_v = ds.createVariable("rlat", "f8", ("rlat",))
        rlon_v = ds.createVariable("rlon", "f8", ("rlon",))
        rlat_v[:] = rlat_1d
        rlon_v[:] = rlon_1d
        rlat_v.units = "degrees"
        rlon_v.units = "degrees"
        gm = ds.createVariable("rotated_pole", "i4")
        gm.grid_mapping_name = "rotated_latitude_longitude"
        gm.grid_north_pole_latitude = 39.25
        gm.grid_north_pole_longitude = -162.0
        gm.north_pole_grid_longitude = 0.0
        tas = ds.createVariable("tas", "f4", ("time", "rlat", "rlon"))
        tas[0, :, :] = tas_field
        tas.grid_mapping = "rotated_pole"
        tas.units = "K"

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p)})
    assert st == 200
    info = json.loads(raw)
    sid = info["sessionId"]
    tas_meta = next(m for m in info["fullMetadata"] if m["name"] == "tas")
    assert tas_meta["gridType"] == "curvilinear_regridded"
    assert "CF Rotated Pole (pole=39.25N,-162E)" in tas_meta["attributes"]["pelagic_regridded"]

    lat_id = tas_meta["dims"][-2]["id"]
    lon_id = tas_meta["dims"][-1]["id"]
    _, _, lat_buf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": lat_id})
    _, _, lon_buf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": lon_id})
    t_lat = np.frombuffer(lat_buf, dtype=np.float64)
    t_lon = np.frombuffer(lon_buf, dtype=np.float64)
    # Must span Europe around (50.75N, 18E), NOT unrotated (-10..10, -12..12)!
    assert t_lat.min() > 35.0 and t_lat.max() < 65.0
    assert t_lon.min() > -10.0 and t_lon.max() < 45.0

    st, _, data_buf = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/slice",
        {"sessionId": sid, "variable": "tas", "starts": [0, 0, 0], "counts": [1, t_lat.size, t_lon.size]},
    )
    assert st == 200
    regridded = np.frombuffer(data_buf, dtype=np.float32).reshape(t_lat.size, t_lon.size)
    # Check center pixel near (50.75N, 18E) matches analytical formula within grid spacing tolerance
    iy = int(np.argmin(np.abs(t_lat - 50.75)))
    ix = int(np.argmin(np.abs(t_lon - 18.0)))
    expected_center = float(t_lat[iy] + 0.25 * t_lon[ix])
    assert np.isfinite(regridded[iy, ix])
    assert abs(float(regridded[iy, ix]) - expected_center) < 1.5


# ---------------------------------------------------------------------------
# 2. Geostationary Satellite Projection (GOES-16 ABI + FY-4B / Himawari)
# ---------------------------------------------------------------------------

def test_02_geostationary_both_sweeps_units_and_session_regrid(server_ctx):
    # Exact NOAA GOES-R PUG Vol. 3 Section 5.1.2.8.1 worked example (sweep_axis="x")
    la_pug, lo_pug = geo_proj.inv_geostationary(
        -0.024052, 0.095340, 35786023.0, -75.0,
        sweep_axis="x", semi_major=6378137.0, semi_minor=6356752.31414
    )
    assert abs(float(la_pug) - 33.846162) < 1e-3
    assert abs(float(lo_pug) - (-84.690932)) < 1e-3

    # Nadir accuracy for both sweep axes
    for sw, lon0 in (("x", -75.0), ("y", 140.7), ("y", 104.7)):
        la0, lo0 = geo_proj.inv_geostationary(0.0, 0.0, 35786023.0, lon0, sweep_axis=sw)
        assert abs(float(la0)) < 1e-8
        assert abs(float(lo0) - lon0) < 1e-8

    # Off-limb space pixels return NaN
    la_space, lo_space = geo_proj.inv_geostationary(0.20, 0.0, 35786023.0, -75.0, sweep_axis="x")
    assert np.isnan(la_space) and np.isnan(lo_space)
    la_space_y, lo_space_y = geo_proj.inv_geostationary(0.0, 0.20, 35786023.0, 140.7, sweep_axis="y")
    assert np.isnan(la_space_y) and np.isnan(lo_space_y)

    # Off-nadir sweep="x" vs sweep="y" distinction
    la_x, lo_x = geo_proj.inv_geostationary(0.08, 0.08, 35786023.0, 0.0, sweep_axis="x")
    la_y, lo_y = geo_proj.inv_geostationary(0.08, 0.08, 35786023.0, 0.0, sweep_axis="y")
    assert np.isfinite(la_x) and np.isfinite(la_y)
    assert abs(float(la_x) - float(la_y)) > 0.05
    assert abs(float(lo_x) - float(lo_y)) > 0.05

    # Case A: Real GOES-16 ABI NetCDF4 file (radians axes, sweep_angle_axis="x", includes off-limb corners)
    p_goes = server_ctx["tmp"] / "goes16_abi.nc"
    ny, nx = 25, 25
    x_rad = np.linspace(-0.16, 0.16, nx)
    y_rad = np.linspace(-0.16, 0.16, ny)
    xx, yy = np.meshgrid(x_rad, y_rad)
    lat_g, lon_g = geo_proj.inv_geostationary(xx, yy, 35786023.0, -75.0, sweep_axis="x")
    # Put 280 + 0.5*lat on Earth disc, 999 on space corners
    bt_goes = np.where(np.isfinite(lat_g), 280.0 + 0.5 * lat_g, 999.0).astype(np.float32)

    with nc.Dataset(p_goes, "w", format="NETCDF4") as ds:
        ds.createDimension("y", ny)
        ds.createDimension("x", nx)
        yv = ds.createVariable("y", "f8", ("y",))
        xv = ds.createVariable("x", "f8", ("x",))
        yv[:] = y_rad
        xv[:] = x_rad
        yv.units = "rad"
        xv.units = "rad"
        yv.standard_name = "projection_y_coordinate"
        xv.standard_name = "projection_x_coordinate"
        gm = ds.createVariable("goes_imager_projection", "i4")
        gm.grid_mapping_name = "geostationary"
        gm.perspective_point_height = 35786023.0
        gm.longitude_of_projection_origin = -75.0
        gm.semi_major_axis = 6378137.0
        gm.semi_minor_axis = 6356752.31414
        gm.sweep_angle_axis = "x"
        rad = ds.createVariable("CMI", "f4", ("y", "x"))
        rad[:, :] = bt_goes
        rad.grid_mapping = "goes_imager_projection"

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_goes)})
    assert st == 200
    info = json.loads(raw)
    sid = info["sessionId"]
    cmi_meta = next(m for m in info["fullMetadata"] if m["name"] == "CMI")
    assert cmi_meta["gridType"] == "curvilinear_regridded"
    assert "CF Geostationary (lon0=-75E, sweep=x)" in cmi_meta["attributes"]["pelagic_regridded"]

    h, w = cmi_meta["shape"]
    st, _, buf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": "CMI", "starts": [0, 0], "counts": [h, w]})
    assert st == 200
    grid = np.frombuffer(buf, dtype=np.float32).reshape(h, w)
    # Off-limb corners (999.0) must NEVER leak into the regridded Earth-disc array!
    finite_vals = grid[np.isfinite(grid)]
    assert finite_vals.size > 50
    assert float(finite_vals.max()) < 350.0
    assert np.isnan(grid[0, 0])  # corner outside Earth disc

    # Case B: Real FY-4B / Himawari NetCDF4 file with METERS axes & sweep_angle_axis="y"
    p_fy4 = server_ctx["tmp"] / "fy4b_agri_meters.nc"
    h_fy = 35786000.0
    x_m = np.linspace(-0.10, 0.10, 17) * h_fy
    y_m = np.linspace(-0.10, 0.10, 17) * h_fy
    xx_m, yy_m = np.meshgrid(x_m / h_fy, y_m / h_fy)
    lat_fy, lon_fy = geo_proj.inv_geostationary(xx_m, yy_m, h_fy, 133.0, sweep_axis="y")
    field_fy = (300.0 - 0.4 * np.abs(lat_fy)).astype(np.float32)

    with nc.Dataset(p_fy4, "w", format="NETCDF4") as ds:
        ds.createDimension("y", 17)
        ds.createDimension("x", 17)
        yv = ds.createVariable("y", "f8", ("y",))
        xv = ds.createVariable("x", "f8", ("x",))
        yv[:] = y_m
        xv[:] = x_m
        yv.units = "m"
        xv.units = "m"
        gm = ds.createVariable("geostationary", "i4")
        gm.grid_mapping_name = "geostationary"
        gm.perspective_point_height = h_fy
        gm.longitude_of_projection_origin = 133.0
        gm.sweep_angle_axis = "y"
        gm.semi_major_axis = 6378137.0
        gm.inverse_flattening = 298.257223563
        bt = ds.createVariable("NOMChannel12", "f4", ("y", "x"))
        bt[:, :] = field_fy
        bt.grid_mapping = "geostationary"

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_fy4)})
    assert st == 200
    info_fy = json.loads(raw)
    sid_fy = info_fy["sessionId"]
    ch_meta = next(m for m in info_fy["fullMetadata"] if m["name"] == "NOMChannel12")
    assert ch_meta["gridType"] == "curvilinear_regridded"
    assert "CF Geostationary (lon0=133E, sweep=y)" in ch_meta["attributes"]["pelagic_regridded"]
    lat_id_fy = ch_meta["dims"][-2]["id"]
    lon_id_fy = ch_meta["dims"][-1]["id"]
    _, _, lbuf_fy = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid_fy, "variable": lon_id_fy})
    tlon_fy = np.frombuffer(lbuf_fy, dtype=np.float64)
    # Centered around 133E
    assert 125.0 < float(np.median(tlon_fy)) < 141.0

    # Case C: microradians (`urad`) & km axis units via synthesize_cf_projected_grid
    p_urad = server_ctx["tmp"] / "geos_urad_km.nc"
    with nc.Dataset(p_urad, "w", format="NETCDF4") as ds:
        ds.createDimension("y_u", 5)
        ds.createDimension("x_u", 5)
        ds.createDimension("y_k", 5)
        ds.createDimension("x_k", 5)
        yu = ds.createVariable("y_u", "f8", ("y_u",))
        xu = ds.createVariable("x_u", "f8", ("x_u",))
        yu[:] = np.linspace(-50000.0, 50000.0, 5)  # +/- 0.05 rad in urad
        xu[:] = np.linspace(-50000.0, 50000.0, 5)
        yu.units = "microradians"
        xu.units = "microradians"
        yk = ds.createVariable("y_k", "f8", ("y_k",))
        xk = ds.createVariable("x_k", "f8", ("x_k",))
        yk[:] = np.linspace(-0.05, 0.05, 5) * (h_fy / 1000.0)
        xk[:] = np.linspace(-0.05, 0.05, 5) * (h_fy / 1000.0)
        yk.units = "km"
        xk.units = "km"
        gm = ds.createVariable("geos_crs", "i4")
        gm.grid_mapping_name = "geostationary"
        gm.perspective_point_height = h_fy
        gm.longitude_of_projection_origin = 140.7
        gm.sweep_angle_axis = "y"
        lat_u, lon_u, _ = geo_proj.synthesize_cf_projected_grid(ds, ds, "geos_crs", "y_u", "x_u")
        lat_k, lon_k, _ = geo_proj.synthesize_cf_projected_grid(ds, ds, "geos_crs", "y_k", "x_k")
        assert np.allclose(lat_u, lat_k, atol=1e-6)
        assert np.allclose(lon_u, lon_k, atol=1e-6)
        assert abs(float(lat_u[2, 2])) < 1e-6 and abs(float(lon_u[2, 2]) - 140.7) < 1e-6


# ---------------------------------------------------------------------------
# 3. WRF Native Output (3D XLAT/XLONG, XLAT_U/V, 2D char Times) & Date Formats
# ---------------------------------------------------------------------------

def _make_wrfout_file(path: Path, timestamps: list[bytes], t_offset: float = 0.0) -> Path:
    nt = len(timestamps)
    ny, nx = 14, 16
    lat_2d, lon_2d = np.meshgrid(np.linspace(28.0, 34.0, ny), np.linspace(118.0, 126.0, nx), indexing="ij")
    lat_u_2d, lon_u_2d = np.meshgrid(np.linspace(28.0, 34.0, ny), np.linspace(117.75, 126.25, nx + 1), indexing="ij")
    lat_v_2d, lon_v_2d = np.meshgrid(np.linspace(27.75, 34.25, ny + 1), np.linspace(118.0, 126.0, nx), indexing="ij")

    with nc.Dataset(path, "w", format="NETCDF4") as ds:
        ds.createDimension("Time", nt)
        ds.createDimension("DateStrLen", 19)
        ds.createDimension("south_north", ny)
        ds.createDimension("west_east", nx)
        ds.createDimension("west_east_stag", nx + 1)
        ds.createDimension("south_north_stag", ny + 1)

        times_v = ds.createVariable("Times", "S1", ("Time", "DateStrLen"))
        for i, ts in enumerate(timestamps):
            times_v[i, :] = np.frombuffer(ts, dtype="S1")

        xlat = ds.createVariable("XLAT", "f4", ("Time", "south_north", "west_east"))
        xlong = ds.createVariable("XLONG", "f4", ("Time", "south_north", "west_east"))
        xlat_u = ds.createVariable("XLAT_U", "f4", ("Time", "south_north", "west_east_stag"))
        xlong_u = ds.createVariable("XLONG_U", "f4", ("Time", "south_north", "west_east_stag"))
        xlat_v = ds.createVariable("XLAT_V", "f4", ("Time", "south_north_stag", "west_east"))
        xlong_v = ds.createVariable("XLONG_V", "f4", ("Time", "south_north_stag", "west_east"))
        for ti in range(nt):
            xlat[ti] = lat_2d
            xlong[ti] = lon_2d
            xlat_u[ti] = lat_u_2d
            xlong_u[ti] = lon_u_2d
            xlat_v[ti] = lat_v_2d
            xlong_v[ti] = lon_v_2d

        t2 = ds.createVariable("T2", "f4", ("Time", "south_north", "west_east"))
        t2.coordinates = "XLONG XLAT"
        t2.units = "K"
        u10 = ds.createVariable("U10", "f4", ("Time", "south_north", "west_east_stag"))
        u10.coordinates = "XLONG_U XLAT_U"
        v10 = ds.createVariable("V10", "f4", ("Time", "south_north_stag", "west_east"))
        v10.coordinates = "XLONG_V XLAT_V"
        for ti in range(nt):
            t2[ti] = (295.0 + t_offset + ti * 2.0 + 0.1 * lat_2d).astype(np.float32)
            u10[ti] = np.full((ny, nx + 1), 5.0 + ti, dtype=np.float32)
            v10[ti] = np.full((ny + 1, nx), -3.0 - ti, dtype=np.float32)
    return path


def test_03_wrf_3d_xlat_staggered_times_and_cdo_date_formats(server_ctx):
    p1 = _make_wrfout_file(
        server_ctx["tmp"] / "wrfout_d01_2023-07-01_00_00_00.nc",
        [b"2023-07-01_00:00:00", b"2023-07-01_06:00:00", b"2023-07-01_12:00:00"],
        t_offset=0.0,
    )
    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p1)})
    assert st == 200
    info = json.loads(raw)
    sid = info["sessionId"]

    for vname in ("T2", "U10", "V10"):
        vm = next(m for m in info["fullMetadata"] if m["name"] == vname)
        assert vm["gridType"] == "curvilinear_regridded"
        assert vm["dims"][0]["id"] is not None
        assert "hours since 1970-01-01" in (vm["dims"][0]["units"] or "")

    # Read synthetic Time coordinate & verify exact 6-hourly spacing
    t2_meta = next(m for m in info["fullMetadata"] if m["name"] == "T2")
    t_cid = t2_meta["dims"][0]["id"]
    st, _, tbuf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid, "variable": t_cid})
    assert st == 200
    t_hrs = np.frombuffer(tbuf, dtype=np.float64)
    assert t_hrs.size == 3
    assert np.allclose(np.diff(t_hrs), [6.0, 6.0], atol=1e-6)

    # Verify point TimeSeries & Hovmoller decode WRF Times cleanly
    st, _, ts_raw = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/point_timeseries",
        {"sessionId": sid, "variable": "T2", "latIdx": t2_meta["shape"][1] // 2, "lonIdx": t2_meta["shape"][2] // 2},
    )
    assert st == 200
    ts_res = json.loads(ts_raw)
    assert len(ts_res["values"]) == 3
    assert all(str(lbl).startswith("2023-07-01") for lbl in ts_res["labels"])
    assert ts_res["values"][2] > ts_res["values"][0] + 3.5

    st, _, hov_raw = _post(
        server_ctx["port"],
        server_ctx["token"],
        "/api/nc/hovmoller",
        {
            "sessionId": sid,
            "variable": "T2",
            "kind": "lon_time",
            "mode": "bbox",
            "bbox": [29.0, 33.0, 119.0, 125.0],
        },
    )
    assert st == 200
    hov = json.loads(hov_raw)
    assert hov["ok"] is True
    assert hov["yAxisName"] == "time"
    assert len(hov["yLabels"]) == 3
    assert hov["yLabels"][0].startswith("2023-07-01")

    # Multi-file WRF merge across 2 files
    p2 = _make_wrfout_file(
        server_ctx["tmp"] / "wrfout_d01_2023-07-02_00_00_00.nc",
        [b"2023-07-02_00:00:00", b"2023-07-02_06:00:00"],
        t_offset=10.0,
    )
    st, _, mraw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open_multi", {"paths": [str(p1), str(p2)]})
    assert st == 200
    minfo = json.loads(mraw)
    msid = minfo["sessionId"]
    assert minfo["dateStart"].startswith("2023-07-01")
    assert minfo["dateEnd"].startswith("2023-07-02")
    mt2 = next(m for m in minfo["fullMetadata"] if m["name"] == "T2")
    assert mt2["shape"][0] == 5
    st, _, mtbuf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": msid, "variable": mt2["dims"][0]["id"]})
    assert st == 200
    mt_hrs = np.frombuffer(mtbuf, dtype=np.float64)
    assert mt_hrs.size == 5
    # 2023-07-02_00:00:00 is exactly 24h after 2023-07-01_00:00:00
    assert abs((mt_hrs[3] - mt_hrs[0]) - 24.0) < 1e-6

    # Verify single-timestep WRF file with date-free filename sets detectedTime from Times char array
    p_wrf_single = _make_wrfout_file(
        server_ctx["tmp"] / "wrf_nodate_single.nc",
        [b"2023-09-21_18:00:00"],
        t_offset=1.0,
    )
    st, _, ws_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_wrf_single)})
    assert st == 200
    ws_info = json.loads(ws_raw)
    assert ws_info["detectedTime"]["label"] == "2023-09-21"
    assert ws_info["detectedTime"]["source"] == "time_var"

    # CDO / NCEP / ECMWF numeric date formats: "day as %Y%m%d.%f", "yyyymmdd", "yyyymm"
    lbls_cdo, parts_cdo = nc_server._decode_time_values_with_subday(
        [20230701.0, 20230701.25, 20230702.5], "day as %Y%m%d.%f", "standard"
    )
    assert lbls_cdo == ["2023-07-01", "2023-07-01", "2023-07-02"]
    assert parts_cdo[1] == (2023, 7, 1, 0.25)
    assert parts_cdo[2] == (2023, 7, 2, 0.5)

    assert nc_server._decode_time_values([20240115.0, 20240229.0], "yyyymmdd", None) == ["2024-01-15", "2024-02-29"]
    assert nc_server._decode_time_values([202401.0, 202412.0], "yyyymm", None) == ["2024-01-15", "2024-12-15"]

    # Verify single-file CDO %Y%m%d.%f file sets detectedTime accurately
    p_cdo = server_ctx["tmp"] / "cdo_single.nc"
    with nc.Dataset(p_cdo, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 1)
        ds.createDimension("lat", 4)
        ds.createDimension("lon", 4)
        tv = ds.createVariable("time", "f8", ("time",))
        tv[:] = [20230815.5]
        tv.units = "day as %Y%m%d.%f"
        la = ds.createVariable("lat", "f4", ("lat",))
        lo = ds.createVariable("lon", "f4", ("lon",))
        la[:] = [-10, 0, 10, 20]
        lo[:] = [100, 110, 120, 130]
        la.units = "degrees_north"
        lo.units = "degrees_east"
        v = ds.createVariable("pr", "f4", ("time", "lat", "lon"))
        v[:] = np.ones((1, 4, 4), dtype=np.float32)
    st, _, cdo_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_cdo)})
    assert st == 200
    cdo_info = json.loads(cdo_raw)
    assert cdo_info["detectedTime"]["label"] == "2023-08-15"
    assert cdo_info["detectedTime"]["source"] == "time_var"


# ---------------------------------------------------------------------------
# 4. Modern HDF5 Compression Filters (hdf5plugin Zstd & LZ4)
# ---------------------------------------------------------------------------

def test_04_hdf5plugin_health_zstd_and_lz4_roundtrip(server_ctx):
    st, hraw = _get(server_ctx["port"], "/__health")
    assert st == 200
    health = json.loads(hraw)
    assert health["ok"] is True
    assert isinstance(health.get("hdf5plugin"), str) and len(health["hdf5plugin"]) > 0

    p_comp = server_ctx["tmp"] / "compressed_zstd_lz4.nc"
    ny, nx = 24, 32
    expected_zstd = (np.arange(ny * nx, dtype=np.float32).reshape(ny, nx) * 0.25 + 10.0)
    expected_lz4 = (np.arange(ny * nx, dtype=np.float32).reshape(ny, nx) * -0.1 + 35.0)

    with h5py.File(p_comp, "w") as f:
        lat = f.create_dataset("lat", data=np.linspace(-30.0, 30.0, ny, dtype=np.float32))
        lat.attrs["units"] = "degrees_north"
        lat.make_scale("lat")
        lon = f.create_dataset("lon", data=np.linspace(100.0, 160.0, nx, dtype=np.float32))
        lon.attrs["units"] = "degrees_east"
        lon.make_scale("lon")

        d_zstd = f.create_dataset("temp_zstd", data=expected_zstd, chunks=(8, 8), **hdf5plugin.Zstd(clevel=3))
        d_zstd.dims[0].attach_scale(lat)
        d_zstd.dims[1].attach_scale(lon)

        d_lz4 = f.create_dataset("salt_lz4", data=expected_lz4, chunks=(8, 8), **hdf5plugin.LZ4())
        d_lz4.dims[0].attach_scale(lat)
        d_lz4.dims[1].attach_scale(lon)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_comp)})
    assert st == 200
    sid = json.loads(raw)["sessionId"]

    # Full Zstd slice round-trip
    st, _, zbuf = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid, "variable": "temp_zstd", "starts": [0, 0], "counts": [ny, nx]},
    )
    assert st == 200
    got_zstd = np.frombuffer(zbuf, dtype=np.float32).reshape(ny, nx)
    assert np.allclose(got_zstd, expected_zstd, atol=1e-6)

    # Partial LZ4 sub-slice round-trip
    st, _, lbuf = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid, "variable": "salt_lz4", "starts": [5, 7], "counts": [10, 12]},
    )
    assert st == 200
    got_lz4 = np.frombuffer(lbuf, dtype=np.float32).reshape(10, 12)
    assert np.allclose(got_lz4, expected_lz4[5:15, 7:19], atol=1e-6)


# ---------------------------------------------------------------------------
# 5. NetCDF-4 Sibling Group Coordinate Discovery (NASA/ESA Satellite L2/L3)
# ---------------------------------------------------------------------------

def test_05_netcdf4_sibling_group_coords_auto_and_explicit_paths(server_ctx):
    # Case A: PACE/VIIRS L2 layout WITHOUT coordinates attribute and with separate local dims
    p_pace = server_ctx["tmp"] / "pace_oci_l2.nc"
    ny, nx = 16, 20
    lat2d, lon2d = np.meshgrid(np.linspace(15.0, 30.0, ny), np.linspace(115.0, 135.0, nx), indexing="ij")
    chlor_field = (0.1 + 0.05 * (lat2d - 15.0)).astype(np.float32)

    with nc.Dataset(p_pace, "w", format="NETCDF4") as ds:
        g_geo = ds.createGroup("geolocation_data")
        g_geo.createDimension("lines", ny)
        g_geo.createDimension("pixels", nx)
        lv = g_geo.createVariable("latitude", "f4", ("lines", "pixels"))
        lov = g_geo.createVariable("longitude", "f4", ("lines", "pixels"))
        lv[:] = lat2d
        lov[:] = lon2d
        lv.units = "degrees_north"
        lov.units = "degrees_east"

        g_data = ds.createGroup("geophysical_data")
        g_data.createDimension("number_of_lines", ny)
        g_data.createDimension("pixels_per_line", nx)
        chl = g_data.createVariable("chlor_a", "f4", ("number_of_lines", "pixels_per_line"))
        chl[:] = chlor_field
        chl.units = "mg m^-3"

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_pace)})
    assert st == 200
    info = json.loads(raw)
    sid = info["sessionId"]
    chl_meta = next(m for m in info["fullMetadata"] if m["name"] == "geophysical_data/chlor_a")
    assert chl_meta["gridType"] == "curvilinear_regridded"
    assert "geolocation_data/latitude" in chl_meta["attributes"]["pelagic_regridded"]

    h, w = chl_meta["shape"]
    st, _, buf = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": sid, "variable": "geophysical_data/chlor_a", "starts": [0, 0], "counts": [h, w]},
    )
    assert st == 200
    regrid_chl = np.frombuffer(buf, dtype=np.float32).reshape(h, w)
    assert np.isfinite(regrid_chl).sum() > h * w * 0.8
    assert abs(float(np.nanmean(regrid_chl)) - float(chlor_field.mean())) < 0.15

    # Case B: Explicit relative & absolute CF `coordinates` paths across sibling groups
    p_rel = server_ctx["tmp"] / "swot_relative_coords.nc"
    with nc.Dataset(p_rel, "w", format="NETCDF4") as ds:
        ds.createDimension("num_lines", ny)
        ds.createDimension("num_pixels", nx)
        g_nav = ds.createGroup("nav_extra")
        lv = g_nav.createVariable("lat_swath", "f4", ("num_lines", "num_pixels"))
        lov = g_nav.createVariable("lon_swath", "f4", ("num_lines", "num_pixels"))
        lv[:] = lat2d
        lov[:] = lon2d
        lv.units = "degrees_north"
        lov.units = "degrees_east"

        g_sci = ds.createGroup("science")
        ssh = g_sci.createVariable("ssha", "f4", ("num_lines", "num_pixels"))
        ssh[:] = chlor_field
        ssh.coordinates = "../nav_extra/lat_swath ../nav_extra/lon_swath"
        ssh2 = g_sci.createVariable("ssha_abs", "f4", ("num_lines", "num_pixels"))
        ssh2[:] = chlor_field
        ssh2.coordinates = "/nav_extra/lat_swath /nav_extra/lon_swath"

    st, _, raw_rel = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_rel)})
    assert st == 200
    info_rel = json.loads(raw_rel)
    for vn in ("science/ssha", "science/ssha_abs"):
        vm = next(m for m in info_rel["fullMetadata"] if m["name"] == vn)
        assert vm["gridType"] == "curvilinear_regridded"
        assert "nav_extra/lat_swath" in vm["attributes"]["pelagic_regridded"]

    # Case C: Sibling group with 1D lat/lon axes
    p_1d = server_ctx["tmp"] / "l3_sibling_1d.nc"
    with nc.Dataset(p_1d, "w", format="NETCDF4") as ds:
        g_loc = ds.createGroup("geolocation_data")
        g_loc.createDimension("y", ny)
        g_loc.createDimension("x", nx)
        la1 = g_loc.createVariable("latitude", "f4", ("y",))
        lo1 = g_loc.createVariable("longitude", "f4", ("x",))
        la1[:] = np.linspace(15.0, 30.0, ny)
        lo1[:] = np.linspace(115.0, 135.0, nx)
        la1.units = "degrees_north"
        lo1.units = "degrees_east"

        g_geo = ds.createGroup("geophysical_data")
        g_geo.createDimension("y", ny)
        g_geo.createDimension("x", nx)
        sst = g_geo.createVariable("sst", "f4", ("y", "x"))
        sst[:] = chlor_field

    st, _, raw_1d = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_1d)})
    assert st == 200
    info_1d = json.loads(raw_1d)
    sst_m = next(m for m in info_1d["fullMetadata"] if m["name"] == "geophysical_data/sst")
    assert sst_m["dims"][0]["id"] == "geolocation_data/latitude"
    assert sst_m["dims"][1]["id"] == "geolocation_data/longitude"


# ---------------------------------------------------------------------------
# 6. Universal Companion Grids (NEMO, MOM6, MITgcm 1D), Radians & gridFile/attach_grid
# ---------------------------------------------------------------------------

def test_06_companion_grids_nemo_mom6_mitgcm_radians_and_attach_grid(server_ctx):
    # 6A) NEMO mesh_mask.nc with 3D gphit(t=1, y, x) / glamt(t=1, y, x)
    nemo_dir = server_ctx["tmp"] / "nemo_case"
    nemo_dir.mkdir()
    ny, nx = 14, 18
    lat_n, lon_n = np.meshgrid(np.linspace(-20.0, 20.0, ny), np.linspace(140.0, 180.0, nx), indexing="ij")
    with nc.Dataset(nemo_dir / "mesh_mask.nc", "w", format="NETCDF4") as gds:
        gds.createDimension("t", 1)
        gds.createDimension("y", ny)
        gds.createDimension("x", nx)
        gphit = gds.createVariable("gphit", "f4", ("t", "y", "x"))
        glamt = gds.createVariable("glamt", "f4", ("t", "y", "x"))
        gphit[0] = lat_n
        glamt[0] = lon_n
    nemo_data = nemo_dir / "nemo_tos.nc"
    with nc.Dataset(nemo_data, "w", format="NETCDF4") as ds:
        ds.createDimension("time_counter", 1)
        ds.createDimension("y", ny)
        ds.createDimension("x", nx)
        tc = ds.createVariable("time_counter", "f8", ("time_counter",))
        tc[:] = [0.0]
        tc.units = "days since 2020-01-01"
        tos = ds.createVariable("tos", "f4", ("time_counter", "y", "x"))
        tos[0] = (25.0 - 0.2 * np.abs(lat_n)).astype(np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(nemo_data)})
    assert st == 200
    info_n = json.loads(raw)
    tos_m = next(m for m in info_n["fullMetadata"] if m["name"] == "tos")
    assert tos_m["gridType"] == "curvilinear_regridded"
    assert "mesh_mask.nc" in tos_m["attributes"]["pelagic_regridded"]

    # 6B) MOM6 ocean_static.nc with staggered T (yh, xh) & U (yh, xq) grids
    mom_dir = server_ctx["tmp"] / "mom6_case"
    mom_dir.mkdir()
    lat_m, lon_m = np.meshgrid(np.linspace(10.0, 40.0, ny), np.linspace(-70.0, -30.0, nx), indexing="ij")
    lat_mu, lon_mu = np.meshgrid(np.linspace(10.0, 40.0, ny), np.linspace(-71.0, -29.0, nx + 1), indexing="ij")
    with nc.Dataset(mom_dir / "ocean_static.nc", "w", format="NETCDF4") as gds:
        gds.createDimension("yh", ny)
        gds.createDimension("xh", nx)
        gds.createDimension("xq", nx + 1)
        gds.createVariable("geolat", "f4", ("yh", "xh"))[:] = lat_m
        gds.createVariable("geolon", "f4", ("yh", "xh"))[:] = lon_m
        gds.createVariable("geolat_u", "f4", ("yh", "xq"))[:] = lat_mu
        gds.createVariable("geolon_u", "f4", ("yh", "xq"))[:] = lon_mu
    mom_data = mom_dir / "ocean_daily.nc"
    with nc.Dataset(mom_data, "w", format="NETCDF4") as ds:
        ds.createDimension("time", 1)
        ds.createDimension("yh", ny)
        ds.createDimension("xh", nx)
        ds.createDimension("xq", nx + 1)
        ds.createVariable("time", "f8", ("time",))[:] = [0.0]
        ds.variables["time"].units = "days since 2021-01-01"
        ds.createVariable("tos", "f4", ("time", "yh", "xh"))[0] = (20.0 + 0.1 * lat_m).astype(np.float32)
        ds.createVariable("uo", "f4", ("time", "yh", "xq"))[0] = np.full((ny, nx + 1), 0.5, dtype=np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(mom_data)})
    assert st == 200
    info_m = json.loads(raw)
    for vn in ("tos", "uo"):
        vm = next(m for m in info_m["fullMetadata"] if m["name"] == vn)
        assert vm["gridType"] == "curvilinear_regridded"
        assert "ocean_static.nc" in vm["attributes"]["pelagic_regridded"]

    # 6C) MITgcm grid.nc with 1D YC(Y) / XC(X) axes
    mit_dir = server_ctx["tmp"] / "mitgcm_case"
    mit_dir.mkdir()
    yc_1d = np.linspace(-40.0, 40.0, ny)
    xc_1d = np.linspace(120.0, 200.0, nx)
    with nc.Dataset(mit_dir / "grid.nc", "w", format="NETCDF4") as gds:
        gds.createDimension("Y", ny)
        gds.createDimension("X", nx)
        ycv = gds.createVariable("YC", "f8", ("Y",))
        xcv = gds.createVariable("XC", "f8", ("X",))
        ycv[:] = yc_1d
        xcv[:] = xc_1d
        ycv.units = "degrees_north"
        xcv.units = "degrees_east"
    mit_data = mit_dir / "state.nc"
    with nc.Dataset(mit_data, "w", format="NETCDF4") as ds:
        ds.createDimension("T", 1)
        ds.createDimension("Y", ny)
        ds.createDimension("X", nx)
        ds.createVariable("T", "f8", ("T",))[:] = [0.0]
        ds.variables["T"].units = "seconds since 2020-01-01"
        ds.createVariable("THETA", "f4", ("T", "Y", "X"))[0] = np.full((ny, nx), 15.0, dtype=np.float32)

    st, _, raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(mit_data)})
    assert st == 200
    info_mit = json.loads(raw)
    sid_mit = info_mit["sessionId"]
    th_m = next(m for m in info_mit["fullMetadata"] if m["name"] == "THETA")
    assert th_m["gridType"] == "regular"
    assert th_m["dims"][-2]["units"] == "degrees_north"
    assert th_m["dims"][-1]["units"] == "degrees_east"
    _, _, ybuf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid_mit, "variable": th_m["dims"][-2]["id"]})
    _, _, xbuf = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": sid_mit, "variable": th_m["dims"][-1]["id"]})
    assert np.allclose(np.frombuffer(ybuf, dtype=np.float64), yc_1d, atol=1e-6)
    assert np.allclose(np.frombuffer(xbuf, dtype=np.float64), xc_1d, atol=1e-6)

    # 6D) Safe Radian-to-Degree auto-conversion (unit tests + real embedded 1D & 2D files + tiny-degree guard)
    rad_arr = np.array([-math.pi / 4.0, 0.0, math.pi / 4.0])
    assert np.allclose(nc_server._maybe_radians_to_degrees(rad_arr, "radians", "lat"), [-45.0, 0.0, 45.0])
    assert np.allclose(nc_server._maybe_radians_to_degrees(rad_arr, "", "clon"), [-45.0, 0.0, 45.0])
    # Must NEVER convert irradiance/radiance or tiny regional degree grids near (0, 0)!
    tiny_deg = np.array([-1.5, 0.0, 1.5])
    assert np.allclose(nc_server._maybe_radians_to_degrees(tiny_deg, "degrees_north", "clat"), tiny_deg)
    assert np.allclose(nc_server._maybe_radians_to_degrees(tiny_deg, "degrees_east", "lon"), tiny_deg)
    assert np.allclose(nc_server._maybe_radians_to_degrees(tiny_deg, "W m-2 irradiance", "sw"), tiny_deg)
    assert np.allclose(nc_server._maybe_radians_to_degrees(tiny_deg, "radiance", "rad"), tiny_deg)

    # Real file with 1D radians + tiny degree guard check in live session
    p_rad1d = server_ctx["tmp"] / "embedded_1d_radians.nc"
    with nc.Dataset(p_rad1d, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 10)
        ds.createDimension("lon", 12)
        la = ds.createVariable("lat", "f8", ("lat",))
        lo = ds.createVariable("lon", "f8", ("lon",))
        la[:] = np.deg2rad(np.linspace(-60.0, 60.0, 10))
        lo[:] = np.deg2rad(np.linspace(-120.0, 120.0, 12))
        la.units = "radians"
        lo.units = "radians"
        ds.createVariable("temp", "f4", ("lat", "lon"))[:] = np.ones((10, 12), dtype=np.float32)
    st, _, r_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_rad1d)})
    assert st == 200
    r_info = json.loads(r_raw)
    r_sid = r_info["sessionId"]
    _, _, r_lat_b = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": r_sid, "variable": "lat"})
    _, _, r_lon_b = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": r_sid, "variable": "lon"})
    assert np.allclose(np.frombuffer(r_lat_b, dtype=np.float64), np.linspace(-60.0, 60.0, 10), atol=1e-5)
    assert np.allclose(np.frombuffer(r_lon_b, dtype=np.float64), np.linspace(-120.0, 120.0, 12), atol=1e-5)

    # Real file with 2D ICON-style clat/clon in radians (no units!)
    p_rad2d = server_ctx["tmp"] / "embedded_2d_clon_clat.nc"
    la2_deg, lo2_deg = np.meshgrid(np.linspace(10.0, 50.0, 10), np.linspace(100.0, 150.0, 12), indexing="ij")
    with nc.Dataset(p_rad2d, "w", format="NETCDF4") as ds:
        ds.createDimension("j", 10)
        ds.createDimension("i", 12)
        ds.createVariable("clat", "f8", ("j", "i"))[:] = np.deg2rad(la2_deg)
        ds.createVariable("clon", "f8", ("j", "i"))[:] = np.deg2rad(lo2_deg)
        ds.createVariable("psl", "f4", ("j", "i"))[:] = np.full((10, 12), 1013.0, dtype=np.float32)
    st, _, r2_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_rad2d)})
    assert st == 200
    r2_info = json.loads(r2_raw)
    r2_sid = r2_info["sessionId"]
    psl_m = next(m for m in r2_info["fullMetadata"] if m["name"] == "psl")
    assert psl_m["gridType"] == "curvilinear_regridded"
    _, _, r2_lat_b = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": r2_sid, "variable": psl_m["dims"][-2]["id"]})
    r2_lat = np.frombuffer(r2_lat_b, dtype=np.float64)
    assert abs(float(r2_lat.min()) - 10.0) < 0.5 and abs(float(r2_lat.max()) - 50.0) < 0.5

    # Real file with tiny regional degree grid near (0, 0) MUST stay untouched!
    p_tiny = server_ctx["tmp"] / "tiny_regional_degrees.nc"
    with nc.Dataset(p_tiny, "w", format="NETCDF4") as ds:
        ds.createDimension("lat", 10)
        ds.createDimension("lon", 10)
        la = ds.createVariable("lat", "f8", ("lat",))
        lo = ds.createVariable("lon", "f8", ("lon",))
        la[:] = np.linspace(-1.5, 1.5, 10)
        lo[:] = np.linspace(-2.0, 2.0, 10)
        la.units = "degrees_north"
        lo.units = "degrees_east"
        ds.createVariable("ssh", "f4", ("lat", "lon"))[:] = np.ones((10, 10), dtype=np.float32)
    st, _, t_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(p_tiny)})
    assert st == 200
    t_sid = json.loads(t_raw)["sessionId"]
    _, _, t_lat_b = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": t_sid, "variable": "lat"})
    assert np.allclose(np.frombuffer(t_lat_b, dtype=np.float64), np.linspace(-1.5, 1.5, 10), atol=1e-6)

    # Companion grid stored in radians -> auto-converted to degrees cleanly
    rad_comp_dir = server_ctx["tmp"] / "rad_comp_case"
    rad_comp_dir.mkdir()
    with nc.Dataset(rad_comp_dir / "ocean_grid.nc", "w", format="NETCDF4") as gds:
        gds.createDimension("ny", ny)
        gds.createDimension("nx", nx)
        lv = gds.createVariable("clat", "f8", ("ny", "nx"))
        lov = gds.createVariable("clon", "f8", ("ny", "nx"))
        lv[:] = np.deg2rad(lat_n)
        lov[:] = np.deg2rad(lon_n)
        lv.units = "radians"
        lov.units = "radians"
    rad_comp_data = rad_comp_dir / "field.nc"
    with nc.Dataset(rad_comp_data, "w", format="NETCDF4") as ds:
        ds.createDimension("ny", ny)
        ds.createDimension("nx", nx)
        ds.createVariable("sst", "f4", ("ny", "nx"))[:] = np.full((ny, nx), 22.0, dtype=np.float32)
    st_rc, _, rc_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(rad_comp_data)})
    assert st_rc == 200
    rc_info = json.loads(rc_raw)
    rc_sid = rc_info["sessionId"]
    sst_rc = next(m for m in rc_info["fullMetadata"] if m["name"] == "sst")
    assert sst_rc["gridType"] == "curvilinear_regridded"
    _, _, rc_lat_b = _post(server_ctx["port"], server_ctx["token"], "/api/nc/slice", {"sessionId": rc_sid, "variable": sst_rc["dims"][-2]["id"]})
    rc_lat = np.frombuffer(rc_lat_b, dtype=np.float64)
    assert abs(float(rc_lat.min()) - (-20.0)) < 1.0 and abs(float(rc_lat.max()) - 20.0) < 1.0

    # 6E) Explicit `gridFile` in /api/nc/open AND runtime POST /api/nc/attach_grid
    bare_dir = server_ctx["tmp"] / "bare_data"
    ext_dir = server_ctx["tmp"] / "elsewhere_coords"
    bare_dir.mkdir()
    ext_dir.mkdir()
    bare_data = bare_dir / "model_output.nc"
    custom_grid = ext_dir / "my_custom_coords_xyz.nc"
    bad_grid = ext_dir / "wrong_shape_coords.nc"

    with nc.Dataset(bare_data, "w", format="NETCDF4") as ds:
        ds.createDimension("ny", ny)
        ds.createDimension("nx", nx)
        ds.createVariable("salt", "f4", ("ny", "nx"))[:] = (34.0 + 0.05 * lat_n).astype(np.float32)
    with nc.Dataset(custom_grid, "w", format="NETCDF4") as gds:
        gds.createDimension("ny", ny)
        gds.createDimension("nx", nx)
        gds.createVariable("lat", "f8", ("ny", "nx"))[:] = lat_n
        gds.createVariable("lon", "f8", ("ny", "nx"))[:] = lon_n
    with nc.Dataset(bad_grid, "w", format="NETCDF4") as gds:
        gds.createDimension("ny", 3)
        gds.createDimension("nx", 3)
        gds.createVariable("lat", "f8", ("ny", "nx"))[:] = np.zeros((3, 3))
        gds.createVariable("lon", "f8", ("ny", "nx"))[:] = np.zeros((3, 3))

    # Open with explicit gridFile directly
    st, _, og_raw = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/open",
        {"path": str(bare_data), "gridFile": str(custom_grid)},
    )
    assert st == 200
    og_info = json.loads(og_raw)
    salt_og = next(m for m in og_info["fullMetadata"] if m["name"] == "salt")
    assert salt_og["gridType"] == "curvilinear_regridded"
    assert "my_custom_coords_xyz.nc" in salt_og["attributes"]["pelagic_regridded"]

    # Open bare first (no auto-discovered grid), verify regular -> then attach via POST /api/nc/attach_grid
    st, _, b_raw = _post(server_ctx["port"], server_ctx["token"], "/api/nc/open", {"path": str(bare_data)})
    assert st == 200
    b_info = json.loads(b_raw)
    b_sid = b_info["sessionId"]
    salt_before = next(m for m in b_info["fullMetadata"] if m["name"] == "salt")
    assert salt_before["gridType"] == "regular"

    # Bad gridFile returns 400 and leaves live session intact
    st_bad, _, _ = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/attach_grid",
        {"sessionId": b_sid, "gridFile": str(bad_grid)},
    )
    assert st_bad == 400

    # Valid attach_grid upgrades session cleanly and subsequent slice returns regridded data
    st_att, _, att_raw = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/attach_grid",
        {"sessionId": b_sid, "gridFile": str(custom_grid)},
    )
    assert st_att == 200
    att_info = json.loads(att_raw)
    assert att_info["ok"] is True and att_info["attached"] is True
    salt_after = next(m for m in att_info["fullMetadata"] if m["name"] == "salt")
    assert salt_after["gridType"] == "curvilinear_regridded"
    h_a, w_a = salt_after["shape"]
    st_sl, _, sl_buf = _post(
        server_ctx["port"], server_ctx["token"], "/api/nc/slice",
        {"sessionId": b_sid, "variable": "salt", "starts": [0, 0], "counts": [h_a, w_a]},
    )
    assert st_sl == 200
    arr_a = np.frombuffer(sl_buf, dtype=np.float32).reshape(h_a, w_a)
    assert np.isfinite(arr_a).sum() > h_a * w_a * 0.8


# ---------------------------------------------------------------------------
# 7. Desktop Auto-Updater China Mirror Fallback Security & URL Helpers
# ---------------------------------------------------------------------------

def test_07_desktop_main_js_china_mirror_fallback_security():
    main_js = (BACKEND_DIR.parent / "main.js").read_text(encoding="utf-8")
    assert "https://c6si.com" in main_js
    assert "/pelagic/api/latest-release" in main_js
    assert "mirrorDownloadUrl" in main_js
    assert "mirrorSha256Url" in main_js

    # Execute helper functions directly in Node to verify strict allowlist, path-traversal guard,
    # mirror URL construction, and SHA256SUMS.txt parsing!
    fn_start = main_js.index("const REPO_SLUG")
    fn_end = main_js.index("let currentLang")
    snippet = main_js[fn_start:fn_end]
    node_script = (
        "const path = require('node:path');\n"
        + snippet
        + """
const assert = require('node:assert');
// Allowlist checks
assert.strictEqual(isAllowedUpdateUrl('https://github.com/layne1202/pelagic/releases/download/v0.14.11/Pelagic-Setup-0.14.11-x64.exe'), true);
assert.strictEqual(isAllowedUpdateUrl('https://c6si.com/pelagic/dl/v0.14.11/Pelagic-Setup-0.14.11-x64.exe'), true);
assert.strictEqual(isAllowedUpdateUrl('https://c6si.com/pelagic/dl/v0.14.11/SHA256SUMS.txt'), true);
assert.strictEqual(isAllowedUpdateUrl('http://c6si.com/pelagic/dl/v0.14.11/Pelagic-Setup-0.14.11-x64.exe'), false);
assert.strictEqual(isAllowedUpdateUrl('https://c6si.com/other/Pelagic-Setup-0.14.11-x64.exe'), false);
assert.strictEqual(isAllowedUpdateUrl('https://c6si.com/pelagic/dl/../../evil.exe'), false);
assert.strictEqual(isAllowedUpdateUrl('https://evil.com/pelagic/dl/v0.14.11/Pelagic.exe'), false);

// Mirror URL builder
const m = buildMirrorUrls('v0.14.11', 'Pelagic-Setup-0.14.11-x64.exe');
assert.strictEqual(m.mirrorDownloadUrl, 'https://c6si.com/pelagic/dl/v0.14.11/Pelagic-Setup-0.14.11-x64.exe');
assert.strictEqual(m.mirrorSha256Url, 'https://c6si.com/pelagic/dl/v0.14.11/SHA256SUMS.txt');

// SHA256SUMS.txt parser
const hex = 'a'.repeat(64);
const sums = `${hex}  *Pelagic-Setup-0.14.11-x64.exe\\n${'b'.repeat(64)}  Pelagic-0.14.11-mac-arm64.dmg\\n`;
assert.strictEqual(parseSha256FromSums(sums, 'Pelagic-Setup-0.14.11-x64.exe'), `sha256:${hex}`);
assert.strictEqual(parseSha256FromSums(sums, 'missing.exe'), '');

// Payload normalizer
assert.strictEqual(normalizeReleasesPayload([{ tag_name: 'v1.0.0' }]).length, 1);
assert.strictEqual(normalizeReleasesPayload({ tag_name: 'v1.0.0' }).length, 1);
assert.strictEqual(normalizeReleasesPayload({ release: { tag_name: 'v1.0.0' } }).length, 1);
console.log('MIRROR_HELPERS_OK');
"""
    )
    proc = subprocess.run(["node", "-e", node_script], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"Node check failed: {proc.stderr}"
    assert "MIRROR_HELPERS_OK" in proc.stdout
