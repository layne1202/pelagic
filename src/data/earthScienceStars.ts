export interface EarthScienceStar {
  id: string;
  /** Celestial longitude in degrees (-180..180), mapped to equirectangular u ∈ [0, 1). */
  celestialLonDeg: number;
  /** Celestial latitude in degrees (-58..+58), avoiding extreme poles for effortless orbit reachability. */
  celestialLatDeg: number;
  /** Strictly selected from the exact Kelvin starlight palette in Starfield.tsx. */
  rgb: [number, number, number];
  /** Core star radius in 4K canvas pixels (strictly within the 1.45..2.30 px bright-star range). */
  coreRadiusPx: number;
  year: string;
  /** Subtle observatory catalog designation (e.g. PEL-01 · 1872). */
  constellationCode: string;
  fieldZh: string;
  fieldEn: string;
  titleZh: string;
  titleEn: string;
  pioneersZh: string;
  pioneersEn: string;
  summaryZh: string;
  summaryEn: string;
  impactZh: string;
  impactEn: string;
}

/** Shared geometry & texture constants kept in lockstep with Starfield.tsx. */
export const STARFIELD_CANVAS_WIDTH = 4096;
export const STARFIELD_CANVAS_HEIGHT = 2048;
export const ORTHO_QUAD_OVERSCAN = 1.06;
export const SKY_SPHERE_RADIUS = 90;
export const EARTH_OCCLUSION_RADIUS = 1.03;
export const STAR_HIT_RADIUS_PX = 16;

/** Exact Kelvin starlight palette shared with Starfield.tsx so hidden stars are 100% visually indistinguishable. */
export const STAR_KELVIN_PALETTE: readonly [number, number, number][] = [
  [226, 238, 255], // blue-white
  [255, 249, 238], // warm solar ivory
  [194, 218, 255], // cool B/A star
  [255, 224, 188], // soft amber K star
  [244, 247, 255], // neutral starlight
];

/**
 * 11 curated stars hidden across the full celestial sphere (10 Earth-science breakthroughs
 * plus 1 Pelagic project star). Coordinates are globally dispersed (minimum pairwise
 * great-circle separation ≈ 42.5° ≥ 42°, all within |lat| ≤ 56° and interior to ±180°).
 */
export const EARTH_SCIENCE_STARS: readonly EarthScienceStar[] = [
  {
    id: "challenger-1872",
    celestialLonDeg: 128,
    celestialLatDeg: -9,
    rgb: [226, 238, 255],
    coreRadiusPx: 1.95,
    year: "1872–1876",
    constellationCode: "PEL-01 · 1872",
    fieldZh: "物理海洋学与深海探索",
    fieldEn: "Oceanography & Deep-Sea Exploration",
    titleZh: "挑战者号环球海洋科考",
    titleEn: "HMS Challenger Expedition",
    pioneersZh: "查尔斯·怀维尔·汤姆森、约翰·默里与挑战者号科考队",
    pioneersEn: "Charles Wyville Thomson, John Murray & HMS Challenger Crew",
    summaryZh:
      "1872 年至 1876 年，英国科考船“挑战者号”历时近四年、航行约 68,890 海里，在三大洋完成 362 个综合观测站位的测深、温盐采水与海底拖网。科考队首次测得马里亚纳海沟南端的“挑战者深渊”，发现逾 4,700 种海洋新物种，彻底打破了深海无生命的“无生带”假说。",
    summaryEn:
      "Between 1872 and 1876, HMS Challenger sailed nearly 68,890 nautical miles across the world ocean, completing 362 stations of deep soundings, temperature-salinity casts, and seafloor dredges. The expedition charted the Challenger Deep in the Mariana Trench and cataloged over 4,700 new marine species, overturning the long-held Azoic Hypothesis that the abyss was lifeless.",
    impactZh: "50 卷《挑战者号科学报告》奠定了现代物理、化学、生物与地质海洋学的统一学科基石。",
    impactEn:
      "Its 50-volume scientific report established modern physical, chemical, biological, and geological oceanography as an integrated discipline.",
  },
  {
    id: "plate-tectonics-1960s",
    celestialLonDeg: -15,
    celestialLatDeg: -7,
    rgb: [255, 249, 238],
    coreRadiusPx: 2.08,
    year: "1912–1968",
    constellationCode: "PEL-02 · 1968",
    fieldZh: "固体地球与海洋地质",
    fieldEn: "Solid Earth & Marine Geology",
    titleZh: "大陆漂移与板块构造学说",
    titleEn: "From Continental Drift to Plate Tectonics",
    pioneersZh: "阿尔弗雷德·魏格纳、玛丽·萨普、哈里·赫斯、瓦因与马修斯",
    pioneersEn: "Alfred Wegener, Marie Tharp, Harry Hess, Fred Vine & Drummond Matthews",
    summaryZh:
      "从魏格纳 1912 年提出大陆漂移假说，到玛丽·萨普绘制出蜿蜒全球洋底的大洋中脊裂谷图，再到海底磁条带对称异常证实海底扩张，半个世纪的证据最终在 1960 年代末汇集成板块构造理论。地球岩石圈由此被揭示为在软流圈上持续运动、俯冲与重生的刚性板块系统。",
    summaryEn:
      "From Alfred Wegener's 1912 continental drift hypothesis to Marie Tharp's ocean-floor maps revealing the global mid-ocean rift valley, and symmetrical seafloor magnetic stripes confirming seafloor spreading, decades of evidence converged into plate tectonics in the late 1960s. Earth's lithosphere was unified as a dynamic mosaic of rigid plates born at ridges and recycled at subduction zones.",
    impactZh: "成为地球科学的大统一框架，完整解释了地震带、火山弧、造山运动与大洋盆地的演化动力学。",
    impactEn:
      "It serves as the grand unifying framework of solid-Earth science, explaining earthquakes, volcanic arcs, mountain building, and ocean-basin evolution.",
  },
  {
    id: "keeling-curve-1958",
    celestialLonDeg: -88,
    celestialLatDeg: 33,
    rgb: [255, 224, 188],
    coreRadiusPx: 2.12,
    year: "1958",
    constellationCode: "PEL-03 · 1958",
    fieldZh: "大气化学与碳循环",
    fieldEn: "Atmospheric Chemistry & Carbon Cycle",
    titleZh: "莫纳罗亚山“基林曲线”",
    titleEn: "The Keeling Curve at Mauna Loa",
    pioneersZh: "查尔斯·戴维·基林（Charles David Keeling）",
    pioneersEn: "Charles David Keeling",
    summaryZh:
      "1958 年 3 月，查尔斯·基林在海拔 3,397 米的夏威夷莫纳罗亚天文台启用高精度红外气体分析仪，开启了连续大气 CO₂ 浓度观测。曲线清晰记录下北半球陆地植被春夏吸收、秋冬释放形成的锯齿状“地球呼吸”，以及叠加其上、由人类活动驱动的持续加速攀升。",
    summaryEn:
      "In March 1958, Charles David Keeling deployed a high-precision infrared gas analyzer at Mauna Loa Observatory (3,397 m) in Hawaii to continuously monitor atmospheric CO₂. The record revealed both the seasonal sawtooth 'breathing' of the terrestrial biosphere and a relentless, accelerating rise driven by anthropogenic emissions.",
    impactZh: "作为现代气候变化最直接的观测基线，基林曲线成为全球碳收支评估与国际气候治理的核心科学依据。",
    impactEn:
      "Standing as the iconic observational baseline of modern climate change, it underpins global carbon budgets and international climate assessments.",
  },
  {
    id: "lorenz-chaos-1963",
    celestialLonDeg: 149,
    celestialLatDeg: 55,
    rgb: [194, 218, 255],
    coreRadiusPx: 1.88,
    year: "1963",
    constellationCode: "PEL-04 · 1963",
    fieldZh: "大气动力学与数值预报",
    fieldEn: "Atmospheric Dynamics & Predictability",
    titleZh: "大气混沌与“蝴蝶效应”",
    titleEn: "Atmospheric Chaos & Predictability Limit",
    pioneersZh: "爱德华·诺顿·洛伦兹（Edward Norton Lorenz）",
    pioneersEn: "Edward Norton Lorenz",
    summaryZh:
      "1963 年，麻省理工学院气象学家洛伦兹在简化的三变量大气对流模型中发现，初值舍入的微小差异会呈指数级放大，使确定性方程演化出非周期的混沌轨迹。这一发现证明即便拥有完美大气模式，逐日天气的确定性可预报上限仍约为两周。",
    summaryEn:
      "In 1963, MIT meteorologist Edward Lorenz demonstrated in a three-variable atmospheric convection model that infinitesimal rounding errors grow exponentially into diverging nonperiodic trajectories. His discovery established that synoptic weather has an intrinsic deterministic predictability horizon of roughly two weeks.",
    impactZh: "直接催生了现代集合数值天气预报、资料同化理论以及跨越地球系统各圈层的非线性动力学研究。",
    impactEn:
      "It directly inspired modern ensemble numerical weather prediction, data assimilation, and nonlinear Earth-system dynamics.",
  },
  {
    id: "hydrothermal-vents-1977",
    celestialLonDeg: -81,
    celestialLatDeg: -33,
    rgb: [255, 224, 188],
    coreRadiusPx: 2.02,
    year: "1977",
    constellationCode: "PEL-05 · 1977",
    fieldZh: "深海生物地球化学",
    fieldEn: "Deep-Sea Biogeochemistry",
    titleZh: "深海热液喷口与化能合成生命",
    titleEn: "Deep-Sea Hydrothermal Vents & Chemosynthesis",
    pioneersZh: "杰克·科利斯、罗伯特·巴拉德与“阿尔文号”深潜团队",
    pioneersEn: "Jack Corliss, Robert Ballard & DSV Alvin Expedition",
    summaryZh:
      "1977 年，载人深潜器“阿尔文号”在东太平洋加拉帕戈斯裂谷约 2,500 米深的海底首次发现了喷涌富含矿物质热液的洋底热泉。在完全不见阳光、承受数百倍大气压的黑暗深渊中，巨型管虫与化能自养微生物依靠硫化氢氧化等地球化学能构建出繁盛生态系统。",
    summaryEn:
      "In 1977, the submersible DSV Alvin descended 2,500 meters into the Galápagos Rift and uncovered mineral-rich seafloor hot springs teeming with giant tube worms and clams. Powered by microbial oxidation of hydrogen sulfide rather than sunlight, these chemosynthetic ecosystems overturned the assumption that all complex life depends on photosynthesis.",
    impactZh: "重塑了海洋元素循环与生命起源理论，并为搜寻木卫二、土卫二等冰卫星冰下海洋生命提供了地球范本。",
    impactEn:
      "It reshaped models of ocean trace-element cycling and the origin of life, while guiding astrobiological searches in icy-moon oceans.",
  },
  {
    id: "ozone-hole-1985",
    celestialLonDeg: -174,
    celestialLatDeg: -56,
    rgb: [194, 218, 255],
    coreRadiusPx: 1.92,
    year: "1985",
    constellationCode: "PEL-06 · 1985",
    fieldZh: "平流层大气物理与化学",
    fieldEn: "Stratospheric Physics & Chemistry",
    titleZh: "南极臭氧空洞与《蒙特利尔议定书》",
    titleEn: "Antarctic Ozone Hole & Montreal Protocol",
    pioneersZh: "约瑟夫·法曼、苏珊·所罗门、马里奥·莫利纳与舍伍德·罗兰",
    pioneersEn: "Joseph Farman, Susan Solomon, Mario Molina & F. Sherwood Rowland",
    summaryZh:
      "1985 年，英国南极调查局科学家基于哈雷站长达数十年的地面分光观测，首次揭示南极春季平流层臭氧柱总量断崖式锐减。随后野外观测与化学机理证实极地平流层云表面的非均相反应释放了氯氟烃中的活性氯自由基，促成国际社会迅速签署《蒙特利尔议定书》。",
    summaryEn:
      "In 1985, British Antarctic Survey scientists analyzing decades of Halley Bay ground measurements reported a sharp springtime collapse of stratospheric ozone over Antarctica. Follow-up campaigns confirmed that heterogeneous reactions on polar stratospheric clouds unleash chlorine radicals from CFCs, catalyzing the 1987 Montreal Protocol.",
    impactZh: "成为地球科学观测直接转化为全球环保条约的典范，使臭氧层步入持续恢复轨道并避免了巨额额外温室效应。",
    impactEn:
      "It stands as a landmark triumph of Earth science guiding global policy, placing the stratospheric ozone layer on a sustained recovery path.",
  },
  {
    id: "thermohaline-conveyor-1987",
    celestialLonDeg: 6,
    celestialLatDeg: 56,
    rgb: [244, 247, 255],
    coreRadiusPx: 2.04,
    year: "1987",
    constellationCode: "PEL-07 · 1987",
    fieldZh: "大洋环流与古气候",
    fieldEn: "Ocean Circulation & Paleoclimate",
    titleZh: "全球大洋温盐环流“传送带”",
    titleEn: "The Global Ocean Conveyor Belt",
    pioneersZh: "华莱士·布罗克（Wallace S. Broecker）",
    pioneersEn: "Wallace S. Broecker",
    summaryZh:
      "1987 年，地球化学家华莱士·布罗克综合全球海水放射性碳与盐度示踪观测，勾勒出连接北大西洋深层水下沉、南大洋绕极混合与印太表层回流的全球大洋翻转环流图景。他进一步提出，高纬淡水注入引发的环流模态突变曾多次触发冰期气候剧烈跃变。",
    summaryEn:
      "In 1987, geochemist Wallace Broecker synthesized ocean radiocarbon and salinity tracers into a planetary overturning circulation linking North Atlantic Deep Water formation with Southern Ocean mixing and Indo-Pacific return flows. He warned that freshwater perturbations can abruptly reorganize this conveyor, explaining rapid paleoclimate transitions.",
    impactZh: "确立了经向翻转环流（AMOC）在全球热量、碳汇再分配与气候临界点研究中的核心地位。",
    impactEn:
      "It placed the Atlantic Meridional Overturning Circulation (AMOC) at the heart of planetary heat transport, carbon uptake, and climate tipping-point science.",
  },
  {
    id: "topex-poseidon-1992",
    celestialLonDeg: -154,
    celestialLatDeg: 7,
    rgb: [226, 238, 255],
    coreRadiusPx: 2.18,
    year: "1992",
    constellationCode: "PEL-08 · 1992",
    fieldZh: "卫星海洋学与大地测量",
    fieldEn: "Satellite Oceanography & Geodesy",
    titleZh: "TOPEX/Poseidon 卫星高度计",
    titleEn: "TOPEX/Poseidon Satellite Altimetry",
    pioneersZh: "NASA 与法国国家空间研究中心（CNES）联合科学团队",
    pioneersEn: "NASA & CNES Joint Altimetry Science Team",
    summaryZh:
      "1992 年发射的 TOPEX/Poseidon 卫星首次实现了每 10 天对全球海面高度进行厘米级精度的全覆盖雷达测绘。源源不断的动力高度场清晰捕捉到中尺度海洋涡旋、西边界强流脉动以及 1997–1998 年强厄尔尼诺赤道开尔文波的跨洋传播。",
    summaryEn:
      "Launched in 1992, the joint NASA–CNES TOPEX/Poseidon mission mapped global sea-surface topography every 10 days to centimeter accuracy. Its continuous radar altimetry revealed a turbulent ocean alive with mesoscale eddies, western boundary currents, and basin-crossing El Niño Kelvin waves.",
    impactZh: "与后续 Jason 及 Sentinel-6 卫星衔接成逾三十年的无缝海平面基准，精确量化了全球海平面加速上升速率。",
    impactEn:
      "Extended seamlessly by the Jason and Sentinel-6 missions, it provides a 30+ year climate record quantifying accelerating global sea-level rise.",
  },
  {
    id: "antarctic-ice-cores-1999",
    celestialLonDeg: 43,
    celestialLatDeg: -55,
    rgb: [244, 247, 255],
    coreRadiusPx: 1.96,
    year: "1999–2004",
    constellationCode: "PEL-09 · 1999",
    fieldZh: "冰川学与古气候重建",
    fieldEn: "Glaciology & Paleoclimatology",
    titleZh: "南极冰芯揭示 80 万年气候密码",
    titleEn: "Vostok & EPICA Antarctic Ice Cores",
    pioneersZh: "让-罗伯特·珀蒂、克劳德·洛里乌斯与 EPICA 国际钻探联盟",
    pioneersEn: "Jean-Robert Petit, Claude Lorius & EPICA Drilling Consortium",
    summaryZh:
      "从东方站 3,623 米冰芯到欧洲南极冰芯计划（EPICA）在冰穹 C 钻取的逾 3.2 公里深冰，科学家从冰层封存的古气泡与氘同位素中连续解码出过去 80 万年的大气 CO₂、CH₄ 与南极古温度演变，清晰展现温室气体与八个冰期—间冰期旋回的高度耦合。",
    summaryEn:
      "Drilling more than 3 kilometers into East Antarctica at Vostok and EPICA Dome C, glaciologists extracted ancient air bubbles and deuterium records spanning 800,000 years. The paired time series revealed tight coupling between atmospheric CO₂, methane, and Antarctic temperature across eight glacial-interglacial cycles.",
    impactZh: "证明当今大气温室气体浓度已远超近百万年自然波动区间，为地球系统灵敏度提供了无可替代的古气候约束。",
    impactEn:
      "It proved that modern greenhouse-gas levels far exceed natural variability over the past 800 millennia, tightly constraining climate sensitivity.",
  },
  {
    id: "argo-array-2000",
    celestialLonDeg: 64,
    celestialLatDeg: 9,
    rgb: [255, 249, 238],
    coreRadiusPx: 2.15,
    year: "2000–至今",
    constellationCode: "PEL-10 · 2000",
    fieldZh: "全球海洋实时观测",
    fieldEn: "Global Ocean Observing System",
    titleZh: "全球 Argo 海洋观测浮标网",
    titleEn: "Global Argo Profiling Float Array",
    pioneersZh: "迪安·罗米希与国际 Argo 科学指导组",
    pioneersEn: "Dean Roemmich & International Argo Steering Team",
    summaryZh:
      "自 2000 年启动部署以来，约 4,000 个自主剖面浮标遍布全球无冰大洋，每 10 天自动下潜至 2,000 米深处并在上浮过程中实时回传温盐廓线。如今拓展至深海（Deep-Argo）与生物地球化学（BGC-Argo）浮标，首次实现人类对海洋内部三维热盐与溶解氧、碳氮循环的全天候监测。",
    summaryEn:
      "Deployed globally since 2000, roughly 4,000 autonomous profiling floats drift across the world ocean, diving every 10 days to 2,000 meters to transmit real-time temperature and salinity profiles. Expanding into Deep-Argo and BGC-Argo, the network now monitors ocean heat, oxygen, pH, and biogeochemistry in three dimensions.",
    impactZh: "证实海洋吸收了地球气候系统逾 90% 的净增热量，彻底革新了海洋资料同化与地球能量收支闭合能力。",
    impactEn:
      "It confirmed that the ocean absorbs over 90% of Earth's excess heat imbalance, revolutionizing ocean reanalysis and planetary energy-budget closure.",
  },
  {
    id: "pelagic-2026",
    celestialLonDeg: 28,
    celestialLatDeg: -14,
    rgb: [226, 238, 255],
    coreRadiusPx: 2.05,
    year: "2026",
    constellationCode: "PEL-11 · 2026",
    fieldZh: "地球科学三维可视化",
    fieldEn: "3D Earth-Science Visualization",
    titleZh: "Pelagic 科学可视化项目",
    titleEn: "Pelagic",
    pioneersZh: "Wang Zhenguo",
    pioneersEn: "Wang Zhenguo",
    summaryZh:
      "由 Wang Zhenguo 发起打造的开源桌面端地球科学三维渲染与分析工具。基于 WebGPU，原生直读 NetCDF4、HDF5、MATLAB 与 Zarr 多维数据，无需繁琐环境配置即可流畅完成球面、平面与体渲染浏览、剖面诊断及科研出图。",
    summaryEn:
      "An open-source desktop toolkit for 3D Earth-science rendering and quantitative analysis crafted by Wang Zhenguo. Powered by WebGPU, it reads NetCDF4, HDF5, MATLAB, and Zarr natively for interactive globe, flat, and volumetric exploration with zero environment setup.",
    impactZh: "以本地离线与流畅交互为核心，让科研探索回归数据与科学发现本身。",
    impactEn:
      "Built around local offline processing and fluid GPU interaction so researchers can focus on scientific discovery.",
  },
];

export function getEarthScienceStarById(id: string | null | undefined): EarthScienceStar | null {
  if (!id) return null;
  return EARTH_SCIENCE_STARS.find((s) => s.id === id) ?? null;
}

/**
 * Maps celestial (lonDeg ∈ [-180, 180], latDeg ∈ [-90, 90]) to equirectangular texture UV (u ∈ [0, 1), v ∈ [0, 1]).
 * v = 0 is South Pole (-90°), v = 1 is North Pole (+90°), matching Three.js flipY = true CanvasTexture convention.
 */
export function starCelestialToUV(lonDeg: number, latDeg: number): { u: number; v: number } {
  const wrappedLon = (((lonDeg + 180) % 360) + 360) % 360;
  const clampedLat = Math.max(-90, Math.min(90, latDeg));
  return {
    u: wrappedLon / 360,
    v: (clampedLat + 90) / 180,
  };
}

/**
 * Converts equirectangular texture UV (u, v) to 4K HTMLCanvasElement pixel coordinates (x, y).
 * Accounts for Three.js CanvasTexture default flipY = true (v = 1 -> top y = 0, v = 0 -> bottom y = height).
 */
export function starUVToCanvasPixel(
  u: number,
  v: number,
  width = STARFIELD_CANVAS_WIDTH,
  height = STARFIELD_CANVAS_HEIGHT
): { x: number; y: number } {
  const uWrapped = ((u % 1) + 1) % 1;
  const vClamped = Math.max(0, Math.min(1, v));
  return {
    x: uWrapped * width,
    y: (1 - vClamped) * height,
  };
}

/** Great-circle angular separation in degrees between two celestial coordinates. */
export function greatCircleAngularSepDeg(
  lon1Deg: number,
  lat1Deg: number,
  lon2Deg: number,
  lat2Deg: number
): number {
  const toRad = Math.PI / 180;
  const lat1 = lat1Deg * toRad;
  const lat2 = lat2Deg * toRad;
  const dLon = (lon1Deg - lon2Deg) * toRad;
  const cosAngle = Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return Math.acos(Math.max(-1, Math.min(1, cosAngle))) / toRad;
}

/** Computes minimum pairwise great-circle angular separation across a catalog of stars. */
export function computeMinStarSeparationDeg(stars: readonly EarthScienceStar[] = EARTH_SCIENCE_STARS): number {
  let minDeg = Infinity;
  for (let i = 0; i < stars.length; i++) {
    for (let j = i + 1; j < stars.length; j++) {
      const sep = greatCircleAngularSepDeg(
        stars[i].celestialLonDeg,
        stars[i].celestialLatDeg,
        stars[j].celestialLonDeg,
        stars[j].celestialLatDeg
      );
      if (sep < minDeg) minDeg = sep;
    }
  }
  return minDeg;
}

export interface OrthoStarfieldUVTransform {
  uSpan: number;
  vSpan: number;
  uOffset: number;
  vOffset: number;
}

/**
 * Single source of truth for the Orthographic starfield quad texture repeat & offset.
 * Used identically by Starfield.tsx's useFrame() and hit-testing math.
 */
export function computeOrthoStarfieldUVTransform(params: {
  dirX: number;
  dirY: number;
  dirZ: number;
  viewportWidth: number;
  viewportHeight: number;
  zoom: number;
}): OrthoStarfieldUVTransform {
  const { dirX, dirY, dirZ, viewportWidth, viewportHeight, zoom } = params;
  const aspect = Math.max(0.4, viewportWidth / Math.max(viewportHeight, 1));
  const safeH = Math.max(viewportHeight, 300);
  const sphereRatio = Math.max(0.48, Math.min(0.75, (safeH - 228) / safeH));
  const refZoom = Math.max(1, 25 * sphereRatio);
  const zoomNorm = Math.max(0.25, Math.min(12, zoom / refZoom));
  const zoomScale = Math.pow(zoomNorm, 0.42);
  const vSpan = Math.max(0.16, Math.min(0.88, 0.42 / zoomScale));
  const uSpan = Math.min(0.95, vSpan * aspect * 0.5);

  const len = Math.hypot(dirX, dirY, dirZ) || 1;
  const dx = dirX / len;
  const dy = dirY / len;
  const dz = dirZ / len;
  const lon = Math.atan2(dz, dx);
  const lat = Math.asin(Math.max(-1, Math.min(1, dy)));
  const uCenter = 0.5 + lon / (Math.PI * 2);
  const vCenter = 0.5 + (lat / Math.PI) * (1 - vSpan);
  const uOffset = (((uCenter - uSpan / 2) % 1) + 1) % 1;
  const vOffset = Math.max(0, Math.min(1 - vSpan, vCenter - vSpan / 2));

  return { uSpan, vSpan, uOffset, vOffset };
}

export interface SkyRayInput {
  origin: [number, number, number];
  /** Unit world-space direction vector. */
  direction: [number, number, number];
}

/**
 * Analytical ray-sphere intersection check against an origin-centered sphere of given radius.
 * Used to verify whether a screen double-click hits the Earth globe (+ thin limb) before checking background stars.
 */
export function rayHitsSphere(
  origin: [number, number, number],
  direction: [number, number, number],
  radius = EARTH_OCCLUSION_RADIUS
): boolean {
  const dLen = Math.hypot(direction[0], direction[1], direction[2]);
  if (dLen <= 1e-12) return false;
  const dx = direction[0] / dLen;
  const dy = direction[1] / dLen;
  const dz = direction[2] / dLen;
  const ox = origin[0];
  const oy = origin[1];
  const oz = origin[2];

  const c = ox * ox + oy * oy + oz * oz - radius * radius;
  if (c <= 0) return true; // Origin inside sphere
  const b = ox * dx + oy * dy + oz * dz;
  if (b > 0) return false; // Sphere strictly behind ray origin
  const disc = b * b - c;
  return disc >= 0;
}

/**
 * Exact inverse of THREE.SphereGeometry vertex UV parameterization:
 *   x = -R * cos(phi) * sin(theta)
 *   y =  R * cos(theta)
 *   z =  R * sin(phi) * sin(theta)
 * where phi = u * 2π and theta = (1 - v) * π.
 */
export function starUVToSkySpherePoint(
  u: number,
  v: number,
  radius = SKY_SPHERE_RADIUS
): [number, number, number] {
  const phi = (((u % 1) + 1) % 1) * Math.PI * 2;
  const theta = (1 - Math.max(0, Math.min(1, v))) * Math.PI;
  const sinTheta = Math.sin(theta);
  return [
    -radius * Math.cos(phi) * sinTheta,
    radius * Math.cos(theta),
    radius * Math.sin(phi) * sinTheta,
  ];
}

/** Exact THREE.SphereGeometry UV lookup from a 3D point on the origin-centered sky dome. */
export function skySpherePointToUV(x: number, y: number, z: number): { u: number; v: number } {
  const len = Math.hypot(x, y, z) || 1;
  const nx = x / len;
  const ny = Math.max(-1, Math.min(1, y / len));
  const nz = z / len;
  const u = (((Math.atan2(nz, -nx) / (Math.PI * 2)) % 1) + 1) % 1;
  const v = 0.5 + Math.asin(ny) / Math.PI;
  return { u, v };
}

export type ScreenSkyProjectionParams =
  | {
      mode: "ortho";
      /** Normalized Device Coordinates: nx ∈ [-1, 1] left→right, ny ∈ [-1, 1] bottom→top. */
      nx: number;
      ny: number;
      uSpan: number;
      vSpan: number;
      uOffset: number;
      vOffset: number;
      overscan?: number;
    }
  | {
      mode: "perspective";
      /** World-space ray through the clicked pixel (automatically incorporates fov, aspect & viewOffset). */
      ray: SkyRayInput;
      skyRadius?: number;
    };

/**
 * Maps a screen point (Ortho NDC + quad repeat/offset/overscan, OR Perspective world ray)
 * to the EXACT equirectangular sky texture UV (u ∈ [0, 1), v ∈ [0, 1]) rendered under that pixel.
 */
export function screenPointToSkyUV(params: ScreenSkyProjectionParams): { u: number; v: number } | null {
  if (params.mode === "ortho") {
    const overscan = params.overscan ?? ORTHO_QUAD_OVERSCAN;
    const uGeom = 0.5 + params.nx / (2 * overscan);
    const vGeom = 0.5 + params.ny / (2 * overscan);
    const u = (((uGeom * params.uSpan + params.uOffset) % 1) + 1) % 1;
    const v = vGeom * params.vSpan + params.vOffset;
    if (!Number.isFinite(u) || !Number.isFinite(v) || v < 0 || v > 1) return null;
    return { u, v };
  }

  const R = params.skyRadius ?? SKY_SPHERE_RADIUS;
  const [ox, oy, oz] = params.ray.origin;
  const [rx, ry, rz] = params.ray.direction;
  const dLen = Math.hypot(rx, ry, rz);
  if (dLen <= 1e-12) return null;
  const dx = rx / dLen;
  const dy = ry / dLen;
  const dz = rz / dLen;

  const b = ox * dx + oy * dy + oz * dz;
  const c = ox * ox + oy * oy + oz * oz - R * R;
  const disc = b * b - c;
  if (disc < 0) return null;
  const t = -b + Math.sqrt(disc);
  if (t <= 0) return null;

  return skySpherePointToUV(ox + t * dx, oy + t * dy, oz + t * dz);
}

/** Projects a star's celestial UV onto Orthographic viewport CSS pixels, returning null if outside the viewport. */
export function projectStarToOrthoScreenPixel(params: {
  starU: number;
  starV: number;
  viewportWidth: number;
  viewportHeight: number;
  uSpan: number;
  vSpan: number;
  uOffset: number;
  vOffset: number;
  overscan?: number;
}): { x: number; y: number } | null {
  const { starU, starV, viewportWidth, viewportHeight, uSpan, vSpan, uOffset, vOffset } = params;
  const overscan = params.overscan ?? ORTHO_QUAD_OVERSCAN;
  if (uSpan <= 0 || vSpan <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return null;

  const uCenter = (((uOffset + uSpan * 0.5) % 1) + 1) % 1;
  const duFromCenter = (((starU - uCenter + 1.5) % 1) + 1) % 1 - 0.5;
  const uGeom = 0.5 + duFromCenter / uSpan;
  const vGeom = (starV - vOffset) / vSpan;

  const nx = (uGeom - 0.5) * 2 * overscan;
  const ny = (vGeom - 0.5) * 2 * overscan;
  if (Math.abs(nx) > 1.05 || Math.abs(ny) > 1.05) return null;

  return {
    x: (nx + 1) * 0.5 * viewportWidth,
    y: (1 - ny) * 0.5 * viewportHeight,
  };
}

export interface FindHitStarParams {
  /** Clicked CSS X offset relative to the canvas left edge. */
  clickX: number;
  /** Clicked CSS Y offset relative to the canvas top edge. */
  clickY: number;
  viewportWidth: number;
  viewportHeight: number;
  /** World-space ray at (clickX, clickY) — used for Earth occlusion & perspective sky UV. */
  worldRay: SkyRayInput;
  sky:
    | {
        mode: "ortho";
        uSpan: number;
        vSpan: number;
        uOffset: number;
        vOffset: number;
        overscan?: number;
      }
    | {
        mode: "perspective";
        /** Projects a 3D world point on the sky dome to camera NDC (returning null if behind camera). */
        projectWorldToNdc: (x: number, y: number, z: number) => { nx: number; ny: number; nz: number } | null;
        skyRadius?: number;
      };
  hitRadiusPx?: number;
  earthOcclusionRadius?: number;
  stars?: readonly EarthScienceStar[];
}

export interface StarHitResult {
  star: EarthScienceStar;
  distancePx: number;
}

/**
 * Pixel-exact hidden-star hit detection for double-clicks on the deep-space sky dome.
 * - Immediately rejects any click occluded by the Earth globe (+ atmospheric limb).
 * - Matches exact rendered star positions in both Orthographic (quad + repeat/offset/overscan/pan)
 *   and Perspective (R=90 sky sphere + camera projection + viewOffset) modes.
 */
export function findHitEarthScienceStar(params: FindHitStarParams): StarHitResult | null {
  const {
    clickX,
    clickY,
    viewportWidth,
    viewportHeight,
    worldRay,
    sky,
    hitRadiusPx = STAR_HIT_RADIUS_PX,
    earthOcclusionRadius = EARTH_OCCLUSION_RADIUS,
    stars = EARTH_SCIENCE_STARS,
  } = params;

  if (viewportWidth <= 0 || viewportHeight <= 0) return null;

  // Never trigger a hidden star behind the Earth globe or along its immediate limb
  if (rayHitsSphere(worldRay.origin, worldRay.direction, earthOcclusionRadius)) {
    return null;
  }

  let best: StarHitResult | null = null;

  if (sky.mode === "ortho") {
    const overscan = sky.overscan ?? ORTHO_QUAD_OVERSCAN;
    const nx = (clickX / viewportWidth) * 2 - 1;
    const ny = 1 - (clickY / viewportHeight) * 2;
    const clickUV = screenPointToSkyUV({
      mode: "ortho",
      nx,
      ny,
      uSpan: sky.uSpan,
      vSpan: sky.vSpan,
      uOffset: sky.uOffset,
      vOffset: sky.vOffset,
      overscan,
    });
    if (!clickUV || sky.uSpan <= 0 || sky.vSpan <= 0) return null;

    for (const star of stars) {
      const { u: su, v: sv } = starCelestialToUV(star.celestialLonDeg, star.celestialLatDeg);
      const du = (((su - clickUV.u + 1.5) % 1) + 1) % 1 - 0.5;
      const dv = sv - clickUV.v;
      const dxPx = (du * overscan * viewportWidth) / sky.uSpan;
      const dyPx = (-dv * overscan * viewportHeight) / sky.vSpan;
      const distPx = Math.hypot(dxPx, dyPx);
      if (distPx <= hitRadiusPx && (!best || distPx < best.distancePx)) {
        best = { star, distancePx: distPx };
      }
    }
    return best;
  }

  const skyRadius = sky.skyRadius ?? SKY_SPHERE_RADIUS;
  const clickUV = screenPointToSkyUV({
    mode: "perspective",
    ray: worldRay,
    skyRadius,
  });
  if (!clickUV) return null;

  for (const star of stars) {
    const { u: su, v: sv } = starCelestialToUV(star.celestialLonDeg, star.celestialLatDeg);
    const [sx, sy, sz] = starUVToSkySpherePoint(su, sv, skyRadius);
    const ndc = sky.projectWorldToNdc(sx, sy, sz);
    if (!ndc || ndc.nz < -1 || ndc.nz > 1) continue;
    const starPx = (ndc.nx + 1) * 0.5 * viewportWidth;
    const starPy = (1 - ndc.ny) * 0.5 * viewportHeight;
    const distPx = Math.hypot(starPx - clickX, starPy - clickY);
    if (distPx <= hitRadiusPx && (!best || distPx < best.distancePx)) {
      best = { star, distancePx: distPx };
    }
  }
  return best;
}
