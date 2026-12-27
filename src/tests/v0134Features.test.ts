import { describe, expect, it } from "vitest";
import { getToolSeriesCapabilities } from "@/lib/axisOrientation";

describe("v0.13.4 getToolSeriesCapabilities (strict Time Series vs Depth Profile gating)", () => {
  it("hides both icons for pure 2D (lat, lon) field", () => {
    const cap = getToolSeriesCapabilities({
      dataShape: [180, 360],
      dimNames: ["lat", "lon"],
      dimUnits: ["degrees_north", "degrees_east"],
      zIdx: -1,
      zMeta: [{ name: "sst", shape: [180, 360] }],
      variable: "sst",
    });
    expect(cap.hasTimeSeries).toBe(false);
    expect(cap.hasDepthProfile).toBe(false);
  });

  it("shows ONLY Depth Profile (never Time Series) for 3D depth-only (depth, lat, lon) data", () => {
    const cap = getToolSeriesCapabilities({
      dataShape: [42, 173, 360],
      dimNames: ["depth", "lat", "lon"],
      dimUnits: ["metres", "degrees_north", "degrees_east"],
      zIdx: 0,
      zMeta: [{ name: "salinity", shape: [42, 173, 360] }],
      variable: "salinity",
    });
    expect(cap.hasTimeSeries).toBe(false);
    expect(cap.hasDepthProfile).toBe(true);
    expect(cap.depthLen).toBe(42);
    expect(cap.isDepthActiveZ).toBe(true);
  });

  it("shows ONLY Time Series (never Depth Profile) for 3D time-only (time, lat, lon) data", () => {
    const cap = getToolSeriesCapabilities({
      dataShape: [24, 180, 360],
      dimNames: ["time", "lat", "lon"],
      dimUnits: ["days since 2000-01-01", "degrees_north", "degrees_east"],
      zIdx: 0,
      zMeta: [{ name: "sst", shape: [24, 180, 360] }],
      variable: "sst",
    });
    expect(cap.hasTimeSeries).toBe(true);
    expect(cap.hasDepthProfile).toBe(false);
    expect(cap.timeLen).toBe(24);
    expect(cap.isTimeActiveZ).toBe(true);
  });

  it("does NOT enable Time Series when 4D file has singleton time=1", () => {
    const cap = getToolSeriesCapabilities({
      dataShape: [60, 180, 360],
      dimNames: ["time", "z_t", "nlat", "nlon"],
      dimUnits: ["days since 0000-01-01", "centimeters", "degrees_north", "degrees_east"],
      zIdx: 1,
      zMeta: [{ name: "TEMP", shape: [1, 60, 180, 360] }],
      variable: "TEMP",
    });
    expect(cap.hasTimeSeries).toBe(false);
    expect(cap.hasDepthProfile).toBe(true);
    expect(cap.depthLen).toBe(60);
  });

  it("enables BOTH icons for 4D single-file or multi-file merged CESM1.2 TEMP (10, 60, 180, 360)", () => {
    const cap = getToolSeriesCapabilities({
      dataShape: [60, 180, 360],
      dimNames: ["time", "z_t", "nlat", "nlon"],
      dimUnits: ["days since 0000-01-01", "centimeters", "degrees_north", "degrees_east"],
      zIdx: 1,
      zMeta: [{ name: "TEMP", shape: [10, 60, 180, 360] }],
      variable: "TEMP",
      multiFileInfo: { fileCount: 10, timeDim: "time" },
    });
    expect(cap.hasTimeSeries).toBe(true);
    expect(cap.hasDepthProfile).toBe(true);
    expect(cap.timeLen).toBe(10);
    expect(cap.depthLen).toBe(60);
  });

  it("enables ONLY Time Series for 3D multi-file surface variable SSH (10, 180, 360)", () => {
    const cap = getToolSeriesCapabilities({
      dataShape: [180, 360],
      dimNames: ["time", "nlat", "nlon"],
      dimUnits: ["days since 0000-01-01", "degrees_north", "degrees_east"],
      zIdx: -1,
      zMeta: [{ name: "SSH", shape: [10, 180, 360] }],
      variable: "SSH",
      multiFileInfo: { fileCount: 10, timeDim: "time" },
    });
    expect(cap.hasTimeSeries).toBe(true);
    expect(cap.hasDepthProfile).toBe(false);
    expect(cap.timeLen).toBe(10);
  });
});

describe("v0.13.4 vector U/V variable auto-detection regex hygiene", () => {
  const U_RE = /^(u|uo|u10|uwnd|u_wind|uvel|u_vel|u_curr|u_current|taux|tauu|uas|eastward|ugos|water_u)(?:[_0-9]|$)/i;
  const V_RE = /^(v|vo|v10|vwnd|v_wind|vvel|v_vel|v_curr|v_current|tauy|tauv|vas|northward|vgos|water_v)(?:[_0-9]|$)/i;

  it("matches CESM1.2 POP2 UVEL/VVEL and TAUX/TAUY cleanly", () => {
    expect(U_RE.test("UVEL")).toBe(true);
    expect(V_RE.test("VVEL")).toBe(true);
    expect(U_RE.test("TAUX")).toBe(true);
    expect(V_RE.test("TAUY")).toBe(true);
    expect(U_RE.test("uo")).toBe(true);
    expect(V_RE.test("vo")).toBe(true);
  });

  it("never falsely matches coordinate/area fields like ULONG, ULAT, UAREA", () => {
    expect(U_RE.test("ULONG")).toBe(false);
    expect(U_RE.test("ULAT")).toBe(false);
    expect(U_RE.test("UAREA")).toBe(false);
    expect(V_RE.test("VAREA")).toBe(false);
  });
});
