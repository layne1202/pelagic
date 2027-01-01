"""
Universal pure-NumPy inverse projection synthesis for NetCDF projected grids:
  - EPA IOAPI-3.1 / CMAQ / MCIP (GDTYP 1=LatLon, 2=LCC, 5=UTM, 6=PolarStereo, 7=Mercator, 9=Albers)
    plus IOAPI TFLAG/SDATE/STIME/TSTEP CF time axis & VGLVLS vertical layer synthesis
  - CF-1.x `grid_mapping` projected grids (lambert_conformal_conic, polar_stereographic,
    mercator, albers_conical_equal_area, transverse_mercator, lambert_azimuthal_equal_area,
    sinusoidal, rotated_latitude_longitude, geostationary)

Zero third-party dependencies beyond NumPy + standard library (bundles cleanly into PyInstaller).
"""

from __future__ import annotations

import math
from datetime import datetime, timedelta
from typing import Any

import numpy as np


IOAPI_EARTH_R = 6370000.0  # Standard EPA MCIP / IOAPI-3.1 spherical Earth radius (m)
WGS84_A = 6378137.0
WGS84_F = 1.0 / 298.257223563
WGS84_E2 = 2.0 * WGS84_F - WGS84_F * WGS84_F


def _wrap_lon180(lon_deg: np.ndarray) -> np.ndarray:
    return ((lon_deg + 180.0) % 360.0) - 180.0


def _scalar_float(val: Any, default: float | None = None) -> float | None:
    if val is None:
        return default
    if isinstance(val, (list, tuple, np.ndarray)):
        arr = np.asarray(val).ravel()
        if arr.size == 0:
            return default
        val = arr[0]
    try:
        fv = float(val)
        return fv if math.isfinite(fv) else default
    except Exception:
        return default


def _scalar_int(val: Any, default: int | None = None) -> int | None:
    fv = _scalar_float(val, None)
    return int(round(fv)) if fv is not None else default


# ---------------------------------------------------------------------------
# Inverse Map Projections (Spherical / WGS84 exact closed-form formulas)
# ---------------------------------------------------------------------------

def inv_lcc_sphere(
    x: np.ndarray,
    y: np.ndarray,
    lat1_deg: float,
    lat2_deg: float,
    lon0_deg: float,
    lat0_deg: float,
    radius: float = IOAPI_EARTH_R,
    false_easting: float = 0.0,
    false_northing: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Inverse Lambert Conformal Conic on a sphere (Snyder 1987 eq. 15-1..15-5).
    Handles both 1-parallel (lat1 == lat2) and 2-parallel forms cleanly."""
    phi1 = math.radians(lat1_deg)
    phi2 = math.radians(lat2_deg)
    phi0 = math.radians(lat0_deg)
    lam0 = math.radians(lon0_deg)

    if abs(phi1 - phi2) < 1e-7:
        n = math.sin(phi1)
    else:
        t1 = math.tan(math.pi * 0.25 + phi1 * 0.5)
        t2 = math.tan(math.pi * 0.25 + phi2 * 0.5)
        n = math.log(math.cos(phi1) / math.cos(phi2)) / math.log(t2 / t1)
    if abs(n) < 1e-10:
        # Degenerate equatorial case -> Mercator
        return inv_mercator_sphere(x, y, lat1_deg, lon0_deg, radius, false_easting, false_northing)

    f_val = (math.cos(phi1) * (math.tan(math.pi * 0.25 + phi1 * 0.5) ** n)) / n
    rho0 = radius * f_val / (math.tan(math.pi * 0.25 + phi0 * 0.5) ** n)

    xx = np.asarray(x, dtype=np.float64) - false_easting
    yy = np.asarray(y, dtype=np.float64) - false_northing
    dy = rho0 - yy

    rho = np.hypot(xx, dy) * (1.0 if n > 0 else -1.0)
    if n > 0:
        theta = np.arctan2(xx, dy)
    else:
        theta = np.arctan2(-xx, -dy)

    # Guard rho == 0 (exact pole)
    safe_rho = np.where(np.abs(rho) < 1e-12, 1e-12, rho)
    ratio = np.clip((radius * f_val) / safe_rho, 1e-15, 1e15)
    phi = 2.0 * np.arctan(np.power(ratio, 1.0 / n)) - math.pi * 0.5
    phi = np.where(np.abs(rho) < 1e-12, (math.pi * 0.5 if n > 0 else -math.pi * 0.5), phi)
    lam = lam0 + theta / n

    return np.rad2deg(phi), _wrap_lon180(np.rad2deg(lam))


def inv_polar_stereographic_sphere(
    x: np.ndarray,
    y: np.ndarray,
    lat0_deg: float,
    lat_ts_deg: float,
    lon0_deg: float,
    radius: float = IOAPI_EARTH_R,
    false_easting: float = 0.0,
    false_northing: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Inverse Polar Stereographic on a sphere (Snyder 1987)."""
    south = lat0_deg < 0
    sign = -1.0 if south else 1.0
    phi_ts = abs(math.radians(lat_ts_deg))
    k0 = 0.5 * (1.0 + math.sin(phi_ts)) if abs(lat_ts_deg) <= 90.0 else 1.0
    lam0 = math.radians(lon0_deg)

    xx = np.asarray(x, dtype=np.float64) - false_easting
    yy = np.asarray(y, dtype=np.float64) - false_northing
    rho = np.hypot(xx, yy)
    c = 2.0 * np.arctan2(rho, 2.0 * radius * k0)

    phi = sign * (math.pi * 0.5 - c)
    if south:
        lam = lam0 + np.arctan2(xx, yy)
    else:
        lam = lam0 + np.arctan2(xx, -yy)
    lam = np.where(rho < 1e-12, lam0, lam)
    return np.rad2deg(phi), _wrap_lon180(np.rad2deg(lam))


def inv_mercator_sphere(
    x: np.ndarray,
    y: np.ndarray,
    lat_ts_deg: float,
    lon0_deg: float,
    radius: float = IOAPI_EARTH_R,
    false_easting: float = 0.0,
    false_northing: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    k0 = max(1e-6, math.cos(math.radians(lat_ts_deg)))
    lam0 = math.radians(lon0_deg)
    xx = np.asarray(x, dtype=np.float64) - false_easting
    yy = np.asarray(y, dtype=np.float64) - false_northing
    phi = math.pi * 0.5 - 2.0 * np.arctan(np.exp(-yy / (radius * k0)))
    lam = lam0 + xx / (radius * k0)
    return np.rad2deg(phi), _wrap_lon180(np.rad2deg(lam))


def inv_albers_sphere(
    x: np.ndarray,
    y: np.ndarray,
    lat1_deg: float,
    lat2_deg: float,
    lon0_deg: float,
    lat0_deg: float,
    radius: float = IOAPI_EARTH_R,
    false_easting: float = 0.0,
    false_northing: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    phi1 = math.radians(lat1_deg)
    phi2 = math.radians(lat2_deg)
    phi0 = math.radians(lat0_deg)
    lam0 = math.radians(lon0_deg)
    n = 0.5 * (math.sin(phi1) + math.sin(phi2))
    if abs(n) < 1e-10:
        return inv_mercator_sphere(x, y, lat1_deg, lon0_deg, radius, false_easting, false_northing)
    c_val = math.cos(phi1) ** 2 + 2.0 * n * math.sin(phi1)
    rho0 = (radius / n) * math.sqrt(max(0.0, c_val - 2.0 * n * math.sin(phi0)))
    xx = np.asarray(x, dtype=np.float64) - false_easting
    yy = np.asarray(y, dtype=np.float64) - false_northing
    dy = rho0 - yy
    rho = np.hypot(xx, dy)
    theta = np.arctan2(xx, dy) if n > 0 else np.arctan2(-xx, -dy)
    sin_phi = np.clip((c_val - (rho * n / radius) ** 2) / (2.0 * n), -1.0, 1.0)
    phi = np.arcsin(sin_phi)
    lam = lam0 + theta / n
    return np.rad2deg(phi), _wrap_lon180(np.rad2deg(lam))


def inv_laea_sphere(
    x: np.ndarray,
    y: np.ndarray,
    lat0_deg: float,
    lon0_deg: float,
    radius: float = IOAPI_EARTH_R,
    false_easting: float = 0.0,
    false_northing: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    phi0 = math.radians(lat0_deg)
    lam0 = math.radians(lon0_deg)
    xx = np.asarray(x, dtype=np.float64) - false_easting
    yy = np.asarray(y, dtype=np.float64) - false_northing
    rho = np.hypot(xx, yy)
    arg = rho / (2.0 * radius)
    valid = arg <= 1.0
    c = 2.0 * np.arcsin(np.clip(arg, 0.0, 1.0))
    sin_c = np.sin(c)
    cos_c = np.cos(c)
    safe_rho = np.where(rho < 1e-12, 1.0, rho)
    sin_phi = cos_c * math.sin(phi0) + (yy * sin_c * math.cos(phi0)) / safe_rho
    phi = np.arcsin(np.clip(sin_phi, -1.0, 1.0))
    phi = np.where(rho < 1e-12, phi0, phi)
    if abs(lat0_deg - 90.0) < 1e-6:
        lam = lam0 + np.arctan2(xx, -yy)
    elif abs(lat0_deg + 90.0) < 1e-6:
        lam = lam0 + np.arctan2(xx, yy)
    else:
        lam = lam0 + np.arctan2(
            xx * sin_c,
            safe_rho * math.cos(phi0) * cos_c - yy * math.sin(phi0) * sin_c,
        )
    lam = np.where(rho < 1e-12, lam0, lam)
    lat_deg = np.where(valid, np.rad2deg(phi), np.nan)
    lon_deg = np.where(valid, _wrap_lon180(np.rad2deg(lam)), np.nan)
    return lat_deg, lon_deg


def inv_tmerc_wgs84(
    x: np.ndarray,
    y: np.ndarray,
    lat0_deg: float,
    lon0_deg: float,
    k0: float = 0.9996,
    false_easting: float = 0.0,
    false_northing: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Inverse Transverse Mercator / UTM on WGS84 ellipsoid (Snyder 1987 eq. 8-17..8-24)."""
    a = WGS84_A
    e2 = WGS84_E2
    e4 = e2 * e2
    e6 = e4 * e2
    ep2 = e2 / (1.0 - e2)
    e1 = (1.0 - math.sqrt(1.0 - e2)) / (1.0 + math.sqrt(1.0 - e2))

    phi0 = math.radians(lat0_deg)
    lam0 = math.radians(lon0_deg)
    m0 = a * (
        (1.0 - e2 / 4.0 - 3.0 * e4 / 64.0 - 5.0 * e6 / 256.0) * phi0
        - (3.0 * e2 / 8.0 + 3.0 * e4 / 32.0 + 45.0 * e6 / 1024.0) * math.sin(2.0 * phi0)
        + (15.0 * e4 / 256.0 + 45.0 * e6 / 1024.0) * math.sin(4.0 * phi0)
        - (35.0 * e6 / 3072.0) * math.sin(6.0 * phi0)
    )

    xx = np.asarray(x, dtype=np.float64) - false_easting
    yy = np.asarray(y, dtype=np.float64) - false_northing
    m = m0 + yy / k0
    mu = m / (a * (1.0 - e2 / 4.0 - 3.0 * e4 / 64.0 - 5.0 * e6 / 256.0))
    phi1 = (
        mu
        + (3.0 * e1 / 2.0 - 27.0 * (e1 ** 3) / 32.0) * np.sin(2.0 * mu)
        + (21.0 * (e1 ** 2) / 16.0 - 55.0 * (e1 ** 4) / 32.0) * np.sin(4.0 * mu)
        + (151.0 * (e1 ** 3) / 96.0) * np.sin(6.0 * mu)
        + (1097.0 * (e1 ** 4) / 512.0) * np.sin(8.0 * mu)
    )
    sin1 = np.sin(phi1)
    cos1 = np.cos(phi1)
    tan1 = np.tan(phi1)
    c1 = ep2 * cos1 * cos1
    t1 = tan1 * tan1
    n1 = a / np.sqrt(1.0 - e2 * sin1 * sin1)
    r1 = a * (1.0 - e2) / np.power(1.0 - e2 * sin1 * sin1, 1.5)
    d = xx / (n1 * k0)

    phi = phi1 - (n1 * tan1 / r1) * (
        d * d / 2.0
        - (5.0 + 3.0 * t1 + 10.0 * c1 - 4.0 * c1 * c1 - 9.0 * ep2) * (d ** 4) / 24.0
        + (61.0 + 90.0 * t1 + 298.0 * c1 + 45.0 * t1 * t1 - 252.0 * ep2 - 3.0 * c1 * c1) * (d ** 6) / 720.0
    )
    lam = lam0 + (
        d
        - (1.0 + 2.0 * t1 + c1) * (d ** 3) / 6.0
        + (5.0 - 2.0 * c1 + 28.0 * t1 - 3.0 * c1 * c1 + 8.0 * ep2 + 24.0 * t1 * t1) * (d ** 5) / 120.0
    ) / np.where(np.abs(cos1) < 1e-12, 1e-12, cos1)
    return np.rad2deg(phi), _wrap_lon180(np.rad2deg(lam))


def inv_sinusoidal_sphere(
    x: np.ndarray,
    y: np.ndarray,
    lon0_deg: float,
    radius: float = 6371007.181,
    false_easting: float = 0.0,
    false_northing: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    xx = np.asarray(x, dtype=np.float64) - false_easting
    yy = np.asarray(y, dtype=np.float64) - false_northing
    phi = yy / radius
    valid = np.abs(phi) <= math.pi * 0.5
    cos_p = np.cos(np.clip(phi, -math.pi * 0.5, math.pi * 0.5))
    safe_c = np.where(np.abs(cos_p) < 1e-9, 1e-9, cos_p)
    lam = math.radians(lon0_deg) + xx / (radius * safe_c)
    valid = valid & (np.abs(lam - math.radians(lon0_deg)) <= math.pi + 1e-4)
    return (
        np.where(valid, np.rad2deg(phi), np.nan),
        np.where(valid, _wrap_lon180(np.rad2deg(lam)), np.nan),
    )


def inv_rotated_latlon(
    rlon_deg: np.ndarray | float,
    rlat_deg: np.ndarray | float,
    pole_lat_deg: float,
    pole_lon_deg: float,
    north_pole_grid_lon_deg: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Inverse CF-1.x / WMO / PROJ rotated-pole transform (rotated lon/lat -> geographic lat/lon).

    Parameters:
      rlon_deg, rlat_deg: Rotated grid longitude and latitude in degrees (scalar or matching ndarrays).
      pole_lat_deg: CF `grid_north_pole_latitude` (geographic latitude of the rotated North Pole).
      pole_lon_deg: CF `grid_north_pole_longitude` (geographic longitude of the rotated North Pole).
      north_pole_grid_lon_deg: CF `north_pole_grid_longitude` (longitude of true North Pole in rotated grid, default 0.0).
    """
    phi_r = np.deg2rad(np.asarray(rlat_deg, dtype=np.float64))
    lam_r = np.deg2rad(np.asarray(rlon_deg, dtype=np.float64) - float(north_pole_grid_lon_deg))
    phi_p = math.radians(float(pole_lat_deg))
    lam_p = math.radians(float(pole_lon_deg))

    sin_pr = np.sin(phi_r)
    cos_pr = np.cos(phi_r)
    sin_lr = np.sin(lam_r)
    cos_lr = np.cos(lam_r)
    sin_pp = math.sin(phi_p)
    cos_pp = math.cos(phi_p)

    sin_phi = np.clip(sin_pr * sin_pp + cos_pr * cos_pp * cos_lr, -1.0, 1.0)
    phi = np.arcsin(sin_phi)

    y0 = -cos_pr * sin_lr
    x0 = sin_pr * cos_pp - cos_pr * sin_pp * cos_lr
    # Avoid signed-zero branch flip at exact poles / prime meridian
    y0 = np.where(np.abs(y0) < 1e-15, 0.0, y0)
    lam = lam_p + np.arctan2(y0, x0)

    return np.rad2deg(phi), _wrap_lon180(np.rad2deg(lam))


def inv_geostationary(
    x_rad: np.ndarray | float,
    y_rad: np.ndarray | float,
    h_m: float,
    lon0_deg: float,
    sweep_axis: str = "x",
    semi_major: float = WGS84_A,
    semi_minor: float | None = None,
    inv_flattening: float | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Exact ellipsoidal CGMS / GOES-R PUG / CF-1.x inverse geostationary satellite projection.
    Supports both `sweep_axis="x"` (GOES-16/18 ABI) and `sweep_axis="y"` (Himawari-8/9, FY-4A/B, Meteosat SEVIRI).
    Off-Earth space pixels (discriminant < 0) return NaN cleanly.
    """
    r_eq = float(semi_major) if (semi_major is not None and semi_major > 0) else WGS84_A
    if semi_minor is not None and semi_minor > 0:
        r_pol = float(semi_minor)
    elif inv_flattening is not None and inv_flattening > 1.0:
        r_pol = r_eq * (1.0 - 1.0 / float(inv_flattening))
    else:
        r_pol = r_eq * (1.0 - WGS84_F)

    H = r_eq + float(h_m)
    ratio2 = (r_eq * r_eq) / (r_pol * r_pol)

    x = np.asarray(x_rad, dtype=np.float64)
    y = np.asarray(y_rad, dtype=np.float64)
    sin_x = np.sin(x)
    cos_x = np.cos(x)
    sin_y = np.sin(y)
    cos_y = np.cos(y)

    sweep = str(sweep_axis or "x").strip().lower()
    if sweep == "y":
        # CGMS / Himawari / FY-4 / Meteosat: outer gimbal X, inner sweep Y
        dx = cos_y * cos_x
        dy = cos_y * sin_x
        dz = sin_y
    else:
        # GOES-R ABI: outer gimbal Y, inner sweep X
        dx = cos_x * cos_y
        dy = sin_x
        dz = cos_x * sin_y

    a_coef = dx * dx + dy * dy + ratio2 * dz * dz
    b_coef = -2.0 * H * dx
    c_coef = H * H - r_eq * r_eq

    disc = b_coef * b_coef - 4.0 * a_coef * c_coef
    valid = (disc >= 0.0) & (dx > 0.0) & (a_coef > 0.0)

    safe_disc = np.where(valid, disc, 0.0)
    safe_a = np.where(valid, a_coef, 1.0)
    rs = (-b_coef - np.sqrt(safe_disc)) / (2.0 * safe_a)

    px = H - rs * dx
    py = rs * dy
    pz = rs * dz

    rho_xy = np.hypot(px, py)
    phi = np.arctan2(ratio2 * pz, np.where(valid, rho_xy, 1.0))
    lam = math.radians(float(lon0_deg)) + np.arctan2(py, np.where(valid, px, 1.0))

    lat_deg = np.where(valid, np.rad2deg(phi), np.nan)
    lon_deg = np.where(valid, _wrap_lon180(np.rad2deg(lam)), np.nan)
    return lat_deg, lon_deg


# ---------------------------------------------------------------------------
# IOAPI-3.1 (CMAQ / MCIP) Grid + Time + Layer Synthesis
# ---------------------------------------------------------------------------

def _parse_ioapi_datetime(sdate: int, stime: int) -> datetime | None:
    """Parse IOAPI (YYYYDDD, HHMMSS) integers into a Python datetime."""
    if sdate <= 0:
        return None
    yr = sdate // 1000
    doy = sdate % 1000
    if yr < 1800 or yr > 2200 or doy < 1 or doy > 366:
        return None
    hh = stime // 10000
    mm = (stime // 100) % 100
    ss = stime % 100
    return datetime(yr, 1, 1) + timedelta(days=doy - 1, hours=hh, minutes=mm, seconds=ss)


def _ioapi_tstep_to_seconds(tstep: int) -> float:
    sign = -1.0 if tstep < 0 else 1.0
    v = abs(int(tstep))
    hh = v // 10000
    mm = (v // 100) % 100
    ss = v % 100
    return sign * (hh * 3600.0 + mm * 60.0 + ss)


def synthesize_ioapi_grid(ds: Any) -> dict[str, Any] | None:
    """
    Detect EPA IOAPI-3.1 / CMAQ / MCIP files by global attributes (GDTYP, XORIG, YORIG, XCELL, YCELL)
    and synthesize exact 2D (lat2d, lon2d) for (ROW, COL), plus CF time for TSTEP and layers for LAY.
    Returns dict or None if not an IOAPI file.
    """
    gkeys = set(ds.ncattrs())
    if not ({"GDTYP", "XORIG", "YORIG", "XCELL", "YCELL"} <= gkeys):
        return None

    dims = {k: len(v) for k, v in ds.dimensions.items()}
    result: dict[str, Any] = {
        "isIoapi": True,
        "lat2d": None,
        "lon2d": None,
        "yDim": None,
        "xDim": None,
        "projLabel": "",
        "timeCoord": None,
        "timeUnits": None,
        "layCoord": None,
        "layUnits": None,
    }

    # 1) Synthesize TSTEP CF time axis from TFLAG or SDATE/STIME/TSTEP
    if "TSTEP" in dims and dims["TSTEP"] >= 1:
        nt = dims["TSTEP"]
        dts: list[datetime | None] = []
        if "TFLAG" in ds.variables:
            try:
                tf = np.asarray(ds.variables["TFLAG"][:, 0, :])
                if tf.ndim == 2 and tf.shape[0] == nt and tf.shape[1] >= 2:
                    for i in range(nt):
                        dts.append(_parse_ioapi_datetime(int(tf[i, 0]), int(tf[i, 1])))
            except Exception:
                dts = []
        if not dts or dts[0] is None:
            sdate = _scalar_int(getattr(ds, "SDATE", None), 0) or 0
            stime = _scalar_int(getattr(ds, "STIME", None), 0) or 0
            tstep_raw = _scalar_int(getattr(ds, "TSTEP", None), 10000) or 10000
            dt0 = _parse_ioapi_datetime(sdate, stime)
            if dt0 is not None:
                step_sec = _ioapi_tstep_to_seconds(tstep_raw)
                dts = [dt0 + timedelta(seconds=step_sec * i) for i in range(nt)]
        if dts and dts[0] is not None:
            epoch = dts[0]
            hrs = np.array(
                [((d - epoch).total_seconds() / 3600.0) if d is not None else float(i) for i, d in enumerate(dts)],
                dtype=np.float64,
            )
            result["timeCoord"] = hrs
            result["timeUnits"] = f"hours since {epoch.strftime('%Y-%m-%d %H:%M:%S')}"

    # 2) Synthesize LAY vertical coordinate from VGLVLS midpoints
    if "LAY" in dims and dims["LAY"] >= 1:
        nlay = dims["LAY"]
        vglvls = getattr(ds, "VGLVLS", None)
        if vglvls is not None:
            try:
                vv = np.asarray(vglvls, dtype=np.float64).ravel()
                if vv.size == nlay + 1:
                    result["layCoord"] = 0.5 * (vv[:-1] + vv[1:])
                    result["layUnits"] = "sigma"
                elif vv.size == nlay:
                    result["layCoord"] = vv
                    result["layUnits"] = "sigma"
            except Exception:
                pass
        if result["layCoord"] is None:
            result["layCoord"] = np.arange(1, nlay + 1, dtype=np.float64)
            result["layUnits"] = "layer"

    # 3) Synthesize 2D (lat, lon) if gridded (ROW, COL)
    if "ROW" not in dims or "COL" not in dims:
        return result
    nrows, ncols = int(dims["ROW"]), int(dims["COL"])
    if nrows < 2 or ncols < 2:
        return result

    gdtyp = _scalar_int(getattr(ds, "GDTYP", None), 0) or 0
    p_alp = _scalar_float(getattr(ds, "P_ALP", None), 0.0) or 0.0
    p_bet = _scalar_float(getattr(ds, "P_BET", None), 0.0) or 0.0
    p_gam = _scalar_float(getattr(ds, "P_GAM", None), 0.0) or 0.0
    xcent = _scalar_float(getattr(ds, "XCENT", None), p_gam)
    ycent = _scalar_float(getattr(ds, "YCENT", None), 0.0) or 0.0
    xorig = _scalar_float(getattr(ds, "XORIG", None), 0.0) or 0.0
    yorig = _scalar_float(getattr(ds, "YORIG", None), 0.0) or 0.0
    xcell = _scalar_float(getattr(ds, "XCELL", None), 0.0) or 0.0
    ycell = _scalar_float(getattr(ds, "YCELL", None), 0.0) or 0.0
    if abs(xcell) < 1e-12 or abs(ycell) < 1e-12:
        return result

    x1d = xorig + (np.arange(ncols, dtype=np.float64) + 0.5) * xcell
    y1d = yorig + (np.arange(nrows, dtype=np.float64) + 0.5) * ycell
    xx, yy = np.meshgrid(x1d, y1d)

    lon0 = p_gam if abs(p_gam) > 1e-9 or xcent is None else xcent
    if gdtyp == 1:
        # Geographic lat-lon grid
        lat2d, lon2d = yy, _wrap_lon180(xx)
        proj_label = "IOAPI Lat-Lon"
    elif gdtyp == 2:
        # Lambert Conformal Conic
        lat2d, lon2d = inv_lcc_sphere(xx, yy, p_alp, p_bet, lon0, ycent, radius=IOAPI_EARTH_R)
        proj_label = f"IOAPI LCC (std={p_alp:g}/{p_bet:g}, lon0={lon0:g})"
    elif gdtyp == 5:
        # UTM
        zone = int(round(p_alp))
        utm_lon0 = (zone - 1) * 6.0 - 180.0 + 3.0
        lat2d, lon2d = inv_tmerc_wgs84(xx, yy, 0.0, utm_lon0, k0=0.9996, false_easting=500000.0, false_northing=0.0)
        proj_label = f"IOAPI UTM Zone {zone}"
    elif gdtyp == 6:
        # Polar Stereographic (P_ALP = +1 North / -1 South, P_BET = secant lat, P_GAM = central lon)
        lat0_p = 90.0 if p_alp >= 0 else -90.0
        lat2d, lon2d = inv_polar_stereographic_sphere(xx, yy, lat0_p, p_bet, lon0, radius=IOAPI_EARTH_R)
        proj_label = f"IOAPI Polar Stereo (lat_ts={p_bet:g}, lon0={lon0:g})"
    elif gdtyp == 7:
        # Equatorial Mercator
        lat2d, lon2d = inv_mercator_sphere(xx, yy, p_alp, lon0, radius=IOAPI_EARTH_R)
        proj_label = f"IOAPI Mercator (lat_ts={p_alp:g}, lon0={lon0:g})"
    elif gdtyp == 9:
        # Albers Equal Area Conic
        lat2d, lon2d = inv_albers_sphere(xx, yy, p_alp, p_bet, lon0, ycent, radius=IOAPI_EARTH_R)
        proj_label = f"IOAPI Albers (std={p_alp:g}/{p_bet:g}, lon0={lon0:g})"
    else:
        return result

    valid = np.isfinite(lat2d) & np.isfinite(lon2d) & (np.abs(lat2d) <= 90.001) & (np.abs(lon2d) <= 360.001)
    if int(valid.sum()) < 16:
        return result

    result["lat2d"] = lat2d
    result["lon2d"] = lon2d
    result["yDim"] = "ROW"
    result["xDim"] = "COL"
    result["projLabel"] = proj_label
    return result


# ---------------------------------------------------------------------------
# CF-1.x `grid_mapping` Projected Grid Synthesis
# ---------------------------------------------------------------------------

def synthesize_cf_projected_grid(
    ds: Any,
    grp: Any,
    gm_var_name: str,
    y_dim: str,
    x_dim: str,
) -> tuple[np.ndarray, np.ndarray, str] | None:
    """Invert a CF `grid_mapping` variable + 1D projected (y, x) axes into 2D (lat2d, lon2d)."""
    cur = grp
    gm_var = None
    while cur is not None:
        if gm_var_name in cur.variables:
            gm_var = cur.variables[gm_var_name]
            break
        cur = cur.parent
    if gm_var is None:
        return None

    gm_name = str(getattr(gm_var, "grid_mapping_name", "") or "").strip().lower()
    if not gm_name or gm_name == "latitude_longitude":
        return None

    def _find_1d(dname: str) -> Any:
        c = grp
        while c is not None:
            if dname in c.variables and c.variables[dname].ndim == 1:
                return c.variables[dname]
            c = c.parent
        return None

    yv = _find_1d(y_dim)
    xv = _find_1d(x_dim)
    if yv is None or xv is None:
        return None

    y1d = np.asarray(yv[:], dtype=np.float64)
    x1d = np.asarray(xv[:], dtype=np.float64)
    if y1d.size < 2 or x1d.size < 2:
        return None
    # Cap huge projected grids (> 16M points)
    if y1d.size * x1d.size > 16_000_000:
        return None

    yu = str(getattr(yv, "units", "") or "").lower().strip()
    xu = str(getattr(xv, "units", "") or "").lower().strip()
    fe = _scalar_float(getattr(gm_var, "false_easting", None), 0.0) or 0.0
    fn = _scalar_float(getattr(gm_var, "false_northing", None), 0.0) or 0.0

    # Rotated latitude-longitude: keep 1D rlat/rlon in degrees (do NOT multiply by 1000)
    if gm_name == "rotated_latitude_longitude":
        pole_lat = _scalar_float(getattr(gm_var, "grid_north_pole_latitude", None))
        pole_lon = _scalar_float(getattr(gm_var, "grid_north_pole_longitude", None))
        if pole_lat is None or pole_lon is None:
            return None
        np_grid_lon = _scalar_float(getattr(gm_var, "north_pole_grid_longitude", None), 0.0) or 0.0
        if yu in ("rad", "radian", "radians"):
            y1d = np.rad2deg(y1d)
        if xu in ("rad", "radian", "radians"):
            x1d = np.rad2deg(x1d)
        xx, yy = np.meshgrid(x1d, y1d)
        lat2d, lon2d = inv_rotated_latlon(xx, yy, pole_lat, pole_lon, north_pole_grid_lon_deg=np_grid_lon)
        return lat2d, lon2d, f"CF Rotated Pole (pole={pole_lat:g}N,{pole_lon:g}E)"

    # Geostationary satellite projection (GOES-R ABI, Himawari, FY-4, Meteosat SEVIRI)
    if gm_name == "geostationary":
        h_m = _scalar_float(getattr(gm_var, "perspective_point_height", None))
        if h_m is None or h_m <= 0.0:
            return None
        lon0 = _scalar_float(getattr(gm_var, "longitude_of_projection_origin", None), 0.0) or 0.0
        sweep_attr = str(getattr(gm_var, "sweep_angle_axis", "") or "").strip().lower()
        if sweep_attr not in ("x", "y"):
            fixed_attr = str(getattr(gm_var, "fixed_angle_axis", "") or "").strip().lower()
            if fixed_attr == "y":
                sweep_attr = "x"
            elif fixed_attr == "x":
                sweep_attr = "y"
            else:
                sweep_attr = "y"  # CF-1.x default
        semi_major = (
            _scalar_float(getattr(gm_var, "semi_major_axis", None))
            or _scalar_float(getattr(gm_var, "earth_radius", None))
            or WGS84_A
        )
        semi_minor = _scalar_float(getattr(gm_var, "semi_minor_axis", None))
        inv_flat = _scalar_float(getattr(gm_var, "inverse_flattening", None))
        if semi_minor is None and inv_flat is None and getattr(gm_var, "earth_radius", None) is not None and getattr(gm_var, "semi_major_axis", None) is None:
            semi_minor = semi_major

        def _axis_to_rad(arr: np.ndarray, unit_str: str, false_off_m: float) -> np.ndarray:
            u = unit_str.lower().strip()
            if u in ("rad", "radian", "radians"):
                return arr
            if u in ("urad", "microrad", "microradian", "microradians", "µrad", "μrad") or "microrad" in u:
                return arr * 1e-6
            if u in ("mrad", "millirad", "milliradian", "milliradians") or "millirad" in u:
                return arr * 1e-3
            if u in ("m", "meter", "meters", "metre", "metres"):
                return (arr - false_off_m) / h_m
            if u in ("km", "kilometer", "kilometers", "kilometre", "kilometres"):
                return (arr * 1000.0 - false_off_m) / h_m
            if u in ("deg", "degree", "degrees"):
                return np.deg2rad(arr)
            # Heuristic fallback when units are missing: meters typically exceed 100 in magnitude
            fin = arr[np.isfinite(arr)]
            if fin.size > 0 and float(np.max(np.abs(fin))) > 100.0:
                return (arr - false_off_m) / h_m
            return arr

        x_rad = _axis_to_rad(x1d, xu, fe)
        y_rad = _axis_to_rad(y1d, yu, fn)
        xx, yy = np.meshgrid(x_rad, y_rad)
        lat2d, lon2d = inv_geostationary(
            xx,
            yy,
            h_m=h_m,
            lon0_deg=lon0,
            sweep_axis=sweep_attr,
            semi_major=semi_major,
            semi_minor=semi_minor,
            inv_flattening=inv_flat,
        )
        return lat2d, lon2d, f"CF Geostationary (lon0={lon0:g}E, sweep={sweep_attr})"

    # Convert km -> meters when CF projected linear axis units are km
    if yu in ("km", "kilometer", "kilometers", "kilometre", "kilometres"):
        y1d = y1d * 1000.0
    if xu in ("km", "kilometer", "kilometers", "kilometre", "kilometres"):
        x1d = x1d * 1000.0

    radius = (
        _scalar_float(getattr(gm_var, "earth_radius", None))
        or _scalar_float(getattr(gm_var, "semi_major_axis", None))
        or 6371229.0
    )
    xx, yy = np.meshgrid(x1d, y1d)

    if gm_name == "lambert_conformal_conic":
        sp = getattr(gm_var, "standard_parallel", None)
        sp_arr = np.asarray(sp, dtype=np.float64).ravel() if sp is not None else np.array([30.0, 60.0])
        lat1 = float(sp_arr[0])
        lat2 = float(sp_arr[1]) if sp_arr.size >= 2 else lat1
        lon0 = _scalar_float(getattr(gm_var, "longitude_of_central_meridian", None), 0.0) or 0.0
        lat0 = _scalar_float(getattr(gm_var, "latitude_of_projection_origin", None), 0.5 * (lat1 + lat2)) or 0.0
        lat2d, lon2d = inv_lcc_sphere(xx, yy, lat1, lat2, lon0, lat0, radius=radius, false_easting=fe, false_northing=fn)
        return lat2d, lon2d, f"CF LCC (lon0={lon0:g})"

    if gm_name == "polar_stereographic":
        lat0 = _scalar_float(getattr(gm_var, "latitude_of_projection_origin", None), 90.0) or 90.0
        lat_ts = _scalar_float(getattr(gm_var, "standard_parallel", None), lat0) or lat0
        lon0 = _scalar_float(getattr(gm_var, "straight_vertical_longitude_from_pole", None), 0.0) or 0.0
        lat2d, lon2d = inv_polar_stereographic_sphere(xx, yy, lat0, lat_ts, lon0, radius=radius, false_easting=fe, false_northing=fn)
        return lat2d, lon2d, f"CF Polar Stereo (lon0={lon0:g})"

    if gm_name == "mercator":
        lat_ts = _scalar_float(getattr(gm_var, "standard_parallel", None), 0.0) or 0.0
        lon0 = _scalar_float(getattr(gm_var, "longitude_of_projection_origin", None), 0.0) or 0.0
        lat2d, lon2d = inv_mercator_sphere(xx, yy, lat_ts, lon0, radius=radius, false_easting=fe, false_northing=fn)
        return lat2d, lon2d, f"CF Mercator (lon0={lon0:g})"

    if gm_name == "albers_conical_equal_area":
        sp = getattr(gm_var, "standard_parallel", None)
        sp_arr = np.asarray(sp, dtype=np.float64).ravel() if sp is not None else np.array([25.0, 47.0])
        lat1 = float(sp_arr[0])
        lat2 = float(sp_arr[1]) if sp_arr.size >= 2 else lat1
        lon0 = _scalar_float(getattr(gm_var, "longitude_of_central_meridian", None), 0.0) or 0.0
        lat0 = _scalar_float(getattr(gm_var, "latitude_of_projection_origin", None), 0.0) or 0.0
        lat2d, lon2d = inv_albers_sphere(xx, yy, lat1, lat2, lon0, lat0, radius=radius, false_easting=fe, false_northing=fn)
        return lat2d, lon2d, f"CF Albers (lon0={lon0:g})"

    if gm_name == "lambert_azimuthal_equal_area":
        lon0 = _scalar_float(getattr(gm_var, "longitude_of_projection_origin", None), 0.0) or 0.0
        lat0 = _scalar_float(getattr(gm_var, "latitude_of_projection_origin", None), 0.0) or 0.0
        lat2d, lon2d = inv_laea_sphere(xx, yy, lat0, lon0, radius=radius, false_easting=fe, false_northing=fn)
        return lat2d, lon2d, f"CF LAEA (lon0={lon0:g}, lat0={lat0:g})"

    if gm_name == "transverse_mercator":
        lon0 = _scalar_float(getattr(gm_var, "longitude_of_central_meridian", None), 0.0) or 0.0
        lat0 = _scalar_float(getattr(gm_var, "latitude_of_projection_origin", None), 0.0) or 0.0
        k0 = _scalar_float(getattr(gm_var, "scale_factor_at_central_meridian", None), 0.9996) or 0.9996
        lat2d, lon2d = inv_tmerc_wgs84(xx, yy, lat0, lon0, k0=k0, false_easting=fe, false_northing=fn)
        return lat2d, lon2d, f"CF Transverse Mercator (lon0={lon0:g})"

    if gm_name == "sinusoidal":
        lon0 = _scalar_float(getattr(gm_var, "longitude_of_projection_origin", None), 0.0) or 0.0
        lat2d, lon2d = inv_sinusoidal_sphere(xx, yy, lon0, radius=radius, false_easting=fe, false_northing=fn)
        return lat2d, lon2d, f"CF Sinusoidal (lon0={lon0:g})"

    return None
