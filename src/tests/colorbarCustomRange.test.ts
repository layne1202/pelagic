import { describe, expect, it, beforeAll, beforeEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import fs from "node:fs";
import path from "node:path";

// Mock CSS files imported by Colorbar & its dependencies
vi.mock("@/components/layout/css/Colorbar.css", () => ({}));
vi.mock("@/components/layout/css/MetaData.css", () => ({}));
vi.mock("@/components/layout/css/MainPanel.css", () => ({}));

import {
  UnivariateColorbar,
  ColorbarRangeEditor,
  computeColorScaleOffsetForRange,
  colorScaleOffsetToRange,
} from "@/components/elements/UnivariateColorbar";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useLanguageStore } from "@/lib/i18n";
import { IDENTITY_CONVERSION, UNIT_PRESETS } from "@/lib/unitConversion";
import { compileShaderExpression } from "@/lib/shaderToJs";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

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

function setInputValue(input: HTMLInputElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    nativeSetter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** Pure JS mirror of the separated shader evaluation equation in volumeHelpers/commonHelpers/volume/points. */
function evaluateSeparatedShaderSample(params: {
  val: number;
  origMin: number;
  origMax: number;
  threshold: [number, number];
  cScale: number;
  cOffset: number;
}): { visible: boolean; d: number; rawNorm: number } {
  const { val, origMin, origMax, threshold, cScale, cOffset } = params;
  const rawNorm = (val - origMin) / (origMax - origMin);
  const d = Math.min(Math.max(rawNorm * cScale + cOffset, 0.0), 0.995);
  const passMin = threshold[0] <= 0.0 || rawNorm >= threshold[0];
  const passMax = threshold[1] >= 1.0 || rawNorm <= threshold[1];
  return { visible: passMin && passMax, d, rawNorm };
}

describe("Custom Colorbar Range & Shader Value-Crop Separation", () => {
  beforeAll(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
  });

  beforeEach(() => {
    useLanguageStore.setState({ language: "zh" });
    useGlobalStore.setState({
      variable: "o2",
      valueScales: [{ minVal: 0, maxVal: 400 }],
      scalingFactors: [0],
      transferFunc: compileShaderExpression(undefined),
      units: ["umol kg-1"],
    });
    useAnalysisStore.setState({
      analysisMode: false,
      analysisArray: new Float32Array(0),
      analysisInfo: { operation: undefined, kernelOp: undefined } as any,
    });
    usePlotStore.setState({
      cScale: 1,
      cOffset: 0,
      colorScale: undefined,
      valueRange: [0, 1],
      unitConversion: IDENTITY_CONVERSION,
      temporalMode: "raw",
      diffMeta: null,
    });
    useColormapStore.setState({
      extendArrows: false,
      discreteLevels: 0,
    });
  });

  describe("Pure Math Helpers (computeColorScaleOffsetForRange & colorScaleOffsetToRange)", () => {
    it("maps [0, 60] on [0, 400] data to cScale=400/60, cOffset=0 and inverts cleanly", () => {
      const res = computeColorScaleOffsetForRange(0, 400, 0, 60);
      expect(res).not.toBeNull();
      expect(res!.cScale).toBeCloseTo(400 / 60, 10);
      expect(res!.cOffset).toBe(0);
      expect(Object.is(res!.cOffset, -0)).toBe(false);

      const recovered = colorScaleOffsetToRange(0, 400, res!.cScale, res!.cOffset);
      expect(recovered.min).toBeCloseTo(0, 10);
      expect(recovered.max).toBeCloseTo(60, 10);
    });

    it("handles sub-ranges, expanded ranges, negative numbers, and Value Crop Fit ratios", () => {
      // Sub-range [100, 300] on [0, 400]
      const sub = computeColorScaleOffsetForRange(0, 400, 100, 300)!;
      expect(sub.cScale).toBeCloseTo(2, 10);
      expect(sub.cOffset).toBeCloseTo(-0.5, 10);
      expect(colorScaleOffsetToRange(0, 400, sub.cScale, sub.cOffset)).toEqual({ min: 100, max: 300 });

      // Expanded range [-50, 150] on [0, 100]
      const exp = computeColorScaleOffsetForRange(0, 100, -50, 150)!;
      expect(exp.cScale).toBeCloseTo(0.5, 10);
      expect(exp.cOffset).toBeCloseTo(0.25, 10);
      const expRec = colorScaleOffsetToRange(0, 100, exp.cScale, exp.cOffset);
      expect(expRec.min).toBeCloseTo(-50, 10);
      expect(expRec.max).toBeCloseTo(150, 10);

      // Value Crop [0, 0.28] Fit Colorbar on [0, 400] -> [0, 112]
      const fit = colorScaleOffsetToRange(0, 400, 1 / 0.28, 0);
      expect(fit.min).toBeCloseTo(0, 10);
      expect(fit.max).toBeCloseTo(112, 10);

      // Value Crop [0.1, 0.38] Fit Colorbar on [0, 400] -> [40, 152]
      const fitBoth = colorScaleOffsetToRange(0, 400, 1 / 0.28, -0.1 / 0.28);
      expect(fitBoth.min).toBeCloseTo(40, 10);
      expect(fitBoth.max).toBeCloseTo(152, 10);
    });

    it("rejects degenerate or invalid bounds safely", () => {
      expect(computeColorScaleOffsetForRange(0, 400, 60, 60)).toBeNull();
      expect(computeColorScaleOffsetForRange(0, 400, 80, 60)).toBeNull();
      expect(computeColorScaleOffsetForRange(10, 10, 0, 20)).toBeNull();
      expect(computeColorScaleOffsetForRange(0, 400, NaN, 60)).toBeNull();
      expect(computeColorScaleOffsetForRange(0, 400, 0, Infinity)).toBeNull();

      expect(colorScaleOffsetToRange(0, 400, 0, 0)).toEqual({ min: 0, max: 400 });
      expect(colorScaleOffsetToRange(0, 400, -2, 0)).toEqual({ min: 0, max: 400 });
      expect(colorScaleOffsetToRange(0, 400, NaN, 0)).toEqual({ min: 0, max: 400 });
    });
  });

  describe("Unit Conversion (K -> °C) Custom Colorbar Range", () => {
    it("setting displayed range [0, 15] °C on [273.15, 303.15] K maps cleanly to raw [273.15, 288.15] K", () => {
      const kToC = UNIT_PRESETS.find((u) => u.id === "K_to_C")!;
      useGlobalStore.setState({
        variable: "temp",
        valueScales: [{ minVal: 273.15, maxVal: 303.15 }],
        scalingFactors: [0],
      });
      usePlotStore.setState({
        cScale: 1,
        cOffset: 0,
        unitConversion: kToC,
        temporalMode: "raw",
        diffMeta: null,
      });

      const view = renderIntoDom(
        React.createElement(ColorbarRangeEditor, { displayUnit: "°C" })
      );
      const minInput = view.container.querySelector('[data-testid="colorbar-range-min-input"]') as HTMLInputElement;
      const maxInput = view.container.querySelector('[data-testid="colorbar-range-max-input"]') as HTMLInputElement;
      const applyBtn = view.container.querySelector('[data-testid="colorbar-range-apply"]') as HTMLButtonElement;

      expect(minInput.value).toBe("0");
      expect(maxInput.value).toBe("30");

      setInputValue(minInput, "0");
      setInputValue(maxInput, "15");
      act(() => {
        applyBtn.click();
      });

      const { cScale, cOffset } = usePlotStore.getState();
      const rawRange = colorScaleOffsetToRange(273.15, 303.15, cScale, cOffset);
      expect(rawRange.min).toBeCloseTo(273.15, 6);
      expect(rawRange.max).toBeCloseTo(288.15, 6);
      expect(cScale).toBeCloseTo(2, 6);
      expect(cOffset).toBeCloseTo(0, 6);

      view.unmount();
    });

    it("supports negative displayed values under K -> °C (e.g. [-5, 15] °C -> [268.15, 288.15] K)", () => {
      const kToC = UNIT_PRESETS.find((u) => u.id === "K_to_C")!;
      useGlobalStore.setState({
        valueScales: [{ minVal: 273.15, maxVal: 303.15 }],
        scalingFactors: [0],
      });
      usePlotStore.setState({ cScale: 1, cOffset: 0, unitConversion: kToC });

      const view = renderIntoDom(React.createElement(ColorbarRangeEditor, { displayUnit: "°C" }));
      const minInput = view.container.querySelector('[data-testid="colorbar-range-min-input"]') as HTMLInputElement;
      const maxInput = view.container.querySelector('[data-testid="colorbar-range-max-input"]') as HTMLInputElement;
      const applyBtn = view.container.querySelector('[data-testid="colorbar-range-apply"]') as HTMLButtonElement;

      setInputValue(minInput, "-5");
      setInputValue(maxInput, "15");
      act(() => {
        applyBtn.click();
      });

      const { cScale, cOffset } = usePlotStore.getState();
      const rawRange = colorScaleOffsetToRange(273.15, 303.15, cScale, cOffset);
      expect(rawRange.min).toBeCloseTo(268.15, 6);
      expect(rawRange.max).toBeCloseTo(288.15, 6);
      expect(cScale).toBeCloseTo(1.5, 6);
      expect(cOffset).toBeCloseTo(0.25, 6);

      view.unmount();
    });
  });

  describe("UnivariateColorbar Direct Click-to-Edit & External Store Sync", () => {
    it("clicking endpoint ticks edits Min/Max inline, supports Enter/Esc/validation, and 1-click resets", () => {
      const view = renderIntoDom(
        React.createElement(UnivariateColorbar, { width: 512, height: 24, tickCount: 5 })
      );

      // Initial ticks: 0, 100, 200, 300, 400
      const minBtn = view.container.querySelector('[data-testid="colorbar-min-tick"]') as HTMLButtonElement;
      const maxBtn = view.container.querySelector('[data-testid="colorbar-max-tick"]') as HTMLButtonElement;
      expect(minBtn.textContent).toBe("0");
      expect(maxBtn.textContent).toBe("400");
      expect(view.container.querySelector('[data-testid="colorbar-reset-button"]')).toBeNull();

      // Click max endpoint -> turns into inline input -> type 60 -> press Enter
      act(() => {
        maxBtn.click();
      });
      const maxInput = view.container.querySelector('[data-testid="colorbar-max-input"]') as HTMLInputElement;
      expect(maxInput).not.toBeNull();
      expect(maxInput.value).toBe("400");

      setInputValue(maxInput, "60");
      act(() => {
        maxInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });

      // Store immediately updated to [0, 60]
      expect(usePlotStore.getState().cScale).toBeCloseTo(400 / 60, 8);
      expect(usePlotStore.getState().cOffset).toBeCloseTo(0, 8);

      // Ticks updated to 0, 15, 30, 45, 60 and Reset button visible
      expect(view.container.querySelector('[data-testid="colorbar-min-tick"]')?.textContent).toBe("0");
      expect(view.container.querySelector('[data-testid="colorbar-mid-tick-1"]')?.textContent).toBe("15");
      expect(view.container.querySelector('[data-testid="colorbar-mid-tick-2"]')?.textContent).toBe("30");
      expect(view.container.querySelector('[data-testid="colorbar-mid-tick-3"]')?.textContent).toBe("45");
      expect(view.container.querySelector('[data-testid="colorbar-max-tick"]')?.textContent).toBe("60");

      const resetBtn = view.container.querySelector('[data-testid="colorbar-reset-button"]') as HTMLButtonElement;
      expect(resetBtn).not.toBeNull();

      // Test Escape cancels without changing store
      act(() => {
        (view.container.querySelector('[data-testid="colorbar-min-tick"]') as HTMLButtonElement).click();
      });
      const minInput = view.container.querySelector('[data-testid="colorbar-min-input"]') as HTMLInputElement;
      setInputValue(minInput, "25");
      act(() => {
        minInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(usePlotStore.getState().cScale).toBeCloseTo(400 / 60, 8);
      expect(view.container.querySelector('[data-testid="colorbar-min-tick"]')?.textContent).toBe("0");

      // Test invalid min >= max rejected cleanly
      act(() => {
        (view.container.querySelector('[data-testid="colorbar-min-tick"]') as HTMLButtonElement).click();
      });
      const minInput2 = view.container.querySelector('[data-testid="colorbar-min-input"]') as HTMLInputElement;
      setInputValue(minInput2, "999");
      act(() => {
        minInput2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(usePlotStore.getState().cScale).toBeCloseTo(400 / 60, 8);
      expect(view.container.querySelector('[data-testid="colorbar-min-tick"]')?.textContent).toBe("0");

      // Click 1-click Reset -> back to 0..400
      act(() => {
        resetBtn.click();
      });
      expect(usePlotStore.getState().cScale).toBe(1);
      expect(usePlotStore.getState().cOffset).toBe(0);
      expect(view.container.querySelector('[data-testid="colorbar-max-tick"]')?.textContent).toBe("400");
      expect(view.container.querySelector('[data-testid="colorbar-reset-button"]')).toBeNull();

      // Test blur commits inline edit (typing negative min -20 and blurring)
      act(() => {
        (view.container.querySelector('[data-testid="colorbar-min-tick"]') as HTMLButtonElement).click();
      });
      const minBlurInput = view.container.querySelector('[data-testid="colorbar-min-input"]') as HTMLInputElement;
      setInputValue(minBlurInput, "-20");
      act(() => {
        minBlurInput.blur();
      });
      const recoveredBlur = colorScaleOffsetToRange(
        0,
        400,
        usePlotStore.getState().cScale,
        usePlotStore.getState().cOffset
      );
      expect(recoveredBlur.min).toBeCloseTo(-20, 6);
      expect(recoveredBlur.max).toBeCloseTo(400, 6);
      expect(view.container.querySelector('[data-testid="colorbar-min-tick"]')?.textContent).toBe("-20");

      view.unmount();
    });

    it("supports scalingFactors (e.g. 10^-2) together with ColorbarRangeEditor apply & reset", () => {
      // Raw data [0, 40000] with scalingFactors=[-2] displays as [0, 400]
      useGlobalStore.setState({
        valueScales: [{ minVal: 0, maxVal: 40000 }],
        scalingFactors: [-2],
      });
      const onApplied = vi.fn();
      const view = renderIntoDom(
        React.createElement(ColorbarRangeEditor, { displayUnit: "µmol kg⁻¹", onApplied })
      );
      const minInput = view.container.querySelector('[data-testid="colorbar-range-min-input"]') as HTMLInputElement;
      const maxInput = view.container.querySelector('[data-testid="colorbar-range-max-input"]') as HTMLInputElement;
      const applyBtn = view.container.querySelector('[data-testid="colorbar-range-apply"]') as HTMLButtonElement;
      const resetBtn = view.container.querySelector('[data-testid="colorbar-range-reset"]') as HTMLButtonElement;

      expect(minInput.value).toBe("0");
      expect(maxInput.value).toBe("400");

      setInputValue(minInput, "0");
      setInputValue(maxInput, "60");
      act(() => {
        applyBtn.click();
      });

      expect(onApplied).toHaveBeenCalledTimes(1);
      expect(usePlotStore.getState().cScale).toBeCloseTo(400 / 60, 8);
      expect(usePlotStore.getState().cOffset).toBeCloseTo(0, 8);

      // Invalid min >= max shows alert and does not overwrite store
      setInputValue(minInput, "100");
      setInputValue(maxInput, "50");
      act(() => {
        applyBtn.click();
      });
      expect(view.container.querySelector('[role="alert"]')).not.toBeNull();
      expect(usePlotStore.getState().cScale).toBeCloseTo(400 / 60, 8);

      // Reset restores (1, 0)
      act(() => {
        resetBtn.click();
      });
      expect(usePlotStore.getState().cScale).toBe(1);
      expect(usePlotStore.getState().cOffset).toBe(0);

      view.unmount();
    });

    it("reflects external PlotStore cScale/cOffset updates (e.g. Value Crop 0-112 Fit Colorbar) immediately with zero oscillation", () => {
      const view = renderIntoDom(
        React.createElement(UnivariateColorbar, { width: 512, height: 24, tickCount: 5 })
      );

      let storeWriteCount = 0;
      const unsubscribe = usePlotStore.subscribe(() => {
        storeWriteCount += 1;
      });

      // Simulate AdjustPlot "Fit Colorbar to Value Crop" for valueRange = [0, 0.28] (0-112 on 0-400)
      act(() => {
        usePlotStore.setState({
          valueRange: [0, 0.28],
          cScale: 1 / 0.28,
          cOffset: 0,
        });
      });

      // Only the 1 external write occurred — zero ping-pong write-back from UnivariateColorbar!
      expect(storeWriteCount).toBe(1);
      expect(view.container.querySelector('[data-testid="colorbar-min-tick"]')?.textContent).toBe("0");
      expect(view.container.querySelector('[data-testid="colorbar-mid-tick-1"]')?.textContent).toBe("28");
      expect(view.container.querySelector('[data-testid="colorbar-mid-tick-2"]')?.textContent).toBe("56");
      expect(view.container.querySelector('[data-testid="colorbar-mid-tick-3"]')?.textContent).toBe("84");
      expect(view.container.querySelector('[data-testid="colorbar-max-tick"]')?.textContent).toBe("112");
      expect(view.container.querySelector('[data-testid="colorbar-reset-button"]')).not.toBeNull();

      // Simulate external reset (performFullReset) -> immediately reflects 0..400 with zero extra writes
      act(() => {
        usePlotStore.setState({ valueRange: [0, 1], cScale: 1, cOffset: 0 });
      });
      expect(storeWriteCount).toBe(2);
      expect(view.container.querySelector('[data-testid="colorbar-min-tick"]')?.textContent).toBe("0");
      expect(view.container.querySelector('[data-testid="colorbar-max-tick"]')?.textContent).toBe("400");

      // Simulate .bzproj restore to [40, 152] (r0=0.1, r1=0.38)
      act(() => {
        usePlotStore.setState({ cScale: 1 / 0.28, cOffset: -0.1 / 0.28 });
      });
      expect(storeWriteCount).toBe(3);
      expect(view.container.querySelector('[data-testid="colorbar-min-tick"]')?.textContent).toBe("40");
      expect(view.container.querySelector('[data-testid="colorbar-max-tick"]')?.textContent).toBe("152");

      unsubscribe();
      view.unmount();
    });
  });

  describe("Shader Value-Crop vs Colorbar Stretch Separation (Volume, OrthoSlice, Surface, Points)", () => {
    const readSrc = (rel: string) =>
      fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");

    it("volumeHelpers.ts tests u.threshold against pre-stretch rawNorm, not post-clamp d", () => {
      const src = readSrc("src/gpu/tsl/utils/volumeHelpers.ts");
      const fnStart = src.indexOf("export const sampleVoxel");
      const fnEnd = src.indexOf("export const isMissing", fnStart);
      const body = src.slice(fnStart, fnEnd);

      expect(body).toContain("const rawNorm = float(0.0).toVar('rawNorm')");
      expect(body).toContain("rawNorm.assign(select(missing, float(0.0), h.rescaler(res.val)))");
      expect(body).toContain("d.assign(clamp(rawNorm.mul(u.cScale).add(u.cOffset), 0.0, 0.995))");
      expect(body).toContain("rawNorm.greaterThanEqual(u.threshold.x)");
      expect(body).toContain("rawNorm.lessThanEqual(u.threshold.y)");
      // Must NEVER test u.threshold against post-stretch d
      expect(body).not.toContain("d.greaterThanEqual(u.threshold.x)");
      expect(body).not.toContain("d.lessThanEqual(u.threshold.y)");
    });

    it("commonHelpers.ts, volume.ts, and points.ts consistently test u.threshold on pre-stretch rawNorm", () => {
      const commonSrc = readSrc("src/gpu/tsl/utils/commonHelpers.ts");
      const surfStart = commonSrc.indexOf("export const sampleSurfaceColor");
      const surfEnd = commonSrc.indexOf("export const overlayOr", surfStart);
      const surfBody = commonSrc.slice(surfStart, surfEnd);
      expect(surfBody).toContain("rawNorm.assign( strength )");
      expect(surfBody).toContain("clamp( rawNorm.mul( u.cScale ).add( u.cOffset ), 0.0, 0.995 )");
      expect(surfBody).toContain("rawNorm.greaterThanEqual( u.threshold.x )");
      expect(surfBody).toContain("rawNorm.lessThanEqual( u.threshold.y )");
      expect(surfBody).not.toContain("strength.greaterThanEqual( u.threshold.x )");

      const volumeSrc = readSrc("src/gpu/tsl/volume.ts");
      const sliceStart = volumeSrc.indexOf("export const createOrthoSliceMaterial");
      const sliceBody = volumeSrc.slice(sliceStart);
      expect(sliceBody).toContain("const rawNorm = h.rescaler(s.val)");
      expect(sliceBody).toContain("clamp(rawNorm.mul(u.cScale).add(u.cOffset), 0.0, 0.995)");
      expect(sliceBody).toContain("rawNorm.greaterThanEqual(u.threshold.x)");
      expect(sliceBody).toContain("rawNorm.lessThanEqual(u.threshold.y)");
      expect(sliceBody).not.toContain("scaled.greaterThanEqual(u.threshold.x)");

      const pointsSrc = readSrc("src/gpu/tsl/points.ts");
      expect(pointsSrc).toContain("const rawNorm = (bivariate ? rawValue : h.rescaler(rawValue))");
      expect(pointsSrc).toContain("clamp(rawNorm.mul(u.cScale).add(u.cOffset), 0.0, 0.995)");
      expect(pointsSrc).toContain("rawNorm.greaterThan(u.threshold.y)");
      expect(pointsSrc).toContain("rawNorm.lessThan(u.threshold.x)");
      expect(pointsSrc).not.toContain("stretchedVal.greaterThan(u.threshold.y)");
      expect(pointsSrc).not.toContain("stretchedVal.lessThan(u.threshold.x)");
    });

    it("satisfies both Scenario A (0-60 saturation, uncropped) and Scenario B (0-112 cropped + fitted colorbar)", () => {
      // Scenario A: Custom Colorbar 0-60 on 0-400 data, NO value cropping (valueRange = [0, 1])
      const scaleA = computeColorScaleOffsetForRange(0, 400, 0, 60)!;
      const oxy200A = evaluateSeparatedShaderSample({
        val: 200,
        origMin: 0,
        origMax: 400,
        threshold: [0, 1],
        ...scaleA,
      });
      const oxy30A = evaluateSeparatedShaderSample({
        val: 30,
        origMin: 0,
        origMax: 400,
        threshold: [0, 1],
        ...scaleA,
      });
      expect(oxy200A.visible).toBe(true);
      expect(oxy200A.d).toBeCloseTo(0.995, 6); // Saturated to top color!
      expect(oxy30A.visible).toBe(true);
      expect(oxy30A.d).toBeCloseTo(0.5, 6); // Exact midpoint of 0-60 colormap!

      // Scenario B: Value Crop 0-112 (valueRange = [0, 0.28]) AND Fit Colorbar to 0-112
      const scaleB = computeColorScaleOffsetForRange(0, 400, 0, 112)!;
      const oxy200B = evaluateSeparatedShaderSample({
        val: 200,
        origMin: 0,
        origMax: 400,
        threshold: [0, 0.28],
        ...scaleB,
      });
      const oxy112B = evaluateSeparatedShaderSample({
        val: 112,
        origMin: 0,
        origMax: 400,
        threshold: [0, 0.28],
        ...scaleB,
      });
      const oxy56B = evaluateSeparatedShaderSample({
        val: 56,
        origMin: 0,
        origMax: 400,
        threshold: [0, 0.28],
        ...scaleB,
      });
      expect(oxy200B.visible).toBe(false); // Stays CROPPED OUT (hidden)!
      expect(oxy112B.visible).toBe(true);
      expect(oxy112B.d).toBeCloseTo(0.995, 6); // Top color of 0-112 colorbar!
      expect(oxy56B.visible).toBe(true);
      expect(oxy56B.d).toBeCloseTo(0.5, 6); // Midpoint of 0-112 colorbar!

      // Both lower and upper crop [80, 200] (valueRange = [0.2, 0.5]) + Fit Colorbar 80-200
      const scaleC = computeColorScaleOffsetForRange(0, 400, 80, 200)!;
      expect(
        evaluateSeparatedShaderSample({ val: 40, origMin: 0, origMax: 400, threshold: [0.2, 0.5], ...scaleC }).visible
      ).toBe(false);
      expect(
        evaluateSeparatedShaderSample({ val: 300, origMin: 0, origMax: 400, threshold: [0.2, 0.5], ...scaleC }).visible
      ).toBe(false);
      const midC = evaluateSeparatedShaderSample({
        val: 140,
        origMin: 0,
        origMax: 400,
        threshold: [0.2, 0.5],
        ...scaleC,
      });
      expect(midC.visible).toBe(true);
      expect(midC.d).toBeCloseTo(0.5, 6);
    });
  });
});
