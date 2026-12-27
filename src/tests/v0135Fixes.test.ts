import { describe, expect, it } from "vitest";
import { beautifyScientificText, formatGeoTick } from "@/lib/figureExport";
import { formatDisplayUnit, suggestConversionsForUnit, IDENTITY_CONVERSION } from "@/lib/unitConversion";
import { Num2String } from "@/components/elements/colorbarUtils";

describe("v0.13.5 scientific unit typography & exponent formatting", () => {
  it("converts ECMWF/Fortran ** exponents (ASCII & Unicode minus) to Unicode superscripts", () => {
    expect(beautifyScientificText("m**3 m**-3")).toBe("m³ m⁻³");
    expect(beautifyScientificText("m**3 m**−3")).toBe("m³ m⁻³");
    expect(beautifyScientificText("kg m**-2 s**-1")).toBe("kg m⁻² s⁻¹");
    expect(beautifyScientificText("W m**-2")).toBe("W m⁻²");
    expect(beautifyScientificText("m s**-1")).toBe("m s⁻¹");
    expect(beautifyScientificText("umol kg**-1")).toBe("μmol kg⁻¹");
    expect(beautifyScientificText("10**-6")).toBe("10⁻⁶");
  });

  it("formats display units cleanly without leaving raw ** asterisks", () => {
    expect(formatDisplayUnit("m**3 m**-3", IDENTITY_CONVERSION)).toBe("m³ m⁻³");
    expect(formatDisplayUnit("kg m**-2 s**-1", IDENTITY_CONVERSION)).toBe("kg m⁻² s⁻¹");
  });

  it("suggests conversions for ECMWF/Fortran ** units", () => {
    const precip = suggestConversionsForUnit("kg m**-2 s**-1", "tp");
    expect(precip.some((p) => p.id === "kgm2s_to_mmday")).toBe(true);
    const wind = suggestConversionsForUnit("m s**-1", "u10");
    expect(wind.some((p) => p.id === "ms_to_cms")).toBe(true);
  });

  it("snaps sub-femto floating-point zero jitter cleanly to '0' while preserving small fluxes", () => {
    expect(Num2String(-9.47e-21)).toBe("0");
    expect(Num2String(1e-18)).toBe("0");
    expect(Num2String(-0)).toBe("0");
    expect(Num2String(0.15)).toBe("0.15");
    expect(Num2String(1.2e-7)).toBe("1.20e-7");
  });
});

describe("v0.13.5 N/S/E/W geographic tick formatting", () => {
  it("formats longitudes with E/W instead of negative numbers", () => {
    expect(formatGeoTick(-180, false)).toBe("180°");
    expect(formatGeoTick(180, false)).toBe("180°");
    expect(formatGeoTick(-120, false)).toBe("120°W");
    expect(formatGeoTick(-60, false)).toBe("60°W");
    expect(formatGeoTick(0, false)).toBe("0°");
    expect(formatGeoTick(80, false)).toBe("80°E");
    expect(formatGeoTick(200, false)).toBe("160°W");
  });

  it("formats latitudes with N/S instead of negative numbers", () => {
    expect(formatGeoTick(-60, true)).toBe("60°S");
    expect(formatGeoTick(-30, true)).toBe("30°S");
    expect(formatGeoTick(0, true)).toBe("0°");
    expect(formatGeoTick(30, true)).toBe("30°N");
    expect(formatGeoTick(60, true)).toBe("60°N");
  });
});
