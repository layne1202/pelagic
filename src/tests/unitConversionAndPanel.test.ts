import { describe, expect, it, beforeEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

// Mock CSS files imported by React components / barrels (Vitest + Next.js PostCSS config)
vi.mock("@/components/layout/css/MainPanel.css", () => ({}));
vi.mock("@/components/layout/css/Navbar.css", () => ({}));
vi.mock("@/components/layout/css/Footer.css", () => ({}));
vi.mock("@/components/layout/css/Colorbar.css", () => ({}));
vi.mock("@/components/layout/css/AxisBars.css", () => ({}));
vi.mock("@/components/layout/css/Analysis.css", () => ({}));
vi.mock("@/components/layout/css/Error.css", () => ({}));
vi.mock("@/components/layout/css/KeyFrames.css", () => ({}));
vi.mock("@/components/layout/css/Loading.css", () => ({}));
vi.mock("@/components/layout/css/MetaData.css", () => ({}));
vi.mock("@/components/layout/css/MiddleSlider.css", () => ({}));
vi.mock("@/components/layout/css/PlotLineButton.css", () => ({}));
vi.mock("@/components/layout/css/PlotLineOptions.css", () => ({}));
vi.mock("@/components/layout/css/ResizeBar.css", () => ({}));
vi.mock("@/components/layout/css/Scalers.css", () => ({}));
vi.mock("@/components/layout/css/ShaderEditor.css", () => ({}));
vi.mock("@/components/layout/css/ShowAnalysis.css", () => ({}));
vi.mock("@/components/layout/css/ShowLinePlot.css", () => ({}));
vi.mock("@/components/layout/css/ThemeSwitch.css", () => ({}));
vi.mock("@/components/layout/css/tweakpane.css", () => ({}));
vi.mock("@/components/layout/css/VariableScroller.css", () => ({}));
vi.mock("@/components/layout/css/WelcomeSplash.css", () => ({}));
vi.mock("@/components/plots/Plots.css", () => ({}));
vi.mock("@/components/plots/plotarea/LinePlot.css", () => ({}));

import {
  IDENTITY_CONVERSION,
  UNIT_PRESETS,
  UNIT_CATEGORY_LABELS,
  applyUnitConversion,
  applyDisplayUnitConversion,
  inverseDisplayUnitConversion,
  formatDisplayUnit,
  suggestConversionsForUnit,
  withSeawaterDensity,
} from "@/lib/unitConversion";
import { MetadataModal, getDefaultMetadataTab } from "@/components/elements/MetadataModal";
import AdjustPlot, {
  computeValueCropBounds,
  computeColorbarFitForCrop,
  isColorbarFittedToCrop,
  displayValueToNormalizedCrop,
  normalizedCropToDisplayValue,
  ValueCropControl,
} from "@/components/layout/MainPanel/AdjustPlot";
import MainPanel from "@/components/layout/MainPanel/MainPanel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useLanguageStore } from "@/lib/i18n";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof (globalThis as any).ResizeObserver === "undefined") {
  (globalThis as any).ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function renderIntoDom(element: React.ReactElement): { container: HTMLDivElement; unmount: () => void } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function byId(id: string) {
  const found = UNIT_PRESETS.find((u) => u.id === id);
  expect(found, `Missing UNIT_PRESETS entry: ${id}`).toBeDefined();
  return found!;
}

describe("Earth-Science Unit Conversions — physical accuracy, roundtrips & delta mode", () => {
  it("preserves all 16 legacy preset IDs for .bzproj backward compatibility and has unique IDs with valid categories", () => {
    const legacyIds = [
      "K_to_C", "C_to_K", "C_to_F",
      "Pa_to_hPa", "hPa_to_Pa", "Pa_to_dbar",
      "ms_to_cms", "cms_to_ms", "ms_to_kmh",
      "molm3_to_umolkg", "mmolm3_to_umolkg", "umolkg_to_mll",
      "kgm2s_to_mmday", "m_to_cm", "m_to_mm", "psu_to_gkg",
    ];
    for (const id of legacyIds) {
      expect(UNIT_PRESETS.some((p) => p.id === id)).toBe(true);
    }

    const ids = UNIT_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const preset of UNIT_PRESETS) {
      expect(Number.isFinite(preset.scale) && preset.scale !== 0).toBe(true);
      expect(Number.isFinite(preset.offset)).toBe(true);
      expect(preset.targetUnit.length).toBeGreaterThan(0);
      expect(preset.category).toBeDefined();
      expect(UNIT_CATEGORY_LABELS[preset.category!]).toBeDefined();
    }
  });

  it("roundtrips EVERY bidirectional preset pair accurately to 1e-9", () => {
    const pairs: Array<[string, string, number]> = [
      // Temperature
      ["K_to_C", "C_to_K", 288.15],
      ["C_to_F", "F_to_C", 22.5],
      ["K_to_F", "F_to_K", 300.15],
      // Pressure & Partial Pressure
      ["Pa_to_hPa", "hPa_to_Pa", 101325],
      ["Pa_to_dbar", "dbar_to_Pa", 5000000],
      ["Pa_to_kPa", "kPa_to_Pa", 101325],
      ["Pa_to_atm", "atm_to_Pa", 101325],
      ["atm_to_hPa", "hPa_to_atm", 1.05],
      ["Pa_to_uatm", "uatm_to_Pa", 40.53],
      ["bar_to_dbar", "dbar_to_bar", 2.5],
      // Marine Biogeochemistry & Dissolved O₂
      ["molm3_to_umolkg", "umolkg_to_molm3", 0.25],
      ["mmolm3_to_umolkg", "umolkg_to_mmolm3", 215.4],
      ["molm3_to_mmolm3", "mmolm3_to_molm3", 2.15],
      ["molkg_to_umolkg", "umolkg_to_molkg", 0.0021],
      ["umolkg_to_mll", "mll_to_umolkg", 220.0],
      ["umolkg_to_mgl_o2", "mgl_to_umolkg_o2", 220.0],
      ["mmolm3_to_mgl_o2", "mgl_to_mmolm3_o2", 250.0],
      ["kgm3_to_mgm3", "mgm3_to_kgm3", 1.2e-6],
      ["kgm3_to_ugm3", "ugm3_to_kgm3", 3.5e-8],
      // Atmospheric Trace Gases, Humidity, Ozone, Fractions & Vorticity
      ["molmol_to_ppm", "ppm_to_molmol", 420e-6],
      ["molmol_to_ppb", "ppb_to_molmol", 1.9e-6],
      ["molmol_to_ppt", "ppt_to_molmol", 5.2e-10],
      ["ppm_to_ppb", "ppb_to_ppm", 420],
      ["kgkg_to_gkg", "gkg_to_kgkg", 0.0145],
      ["DU_to_molm2", "molm2_to_DU", 300],
      ["kgm2_o3_to_DU", "DU_to_kgm2_o3", 0.0064245],
      ["fraction_to_pct", "pct_to_fraction", 0.675],
      ["s1_to_1e5s1", "e5s1_to_s1", 2.3e-5],
      ["s1_to_day1", "day1_to_s1", 1.5e-5],
      // Fluxes
      ["kgm2s_to_mmday", "mmday_to_kgm2s", 1.2e-4],
      ["kgm2s_to_mmhr", "mmhr_to_kgm2s", 2.5e-4],
      ["kgm2s_to_mmyr", "mmyr_to_kgm2s", 3.1e-5],
      ["ms_to_mmday", "mmday_to_ms", 1.2e-7],
      ["molm2s_to_molm2yr", "molm2yr_to_molm2s", 6.5e-8],
      ["molm2s_to_mmolm2day", "mmolm2day_to_molm2s", 6.5e-8],
      ["molCm2s_to_gCm2yr", "gCm2yr_to_molCm2s", 1.1e-7],
      ["kgCm2s_to_gCm2day", "gCm2day_to_kgCm2s", 2.2e-8],
      ["kgCm2s_to_gCm2yr", "gCm2yr_to_kgCm2s", 2.2e-8],
      // Radiation
      ["Wm2_to_MJm2day", "MJm2day_to_Wm2", 240],
      ["Jm2_hr_to_Wm2", "Wm2_to_Jm2_hr", 720000],
      ["Jm2_day_to_Wm2", "Wm2_to_Jm2_day", 1.728e7],
      // Velocity & Transport
      ["ms_to_cms", "cms_to_ms", 0.45],
      ["ms_to_kmh", "kmh_to_ms", 12.5],
      ["ms_to_kt", "kt_to_ms", 15.0],
      ["m3s_to_Sv", "Sv_to_m3s", 32.5e6],
      // Length & Geopotential
      ["m_to_cm", "cm_to_m", 0.35],
      ["m_to_mm", "mm_to_m", 0.0125],
      ["m_to_km", "km_to_m", 4500],
      ["m_to_ft", "ft_to_m", 1000],
      ["m2s2_to_gpm", "gpm_to_m2s2", 54000],
      ["m2s2_to_dagpm", "dagpm_to_m2s2", 54000],
      ["gpm_to_dagpm", "dagpm_to_gpm", 5500],
      // Salinity & Density
      ["psu_to_gkg", "gkg_to_psu", 35.0],
      ["kgm3_to_sigma", "sigma_to_kgm3", 1027.675],
    ];

    for (const [fwdId, revId, sample] of pairs) {
      const fwd = byId(fwdId);
      const rev = byId(revId);
      const forwardVal = applyUnitConversion(sample, fwd);
      const roundtripped = applyUnitConversion(forwardVal, rev);
      const relErr = Math.abs(roundtripped - sample) / Math.max(1, Math.abs(sample));
      expect(relErr, `Pair ${fwdId} <-> ${revId}`).toBeLessThan(1e-9);

      // Also check algebraic inverseDisplayUnitConversion
      const disp = applyDisplayUnitConversion(sample, fwd);
      const back = inverseDisplayUnitConversion(disp, fwd);
      const invErr = Math.abs(back - sample) / Math.max(1, Math.abs(sample));
      expect(invErr, `inverseDisplayUnitConversion for ${fwdId}`).toBeLessThan(1e-9);
    }
  });

  it("matches authoritative SI / TEOS-10 / WMO / García-Gordon physical reference values", () => {
    // Temperature
    expect(applyUnitConversion(273.15, byId("K_to_C"))).toBeCloseTo(0, 9);
    expect(applyUnitConversion(32, byId("F_to_C"))).toBeCloseTo(0, 9);
    expect(applyUnitConversion(212, byId("F_to_C"))).toBeCloseTo(100, 9);
    expect(applyUnitConversion(-40, byId("F_to_C"))).toBeCloseTo(-40, 9);
    expect(applyUnitConversion(273.15, byId("K_to_F"))).toBeCloseTo(32, 9);
    expect(applyUnitConversion(373.15, byId("K_to_F"))).toBeCloseTo(212, 9);

    // Pressure & pCO₂
    expect(applyUnitConversion(101325, byId("Pa_to_atm"))).toBeCloseTo(1, 9);
    expect(applyUnitConversion(1, byId("atm_to_hPa"))).toBeCloseTo(1013.25, 9);
    expect(applyUnitConversion(101325 * 400e-6, byId("Pa_to_uatm"))).toBeCloseTo(400, 9);
    expect(applyUnitConversion(1, byId("bar_to_dbar"))).toBeCloseTo(10, 9);

    // O₂ García & Gordon (1992) / Weiss (1970) & IUPAC M_O2 = 31.9988 g/mol
    expect(applyUnitConversion(1, byId("umolkg_to_mll"))).toBeCloseTo(0.0223916 * 1.025, 9);
    expect(applyUnitConversion(1, byId("umolkg_to_mgl_o2"))).toBeCloseTo(31.9988e-3 * 1.025, 9);
    expect(applyUnitConversion(100, byId("mmolm3_to_mgl_o2"))).toBeCloseTo(3.19988, 9);
    expect(applyUnitConversion(2.5, byId("mgm3_to_ugl"))).toBeCloseTo(2.5, 9);

    // Seawater density adjustment roundtrip at ρ = 1027.5 kg/m³
    for (const [fwdId, revId] of [
      ["molm3_to_umolkg", "umolkg_to_molm3"],
      ["mmolm3_to_umolkg", "umolkg_to_mmolm3"],
      ["umolkg_to_mll", "mll_to_umolkg"],
      ["umolkg_to_mgl_o2", "mgl_to_umolkg_o2"],
    ] as const) {
      const fwdDense = withSeawaterDensity(byId(fwdId), 1027.5);
      const revDense = withSeawaterDensity(byId(revId), 1027.5);
      const out = applyUnitConversion(applyUnitConversion(180, fwdDense), revDense);
      expect(out).toBeCloseTo(180, 9);
    }

    // Trace gases & WMO ozone
    expect(applyUnitConversion(420e-6, byId("molmol_to_ppm"))).toBeCloseTo(420, 9);
    expect(applyUnitConversion(1.9e-6, byId("molmol_to_ppb"))).toBeCloseTo(1900, 9);
    expect(applyUnitConversion(300, byId("DU_to_molm2"))).toBeCloseTo(300 * 4.4615e-4, 9);
    expect(applyUnitConversion(300 * 2.1415e-5, byId("kgm2_o3_to_DU"))).toBeCloseTo(300, 9);

    // Fluxes & Radiation
    expect(applyUnitConversion(1e-4, byId("kgm2s_to_mmday"))).toBeCloseTo(8.64, 9);
    expect(applyUnitConversion(1e-7, byId("molCm2s_to_gCm2yr"))).toBeCloseTo(1e-7 * 12.011 * 31557600, 9);
    expect(applyUnitConversion(100, byId("Wm2_to_MJm2day"))).toBeCloseTo(8.64, 9);
    expect(applyUnitConversion(360000, byId("Jm2_hr_to_Wm2"))).toBeCloseTo(100, 9);

    // Geopotential (500 hPa synoptic chart: 54000 m²/s² ≈ 550.65 dagpm)
    expect(applyUnitConversion(9.80665 * 5500, byId("m2s2_to_gpm"))).toBeCloseTo(5500, 9);
    expect(applyUnitConversion(9.80665 * 5500, byId("m2s2_to_dagpm"))).toBeCloseTo(550, 9);

    // TEOS-10 Salinity, Density anomaly σ, Sverdrup, Knots & Vorticity
    expect(applyUnitConversion(35, byId("psu_to_gkg"))).toBeCloseTo(35.16504, 9);
    expect(applyUnitConversion(1027.675, byId("kgm3_to_sigma"))).toBeCloseTo(27.675, 9);
    expect(applyUnitConversion(30e6, byId("m3s_to_Sv"))).toBeCloseTo(30, 9);
    expect(applyUnitConversion(10, byId("ms_to_kt"))).toBeCloseTo(19.4384449244, 7);
    expect(applyUnitConversion(2.5e-5, byId("s1_to_1e5s1"))).toBeCloseTo(2.5, 9);
  });

  it("omits zero-point offsets in isDelta mode across all affine conversions and leaves percent mode untouched", () => {
    const affinePresets = UNIT_PRESETS.filter((p) => p.offset !== 0);
    expect(affinePresets.length).toBeGreaterThanOrEqual(7);

    for (const p of affinePresets) {
      const delta = 2.5;
      const converted = applyDisplayUnitConversion(delta, p, { isDelta: true });
      expect(converted, `Delta forward for ${p.id}`).toBeCloseTo(delta * p.scale, 9);
      const back = inverseDisplayUnitConversion(converted, p, { isDelta: true });
      expect(back, `Delta inverse for ${p.id}`).toBeCloseTo(delta, 9);

      // Percent mode bypasses conversion completely
      expect(applyDisplayUnitConversion(15, p, { isPercent: true })).toBe(15);
      expect(formatDisplayUnit("K", p, { isPercent: true })).toBe("%");
    }
  });

  it("suggests top domain-appropriate conversions for ERA5, CMIP6 & oceanographic variables", () => {
    const idsOf = (unit: string, varName?: string) =>
      suggestConversionsForUnit(unit, varName).map((u) => u.id);

    // ERA5
    expect(idsOf("m**2 s**-2", "z")).toEqual(expect.arrayContaining(["m2s2_to_gpm", "m2s2_to_dagpm"]));
    expect(idsOf("m", "tp")[0]).toBe("m_to_mm");
    expect(idsOf("m/s", "tp")[0]).toBe("ms_to_mmday");
    expect(idsOf("J m**-2", "ssrd")).toEqual(expect.arrayContaining(["Jm2_hr_to_Wm2", "Jm2_day_to_Wm2"]));
    expect(idsOf("kg kg**-1", "q")).toContain("kgkg_to_gkg");
    expect(idsOf("s**-1", "vo")).toEqual(expect.arrayContaining(["s1_to_1e5s1", "s1_to_day1"]));
    expect(idsOf("s⁻¹", "d")).toContain("s1_to_1e5s1");
    expect(idsOf("kg m**-2", "tco3")).toContain("kgm2_o3_to_DU");
    expect(idsOf("(0 - 1)", "tcc")).toContain("fraction_to_pct");

    // CMIP6 & Marine Biogeochemistry
    expect(idsOf("mol m-2 s-1", "fgco2")[0]).toBe("molCm2s_to_gCm2yr");
    expect(idsOf("mol m-2 s-1", "fgco2")).toContain("molm2s_to_molm2yr");
    expect(idsOf("kg m-2 s-1", "gpp")[0]).toBe("kgCm2s_to_gCm2yr");
    expect(idsOf("Pa", "spco2")[0]).toBe("Pa_to_uatm");
    expect(idsOf("Pa", "fco2")[0]).toBe("Pa_to_uatm");
    expect(idsOf("Pa", "psl")[0]).toBe("Pa_to_hPa");
    expect(idsOf("µmol kg⁻¹", "o2")).toEqual(expect.arrayContaining(["umolkg_to_mll", "umolkg_to_mgl_o2"]));
    expect(idsOf("mmol m-3", "o2")).toEqual(expect.arrayContaining(["mmolm3_to_umolkg", "mmolm3_to_mgl_o2"]));
    expect(idsOf("mol/m3", "o2")).toContain("molm3_to_umolkg");
    expect(idsOf("umol/m3", "no3")).not.toContain("molm3_to_umolkg");
    expect(idsOf("kg m-3", "chlos")[0]).toBe("kgm3_to_mgm3");
    expect(idsOf("kg m-3", "rhopoto")[0]).toBe("kgm3_to_sigma");
    expect(idsOf("mol mol-1", "co2")).toEqual(expect.arrayContaining(["molmol_to_ppm", "molmol_to_ppb"]));
    expect(idsOf("PSU", "so")).toContain("psu_to_gkg");
    expect(idsOf("g/kg", "so")[0]).toBe("gkg_to_psu");
    expect(idsOf("K", "thetao")).toEqual(expect.arrayContaining(["K_to_C", "K_to_F"]));
    expect(idsOf("kg m-2 s-1", "pr")).toEqual(expect.arrayContaining(["kgm2s_to_mmday", "kgm2s_to_mmhr", "kgm2s_to_mmyr"]));
    expect(idsOf("m s-1", "uas")).toEqual(expect.arrayContaining(["ms_to_cms", "ms_to_kmh", "ms_to_kt"]));
    expect(idsOf("m3 s-1", "msftmz")).toContain("m3s_to_Sv");
  });
});

describe("MetadataModal — defaults to current variable info when loaded, structure when empty", () => {
  beforeEach(() => {
    useLanguageStore.setState({ language: "zh" });
    useZarrStore.setState({ ncModule: null });
    usePlotStore.setState({ showMetaModal: false });
  });

  it("defaults to 'vars' tab with complete active variable overview when a variable is loaded", () => {
    expect(getDefaultMetadataTab("OXY")).toBe("vars");
    expect(getDefaultMetadataTab(undefined)).toBe("structure");
    expect(getDefaultMetadataTab("Default")).toBe("structure");

    useGlobalStore.setState({
      variable: "OXY",
      variables: ["OXY", "TEMP"],
      dataShape: [33, 180, 360],
      dimNames: ["depth", "lat", "lon"],
      dimUnits: ["m", "degrees_north", "degrees_east"],
      units: ["µmol/kg"],
      scalingFactors: [0],
      metadata: {
        globalAttributes: { title: "WOA Dissolved Oxygen" },
      },
      zMeta: [
        {
          name: "OXY",
          dimensions: ["time", "depth", "lat", "lon"],
          shape: [12, 33, 180, 360],
          dtype: "float32",
          chunked: true,
          chunks: [1, 33, 90, 180],
          attributes: {
            long_name: "Dissolved Oxygen Concentration",
            units: "µmol/kg",
            institution: "NOAA NCEI",
          },
        },
      ],
    });
    usePlotStore.setState({ showMetaModal: true });

    const view = renderIntoDom(React.createElement(MetadataModal));
    const tabs = Array.from(document.body.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    expect(tabs.length).toBe(4);
    expect(tabs[0].dataset.tab).toBe("vars");
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs[0].textContent).toContain("当前变量 (OXY)");

    const text = document.body.textContent ?? "";
    expect(text).toContain("Dissolved Oxygen Concentration");
    expect(text).toContain("float32");
    expect(text).toContain("12 × 33 × 180 × 360");
    expect(text).toContain("(1, 33, 90, 180)");
    expect(text).toContain("NOAA NCEI");
    expect(text).not.toContain("lon: ?");

    // Switching to structure tab works in 1 click
    const structBtn = tabs.find((b) => b.dataset.tab === "structure")!;
    act(() => {
      structBtn.click();
    });
    expect(structBtn.getAttribute("aria-selected")).toBe("true");
    expect(document.body.textContent).toContain("文件结构");

    view.unmount();
  });

  it("falls back to 'structure' tab when no variable is selected", () => {
    useGlobalStore.setState({
      variable: undefined,
      variables: ["TEMP"],
      dataShape: [1, 1, 1],
      dimNames: [],
      dimUnits: [],
      units: [],
      zMeta: [{ name: "TEMP", dimensions: ["lat", "lon"], shape: [180, 360], dtype: "float32", attributes: {} }],
    });
    usePlotStore.setState({ showMetaModal: true });

    const view = renderIntoDom(React.createElement(MetadataModal));
    const tabs = Array.from(document.body.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    expect(tabs[0].dataset.tab).toBe("structure");
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    view.unmount();
  });
});

describe("ValueCropControl, Fit Colorbar algebra, Volume border placement & MainPanel layout", () => {
  beforeEach(() => {
    useLanguageStore.setState({ language: "zh" });
    usePlotStore.setState({
      plotType: "volume",
      valueRange: [0, 1],
      cScale: 1,
      cOffset: 0,
      volumeBorderPlacement: "auto",
    });
    useGlobalStore.setState({
      variable: "OXY",
      plotOn: true,
      isFlat: false,
      borderCompatible: true,
      dataShape: [33, 180, 360],
      dimNames: ["depth", "lat", "lon"],
      dimUnits: ["m", "degrees_north", "degrees_east"],
      valueScales: [{ minVal: 0, maxVal: 400 }],
      scalingFactors: [0],
      units: ["µmol/kg"],
    });
  });

  it("keeps computeValueCropBounds rock-steady against cScale/cOffset and computes exact Fit Colorbar cScale/cOffset", () => {
    // Raw physical bounds remain [0, 400] regardless of colorbar stretch
    const unstretched = computeValueCropBounds({
      valueScales: { minVal: 0, maxVal: 400 },
      scalingFactorExp: 0,
      cScale: 1,
      cOffset: 0,
      unitConversion: IDENTITY_CONVERSION,
    });
    const stretched = computeValueCropBounds({
      valueScales: { minVal: 0, maxVal: 400 },
      scalingFactorExp: 0,
      cScale: 3.57142857,
      cOffset: 0,
      unitConversion: IDENTITY_CONVERSION,
    });
    expect(unstretched.physMin).toBe(0);
    expect(unstretched.physMax).toBe(400);
    expect(stretched.physMin).toBe(0);
    expect(stretched.physMax).toBe(400);

    // Crop 0..112 on 0..400 -> [0, 0.28]
    const r0 = displayValueToNormalizedCrop(0, unstretched, IDENTITY_CONVERSION);
    const r1 = displayValueToNormalizedCrop(112, unstretched, IDENTITY_CONVERSION);
    expect(r0).toBeCloseTo(0, 9);
    expect(r1).toBeCloseTo(0.28, 9);
    expect(normalizedCropToDisplayValue(r1, stretched, IDENTITY_CONVERSION)).toBeCloseTo(112, 6);

    // Fit Colorbar algebra for [0, 0.28]
    const fit0112 = computeColorbarFitForCrop([r0, r1]);
    expect(fit0112.cScale).toBeCloseTo(1 / 0.28, 9);
    expect(fit0112.cOffset).toBeCloseTo(0, 9);
    expect(isColorbarFittedToCrop([r0, r1], fit0112.cScale, fit0112.cOffset)).toBe(true);
    expect(isColorbarFittedToCrop([r0, r1], 1, 0)).toBe(false);

    // Verify UnivariateColorbar inverse recovery for arbitrary [80, 200] on [0, 400] -> [0.2, 0.5]
    const fit80200 = computeColorbarFitForCrop([0.2, 0.5]);
    const origMin = 0;
    const origRange = 400;
    const recoveredSpan = origRange / fit80200.cScale;
    const recoveredMin = origMin - fit80200.cOffset * recoveredSpan;
    const recoveredMax = recoveredMin + recoveredSpan;
    expect(recoveredMin).toBeCloseTo(80, 9);
    expect(recoveredMax).toBeCloseTo(200, 9);
  });

  it("renders Fit Colorbar button & Auto-fit toggle in ValueCropControl and syncs PlotStore cScale/cOffset", () => {
    const bounds = computeValueCropBounds({
      valueScales: { minVal: 0, maxVal: 400 },
      unitConversion: IDENTITY_CONVERSION,
    });
    let currentRange = [0, 0.28];
    const setRange = (next: number[]) => {
      currentRange = next;
    };

    const view = renderIntoDom(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ValueCropControl, {
          range: currentRange,
          setRange,
          bounds,
          unitConversion: IDENTITY_CONVERSION,
          dispUnit: "µmol kg⁻¹",
        })
      )
    );

    // Shows Fit Colorbar button with physical range 0.00–112.00
    const fitBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("色标自适应 (0.00–112.00)")
    );
    expect(fitBtn).toBeDefined();

    act(() => {
      fitBtn!.click();
    });

    expect(usePlotStore.getState().cScale).toBeCloseTo(1 / 0.28, 6);
    expect(usePlotStore.getState().cOffset).toBeCloseTo(0, 6);

    // Now displays active fitted badge + Reset Scale button
    expect(view.container.textContent).toContain("色标已自适应");
    const resetScaleBtn = Array.from(view.container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("恢复色标")
    );
    expect(resetScaleBtn).toBeDefined();

    act(() => {
      resetScaleBtn!.click();
    });
    expect(usePlotStore.getState().cScale).toBe(1);
    expect(usePlotStore.getState().cOffset).toBe(0);

    // Enabling Auto-fit checkbox immediately fits colorbar to current crop
    const autoFitCheckbox = view.container.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    expect(autoFitCheckbox).not.toBeNull();
    expect(autoFitCheckbox!.checked).toBe(false);
    act(() => {
      autoFitCheckbox!.click();
    });
    expect(usePlotStore.getState().cScale).toBeCloseTo(1 / 0.28, 6);

    // Clicking crop Reset restores both valueRange and cScale/cOffset
    const cropResetBtn = view.container.querySelector('button[aria-label="重置"]') as HTMLButtonElement | null;
    expect(cropResetBtn).not.toBeNull();
    act(() => {
      cropResetBtn!.click();
    });
    expect(currentRange).toEqual([0, 1]);
    expect(usePlotStore.getState().cScale).toBe(1);
    expect(usePlotStore.getState().cOffset).toBe(0);

    view.unmount();
  });

  it("renders AdjustPlot 4 reorganized categories and toggles volumeBorderPlacement (auto/top/bottom)", () => {
    const view = renderIntoDom(
      React.createElement(TooltipProvider, null, React.createElement(AdjustPlot))
    );

    // Open AdjustPlot popover
    const triggerBtn = view.container.querySelector('button[aria-label="绘图设置"]') as HTMLButtonElement | null;
    expect(triggerBtn).not.toBeNull();
    act(() => {
      triggerBtn!.click();
    });

    const bodyText = document.body.textContent ?? "";
    expect(bodyText).toContain("体渲染参数");
    expect(bodyText).toContain("数值与坐标裁剪");
    expect(bodyText).toContain("底图与经纬参考");
    expect(bodyText).toContain("NaN 与像素显示");
    expect(bodyText).toContain("高级渲染参数");
    expect(bodyText).toContain("边界底面位置");

    const placementGroup = document.body.querySelector('[aria-label="边界底面位置"]');
    expect(placementGroup).not.toBeNull();
    const btns = Array.from(placementGroup!.querySelectorAll("button")) as HTMLButtonElement[];
    expect(btns.map((b) => b.textContent?.trim())).toEqual(["自动", "顶部", "底部"]);

    act(() => {
      btns[1].click(); // 顶部 -> 'top'
    });
    expect(usePlotStore.getState().volumeBorderPlacement).toBe("top");

    act(() => {
      btns[2].click(); // 底部 -> 'bottom'
    });
    expect(usePlotStore.getState().volumeBorderPlacement).toBe("bottom");

    act(() => {
      btns[0].click(); // 自动 -> 'auto'
    });
    expect(usePlotStore.getState().volumeBorderPlacement).toBe("auto");

    view.unmount();
  });

  it("renders MainPanel toolbar with Data vs View & Style grouping divider", () => {
    const view = renderIntoDom(
      React.createElement(TooltipProvider, null, React.createElement(MainPanel))
    );
    const toolbar = view.container.querySelector('[role="toolbar"]');
    expect(toolbar).not.toBeNull();
    const sep = toolbar!.querySelector('[role="separator"]');
    expect(sep).not.toBeNull();
    view.unmount();
  });
});
