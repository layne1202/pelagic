import { beautifyScientificText } from "@/lib/figureExport";

/**
 * Display-layer physical unit conversion (never mutates underlying NetCDF files).
 * Supports comprehensive atmospheric, oceanic, and Earth-science conversions
 * using exact SI / TEOS-10 / WMO / IUPAC constants, plus custom linear `a*x + b`.
 */

export type UnitCategory =
  | "temperature"
  | "pressure"
  | "biogeochem"
  | "flux"
  | "velocity"
  | "length"
  | "salinity"
  | "radiation"
  | "atmosphere";

export interface UnitConversion {
  id: string;
  label: string;
  labelZh: string;
  fromHint: string;
  targetUnit: string;
  scale: number;
  offset: number;
  category?: UnitCategory;
  /** Optional reference seawater density (kg/m^3) for molar/mass conversions */
  densityRef?: number;
  /** Density exponent for seawater conversions: -1 for /rho (mol/m³→µmol/kg), +1 for *rho (µmol/kg→mL/L) */
  densityExponent?: 1 | -1;
}

export const UNIT_CATEGORY_LABELS: Record<UnitCategory, { en: string; zh: string }> = {
  temperature: { en: "Temperature", zh: "温度" },
  pressure: { en: "Pressure & Partial Pressure", zh: "气压 / 静水压 / 分压" },
  biogeochem: { en: "Dissolved Gases & Biogeochemistry", zh: "溶解氧 / 营养盐 / 碳化学" },
  atmosphere: { en: "Atmosphere & Trace Gases", zh: "大气痕量气体 / 混合比 / 涡度" },
  flux: { en: "Precipitation & Mass/Carbon Fluxes", zh: "降水 / 蒸发 / 碳与氧通量" },
  radiation: { en: "Radiation & Heat Flux", zh: "辐射与热通量" },
  velocity: { en: "Velocity, Wind & Transport", zh: "风速 / 海流 / 输运" },
  length: { en: "Length, Sea Level & Geopotential", zh: "高度 / 海平面 / 位势高度" },
  salinity: { en: "Salinity & Seawater Density", zh: "盐度与海水密度" },
};

export const IDENTITY_CONVERSION: UnitConversion = {
  id: "none",
  label: "Original",
  labelZh: "原始单位",
  fromHint: "",
  targetUnit: "",
  scale: 1,
  offset: 0,
};

// Exact physical reference constants
const RHO_SW_REF = 1025; // kg/m³ nominal surface seawater density
const O2_MOLAR_VOL_STP = 0.0223916; // mL/µmol (22.3916 L/mol, García & Gordon 1992 / Weiss 1970)
const O2_MOLAR_MASS_MG_PER_UMOL = 31.9988e-3; // mg/µmol (IUPAC O₂ = 31.9988 g/mol)
const CARBON_MOLAR_MASS = 12.011; // g/mol (IUPAC C)
const SEC_PER_DAY = 86400;
const SEC_PER_JULIAN_YEAR = 86400 * 365.25; // 31,557,600 s
const STD_ATM_PA = 101325; // Pa (exact SI standard atmosphere)
const STD_GRAVITY = 9.80665; // m s⁻² (WMO / ISO standard gravity)
const TEOS10_UPS = 35.16504 / 35.0; // TEOS-10 Reference Salinity factor S_R = u_PS * S_P
const DU_TO_MOL_M2 = 4.4615e-4; // mol m⁻² per Dobson Unit (WMO/TROPOMI)
const DU_TO_KG_O3_M2 = 2.1415e-5; // kg O₃ m⁻² per Dobson Unit (WMO/ERA5)

export const UNIT_PRESETS: UnitConversion[] = [
  // ---- Top commonly used presets kept near front for quick CommandPalette access ----
  // Temperature
  { id: "K_to_C", category: "temperature", label: "K → °C", labelZh: "K → °C（开尔文转摄氏度）", fromHint: "k|kelvin", targetUnit: "°C", scale: 1, offset: -273.15 },
  { id: "C_to_K", category: "temperature", label: "°C → K", labelZh: "°C → K（摄氏度转开尔文）", fromHint: "c|degc|celsius|°c", targetUnit: "K", scale: 1, offset: 273.15 },
  { id: "C_to_F", category: "temperature", label: "°C → °F", labelZh: "°C → °F（摄氏度转华氏度）", fromHint: "c|degc|celsius|°c", targetUnit: "°F", scale: 1.8, offset: 32 },
  { id: "F_to_C", category: "temperature", label: "°F → °C", labelZh: "°F → °C（华氏度转摄氏度）", fromHint: "f|degf|fahrenheit|°f", targetUnit: "°C", scale: 5 / 9, offset: -32 * (5 / 9) },
  { id: "K_to_F", category: "temperature", label: "K → °F", labelZh: "K → °F（开尔文转华氏度）", fromHint: "k|kelvin", targetUnit: "°F", scale: 1.8, offset: 32 - 273.15 * 1.8 },
  { id: "F_to_K", category: "temperature", label: "°F → K", labelZh: "°F → K（华氏度转开尔文）", fromHint: "f|degf|fahrenheit|°f", targetUnit: "K", scale: 5 / 9, offset: 273.15 - (32 * 5) / 9 },

  // Pressure & Partial Pressure
  { id: "Pa_to_hPa", category: "pressure", label: "Pa → hPa", labelZh: "Pa → hPa（百帕）", fromHint: "pa", targetUnit: "hPa", scale: 0.01, offset: 0 },
  { id: "hPa_to_Pa", category: "pressure", label: "hPa → Pa", labelZh: "hPa → Pa（帕斯卡）", fromHint: "hpa|mbar", targetUnit: "Pa", scale: 100, offset: 0 },
  { id: "hPa_to_kPa", category: "pressure", label: "hPa → kPa", labelZh: "hPa → kPa（千帕）", fromHint: "hpa|mbar", targetUnit: "kPa", scale: 0.1, offset: 0 },
  { id: "kPa_to_hPa", category: "pressure", label: "kPa → hPa", labelZh: "kPa → hPa（百帕）", fromHint: "kpa", targetUnit: "hPa", scale: 10, offset: 0 },
  { id: "Pa_to_dbar", category: "pressure", label: "Pa → dbar", labelZh: "Pa → dbar（分巴 / 静水压）", fromHint: "pa", targetUnit: "dbar", scale: 1e-4, offset: 0 },
  { id: "dbar_to_Pa", category: "pressure", label: "dbar → Pa", labelZh: "dbar → Pa（帕斯卡）", fromHint: "dbar", targetUnit: "Pa", scale: 1e4, offset: 0 },
  { id: "dbar_to_kPa", category: "pressure", label: "dbar → kPa", labelZh: "dbar → kPa（千帕）", fromHint: "dbar", targetUnit: "kPa", scale: 10, offset: 0 },
  { id: "kPa_to_dbar", category: "pressure", label: "kPa → dbar", labelZh: "kPa → dbar（分巴）", fromHint: "kpa", targetUnit: "dbar", scale: 0.1, offset: 0 },
  { id: "Pa_to_kPa", category: "pressure", label: "Pa → kPa", labelZh: "Pa → kPa（千帕）", fromHint: "pa", targetUnit: "kPa", scale: 1e-3, offset: 0 },
  { id: "kPa_to_Pa", category: "pressure", label: "kPa → Pa", labelZh: "kPa → Pa（帕斯卡）", fromHint: "kpa", targetUnit: "Pa", scale: 1e3, offset: 0 },
  { id: "Pa_to_atm", category: "pressure", label: "Pa → atm", labelZh: "Pa → atm（标准大气压）", fromHint: "pa", targetUnit: "atm", scale: 1 / STD_ATM_PA, offset: 0 },
  { id: "atm_to_Pa", category: "pressure", label: "atm → Pa", labelZh: "atm → Pa（帕斯卡）", fromHint: "atm", targetUnit: "Pa", scale: STD_ATM_PA, offset: 0 },
  { id: "atm_to_hPa", category: "pressure", label: "atm → hPa", labelZh: "atm → hPa（标准大气压转百帕）", fromHint: "atm", targetUnit: "hPa", scale: STD_ATM_PA / 100, offset: 0 },
  { id: "hPa_to_atm", category: "pressure", label: "hPa → atm", labelZh: "hPa → atm（百帕转大气压）", fromHint: "hpa|mbar", targetUnit: "atm", scale: 100 / STD_ATM_PA, offset: 0 },
  { id: "Pa_to_uatm", category: "pressure", label: "Pa → µatm (pCO₂/fCO₂)", labelZh: "Pa → µatm（微大气压 / pCO₂）", fromHint: "pa|pco2|fco2", targetUnit: "µatm", scale: 1e6 / STD_ATM_PA, offset: 0 },
  { id: "uatm_to_Pa", category: "pressure", label: "µatm → Pa", labelZh: "µatm → Pa（分压转帕斯卡）", fromHint: "uatm|µatm", targetUnit: "Pa", scale: STD_ATM_PA / 1e6, offset: 0 },
  { id: "bar_to_dbar", category: "pressure", label: "bar → dbar", labelZh: "bar → dbar（巴转分巴）", fromHint: "bar", targetUnit: "dbar", scale: 10, offset: 0 },
  { id: "dbar_to_bar", category: "pressure", label: "dbar → bar", labelZh: "dbar → bar（分巴转巴）", fromHint: "dbar", targetUnit: "bar", scale: 0.1, offset: 0 },
  { id: "bar_to_hPa", category: "pressure", label: "bar → hPa", labelZh: "bar → hPa（巴转百帕）", fromHint: "bar", targetUnit: "hPa", scale: 1000, offset: 0 },
  { id: "bar_to_Pa", category: "pressure", label: "bar → Pa", labelZh: "bar → Pa（巴转帕斯卡）", fromHint: "bar", targetUnit: "Pa", scale: 1e5, offset: 0 },

  // Dissolved Gases & Marine Biogeochemistry
  { id: "molm3_to_umolkg", category: "biogeochem", label: "mol/m³ → µmol/kg", labelZh: "mol/m³ → µmol/kg（按海水密度）", fromHint: "mol|mmol", targetUnit: "µmol kg⁻¹", scale: 1e6 / RHO_SW_REF, offset: 0, densityRef: RHO_SW_REF, densityExponent: -1 },
  { id: "umolkg_to_molm3", category: "biogeochem", label: "µmol/kg → mol/m³", labelZh: "µmol/kg → mol/m³（按海水密度）", fromHint: "umol|µmol", targetUnit: "mol m⁻³", scale: RHO_SW_REF / 1e6, offset: 0, densityRef: RHO_SW_REF, densityExponent: 1 },
  { id: "mmolm3_to_umolkg", category: "biogeochem", label: "mmol/m³ → µmol/kg", labelZh: "mmol/m³ → µmol/kg（按海水密度）", fromHint: "mmol", targetUnit: "µmol kg⁻¹", scale: 1000 / RHO_SW_REF, offset: 0, densityRef: RHO_SW_REF, densityExponent: -1 },
  { id: "umolkg_to_mmolm3", category: "biogeochem", label: "µmol/kg → mmol/m³", labelZh: "µmol/kg → mmol/m³（按海水密度）", fromHint: "umol|µmol", targetUnit: "mmol m⁻³", scale: RHO_SW_REF / 1000, offset: 0, densityRef: RHO_SW_REF, densityExponent: 1 },
  { id: "molm3_to_mmolm3", category: "biogeochem", label: "mol/m³ → mmol/m³", labelZh: "mol/m³ → mmol/m³", fromHint: "mol/m3|mol m-3", targetUnit: "mmol m⁻³", scale: 1000, offset: 0 },
  { id: "mmolm3_to_molm3", category: "biogeochem", label: "mmol/m³ → mol/m³", labelZh: "mmol/m³ → mol/m³", fromHint: "mmol/m3|mmol m-3", targetUnit: "mol m⁻³", scale: 1e-3, offset: 0 },
  { id: "molkg_to_umolkg", category: "biogeochem", label: "mol/kg → µmol/kg", labelZh: "mol/kg → µmol/kg", fromHint: "mol/kg|mol kg-1", targetUnit: "µmol kg⁻¹", scale: 1e6, offset: 0 },
  { id: "umolkg_to_molkg", category: "biogeochem", label: "µmol/kg → mol/kg", labelZh: "µmol/kg → mol/kg", fromHint: "umol/kg|µmol kg-1", targetUnit: "mol kg⁻¹", scale: 1e-6, offset: 0 },
  { id: "umolkg_to_mll", category: "biogeochem", label: "µmol/kg → mL/L (O₂)", labelZh: "µmol/kg → mL/L（溶解氧）", fromHint: "umol|µmol|oxy|do", targetUnit: "mL L⁻¹", scale: O2_MOLAR_VOL_STP * (RHO_SW_REF / 1000), offset: 0, densityRef: RHO_SW_REF, densityExponent: 1 },
  { id: "mll_to_umolkg", category: "biogeochem", label: "mL/L → µmol/kg (O₂)", labelZh: "mL/L → µmol/kg（溶解氧）", fromHint: "ml/l|ml l-1", targetUnit: "µmol kg⁻¹", scale: 1 / (O2_MOLAR_VOL_STP * (RHO_SW_REF / 1000)), offset: 0, densityRef: RHO_SW_REF, densityExponent: -1 },
  { id: "umolkg_to_mgl_o2", category: "biogeochem", label: "µmol/kg → mg/L (O₂)", labelZh: "µmol/kg → mg/L（溶解氧质量浓度）", fromHint: "umol|µmol|oxy|do", targetUnit: "mg L⁻¹", scale: O2_MOLAR_MASS_MG_PER_UMOL * (RHO_SW_REF / 1000), offset: 0, densityRef: RHO_SW_REF, densityExponent: 1 },
  { id: "mgl_to_umolkg_o2", category: "biogeochem", label: "mg/L → µmol/kg (O₂)", labelZh: "mg/L → µmol/kg（溶解氧）", fromHint: "mg/l|mg l-1", targetUnit: "µmol kg⁻¹", scale: 1 / (O2_MOLAR_MASS_MG_PER_UMOL * (RHO_SW_REF / 1000)), offset: 0, densityRef: RHO_SW_REF, densityExponent: -1 },
  { id: "mmolm3_to_mll_o2", category: "biogeochem", label: "mmol/m³ → mL/L (O₂)", labelZh: "mmol/m³ → mL/L（溶解氧）", fromHint: "mmol|oxy|o2", targetUnit: "mL L⁻¹", scale: O2_MOLAR_VOL_STP, offset: 0 },
  { id: "mll_to_mmolm3_o2", category: "biogeochem", label: "mL/L → mmol/m³ (O₂)", labelZh: "mL/L → mmol/m³（溶解氧）", fromHint: "ml/l|ml l-1", targetUnit: "mmol m⁻³", scale: 1 / O2_MOLAR_VOL_STP, offset: 0 },
  { id: "mmolm3_to_mgl_o2", category: "biogeochem", label: "mmol/m³ → mg/L (O₂)", labelZh: "mmol/m³ → mg/L（溶解氧）", fromHint: "mmol|oxy|o2", targetUnit: "mg L⁻¹", scale: O2_MOLAR_MASS_MG_PER_UMOL, offset: 0 },
  { id: "mgl_to_mmolm3_o2", category: "biogeochem", label: "mg/L → mmol/m³ (O₂)", labelZh: "mg/L → mmol/m³（溶解氧）", fromHint: "mg/l|mg l-1", targetUnit: "mmol m⁻³", scale: 1 / O2_MOLAR_MASS_MG_PER_UMOL, offset: 0 },
  { id: "molm3_to_mll_o2", category: "biogeochem", label: "mol/m³ → mL/L (O₂)", labelZh: "mol/m³ → mL/L（溶解氧）", fromHint: "mol/m3|mol m-3", targetUnit: "mL L⁻¹", scale: O2_MOLAR_VOL_STP * 1000, offset: 0 },
  { id: "molm3_to_mgl_o2", category: "biogeochem", label: "mol/m³ → mg/L (O₂)", labelZh: "mol/m³ → mg/L（溶解氧）", fromHint: "mol/m3|mol m-3", targetUnit: "mg L⁻¹", scale: O2_MOLAR_MASS_MG_PER_UMOL * 1000, offset: 0 },
  { id: "mll_to_mgl_o2", category: "biogeochem", label: "mL/L → mg/L (O₂)", labelZh: "mL/L → mg/L（溶解氧）", fromHint: "ml/l|ml l-1", targetUnit: "mg L⁻¹", scale: O2_MOLAR_MASS_MG_PER_UMOL / O2_MOLAR_VOL_STP, offset: 0 },
  { id: "mgl_to_mll_o2", category: "biogeochem", label: "mg/L → mL/L (O₂)", labelZh: "mg/L → mL/L（溶解氧）", fromHint: "mg/l|mg l-1", targetUnit: "mL L⁻¹", scale: O2_MOLAR_VOL_STP / O2_MOLAR_MASS_MG_PER_UMOL, offset: 0 },
  { id: "kgm3_to_mgm3", category: "biogeochem", label: "kg/m³ → mg/m³", labelZh: "kg/m³ → mg/m³（叶绿素 / 气溶胶）", fromHint: "kg/m3|kg m-3", targetUnit: "mg m⁻³", scale: 1e6, offset: 0 },
  { id: "mgm3_to_kgm3", category: "biogeochem", label: "mg/m³ → kg/m³", labelZh: "mg/m³ → kg/m³", fromHint: "mg/m3|mg m-3", targetUnit: "kg m⁻³", scale: 1e-6, offset: 0 },
  { id: "mgm3_to_ugl", category: "biogeochem", label: "mg/m³ → µg/L", labelZh: "mg/m³ → µg/L（等价换算）", fromHint: "mg/m3|mg m-3", targetUnit: "µg L⁻¹", scale: 1, offset: 0 },
  { id: "ugl_to_mgm3", category: "biogeochem", label: "µg/L → mg/m³", labelZh: "µg/L → mg/m³（等价换算）", fromHint: "ug/l|µg l-1", targetUnit: "mg m⁻³", scale: 1, offset: 0 },
  { id: "mgm3_to_ugm3", category: "biogeochem", label: "mg/m³ → µg/m³", labelZh: "mg/m³ → µg/m³", fromHint: "mg/m3|mg m-3", targetUnit: "µg m⁻³", scale: 1000, offset: 0 },
  { id: "ugm3_to_mgm3", category: "biogeochem", label: "µg/m³ → mg/m³", labelZh: "µg/m³ → mg/m³", fromHint: "ug/m3|µg m-3", targetUnit: "mg m⁻³", scale: 1e-3, offset: 0 },
  { id: "kgm3_to_ugm3", category: "biogeochem", label: "kg/m³ → µg/m³", labelZh: "kg/m³ → µg/m³（PM2.5 / 沙尘）", fromHint: "kg/m3|kg m-3", targetUnit: "µg m⁻³", scale: 1e9, offset: 0 },
  { id: "ugm3_to_kgm3", category: "biogeochem", label: "µg/m³ → kg/m³", labelZh: "µg/m³ → kg/m³", fromHint: "ug/m3|µg m-3", targetUnit: "kg m⁻³", scale: 1e-9, offset: 0 },

  // Atmospheric Trace Gases, Mixing Ratios, Humidity, Fractions & Vorticity
  { id: "molmol_to_ppm", category: "atmosphere", label: "mol/mol → ppm", labelZh: "mol/mol → ppm（CO₂ / CH₄ 混合比）", fromHint: "mol/mol|mol mol-1", targetUnit: "ppm", scale: 1e6, offset: 0 },
  { id: "ppm_to_molmol", category: "atmosphere", label: "ppm → mol/mol", labelZh: "ppm → mol/mol", fromHint: "ppm", targetUnit: "mol mol⁻¹", scale: 1e-6, offset: 0 },
  { id: "molmol_to_ppb", category: "atmosphere", label: "mol/mol → ppb", labelZh: "mol/mol → ppb（CH₄ / N₂O / O₃ / CO）", fromHint: "mol/mol|mol mol-1", targetUnit: "ppb", scale: 1e9, offset: 0 },
  { id: "ppb_to_molmol", category: "atmosphere", label: "ppb → mol/mol", labelZh: "ppb → mol/mol", fromHint: "ppb", targetUnit: "mol mol⁻¹", scale: 1e-9, offset: 0 },
  { id: "molmol_to_ppt", category: "atmosphere", label: "mol/mol → ppt", labelZh: "mol/mol → ppt（超痕量气体）", fromHint: "mol/mol|mol mol-1", targetUnit: "ppt", scale: 1e12, offset: 0 },
  { id: "ppt_to_molmol", category: "atmosphere", label: "ppt → mol/mol", labelZh: "ppt → mol/mol", fromHint: "ppt", targetUnit: "mol mol⁻¹", scale: 1e-12, offset: 0 },
  { id: "ppm_to_ppb", category: "atmosphere", label: "ppm → ppb", labelZh: "ppm → ppb", fromHint: "ppm", targetUnit: "ppb", scale: 1000, offset: 0 },
  { id: "ppb_to_ppm", category: "atmosphere", label: "ppb → ppm", labelZh: "ppb → ppm", fromHint: "ppb", targetUnit: "ppm", scale: 1e-3, offset: 0 },
  { id: "ppb_to_ppt", category: "atmosphere", label: "ppb → ppt", labelZh: "ppb → ppt", fromHint: "ppb", targetUnit: "ppt", scale: 1000, offset: 0 },
  { id: "ppt_to_ppb", category: "atmosphere", label: "ppt → ppb", labelZh: "ppt → ppb", fromHint: "ppt", targetUnit: "ppb", scale: 1e-3, offset: 0 },
  { id: "kgkg_to_gkg", category: "atmosphere", label: "kg/kg → g/kg", labelZh: "kg/kg → g/kg（比湿 q / 水汽混合比）", fromHint: "kg/kg|kg kg-1", targetUnit: "g kg⁻¹", scale: 1000, offset: 0 },
  { id: "gkg_to_kgkg", category: "atmosphere", label: "g/kg → kg/kg", labelZh: "g/kg → kg/kg（比湿）", fromHint: "g/kg|g kg-1", targetUnit: "kg kg⁻¹", scale: 1e-3, offset: 0 },
  { id: "DU_to_molm2", category: "atmosphere", label: "DU → mol/m² (O₃)", labelZh: "DU → mol/m²（臭氧柱总量）", fromHint: "du|dobson", targetUnit: "mol m⁻²", scale: DU_TO_MOL_M2, offset: 0 },
  { id: "molm2_to_DU", category: "atmosphere", label: "mol/m² → DU (O₃)", labelZh: "mol/m² → DU（多布森单位）", fromHint: "mol m-2|mol/m2", targetUnit: "DU", scale: 1 / DU_TO_MOL_M2, offset: 0 },
  { id: "kgm2_o3_to_DU", category: "atmosphere", label: "kg/m² → DU (O₃)", labelZh: "kg/m² → DU（臭氧柱质量转多布森单位）", fromHint: "kg m-2|tco3|o3", targetUnit: "DU", scale: 1 / DU_TO_KG_O3_M2, offset: 0 },
  { id: "DU_to_kgm2_o3", category: "atmosphere", label: "DU → kg/m² (O₃)", labelZh: "DU → kg/m²（臭氧柱质量）", fromHint: "du|dobson", targetUnit: "kg m⁻²", scale: DU_TO_KG_O3_M2, offset: 0 },
  { id: "fraction_to_pct", category: "atmosphere", label: "fraction (0–1) → %", labelZh: "比例 (0–1) → %（云量 / 海冰密集度）", fromHint: "1|fraction|0-1", targetUnit: "%", scale: 100, offset: 0 },
  { id: "pct_to_fraction", category: "atmosphere", label: "% → fraction (0–1)", labelZh: "% → 比例 (0–1)", fromHint: "%|percent", targetUnit: "fraction", scale: 0.01, offset: 0 },
  { id: "s1_to_1e5s1", category: "atmosphere", label: "s⁻¹ → 10⁻⁵ s⁻¹", labelZh: "s⁻¹ → 10⁻⁵ s⁻¹（相对涡度 / 散度）", fromHint: "s-1|1/s", targetUnit: "10⁻⁵ s⁻¹", scale: 1e5, offset: 0 },
  { id: "e5s1_to_s1", category: "atmosphere", label: "10⁻⁵ s⁻¹ → s⁻¹", labelZh: "10⁻⁵ s⁻¹ → s⁻¹", fromHint: "10-5 s-1", targetUnit: "s⁻¹", scale: 1e-5, offset: 0 },
  { id: "s1_to_day1", category: "atmosphere", label: "s⁻¹ → day⁻¹", labelZh: "s⁻¹ → day⁻¹（速率 / 衰减率）", fromHint: "s-1|1/s", targetUnit: "day⁻¹", scale: SEC_PER_DAY, offset: 0 },
  { id: "day1_to_s1", category: "atmosphere", label: "day⁻¹ → s⁻¹", labelZh: "day⁻¹ → s⁻¹", fromHint: "day-1|d-1", targetUnit: "s⁻¹", scale: 1 / SEC_PER_DAY, offset: 0 },

  // Precipitation, Evaporation & Carbon/Mass Fluxes
  { id: "kgm2s_to_mmday", category: "flux", label: "kg m⁻² s⁻¹ → mm/day", labelZh: "kg m⁻² s⁻¹ → mm/day（降水 / 蒸发）", fromHint: "kg m-2 s-1|kg/m2/s|kg m^-2 s^-1", targetUnit: "mm day⁻¹", scale: SEC_PER_DAY, offset: 0 },
  { id: "mmday_to_kgm2s", category: "flux", label: "mm/day → kg m⁻² s⁻¹", labelZh: "mm/day → kg m⁻² s⁻¹", fromHint: "mm/day|mm d-1", targetUnit: "kg m⁻² s⁻¹", scale: 1 / SEC_PER_DAY, offset: 0 },
  { id: "mmday_to_mmhr", category: "flux", label: "mm/day → mm/h", labelZh: "mm/day → mm/h（小时降水率）", fromHint: "mm/day|mm d-1", targetUnit: "mm h⁻¹", scale: 1 / 24, offset: 0 },
  { id: "mmhr_to_mmday", category: "flux", label: "mm/h → mm/day", labelZh: "mm/h → mm/day（日降水率）", fromHint: "mm/h|mm hr-1", targetUnit: "mm day⁻¹", scale: 24, offset: 0 },
  { id: "mmday_to_mmyr", category: "flux", label: "mm/day → mm/yr", labelZh: "mm/day → mm/yr（年降水量）", fromHint: "mm/day|mm d-1", targetUnit: "mm yr⁻¹", scale: 365.25, offset: 0 },
  { id: "mmyr_to_mmday", category: "flux", label: "mm/yr → mm/day", labelZh: "mm/yr → mm/day（日均降水）", fromHint: "mm/yr|mm yr-1", targetUnit: "mm day⁻¹", scale: 1 / 365.25, offset: 0 },
  { id: "kgm2s_to_mmhr", category: "flux", label: "kg m⁻² s⁻¹ → mm/h", labelZh: "kg m⁻² s⁻¹ → mm/h（小时降水率）", fromHint: "kg m-2 s-1|kg/m2/s", targetUnit: "mm h⁻¹", scale: 3600, offset: 0 },
  { id: "mmhr_to_kgm2s", category: "flux", label: "mm/h → kg m⁻² s⁻¹", labelZh: "mm/h → kg m⁻² s⁻¹", fromHint: "mm/h|mm hr-1", targetUnit: "kg m⁻² s⁻¹", scale: 1 / 3600, offset: 0 },
  { id: "kgm2s_to_mmyr", category: "flux", label: "kg m⁻² s⁻¹ → mm/yr", labelZh: "kg m⁻² s⁻¹ → mm/yr（年降水量）", fromHint: "kg m-2 s-1|kg/m2/s", targetUnit: "mm yr⁻¹", scale: SEC_PER_JULIAN_YEAR, offset: 0 },
  { id: "mmyr_to_kgm2s", category: "flux", label: "mm/yr → kg m⁻² s⁻¹", labelZh: "mm/yr → kg m⁻² s⁻¹", fromHint: "mm/yr|mm yr-1", targetUnit: "kg m⁻² s⁻¹", scale: 1 / SEC_PER_JULIAN_YEAR, offset: 0 },
  { id: "ms_to_mmday", category: "flux", label: "m/s → mm/day", labelZh: "m/s → mm/day（ERA5 降水率）", fromHint: "m/s|m s-1|tp", targetUnit: "mm day⁻¹", scale: SEC_PER_DAY * 1000, offset: 0 },
  { id: "mmday_to_ms", category: "flux", label: "mm/day → m/s", labelZh: "mm/day → m/s", fromHint: "mm/day|mm d-1", targetUnit: "m s⁻¹", scale: 1 / (SEC_PER_DAY * 1000), offset: 0 },
  { id: "molm2s_to_molm2yr", category: "flux", label: "mol m⁻² s⁻¹ → mol m⁻² yr⁻¹", labelZh: "mol m⁻² s⁻¹ → mol m⁻² yr⁻¹（海气 CO₂/O₂ 通量）", fromHint: "mol m-2 s-1", targetUnit: "mol m⁻² yr⁻¹", scale: SEC_PER_JULIAN_YEAR, offset: 0 },
  { id: "molm2yr_to_molm2s", category: "flux", label: "mol m⁻² yr⁻¹ → mol m⁻² s⁻¹", labelZh: "mol m⁻² yr⁻¹ → mol m⁻² s⁻¹", fromHint: "mol m-2 yr-1", targetUnit: "mol m⁻² s⁻¹", scale: 1 / SEC_PER_JULIAN_YEAR, offset: 0 },
  { id: "molm2s_to_mmolm2day", category: "flux", label: "mol m⁻² s⁻¹ → mmol m⁻² day⁻¹", labelZh: "mol m⁻² s⁻¹ → mmol m⁻² day⁻¹（日通量）", fromHint: "mol m-2 s-1", targetUnit: "mmol m⁻² day⁻¹", scale: SEC_PER_DAY * 1000, offset: 0 },
  { id: "mmolm2day_to_molm2s", category: "flux", label: "mmol m⁻² day⁻¹ → mol m⁻² s⁻¹", labelZh: "mmol m⁻² day⁻¹ → mol m⁻² s⁻¹", fromHint: "mmol m-2 d-1", targetUnit: "mol m⁻² s⁻¹", scale: 1 / (SEC_PER_DAY * 1000), offset: 0 },
  { id: "molCm2s_to_gCm2yr", category: "flux", label: "molC m⁻² s⁻¹ → gC m⁻² yr⁻¹", labelZh: "molC m⁻² s⁻¹ → gC m⁻² yr⁻¹（碳通量 / NPP）", fromHint: "mol m-2 s-1|fgco2|npp", targetUnit: "gC m⁻² yr⁻¹", scale: CARBON_MOLAR_MASS * SEC_PER_JULIAN_YEAR, offset: 0 },
  { id: "gCm2yr_to_molCm2s", category: "flux", label: "gC m⁻² yr⁻¹ → molC m⁻² s⁻¹", labelZh: "gC m⁻² yr⁻¹ → molC m⁻² s⁻¹", fromHint: "gc m-2 yr-1", targetUnit: "molC m⁻² s⁻¹", scale: 1 / (CARBON_MOLAR_MASS * SEC_PER_JULIAN_YEAR), offset: 0 },
  { id: "molCm2s_to_gCm2day", category: "flux", label: "molC m⁻² s⁻¹ → gC m⁻² day⁻¹", labelZh: "molC m⁻² s⁻¹ → gC m⁻² day⁻¹（日碳通量）", fromHint: "mol m-2 s-1|fgco2|npp", targetUnit: "gC m⁻² day⁻¹", scale: CARBON_MOLAR_MASS * SEC_PER_DAY, offset: 0 },
  { id: "gCm2day_to_molCm2s", category: "flux", label: "gC m⁻² day⁻¹ → molC m⁻² s⁻¹", labelZh: "gC m⁻² day⁻¹ → molC m⁻² s⁻¹", fromHint: "gc m-2 d-1", targetUnit: "molC m⁻² s⁻¹", scale: 1 / (CARBON_MOLAR_MASS * SEC_PER_DAY), offset: 0 },
  { id: "kgCm2s_to_gCm2day", category: "flux", label: "kgC m⁻² s⁻¹ → gC m⁻² day⁻¹", labelZh: "kgC m⁻² s⁻¹ → gC m⁻² day⁻¹（碳通量 / GPP）", fromHint: "kg m-2 s-1|gpp|npp", targetUnit: "gC m⁻² day⁻¹", scale: 1000 * SEC_PER_DAY, offset: 0 },
  { id: "gCm2day_to_kgCm2s", category: "flux", label: "gC m⁻² day⁻¹ → kgC m⁻² s⁻¹", labelZh: "gC m⁻² day⁻¹ → kgC m⁻² s⁻¹", fromHint: "gc m-2 d-1", targetUnit: "kgC m⁻² s⁻¹", scale: 1 / (1000 * SEC_PER_DAY), offset: 0 },
  { id: "kgCm2s_to_gCm2yr", category: "flux", label: "kgC m⁻² s⁻¹ → gC m⁻² yr⁻¹", labelZh: "kgC m⁻² s⁻¹ → gC m⁻² yr⁻¹（年碳通量）", fromHint: "kg m-2 s-1|gpp|npp|fgco2", targetUnit: "gC m⁻² yr⁻¹", scale: 1000 * SEC_PER_JULIAN_YEAR, offset: 0 },
  { id: "gCm2yr_to_kgCm2s", category: "flux", label: "gC m⁻² yr⁻¹ → kgC m⁻² s⁻¹", labelZh: "gC m⁻² yr⁻¹ → kgC m⁻² s⁻¹", fromHint: "gc m-2 yr-1", targetUnit: "kgC m⁻² s⁻¹", scale: 1 / (1000 * SEC_PER_JULIAN_YEAR), offset: 0 },

  // Radiation & Heat Flux
  { id: "Wm2_to_MJm2day", category: "radiation", label: "W m⁻² → MJ m⁻² day⁻¹", labelZh: "W m⁻² → MJ m⁻² day⁻¹（日辐射总量）", fromHint: "w m-2|w/m2", targetUnit: "MJ m⁻² day⁻¹", scale: 0.0864, offset: 0 },
  { id: "MJm2day_to_Wm2", category: "radiation", label: "MJ m⁻² day⁻¹ → W m⁻²", labelZh: "MJ m⁻² day⁻¹ → W m⁻²（辐射通量密度）", fromHint: "mj m-2 d-1", targetUnit: "W m⁻²", scale: 1 / 0.0864, offset: 0 },
  { id: "Jm2_hr_to_Wm2", category: "radiation", label: "J m⁻² (1h) → W m⁻²", labelZh: "J m⁻² (逐小时) → W m⁻²（ERA5 辐射）", fromHint: "j m-2|ssrd|strd", targetUnit: "W m⁻²", scale: 1 / 3600, offset: 0 },
  { id: "Wm2_to_Jm2_hr", category: "radiation", label: "W m⁻² → J m⁻² (1h)", labelZh: "W m⁻² → J m⁻²（小时累积辐射）", fromHint: "w m-2|w/m2", targetUnit: "J m⁻²", scale: 3600, offset: 0 },
  { id: "Jm2_day_to_Wm2", category: "radiation", label: "J m⁻² (1d) → W m⁻²", labelZh: "J m⁻² (逐日) → W m⁻²（日累积辐射）", fromHint: "j m-2|ssrd|strd", targetUnit: "W m⁻²", scale: 1 / SEC_PER_DAY, offset: 0 },
  { id: "Wm2_to_Jm2_day", category: "radiation", label: "W m⁻² → J m⁻² (1d)", labelZh: "W m⁻² → J m⁻²（日累积辐射）", fromHint: "w m-2|w/m2", targetUnit: "J m⁻²", scale: SEC_PER_DAY, offset: 0 },

  // Velocity, Wind, Currents & Ocean Transport
  { id: "ms_to_cms", category: "velocity", label: "m/s → cm/s", labelZh: "m/s → cm/s（海流流速）", fromHint: "m/s|m s-1|m s^-1|ms-1", targetUnit: "cm s⁻¹", scale: 100, offset: 0 },
  { id: "cms_to_ms", category: "velocity", label: "cm/s → m/s", labelZh: "cm/s → m/s", fromHint: "cm/s|cm s-1|cm s^-1", targetUnit: "m s⁻¹", scale: 0.01, offset: 0 },
  { id: "ms_to_kmh", category: "velocity", label: "m/s → km/h", labelZh: "m/s → km/h（风速）", fromHint: "m/s|m s-1|m s^-1", targetUnit: "km h⁻¹", scale: 3.6, offset: 0 },
  { id: "kmh_to_ms", category: "velocity", label: "km/h → m/s", labelZh: "km/h → m/s（风速）", fromHint: "km/h|km h-1", targetUnit: "m s⁻¹", scale: 1 / 3.6, offset: 0 },
  { id: "ms_to_kt", category: "velocity", label: "m/s → kt (knots)", labelZh: "m/s → kt（节 / 海事风速）", fromHint: "m/s|m s-1", targetUnit: "kt", scale: 3600 / 1852, offset: 0 },
  { id: "kt_to_ms", category: "velocity", label: "kt → m/s", labelZh: "kt → m/s（节转米每秒）", fromHint: "kt|knots", targetUnit: "m s⁻¹", scale: 1852 / 3600, offset: 0 },
  { id: "kmh_to_kt", category: "velocity", label: "km/h → kt (knots)", labelZh: "km/h → kt（风速转节）", fromHint: "km/h|km h-1", targetUnit: "kt", scale: 1000 / 1852, offset: 0 },
  { id: "kt_to_kmh", category: "velocity", label: "kt → km/h", labelZh: "kt → km/h（节转千米每小时）", fromHint: "kt|knots", targetUnit: "km h⁻¹", scale: 1.852, offset: 0 },
  { id: "m3s_to_Sv", category: "velocity", label: "m³ s⁻¹ → Sv", labelZh: "m³ s⁻¹ → Sv（斯维尔德鲁普 / 体积输运）", fromHint: "m3 s-1|m3/s", targetUnit: "Sv", scale: 1e-6, offset: 0 },
  { id: "Sv_to_m3s", category: "velocity", label: "Sv → m³ s⁻¹", labelZh: "Sv → m³ s⁻¹", fromHint: "sv|sverdrup", targetUnit: "m³ s⁻¹", scale: 1e6, offset: 0 },

  // Length, Sea Level & Geopotential
  { id: "m_to_cm", category: "length", label: "m → cm", labelZh: "m → cm（海表面高度 SSH）", fromHint: "m|meter|metre", targetUnit: "cm", scale: 100, offset: 0 },
  { id: "cm_to_m", category: "length", label: "cm → m", labelZh: "cm → m", fromHint: "cm", targetUnit: "m", scale: 0.01, offset: 0 },
  { id: "m_to_mm", category: "length", label: "m → mm", labelZh: "m → mm（ERA5 累积降水 tp）", fromHint: "m|meter|metre|tp", targetUnit: "mm", scale: 1000, offset: 0 },
  { id: "mm_to_m", category: "length", label: "mm → m", labelZh: "mm → m", fromHint: "mm", targetUnit: "m", scale: 0.001, offset: 0 },
  { id: "m_to_km", category: "length", label: "m → km", labelZh: "m → km（千米）", fromHint: "m|meter|metre", targetUnit: "km", scale: 0.001, offset: 0 },
  { id: "km_to_m", category: "length", label: "km → m", labelZh: "km → m", fromHint: "km", targetUnit: "m", scale: 1000, offset: 0 },
  { id: "m_to_ft", category: "length", label: "m → ft", labelZh: "m → ft（英尺 / 航空高度）", fromHint: "m|meter|metre", targetUnit: "ft", scale: 1 / 0.3048, offset: 0 },
  { id: "ft_to_m", category: "length", label: "ft → m", labelZh: "ft → m", fromHint: "ft|feet", targetUnit: "m", scale: 0.3048, offset: 0 },
  { id: "m2s2_to_gpm", category: "length", label: "m² s⁻² → gpm", labelZh: "m² s⁻² → gpm（位势转位势米）", fromHint: "m2 s-2|geopotential", targetUnit: "gpm", scale: 1 / STD_GRAVITY, offset: 0 },
  { id: "gpm_to_m2s2", category: "length", label: "gpm → m² s⁻²", labelZh: "gpm → m² s⁻²（位势米转位势）", fromHint: "gpm", targetUnit: "m² s⁻²", scale: STD_GRAVITY, offset: 0 },
  { id: "m2s2_to_dagpm", category: "length", label: "m² s⁻² → dagpm", labelZh: "m² s⁻² → dagpm（位势什米 / 500hPa 天气图）", fromHint: "m2 s-2|geopotential", targetUnit: "dagpm", scale: 1 / (STD_GRAVITY * 10), offset: 0 },
  { id: "dagpm_to_m2s2", category: "length", label: "dagpm → m² s⁻²", labelZh: "dagpm → m² s⁻²", fromHint: "dagpm", targetUnit: "m² s⁻²", scale: STD_GRAVITY * 10, offset: 0 },
  { id: "gpm_to_dagpm", category: "length", label: "gpm → dagpm", labelZh: "gpm → dagpm（位势米转位势什米）", fromHint: "gpm|zg", targetUnit: "dagpm", scale: 0.1, offset: 0 },
  { id: "dagpm_to_gpm", category: "length", label: "dagpm → gpm", labelZh: "dagpm → gpm", fromHint: "dagpm", targetUnit: "gpm", scale: 10, offset: 0 },

  // Salinity & Seawater Density
  { id: "psu_to_gkg", category: "salinity", label: "PSU → g/kg (TEOS-10 S_R)", labelZh: "PSU → g/kg（TEOS-10 参考盐度）", fromHint: "psu|1|pss", targetUnit: "g kg⁻¹", scale: TEOS10_UPS, offset: 0 },
  { id: "gkg_to_psu", category: "salinity", label: "g/kg → PSU (TEOS-10)", labelZh: "g/kg → PSU（实用盐度）", fromHint: "g/kg|g kg-1", targetUnit: "PSU", scale: 1 / TEOS10_UPS, offset: 0 },
  { id: "kgm3_to_sigma", category: "salinity", label: "kg/m³ → σ (ρ − 1000)", labelZh: "kg/m³ → σ（海水密度异常 ρ−1000）", fromHint: "kg/m3|kg m-3|rho", targetUnit: "kg m⁻³ (σ)", scale: 1, offset: -1000 },
  { id: "sigma_to_kgm3", category: "salinity", label: "σ → kg/m³ (σ + 1000)", labelZh: "σ → kg/m³（绝对海水密度）", fromHint: "sigma", targetUnit: "kg m⁻³", scale: 1, offset: 1000 },
];

export function isActiveConversion(conv?: UnitConversion | null): boolean {
  if (!conv || conv.id === "none") return false;
  return conv.scale !== 1 || conv.offset !== 0 || Boolean(conv.targetUnit);
}

export interface DisplayUnitOptions {
  isDelta?: boolean;
  isPercent?: boolean;
  overrideUnit?: string;
  unitSuffix?: string;
  disableOffset?: boolean;
  bypassConversion?: boolean;
}

export function isDeltaFieldMode(temporalMode?: string, diffOp?: string | null): boolean {
  if (diffOp === "sub" || diffOp === "rsub") return true;
  return (
    temporalMode === "anomaly" ||
    temporalMode === "detrended" ||
    temporalMode === "trend" ||
    temporalMode === "epoch_diff"
  );
}

export function isPercentFieldMode(diffOp?: string | null): boolean {
  return diffOp === "pct";
}

export function applyUnitConversion(value: number, conv?: UnitConversion | null): number {
  if (!Number.isFinite(value)) return value;
  if (!conv || conv.id === "none") return value;
  return value * conv.scale + conv.offset;
}

export function applyDisplayUnitConversion(
  value: number,
  conv?: UnitConversion | null,
  opts?: DisplayUnitOptions
): number {
  if (!Number.isFinite(value)) return value;
  if (opts?.isPercent || opts?.bypassConversion) return value;
  if (!conv || conv.id === "none") return value;
  if (opts?.disableOffset) {
    if (Math.abs(conv.offset) >= 1e-12) return value;
    return value * conv.scale;
  }
  if (opts?.isDelta) return value * conv.scale;
  return value * conv.scale + conv.offset;
}

export function inverseDisplayUnitConversion(
  displayValue: number,
  conv?: UnitConversion | null,
  opts?: DisplayUnitOptions
): number {
  if (!Number.isFinite(displayValue)) return displayValue;
  if (opts?.isPercent || opts?.bypassConversion) return displayValue;
  if (!conv || conv.id === "none") return displayValue;
  if (opts?.disableOffset) {
    if (Math.abs(conv.offset) >= 1e-12) return displayValue;
    if (!Number.isFinite(conv.scale) || conv.scale === 0) return displayValue;
    return displayValue / conv.scale;
  }
  if (!Number.isFinite(conv.scale) || conv.scale === 0) return displayValue;
  if (opts?.isDelta) return displayValue / conv.scale;
  return (displayValue - conv.offset) / conv.scale;
}

export function formatConvertedUnit(originalUnit: string | undefined, conv?: UnitConversion | null): string {
  if (conv && conv.id !== "none" && conv.targetUnit) return beautifyScientificText(conv.targetUnit);
  return beautifyScientificText(originalUnit);
}

export function formatDisplayUnit(
  originalUnit: string | undefined,
  conv?: UnitConversion | null,
  opts?: DisplayUnitOptions
): string {
  if (opts?.overrideUnit) return opts.overrideUnit;
  if (opts?.isPercent) return "%";

  let base: string;
  if (opts?.bypassConversion) {
    base = beautifyScientificText(originalUnit);
  } else if (opts?.disableOffset && conv && conv.id !== "none" && Math.abs(conv.offset) >= 1e-12) {
    base = beautifyScientificText(originalUnit);
  } else {
    base = formatConvertedUnit(originalUnit, conv);
  }

  const suffix = opts?.unitSuffix;
  if (suffix) {
    const trimmedSuf = suffix.trim();
    if (!base) {
      return trimmedSuf.replace(/^[·*]\s*/, "");
    }
    if (base.endsWith(trimmedSuf) || base.endsWith(suffix)) {
      return base;
    }
    return `${base}${suffix}`;
  }
  return base;
}

export function withSeawaterDensity(conv: UnitConversion, density: number): UnitConversion {
  if (!conv.densityRef || !Number.isFinite(density) || density <= 900 || density >= 1200) return conv;
  const exp = conv.densityExponent ?? -1;
  const ratio = exp === 1 ? density / conv.densityRef : conv.densityRef / density;
  return { ...conv, scale: conv.scale * ratio, densityRef: density };
}

function normalizeUnitString(rawUnit?: string): string {
  return (rawUnit ?? "")
    .trim()
    .replace(/^[\[\(]\s*|\s*[\]\)]$/g, (m, _off, full) => {
      // Preserve explicit "(0 - 1)" or "(0-1)" range notation
      const inner = String(full).trim();
      if (/^\(\s*0\s*[-–]\s*1\s*\)$/.test(inner)) return m;
      return "";
    })
    .toLowerCase()
    .replace(/⁻/g, "-")
    .replace(/⁰/g, "0")
    .replace(/¹/g, "1")
    .replace(/²/g, "2")
    .replace(/³/g, "3")
    .replace(/⁴/g, "4")
    .replace(/⁵/g, "5")
    .replace(/⁶/g, "6")
    .replace(/⁷/g, "7")
    .replace(/⁸/g, "8")
    .replace(/⁹/g, "9")
    .replace(/μ/g, "µ")
    .replace(/\*\*/g, "^")
    .replace(/[·•⋅*]/g, " ")
    .replace(/[−–]/g, "-")
    .replace(/\^/g, "")
    .replace(/\s*\/\s*/g, "/")
    .replace(/\s+/g, " ")
    .trim();
}

export function suggestConversionsForUnit(rawUnit?: string, varName?: string): UnitConversion[] {
  const u = normalizeUnitString(rawUnit);
  const vn = (varName ?? "").toLowerCase().trim();
  const out: UnitConversion[] = [];
  const add = (id: string) => {
    const p = UNIT_PRESETS.find((x) => x.id === id);
    if (p && !out.includes(p)) out.push(p);
  };

  // Variable domain hints (ERA5, CMIP6, WOA, GLODAP, SOCAT, TROPOMI, Argo BGC)
  const isO2Var =
    /(^|[^a-z])(o2|oxy|oxyg|oxygen|do|doxy|do2|dissolved.?oxygen|o_an|o_mn|aou|o2sat|o2sol)([^a-z]|$)/.test(vn) ||
    /(^|[\s_/])(o2|oxy|oxygen)($|[\s_/])/.test(u);
  const isNonO2BgcVar =
    /(^|[^a-z])(no3|nitrate|po4|phosphate|sio|sio2|sio3|sio4|silicate|si|dic|tco2|alk|talk|ta|nh4|ammonium|fe|dfe|iron|doc|poc|don|pon|ch4|n2o|co2|caco3|calcite|aragonite|ph|pco2|fco2|chl|chlor)([^a-z]|$)/.test(vn);
  const isCarbonVar = /(^|[^a-z])(fgco2|co2|pco2|fco2|npp|gpp|nep|nbp|intpp|epc|dic|cflux|carbon)([^a-z]|$)/.test(vn);
  const isPco2Var = /(pco2|fco2|spco2|sfco2)/.test(vn);
  const isAtmPresVar = /(^|[^a-z])(psl|msl|mslp|slp|sp|ps|psfc|pres|surf.?pres|air.?pres|baro)([^a-z]|$)/.test(vn);
  const isOceanPresVar = /(^|[^a-z])(pres_sw|p_sw|sea.?water.?pres|hydrostatic)([^a-z]|$)/.test(vn);
  const isPrecipVar = /(^|[^a-z])(tp|pr|precip|prect|precc|precl|rain|evap|e|evspsbl|prate|snowf)([^a-z]|$)/.test(vn);
  const isNonWaterFluxVar = /(^|[^a-z])(dust|salt|sslt|aer|so2|so4|bc|oc|smoke|emiss|dep|drydep|wetdep|nox|nh3|pm25|pm10)([^a-z]|$)/.test(vn);
  const isOzoneVar = /(^|[^a-z])(tco3|toz|o3|ozone)([^a-z]|$)/.test(vn) || /(^|[\s_/])o3($|[\s_/])/.test(u);
  const isColumnDuGasVar = isOzoneVar || /(^|[^a-z])(so2|no2)([^a-z]|$)/.test(vn);
  const isAirDensityVar = /(^|[^a-z])(rhoa|air.?dens|dens.?air|rho_air)([^a-z]|$)/.test(vn);
  const isDensityVar = !isAirDensityVar && /(^|[^a-z])(rho|rho0|rhopoto|rhopot|dens|sigma|sigma0|pdens|sw.?dens)([^a-z]|$)/.test(vn);
  const isChlAerosolVar = /(^|[^a-z])(chl|chlos|chlor|pm25|pm10|dust|aer|so4|bc|oc|smoke|ssc|spm|tsm)([^a-z]|$)/.test(vn);
  const isSalinityVar = /(^|[^a-z])(sal|so|sss|psal|salt|s_an|s_mn|salinity)([^a-z]|$)/.test(vn);
  const isHumidityVar = /(^|[^a-z])(q|hus|huss|shum|qv|q2m|sphum|mr|mixr|qvapor)([^a-z]|$)/.test(vn);
  const isGeopotHeightVar = /(^|[^a-z])(geopot|phi|zg|gh|hgt)([^a-z]|$)/.test(vn);
  const isFractionVar = /(^|[^a-z])(tcc|lcc|mcc|hcc|clt|cld|cloud|siconc|sic|ci|sea.?ice|frac|albedo|alb|emis|vegfrac|lsm|landfrac)([^a-z]|$)/.test(vn);

  // Strict token-boundary dimension checks (avoid substring collisions like "/d" matching "/dbar")
  const hasPerM2 = /(?:^|[\s])m-2(?:$|[\s/])|\/m2(?:$|[\s/])/.test(u);
  const hasPerM3 = /(?:^|[\s])m-3(?:$|[\s/])|\/m3(?:$|[\s/])/.test(u);
  const hasPerS = /(?:^|[\s])s-1(?:$|[\s/])|\/(?:s|sec|second|seconds)(?:$|[\s/])/.test(u);
  const hasPerS2 = /(?:^|[\s])s-2(?:$|[\s/])|\/s2(?:$|[\s/])/.test(u);
  const hasPerKg = /(?:^|[\s])kg-1(?:$|[\s/])|\/kg(?:$|[\s/])/.test(u);
  const hasPerL = /(?:^|[\s])l-1(?:$|[\s/])|\/(?:l|liter|litre)(?:$|[\s/])/.test(u);
  const hasPerDay = /(?:^|[\s])(?:d-1|day-1|days-1)(?:$|[\s/])|\/(?:d|day|days)(?:$|[\s/])/.test(u);
  const hasPerHr = /(?:^|[\s])(?:h-1|hr-1|hour-1|hours-1)(?:$|[\s/])|\/(?:h|hr|hour|hours)(?:$|[\s/])/.test(u);
  const hasPerYr = /(?:^|[\s])(?:yr-1|y-1|year-1|years-1)(?:$|[\s/])|\/(?:yr|y|year|years)(?:$|[\s/])/.test(u);

  const hasRateDenom = hasPerS || hasPerS2 || hasPerDay || hasPerHr || hasPerYr;
  const hasSlash = u.includes("/");

  // 1. Temperature (exact bare unit tokens only — never match heating rates like "kelvin/s" or "degC/m")
  if (
    u === "k" ||
    u === "kelvin" ||
    u === "kelvins" ||
    u === "degk" ||
    u === "deg_k" ||
    u === "deg k" ||
    u === "degree_k" ||
    u === "degrees_k" ||
    u === "degree k" ||
    u === "degrees k" ||
    u === "degree_kelvin" ||
    u === "degrees_kelvin" ||
    u === "degree kelvin" ||
    u === "degrees kelvin"
  ) {
    add("K_to_C");
    add("K_to_F");
  }
  if (
    u === "c" ||
    u === "°c" ||
    u === "degc" ||
    u === "deg_c" ||
    u === "deg c" ||
    u === "celsius" ||
    u === "degree_c" ||
    u === "degrees_c" ||
    u === "degree c" ||
    u === "degrees c" ||
    u === "degree_celsius" ||
    u === "degrees_celsius" ||
    u === "degree celsius" ||
    u === "degrees celsius" ||
    u === "deg_celsius" ||
    u === "deg celsius"
  ) {
    add("C_to_K");
    add("C_to_F");
  }
  if (
    u === "f" ||
    u === "°f" ||
    u === "degf" ||
    u === "deg_f" ||
    u === "deg f" ||
    u === "fahrenheit" ||
    u === "degree_f" ||
    u === "degrees_f" ||
    u === "degree f" ||
    u === "degrees f" ||
    u === "degree_fahrenheit" ||
    u === "degrees_fahrenheit" ||
    u === "degree fahrenheit" ||
    u === "degrees fahrenheit"
  ) {
    add("F_to_C");
    add("F_to_K");
  }

  // 2. Pressure & Partial Pressure (exact bare pressure units only — never match omega "Pa s-1" or tendency "hPa/day")
  if (u === "pa" || u === "pascals" || u === "pascal") {
    if (isPco2Var) {
      add("Pa_to_uatm");
      add("Pa_to_hPa");
      add("Pa_to_kPa");
    } else if (isAtmPresVar) {
      add("Pa_to_hPa");
      add("Pa_to_kPa");
      add("Pa_to_atm");
    } else if (isOceanPresVar) {
      add("Pa_to_dbar");
      add("Pa_to_kPa");
      add("Pa_to_hPa");
    } else {
      add("Pa_to_hPa");
      add("Pa_to_kPa");
      add("Pa_to_dbar");
      add("Pa_to_atm");
      add("Pa_to_uatm");
    }
  }
  if (u === "hpa" || u === "mbar" || u === "mb" || u === "hectopascal" || u === "hectopascals" || u === "millibar" || u === "millibars") {
    add("hPa_to_Pa");
    add("hPa_to_kPa");
    add("hPa_to_atm");
  }
  if (u === "kpa" || u === "kilopascal" || u === "kilopascals") {
    add("kPa_to_hPa");
    add("kPa_to_Pa");
    add("kPa_to_dbar");
  }
  if (u === "dbar" || u === "db" || u === "decibar" || u === "decibars") {
    add("dbar_to_Pa");
    add("dbar_to_kPa");
    add("dbar_to_bar");
  }
  if (u === "bar" || u === "bars") {
    add("bar_to_dbar");
    add("bar_to_hPa");
    add("bar_to_Pa");
  }
  if (u === "uatm" || u === "µatm" || u === "microatm" || u === "microatmosphere" || u === "microatmospheres") {
    add("uatm_to_Pa");
  }
  if (u === "atm" || u === "atmosphere" || u === "atmospheres") {
    add("atm_to_hPa");
    add("atm_to_Pa");
  }

  // 3. Geopotential (m² s⁻² / gpm / dagpm)
  if ((/(?:^|\s)m2(?:[\s/]|$)/.test(u) && hasPerS2) || u === "m2/s2") {
    add("m2s2_to_gpm");
    add("m2s2_to_dagpm");
  }
  if (u === "gpm" || u === "geopotential meter" || u === "geopotential metre" || u === "geopotential meters" || u === "geopotential metres") {
    add("gpm_to_dagpm");
    add("gpm_to_m2s2");
  }
  if (u === "dagpm" || u === "dam") {
    add("dagpm_to_gpm");
    add("dagpm_to_m2s2");
  }

  // 4. Ocean Volume Transport (m³ s⁻¹ ↔ Sv)
  if ((/(?:^|\s)m3(?:[\s/]|$)/.test(u) && hasPerS) || u === "m3/s") {
    add("m3s_to_Sv");
  }
  if (u === "sv" || u === "sverdrup" || u === "sverdrups") {
    add("Sv_to_m3s");
  }

  // 5. Fluxes (strictly separate water precipitation vs carbon flux vs non-carbon molar flux)
  if (/(?:^|[\s/])kgc?(?:\b|[\s/-])/.test(u) && hasPerM2 && hasPerS) {
    if (isCarbonVar || u.includes("kgc") || u.includes("kg c")) {
      add("kgCm2s_to_gCm2yr");
      add("kgCm2s_to_gCm2day");
    } else if (!isNonWaterFluxVar) {
      add("kgm2s_to_mmday");
      add("kgm2s_to_mmhr");
      add("kgm2s_to_mmyr");
    }
  }
  if (/(?:^|[\s/])molc?(?:\b|[\s/-])/.test(u) && hasPerM2 && hasPerS) {
    if (isCarbonVar || u.includes("molc") || u.includes("mol c")) {
      add("molCm2s_to_gCm2yr");
      add("molCm2s_to_gCm2day");
      add("molm2s_to_molm2yr");
      add("molm2s_to_mmolm2day");
    } else {
      add("molm2s_to_molm2yr");
      add("molm2s_to_mmolm2day");
    }
  }
  if (/^mm(?:[\s/]|$)/.test(u) && hasPerDay && !hasPerM2 && !hasPerM3) {
    add("mmday_to_kgm2s");
    add("mmday_to_mmhr");
    add("mmday_to_mmyr");
    add("mmday_to_ms");
  }
  if (/^mm(?:[\s/]|$)/.test(u) && hasPerHr && !hasPerM2 && !hasPerM3) {
    add("mmhr_to_mmday");
    add("mmhr_to_kgm2s");
  }
  if (/^mm(?:[\s/]|$)/.test(u) && hasPerYr && !hasPerM2 && !hasPerM3) {
    add("mmyr_to_mmday");
    add("mmyr_to_kgm2s");
  }
  if (/(?:^|[\s/])mol(?:\b|[\s/-])/.test(u) && hasPerM2 && hasPerYr) {
    add("molm2yr_to_molm2s");
  }
  if (/(?:^|[\s/])mmol(?:\b|[\s/-])/.test(u) && hasPerM2 && hasPerDay) {
    add("mmolm2day_to_molm2s");
  }
  if ((u.includes("gc") || u.includes("g c")) && hasPerM2 && hasPerYr) {
    add("gCm2yr_to_molCm2s");
    add("gCm2yr_to_kgCm2s");
  }
  if ((u.includes("gc") || u.includes("g c")) && hasPerM2 && hasPerDay) {
    add("gCm2day_to_kgCm2s");
    add("gCm2day_to_molCm2s");
  }

  // 6. Radiation & Heat Flux
  if ((/(?:^|[\s/])w(?:\b|[\s/-])/.test(u) || /^watts?[\s/]/.test(u)) && hasPerM2 && !hasPerS) {
    add("Wm2_to_MJm2day");
    add("Wm2_to_Jm2_hr");
    add("Wm2_to_Jm2_day");
  }
  if (/(?:^|[\s/])mj(?:\b|[\s/-])/.test(u) && hasPerM2 && hasPerDay) {
    add("MJm2day_to_Wm2");
  }
  if (/(?:^|[\s/])j(?:\b|[\s/-])/.test(u) && hasPerM2 && !hasRateDenom && !u.includes("mj") && !u.includes("kj")) {
    add("Jm2_hr_to_Wm2");
    add("Jm2_day_to_Wm2");
  }

  // 7. Velocity, Wind, Currents vs Precipitation Rate (m/s)
  if (u === "m/s" || u === "m s-1" || u === "ms-1" || u === "meter/s" || u === "meters/s" || u === "metre/s" || u === "metres/s" || u === "m/sec" || u === "m sec-1") {
    if (isPrecipVar) {
      add("ms_to_mmday");
    } else {
      add("ms_to_cms");
      add("ms_to_kmh");
      add("ms_to_kt");
    }
  }
  if (u === "cm/s" || u === "cm s-1" || u === "cms-1" || u === "cm/sec") {
    add("cms_to_ms");
  }
  if (u === "km/h" || u === "km h-1" || u === "km/hr" || u === "km hr-1" || u === "kph") {
    add("kmh_to_ms");
    add("kmh_to_kt");
  }
  if (u === "kt" || u === "kts" || u === "kn" || u === "knot" || u === "knots") {
    add("kt_to_ms");
    add("kt_to_kmh");
  }

  // 8. Dissolved Gases, Nutrients, Carbon & Aerosol/Chlorophyll Concentrations
  //    Species-specific O₂ conversions (mL/L, mg/L) are ONLY offered when variable/unit is actually O₂.
  if (/(?:^|[\s/])mmol(?:\b|[\s/-])/.test(u) && hasPerM3 && !hasRateDenom) {
    add("mmolm3_to_umolkg");
    add("mmolm3_to_molm3");
    if (isO2Var && !isNonO2BgcVar) {
      add("mmolm3_to_mll_o2");
      add("mmolm3_to_mgl_o2");
    }
  } else if (/(?:^|[\s/])mol(?:\b|[\s/-])/.test(u) && hasPerM3 && !hasRateDenom) {
    add("molm3_to_umolkg");
    add("molm3_to_mmolm3");
    if (isO2Var && !isNonO2BgcVar) {
      add("molm3_to_mll_o2");
      add("molm3_to_mgl_o2");
    }
  }
  if (/(?:^|[\s/])mol(?:\b|[\s/-])/.test(u) && hasPerKg && !hasRateDenom) {
    add("molkg_to_umolkg");
  }
  if (/(?:^|[\s/])(?:umol|µmol|micromol(?:e|es)?)(?:\b|[\s/-])/.test(u) && hasPerKg && !hasPerM3 && !hasRateDenom) {
    if (isO2Var && !isNonO2BgcVar) {
      add("umolkg_to_mll");
      add("umolkg_to_mgl_o2");
      add("umolkg_to_mmolm3");
      add("umolkg_to_molm3");
      add("umolkg_to_molkg");
    } else {
      add("umolkg_to_mmolm3");
      add("umolkg_to_molm3");
      add("umolkg_to_molkg");
    }
  }
  if (/(?:^|[\s/])ml(?:\b|[\s/-])/.test(u) && hasPerL && !hasRateDenom) {
    if (isO2Var || (!isNonO2BgcVar && !isChlAerosolVar)) {
      add("mll_to_umolkg");
      add("mll_to_mmolm3_o2");
      add("mll_to_mgl_o2");
    }
  }
  if (/(?:^|[\s/])mg(?:\b|[\s/-])/.test(u) && hasPerL && !hasRateDenom) {
    if (isO2Var && !isNonO2BgcVar && !isChlAerosolVar) {
      add("mgl_to_umolkg_o2");
      add("mgl_to_mmolm3_o2");
      add("mgl_to_mll_o2");
    }
  }
  if (/(?:^|[\s/])kg(?:\b|[\s/-])/.test(u) && hasPerM3 && !hasRateDenom) {
    if (isDensityVar) {
      add("kgm3_to_sigma");
    } else if (isChlAerosolVar) {
      add("kgm3_to_mgm3");
      add("kgm3_to_ugm3");
    } else if (!isAirDensityVar) {
      // Generic kg/m³ (unknown variable): pure SI mass-concentration scalings only;
      // seawater σ = ρ - 1000 is restricted to seawater density fields.
      add("kgm3_to_mgm3");
      add("kgm3_to_ugm3");
    }
  }
  if (/(?:^|[\s/])mg(?:\b|[\s/-])/.test(u) && hasPerM3 && !hasRateDenom) {
    add("mgm3_to_ugl");
    add("mgm3_to_ugm3");
    add("mgm3_to_kgm3");
  }
  if (/(?:^|[\s/])(?:ug|µg)(?:\b|[\s/-])/.test(u) && hasPerL && !hasRateDenom) {
    add("ugl_to_mgm3");
  }
  if (/(?:^|[\s/])(?:ug|µg)(?:\b|[\s/-])/.test(u) && hasPerM3 && !hasRateDenom) {
    add("ugm3_to_mgm3");
    add("ugm3_to_kgm3");
  }

  // 9. Atmospheric Trace Gases, Mixing Ratios, Humidity & Column Ozone
  if (u === "mol/mol" || u === "mol mol-1" || u === "mole/mole" || u === "mole mole-1") {
    add("molmol_to_ppm");
    add("molmol_to_ppb");
    add("molmol_to_ppt");
  }
  if (u === "ppm" || u === "ppmv" || u === "1e-6") {
    add("ppm_to_ppb");
    add("ppm_to_molmol");
  }
  if (u === "ppb" || u === "ppbv" || u === "1e-9") {
    add("ppb_to_ppm");
    add("ppb_to_ppt");
    add("ppb_to_molmol");
  }
  if (u === "ppt" || u === "pptv" || u === "1e-12") {
    add("ppt_to_ppb");
    add("ppt_to_molmol");
  }
  if (u === "kg/kg" || u === "kg kg-1") {
    add("kgkg_to_gkg");
  }
  if (u === "g/kg" || u === "g kg-1") {
    if (isSalinityVar && !isHumidityVar) {
      add("gkg_to_psu");
    } else {
      add("gkg_to_kgkg");
    }
  }
  if (u === "du" || u === "dobson" || u === "dobson unit" || u === "dobson units" || u === "dobson_unit" || u === "dobson_units") {
    add("DU_to_molm2");
    add("DU_to_kgm2_o3");
  }
  if (/(?:^|[\s/])kg(?:\b|[\s/-])/.test(u) && hasPerM2 && !hasRateDenom && isOzoneVar) {
    add("kgm2_o3_to_DU");
  }
  if (/(?:^|[\s/])mol(?:\b|[\s/-])/.test(u) && hasPerM2 && !hasRateDenom && isColumnDuGasVar) {
    add("molm2_to_DU");
  }

  // 10. Length, Sea Level & Accumulated Precipitation
  if (u === "m" || u === "meter" || u === "metre" || u === "meters" || u === "metres") {
    if (isPrecipVar) {
      add("m_to_mm");
      add("m_to_cm");
    } else if (isGeopotHeightVar) {
      add("gpm_to_dagpm");
      add("m_to_km");
      add("m_to_cm");
    } else {
      add("m_to_cm");
      add("m_to_mm");
      add("m_to_km");
      add("m_to_ft");
    }
  }
  if (u === "cm" || u === "centimeter" || u === "centimetre" || u === "centimeters" || u === "centimetres") add("cm_to_m");
  if (u === "mm" || u === "millimeter" || u === "millimetre" || u === "millimeters" || u === "millimetres") add("mm_to_m");
  if (u === "km" || u === "kilometer" || u === "kilometre" || u === "kilometers" || u === "kilometres") add("km_to_m");
  if (u === "ft" || u === "foot" || u === "feet") add("ft_to_m");

  // 11. Salinity, Density Anomaly, Fractions & Vorticity / Divergence
  if (
    u === "psu" ||
    u === "pss" ||
    u === "pss-78" ||
    u === "pss78" ||
    u === "practical salinity unit" ||
    u === "practical salinity units" ||
    (isSalinityVar && (u === "" || u === "1" || u === "0.001" || u === "1e-3"))
  ) {
    add("psu_to_gkg");
  }
  if (u === "sigma" || u === "sigma0" || u === "sigma_t" || u === "sigma-t" || u === "kg m-3 (σ)" || (u.includes("kg") && u.includes("1000") && !hasSlash)) {
    add("sigma_to_kgm3");
  }
  if (
    u === "(0 - 1)" ||
    u === "0-1" ||
    u === "(0-1)" ||
    u === "fraction" ||
    u === "frac" ||
    (isFractionVar && (u === "" || u === "1"))
  ) {
    add("fraction_to_pct");
  }
  if (u === "%" || u === "percent" || u === "percentage") {
    add("pct_to_fraction");
  }
  if (u === "s-1" || u === "1/s" || u === "/s" || u === "sec-1") {
    add("s1_to_1e5s1");
    add("s1_to_day1");
  }
  if (u === "10-5 s-1" || u === "1e-5 s-1" || u === "10-5/s" || u === "1e-5/s") {
    add("e5s1_to_s1");
  }
  if (u === "d-1" || u === "day-1" || u === "1/d" || u === "1/day") {
    add("day1_to_s1");
  }

  return out;
}

/**
 * Returns ONLY the conversions physically applicable to `(rawUnit, varName)` in the current
 * display mode (omitting additive-offset presets when `disableOffset` is active, and omitting
 * pure-offset seawater density shifts in delta/anomaly/trend modes).
 */
export function getApplicableConversionsForUnit(
  rawUnit?: string,
  varName?: string,
  opts?: DisplayUnitOptions
): UnitConversion[] {
  if (opts?.isPercent || opts?.bypassConversion) return [];
  const base = suggestConversionsForUnit(rawUnit, varName);
  return base.filter((p) => {
    if (opts?.disableOffset && Math.abs(p.offset) >= 1e-12) return false;
    if (opts?.isDelta && (p.id === "kgm3_to_sigma" || p.id === "sigma_to_kgm3")) return false;
    return true;
  });
}

export function createCustomConversion(scale: number, offset: number, targetUnit: string): UnitConversion {
  return {
    id: "custom",
    label: `×${scale}${offset >= 0 ? "+" : ""}${offset}`,
    labelZh: `自定义 (×${scale}${offset >= 0 ? "+" : ""}${offset})`,
    fromHint: "",
    targetUnit: targetUnit.trim(),
    scale: Number.isFinite(scale) ? scale : 1,
    offset: Number.isFinite(offset) ? offset : 0,
  };
}
