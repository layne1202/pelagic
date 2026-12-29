import { describe, expect, it, beforeEach } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { usePlotStore } from "@/stores/PlotStore";
import { prepareCleanToolMode } from "@/lib/resetState";
import { DepthProfileIcon } from "@/components/widgets/Icons";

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

describe("Time Series & Depth Profile icon click-to-toggle, simultaneous display & redesigned DepthProfileIcon", () => {
  beforeEach(() => {
    usePlotStore.setState({
      selectTS: false,
      selectProfile: false,
      activePickTarget: null,
      showOceanPanel: false,
      showCrossSection: false,
    });
  });

  it("toggles Time Series open on 1st click and hidden on 2nd click", () => {
    const toggleTS = () => {
      const cur = usePlotStore.getState().selectTS;
      const next = !cur;
      if (next) prepareCleanToolMode("series");
      usePlotStore.getState().setSelectTS(next);
    };

    toggleTS();
    expect(usePlotStore.getState().selectTS).toBe(true);
    expect(usePlotStore.getState().selectProfile).toBe(false);
    expect(usePlotStore.getState().activePickTarget).toBe("timeseries");

    toggleTS();
    expect(usePlotStore.getState().selectTS).toBe(false);
    expect(usePlotStore.getState().activePickTarget).toBeNull();
  });

  it("keeps Depth Profile and Time Series open simultaneously and routes activePickTarget cleanly", () => {
    const toggleTS = () => {
      const next = !usePlotStore.getState().selectTS;
      if (next) prepareCleanToolMode("series");
      usePlotStore.getState().setSelectTS(next);
    };
    const toggleProfile = () => {
      const next = !usePlotStore.getState().selectProfile;
      if (next) prepareCleanToolMode("profile");
      usePlotStore.getState().setSelectProfile(next);
    };

    // Open Depth Profile first
    toggleProfile();
    expect(usePlotStore.getState().selectProfile).toBe(true);
    expect(usePlotStore.getState().selectTS).toBe(false);
    expect(usePlotStore.getState().activePickTarget).toBe("profile");

    // Clicking Time Series MUST keep Depth Profile open simultaneously and focus map picking on Time Series
    toggleTS();
    expect(usePlotStore.getState().selectProfile).toBe(true);
    expect(usePlotStore.getState().selectTS).toBe(true);
    expect(usePlotStore.getState().activePickTarget).toBe("timeseries");

    // Switching map pick focus back to Depth Profile does NOT close Time Series
    usePlotStore.getState().setActivePickTarget("profile");
    expect(usePlotStore.getState().selectProfile).toBe(true);
    expect(usePlotStore.getState().selectTS).toBe(true);
    expect(usePlotStore.getState().activePickTarget).toBe("profile");

    // Clicking Depth Profile icon a second time closes ONLY Depth Profile and hands picking back to Time Series
    toggleProfile();
    expect(usePlotStore.getState().selectProfile).toBe(false);
    expect(usePlotStore.getState().selectTS).toBe(true);
    expect(usePlotStore.getState().activePickTarget).toBe("timeseries");

    // Clicking Time Series icon a second time closes it cleanly
    toggleTS();
    expect(usePlotStore.getState().selectTS).toBe(false);
    expect(usePlotStore.getState().activePickTarget).toBeNull();
  });

  it("renders oceanographic temperature-vs-depth profile SVG icon (top-left axes + thermocline S-curve)", () => {
    const markup = renderToStaticMarkup(React.createElement(DepthProfileIcon, { className: "size-5" }));
    expect(markup).toContain("<svg");
    expect(markup).toContain('viewBox="0 0 24 24"');
    // Contains oceanographic ┌ axes and smooth cubic Bezier thermocline curve
    const paths = markup.match(/<path\b/g) ?? [];
    expect(paths.length).toBe(2);
    expect(markup).toContain("H 3.2 V 20.8");
    expect(markup).toMatch(/C\s*18\.8/);
  });
});
