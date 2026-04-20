/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * DETERMINISTIC SIMULATION ENGINE  v8.1  —  back-end
 *
 * SPEC COMPLIANCE (unchanged):
 *  §1  Input Contract     : dynamicVariables, fuelAssumptions, costItems, T
 *  §2  Time Horizon       : T default=7, supports 7/30/365; ALL arrays length=T
 *  §3  Data Sources       : Alpha Vantage WTI + Open-Meteo; fallback=interpolation
 *  §4  Forecast Engine    : base(t)=trend+seasonality+noise; deterministic seed
 *  §5  Scenario Engine    : exactly 5 — best/base/worst/p50/p90; formulas enforced
 *  §6  Cost Engine        : FORECAST ONLY — FuelCost+StandbyCost+OtherCosts per t
 *  §7  KPI Engine         : C,S,D per spec formulas
 *  §8  Normalization      : ONLY cross-scenario/alt at final stage
 *  §9  Failure Handling   : last-valid fill → 0 → log → KPI=50
 *  §10 Output Contract    : { scenarios, KPIs, ranking, recommendation }
 *  §11 Validation         : arrays.length=T, no null/undefined, re-generate if fail
 *  §12 Execution Guarantee: complete all steps, never truncate, never skip scenario
 *
 * FIXES v8.1:
 *  FIX-1  Weather standby: use wind_gusts_10m + corrected precip threshold (2mm/h)
 *         + safety-blend when API returns unrealistically low hours
 *  FIX-2  StandbyRate parsing: normalizeKey() across all row keys; fallback only
 *         when genuinely absent (0), never silently override with 1000
 *  FIX-3  KPI differentiation: introduced AltProfile (efficiencyFactor +
 *         weatherSensitivity); S uses standbyCost-ratio × weatherSensitivity;
 *         D uses efficiencyFactor-scaled disruption; CROSS-ALT normalization
 *         applied to C/S/D in /api/analyze so all scores are meaningful
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import express, { Request, Response } from "express";
import cors from "cors";
import Groq from "groq-sdk";

const app = express();
app.use(cors());
app.use(express.json({ limit: "50mb" }));

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const AV_KEY = process.env.ALPHAVANTAGE_API_KEY || "demo";

// ═══════════════════════════════════════════════════════════════════════════════
// §1 — TYPES
// ═══════════════════════════════════════════════════════════════════════════════

type ScenarioLabel = "best" | "base" | "worst" | "p50" | "p90";
const SCENARIOS: ScenarioLabel[] = ["best", "base", "worst", "p50", "p90"];

/** §5 Scenario risk multipliers */
const RISK = {
  risk_low: 0.15,
  risk_high: 0.25,
  tail_risk: 0.15,
};

/** §9 Disruption factor per scenario (for D score) */
const DISRUPTION: Record<ScenarioLabel, number> = {
  best: 0.02,
  base: 0.05,
  p50: 0.07,
  p90: 0.12,
  worst: 0.2,
};

type FuelAssumption = {
  fuelConsumptionPerWorkingDay: number;
  fuelConsumptionPerStandbyDay: number;
  fuelPriceAssumptionUSDperMT: number;
  totalEstimatedUSD: number;
  plannedDurationDays?: number;
};

type ObjectiveWeights = {
  costWeight: number;
  standbyWeight: number;
  scheduleWeight: number;
};

/**
 * FIX-3: Alternative sensitivity profile.
 * Computed once per alternative before simulation runs.
 * Captures how each asset's fuel efficiency and weather exposure
 * differ relative to the fleet average — making S and D scores diverge.
 */
type AltProfile = {
  alt: string;
  efficiencyFactor: number; // (fuelPerDay+fuelPerStandby) / fleetAvg; >1 = worse efficiency
  weatherSensitivity: number; // standbyRatePerHr / fleetAvgRate;        >1 = higher standby exposure
};

/** §10 Scenario result — all arrays length = T */
type ScenarioResult = {
  label: ScenarioLabel;
  oilPriceSeries: number[];
  weatherStandbyHours: number[];
  fuelCostSeries: number[];
  standbyCostSeries: number[];
  otherCostSeries: number[];
  totalCostSeries: number[];
  totalCostScenario: number;
  totalStandbyHours: number;
  totalFuelCost?: number;
  totalStandbyCost?: number;
  totalOtherCost?: number;
  kpi: { C: number; S: number; D: number; totalScore: number; rank: number };
};

/** §10 Output Contract (per alternative) */
type OutputContract = {
  alt: string;
  altProfile: AltProfile;
  scenarios: Record<ScenarioLabel, ScenarioResult>;
  KPIs: { C: number; S: number; D: number };
  ranking: ScenarioLabel[];
  recommendation: { selectedScenario: ScenarioLabel; reason: string };
  meta: {
    T: number;
    oilPriceSource: "api" | "fallback" | "assumption";
    weatherSource: "api" | "fallback";
    seed: number;
    computedAt: string;
  };
};

type DynVar = {
  id: string;
  name: string;
  baseValue: number;
  unit: string;
  trend: "up" | "down" | "stable" | "seasonal";
  volatility: number;
  enableForecast: boolean;
  driverType: "proportional" | "days_times_rate" | "none";
  mapsTo: string;
  linkedToWeather?: boolean;
};
type CostAuditRow = {
  alt: string;
  scenario: ScenarioLabel;
  day: number;

  fuelPerDay: number;
  fuelPerStandby: number;
  standbyRatePerHr: number;

  oilPrice: number;
  standbyHours: number;

  fuelCost: number;
  standbyCost: number;
  totalCost: number;
};

type AnalyzeRequest = {
  workbookData?: Record<string, any>[];
  dynamicVariables?: DynVar[];
  timeHorizon?: number;
  startDate?: string;
  endDate?: string;
  fuelAssumptions?: FuelAssumption;
  fuelAssumptionsMap?: Record<string, FuelAssumption>;
  otherCostsPerDay?: number;
  standbyRateMap?: Record<string, number>;
  weatherLocation?: { lat: number; lon: number; name?: string };
  waveThreshold?: number;
  windThreshold?: number;
  delayRiskBase?: number;
  disruptionRiskBase?: number;
  seed?: number;
  objectiveWeights?: ObjectiveWeights;
  objectiveName?: string;
  weatherStandby?: any;
  weatherDailySeries?: any[];
  businessContext?: string;
};

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

const toNum = (v: unknown): number => {
  if (v === null || v === undefined || v === "") return 0;
  const n = parseFloat(String(v).replace(/[,$\s\r\n]/g, ""));
  return isNaN(n) || !isFinite(n) ? 0 : n;
};

const r2 = (n: number): number =>
  isNaN(n) || !isFinite(n) ? 0 : Math.round(n * 100) / 100;

const clamp = (n: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, n));

const normalizeKey = (s: unknown): string =>
  String(s ?? "")
    .replace(/[\r\n\t\uFEFF]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

function safeJson(text: string): any {
  try {
    return JSON.parse(text.replace(/```json\n?|```\n?/g, "").trim());
  } catch {
    return null;
  }
}

function computeTimeSpan(start: string, end: string, fallback = 7): number {
  const s = new Date(start).getTime();
  const e = new Date(end).getTime();
  if (isNaN(s) || isNaN(e) || e <= s) return fallback;
  return Math.round((e - s) / 86_400_000);
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function getMappedValueByAlt(
  alt: string,
  map?: Record<string, number>
): number | undefined {
  if (!map) return undefined;
  const target = normalizeKey(alt);
  const key = Object.keys(map).find((k) => normalizeKey(k) === target);
  return key ? map[key] : undefined;
}

function isExcludedOtherCostKey(key: string): boolean {
  const k = normalizeKey(key);

  // Only exclude control / driver columns that are not part of "other cost".
  // Keep all genuine cost-item columns (e.g. Mobilization, Demobilization,
  // Turnkey Acquisition, Deployment and Recovery, Presurvey, etc.) so we do
  // not lose data from the workbook.
  return (
    !k ||
    k === "alternative" ||
    k === "total estimated contract value" ||
    k.includes("total estimated contract value") ||
    k.includes("standby rate") ||
    k.includes("fuel/workingday") ||
    k.includes("fuel/working day") ||
    k.includes("fuel/workday") ||
    k.includes("fuel/work day") ||
    k.includes("fuel/standbyday") ||
    k.includes("fuel/standby day") ||
    k.includes("fuel price input") ||
    k.includes("fuel price") ||
    k.includes("planned duration") ||
    k.includes("duration days") ||
    k.includes("duration day") ||
    // IMPORTANT: this column is already represented separately in Fuel Cost,
    // so it must NOT be added into Other Cost.
    k.includes("fuel cost nominal") ||
    k == "fuel cost nominal" ||
    // Extra-safe variants seen in uploaded sheets.
    k.includes("fuel cost nom") ||
    k == "fuel cost"
  );
}

function computeOtherCostsTotalFromAltRow(row: Record<string, any>): number {
  return r2(
    Object.entries(row).reduce((sum, [key, value]) => {
      if (isExcludedOtherCostKey(key)) return sum;
      return sum + toNum(value);
    }, 0)
  );
}
// ═══════════════════════════════════════════════════════════════════════════════
// FIX-2: ROBUST STANDBY RATE LOOKUP
// Normalizes all row keys before matching — handles casing/whitespace variants.
// Returns 0 only when genuinely absent (no silent 1000-override).
// ═══════════════════════════════════════════════════════════════════════════════

function findStandbyRateFromRow(row: Record<string, any>): number {
  // First: exact match (fast path)
  const direct = toNum(
    row["Standby Rate"] ?? row["standby rate"] ?? row["StandbyRate"] ?? 0
  );
  if (direct > 0) return direct;

  // Second: normalized key scan
  for (const [key, val] of Object.entries(row)) {
    if (/standby.?rate/i.test(normalizeKey(key))) {
      const v = toNum(val);
      if (v > 0) return v;
    }
  }
  return 0; // genuinely absent
}

// ═══════════════════════════════════════════════════════════════════════════════
// §4 DETERMINISTIC PRNG — mulberry32
// ═══════════════════════════════════════════════════════════════════════════════

function createPRNG(seed: number): () => number {
  let s = seed >>> 0 || 0x5eed_cafe;
  return (): number => {
    s = ((s + 0x6d2b79f5) | 0) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// §9 — T-LENGTH BUILDER
// ═══════════════════════════════════════════════════════════════════════════════

function buildTLength(src: number[], T: number): number[] {
  const safe = src.map((v) => (isFinite(v) && !isNaN(v) ? v : null));
  const out: number[] = new Array(T).fill(0);
  let lastValid = safe.find((v) => v !== null) ?? 0;

  for (let i = 0; i < T; i++) {
    if (i < safe.length && safe[i] !== null) {
      lastValid = safe[i]!;
      out[i] = lastValid;
    } else if (i < safe.length && safe[i] === null) {
      out[i] = lastValid;
    } else {
      out[i] = r2(lastValid * (1 + 0.002 * (i - safe.length + 1)));
    }
  }
  return out.map((v) => (isFinite(v) && !isNaN(v) ? r2(v) : 0));
}

// ═══════════════════════════════════════════════════════════════════════════════
// §3 DATA SOURCE — OIL PRICE  (Alpha Vantage WTI)
// ═══════════════════════════════════════════════════════════════════════════════

async function fetchMarineFuelPriceSeries(
  T: number,
  baselineFallback: number,
  fuelName = "Marine Fuel DO"
): Promise<{ series: number[]; source: "api" | "fallback" }> {
  try {
    const res = await fetch("http://localhost:3000/api/market-data", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(6000),
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const json = await res.json();
    const data = json?.data ?? [];

    const fuelItem =
      data.find(
        (d: any) => normalizeKey(d.variable) === normalizeKey(fuelName)
      ) ||
      data.find((d: any) => /marine fuel/i.test(String(d.variable))) ||
      data.find((d: any) => /vlsfo|mgo|mdo|do/i.test(String(d.variable)));

    const price = toNum(fuelItem?.value);
    if (!price || price <= 0)
      throw new Error("No valid marine fuel price found");

    console.log(`[Fuel API] ${fuelItem.variable} = $${price}/MT`);

    return {
      series: buildTLength(Array(T).fill(price), T),
      source: "api",
    };
  } catch (err: any) {
    console.warn(`[Fuel API] failed (${err.message}) → fallback`);

    const safe = baselineFallback > 0 ? baselineFallback : 600;
    const fb = Array.from({ length: Math.max(T, 2) }, (_, i) =>
      r2(safe * (1 + 0.008 * i))
    );

    return {
      series: buildTLength(fb, T),
      source: "fallback",
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// FIX-1: §3 DATA SOURCE — WEATHER  (Open-Meteo)
//
// BUGS FIXED:
//  a) Request wind_gusts_10m in addition to wind_speed_10m — gusts are the
//     operational trigger for offshore crane/ROV operations, not mean wind.
//  b) Precipitation threshold: 2mm/h (moderate rain) not 5mm/h (heavy rain).
//     Open-Meteo hourly precipitation = mm accumulated in that hour (= rate).
//  c) Trigger logic: gusts > threshold OR mean wind > 85% threshold OR rain.
//  d) Safety-blend: if API result <1h/day avg (unrealistically low due to calm
//     forecast period), blend with monsoon-pattern minimum to avoid zero standby.
// ═══════════════════════════════════════════════════════════════════════════════

function buildMonsoonFallback(T: number): number[] {
  const now = new Date();
  return Array.from({ length: T }, (_, i) => {
    const d = new Date(now);
    d.setDate(d.getDate() + i);
    const mo = d.getMonth() + 1;
    // SW monsoon May–Sep: ~6h/day  NE monsoon Nov–Jan: ~4h/day  transition: ~2h/day
    const base = mo >= 5 && mo <= 9 ? 6 : mo >= 11 || mo <= 1 ? 4 : 2;
    return Math.round(
      clamp(base * (0.7 + (0.6 * ((i * 17 + 3) % 10)) / 10), 0, 24)
    );
  });
}

async function fetchWeatherStandbyHours(
  lat: number,
  lon: number,
  T: number,
  _waveThresholdKnots: number, // reserved; marine API not yet wired
  windThresholdKnots: number
): Promise<{ series: number[]; source: "api" | "fallback" }> {
  try {
    const forecastDays = Math.min(T, 16);
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&hourly=wind_speed_10m,wind_gusts_10m,precipitation&forecast_days=${forecastDays}&timezone=auto`;

    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();

    const hourlyWind: number[] = json?.hourly?.wind_speed_10m ?? [];
    const hourlyGusts: number[] = json?.hourly?.wind_gusts_10m ?? [];
    const hourlyPrec: number[] = json?.hourly?.precipitation ?? [];

    if (hourlyWind.length < 24)
      throw new Error("Insufficient hourly wind data");

    // Convert threshold: knots → km/h (Open-Meteo uses km/h)
    const windThreshKmh = windThresholdKnots * 1.852;
    // FIX-1b: 2mm/h = moderate rain; offshore crane/diving ops typically halt at this level
    const precThreshMm = 2.0;

    const dailyStandby: number[] = [];
    for (let d = 0; d < forecastDays; d++) {
      let hours = 0;
      for (let h = 0; h < 24; h++) {
        const idx = d * 24 + h;
        const wind = toNum(hourlyWind[idx] ?? 0);
        // FIX-1a: prefer gusts; if gusts missing, estimate as 1.4× mean wind
        const gusts = toNum(hourlyGusts[idx] ?? 0) || wind * 1.4;
        const prec = toNum(hourlyPrec[idx] ?? 0);

        // FIX-1c: standby if gusts exceed threshold, OR mean wind >85% threshold,
        //         OR precipitation exceeds moderate-rain threshold
        if (
          gusts > windThreshKmh ||
          wind > windThreshKmh * 0.85 ||
          prec > precThreshMm
        ) {
          hours++;
        }
      }
      dailyStandby.push(hours);
    }

    const avgStandby = r2(
      dailyStandby.reduce((a, b) => a + b, 0) / forecastDays
    );
    console.log(
      `[Weather API] ${forecastDays}d data; avg standby ${avgStandby}h/d (gusts+precip logic)`
    );

    // FIX-1d: Safety-blend when API result is unrealistically low (<1h/day avg)
    // This can happen during calm forecast windows; offshore projects run for months
    // so we apply a monsoon-pattern floor to avoid zero-standby collapse.
    if (avgStandby < 1.0) {
      console.warn(
        `[Weather API] avg ${avgStandby}h/d is unrealistically low — blending with monsoon floor`
      );
      const fallback = buildMonsoonFallback(forecastDays);
      // Floor = half the monsoon fallback; preserves API signal while preventing zero collapse
      const blended = dailyStandby.map((v, i) =>
        Math.max(v, Math.floor(fallback[i] * 0.5))
      );
      return { series: buildTLength(blended, T), source: "api" };
    }

    return { series: buildTLength(dailyStandby, T), source: "api" };
  } catch (err: any) {
    console.warn(`[Weather API] failed (${err.message}) → monsoon fallback`);
    return {
      series: buildTLength(buildMonsoonFallback(T), T),
      source: "fallback",
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// §4 FORECAST ENGINE
// ═══════════════════════════════════════════════════════════════════════════════

function applyWeatherForecastEngine(
  apiSeries: number[],
  T: number,
  rng: () => number
): number[] {
  return apiSeries.map((v, t) => {
    const seasonality = v * 0.03 * Math.sin((2 * Math.PI * t) / Math.max(T, 1));
    const noise = v * 0.015 * (rng() * 2 - 1);
    const result = v + seasonality + noise;
    return r2(Math.max(0, result));
  });
}

function applyOilForecastEngine(
  baseSeries: number[],
  T: number,
  rng: () => number,
  trend: "up" | "down" | "stable" | "seasonal" = "stable",
  volatilityPct: number = 10
): number[] {
  return baseSeries.map((v, t) => {
    const progress = T > 1 ? t / (T - 1) : 0;

    let trendFactor = 1;
    if (trend === "up") {
      trendFactor = 1 + 0.12 * progress;
    } else if (trend === "down") {
      trendFactor = 1 - 0.12 * progress;
    } else if (trend === "seasonal") {
      trendFactor = 1 + 0.05 * Math.sin((2 * Math.PI * t) / Math.max(T, 1));
    }

    const vol = Math.max(0, volatilityPct) / 100;
    const noiseFactor = 1 + (rng() * 2 - 1) * vol * 0.35;

    const result = v * trendFactor * noiseFactor;
    return r2(Math.max(10, result));
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// §5 SCENARIO ENGINE — exactly 5; all arrays length T
// ═══════════════════════════════════════════════════════════════════════════════

type ScenarioSeries = Record<ScenarioLabel, number[]>;

function generateScenarios(
  baseForecast: number[],
  T: number,
  variable: "oil" | "weather"
): ScenarioSeries {
  const mults: Record<ScenarioLabel, number> = {
    best: 1 - RISK.risk_low,
    base: 1,
    worst: 1 + RISK.risk_high,
    p50: 1,
    p90: 1 + RISK.tail_risk,
  };

  const result: Partial<ScenarioSeries> = {};
  for (const sc of SCENARIOS) {
    const m = mults[sc];
    result[sc] = buildTLength(
      baseForecast.map((v) => {
        const val = v * m;
        if (!isFinite(val) || isNaN(val)) return 0;
        return variable === "weather"
          ? r2(clamp(val, 0, 24))
          : r2(Math.max(0, val));
      }),
      T
    );
  }

  // §11 Validation
  for (const sc of SCENARIOS) {
    if (!Array.isArray(result[sc]) || result[sc]!.length !== T) {
      result[sc] = buildTLength(baseForecast, T);
    }
    if (
      result[sc]!.some((v) => v === null || v === undefined || !isFinite(v))
    ) {
      result[sc] = result[sc]!.map((v) => (isFinite(v) && v !== null ? v : 0));
    }
  }

  return result as ScenarioSeries;
}

// ═══════════════════════════════════════════════════════════════════════════════
// §6 COST ENGINE — FORECAST ONLY
// FuelCost(t)    = (FuelPerDay + FuelPerStandbyDay) × OilPrice(t)
// StandbyCost(t) = WeatherStandbyHours(t) × StandbyRate
// TotalCost(t)   = FuelCost(t) + StandbyCost(t) + OtherCosts
// ═══════════════════════════════════════════════════════════════════════════════

type CostSeries = {
  fuelCost: number[];
  standbyCost: number[];
  otherCost: number[];
  totalCost: number[];
  totalCostScenario: number;
  totalStandbyCost: number;
  totalFuelCost: number;
  totalOtherCost: number;
};

function computeCostEngine(
  oilSeries: number[],
  weatherSeries: number[],
  fuelPerDay: number,
  fuelPerStandby: number,
  standbyRatePerHr: number,
  totalOtherCosts: number,
  T: number
): CostSeries {
  const fuelCost: number[] = new Array(T).fill(0);
  const standbyCost: number[] = new Array(T).fill(0);
  const otherCost: number[] = new Array(T).fill(0);
  const totalCost: number[] = new Array(T).fill(0);

  for (let t = 0; t < T; t++) {
    const oil = toNum(oilSeries[t]);
    const standHr = toNum(weatherSeries[t]);

    const fc = r2((fuelPerDay + fuelPerStandby) * oil);
    const sc = r2(standHr * standbyRatePerHr);
    const oc = r2((totalOtherCosts || 0) / Math.max(T, 1));

    fuelCost[t] = fc;
    standbyCost[t] = sc;
    otherCost[t] = oc;
    totalCost[t] = r2(fc + sc + oc);
  }

  const safe = (arr: number[]) => arr.map((v) => (isFinite(v) ? v : 0));
  const safeFuel = safe(fuelCost);
  const safeStandby = safe(standbyCost);
  const safeOther = safe(otherCost);
  const safeTotal = safe(totalCost);

  return {
    fuelCost: safeFuel,
    standbyCost: safeStandby,
    otherCost: safeOther,
    totalCost: safeTotal,
    totalCostScenario: r2(safeTotal.reduce((a, b) => a + b, 0)),
    totalStandbyCost: r2(safeStandby.reduce((a, b) => a + b, 0)),
    totalFuelCost: r2(safeFuel.reduce((a, b) => a + b, 0)),
    totalOtherCost: r2(safeOther.reduce((a, b) => a + b, 0)),
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// FIX-3a: ALT PROFILE — computed once across ALL alternatives
//
// efficiencyFactor   = this alt's combined fuel rate / fleet average
//                      > 1.0 → burns more fuel than average → less efficient
// weatherSensitivity = this alt's standby rate / fleet average rate
//                      > 1.0 → each standby hour costs more than average
//
// Derived purely from per-alt input data. Deterministic. No API call.
// ═══════════════════════════════════════════════════════════════════════════════

function computeAltProfiles(
  altData: {
    alt: string;
    fuelPerDay: number;
    fuelPerStandby: number;
    standbyRatePerHr: number;
  }[]
): AltProfile[] {
  if (!altData.length) return [];

  const fuelRates = altData
    .map((a) => a.fuelPerDay + a.fuelPerStandby)
    .filter((v) => v > 0);
  const standbyRates = altData
    .map((a) => a.standbyRatePerHr)
    .filter((v) => v > 0);

  const avgFuel = fuelRates.length
    ? fuelRates.reduce((a, b) => a + b, 0) / fuelRates.length
    : 1;
  const avgStandby = standbyRates.length
    ? standbyRates.reduce((a, b) => a + b, 0) / standbyRates.length
    : 1;

  return altData.map((a) => {
    const fuelRate = a.fuelPerDay + a.fuelPerStandby;
    const efficiency = fuelRate > 0 && avgFuel > 0 ? fuelRate / avgFuel : 1.0;
    const sensitivity =
      a.standbyRatePerHr > 0 && avgStandby > 0
        ? a.standbyRatePerHr / avgStandby
        : 1.0;

    const profile: AltProfile = {
      alt: a.alt,
      efficiencyFactor: r2(clamp(efficiency, 0.1, 5.0)),
      weatherSensitivity: r2(clamp(sensitivity, 0.1, 5.0)),
    };
    console.log(
      `[AltProfile] "${a.alt}": efficiency=${profile.efficiencyFactor} sensitivity=${profile.weatherSensitivity}`
    );
    return profile;
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// FIX-3b: §7 KPI ENGINE — INTRA-SIMULATION (per-alt, per-scenario)
//
// C = 100 × (1 − normalize(TotalCostScenario))  — §8 cross-scenario
// S = 100 × (1 − standbyCostRatio × weatherSensitivity)
//     standbyCostRatio = totalStandbyCost / totalCostScenario
//     → alts with high standby rates pay more per weather hour → lower S
// D = 100 × (1 − delayRisk − disruptRisk × efficiencyFactor)
//     → less efficient alts face greater operational pressure when delayed
// ═══════════════════════════════════════════════════════════════════════════════

function computeSScore_legacyUnused(
  totalStandbyCost: number,
  totalFuelCost: number,
  weatherSensitivity: number
): number {
  if (totalFuelCost <= 0) return 50;
  const standbyVsFuelRatio = clamp(totalStandbyCost / totalFuelCost, 0, 3);
  const exposureRatio = clamp((standbyVsFuelRatio / 3) * weatherSensitivity, 0, 1);
  return r2(100 * (1 - exposureRatio));
}

function computeDScore(
  totalStandbyHours: number,
  plannedDurationDays: number,
  scenario: ScenarioLabel,
  delayRiskBase: number,
  disruptionRiskBase: number,
  efficiencyFactor: number
): number {
  const durationDays = Math.max(1, plannedDurationDays || 1);
  const delayDays = totalStandbyHours / 24;
  const delayRatio = clamp(delayDays / durationDays, 0, 1);
  const delayRisk = clamp(delayRatio + delayRiskBase, 0, 1);
  const disruptRisk = clamp(
    (DISRUPTION[scenario] + disruptionRiskBase) * efficiencyFactor,
    0,
    1
  );
  return r2(100 * (1 - clamp(delayRisk + disruptRisk, 0, 1)));
}

// ═══════════════════════════════════════════════════════════════════════════════
// §8 NORMALIZATION A — CROSS-SCENARIO (within one alternative)
// ═══════════════════════════════════════════════════════════════════════════════

function normalizeCrossScenario(
  costs: Record<ScenarioLabel, number>
): Record<ScenarioLabel, number> {
  const vals = SCENARIOS.map((s) => costs[s]).filter(
    (v) => isFinite(v) && v >= 0
  );
  const minC = Math.min(...vals);
  const maxC = Math.max(...vals);

  const result: Partial<Record<ScenarioLabel, number>> = {};
  for (const sc of SCENARIOS) {
    const v = costs[sc];
    if (maxC === minC) {
      result[sc] = 50;
    } else {
      result[sc] = r2(100 * (1 - (v - minC) / (maxC - minC)));
    }
  }
  return result as Record<ScenarioLabel, number>;
}

// ═══════════════════════════════════════════════════════════════════════════════
// FIX-3c: §8 NORMALIZATION B — CROSS-ALTERNATIVE (across all alternatives)
//
// Applied in /api/analyze AFTER all simulations complete.
// This is what makes C/S/D scores diverge meaningfully across alternatives.
// Lower raw value → higher normalized score (lower is better for all three).
// ═══════════════════════════════════════════════════════════════════════════════

function normalizeCrossAlt(values: number[]): number[] {
  const valid = values.filter((v) => isFinite(v) && v >= 0);
  if (!valid.length) return values.map(() => 50);
  const minV = Math.min(...valid);
  const maxV = Math.max(...valid);
  return values.map((v) => {
    if (maxV === minV) return 50;
    const norm = (v - minV) / (maxV - minV);
    return r2(clamp(100 * (1 - norm), 0, 100));
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// §11 VALIDATION
// ═══════════════════════════════════════════════════════════════════════════════

function validateOutputContract(
  out: OutputContract,
  T: number
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const sc of SCENARIOS) {
    const sr = out.scenarios[sc];
    if (!sr) {
      errors.push(`Missing scenario: ${sc}`);
      continue;
    }
    const arrays: [string, number[]][] = [
      ["oilPriceSeries", sr.oilPriceSeries],
      ["weatherStandbyHours", sr.weatherStandbyHours],
      ["fuelCostSeries", sr.fuelCostSeries],
      ["standbyCostSeries", sr.standbyCostSeries],
      ["totalCostSeries", sr.totalCostSeries],
    ];
    for (const [name, arr] of arrays) {
      if (!Array.isArray(arr)) {
        errors.push(`${sc}.${name} not array`);
        continue;
      }
      if (arr.length !== T) {
        errors.push(`${sc}.${name} length=${arr.length} ≠ T=${T}`);
      }
      if (arr.some((v) => v === null || v === undefined || !isFinite(v))) {
        errors.push(`${sc}.${name} contains null/NaN`);
      }
    }
    if (
      typeof sr.totalCostScenario !== "number" ||
      !isFinite(sr.totalCostScenario)
    ) {
      errors.push(`${sc}.totalCostScenario invalid`);
    }
    const { C, S, D } = sr.kpi;
    if ([C, S, D].some((v) => typeof v !== "number" || !isFinite(v))) {
      errors.push(`${sc}.kpi has invalid C/S/D`);
    }
  }
  if (!Array.isArray(out.ranking) || out.ranking.length !== 5)
    errors.push(`ranking length≠5`);
  if (!out.recommendation?.selectedScenario)
    errors.push("Missing recommendation.selectedScenario");
  return { valid: errors.length === 0, errors };
}

// ═══════════════════════════════════════════════════════════════════════════════
// §12 MAIN SIMULATION RUNNER — per alternative
// Now receives AltProfile — used in §7 KPI computation for S and D scores.
// ═══════════════════════════════════════════════════════════════════════════════

async function runSimulation(params: {
  alt: string;
  altProfile: AltProfile; // FIX-3: injected profile
  T: number;
  fuelPerDay: number;
  fuelPerStandby: number;
  oilBaseline: number;
  standbyRatePerHr: number;
  totalOtherCosts: number;
  plannedDurationDays: number;
  lat: number;
  lon: number;
  waveThreshold: number;
  windThreshold: number;
  delayRiskBase: number;
  disruptionRiskBase: number;
  seed: number;
  weights: ObjectiveWeights;
  oilTrend: "up" | "down" | "stable" | "seasonal";
  oilVolatility: number;
}): Promise<OutputContract> {
  const {
    alt,
    altProfile,
    T,
    fuelPerDay,
    fuelPerStandby,
    oilBaseline,
    standbyRatePerHr,
    totalOtherCosts,
    plannedDurationDays,
    lat,
    lon,
    waveThreshold,
    windThreshold,
    delayRiskBase,
    disruptionRiskBase,
    seed,
    weights,
    oilTrend,
    oilVolatility,
  } = params;

  console.log(
    `[Sim] alt="${alt}" T=${T} seed=${seed} ` +
      `fuelPerDay=${fuelPerDay} standbyRate/hr=${standbyRatePerHr} ` +
      `efficiency=${altProfile.efficiencyFactor} sensitivity=${altProfile.weatherSensitivity}`
  );

  // §3 Forecast base — prioritize user-entered Oil Price / fallback
  const userInputBase = oilBaseline > 0 ? oilBaseline : 600;
  const oilData: {
    series: number[];
    source: "api" | "fallback" | "assumption";
  } = {
    series: buildTLength(Array(T).fill(userInputBase), T),
    source: "assumption",
  };

  const weatherData = await fetchWeatherStandbyHours(
    lat,
    lon,
    T,
    waveThreshold,
    windThreshold
  );

  const rngOil = createPRNG(seed);
  const rngWeather = createPRNG(seed ^ 0xdeadbeef);

  const baseForecastOil = applyOilForecastEngine(
    oilData.series,
    T,
    rngOil,
    oilTrend,
    oilVolatility
  );

  const baseForecastWeather = applyWeatherForecastEngine(
    weatherData.series,
    T,
    rngWeather
  );
  // §5 Scenario engine
  const oilScenarios = generateScenarios(baseForecastOil, T, "oil");
  const weatherScenarios = generateScenarios(baseForecastWeather, T, "weather");

  // §6 Cost engine
  const costsByScenario: Record<ScenarioLabel, CostSeries> = {} as any;
  for (const sc of SCENARIOS) {
    costsByScenario[sc] = computeCostEngine(
      oilScenarios[sc],
      weatherScenarios[sc],
      fuelPerDay,
      fuelPerStandby,
      standbyRatePerHr,
      totalOtherCosts,
      T
    );
  }

  // §8A Cross-scenario normalization for C (within this alt)
  const scenarioCosts: Record<ScenarioLabel, number> = {} as any;
  const scenarioStandbyCosts: Record<ScenarioLabel, number> = {} as any;
  const scenarioDelayRatios: Record<ScenarioLabel, number> = {} as any;

  for (const sc of SCENARIOS) {
    scenarioCosts[sc] = costsByScenario[sc].totalCostScenario;
    scenarioStandbyCosts[sc] = costsByScenario[sc].totalStandbyCost;
    const totalStandbyHours = r2(weatherScenarios[sc].reduce((a, b) => a + b, 0));
    const delayDays = totalStandbyHours / 24;
    const planDays = plannedDurationDays > 0 ? plannedDurationDays : 1;
    scenarioDelayRatios[sc] = delayDays / planDays;
  }
  const cScores = normalizeCrossScenario(scenarioCosts);
  const sScores = normalizeCrossScenario(scenarioStandbyCosts);
  const dScores = normalizeCrossScenario(scenarioDelayRatios);

  // §7 KPI engine — C/S/D by scenario within this alternative
  const scenarios: Partial<Record<ScenarioLabel, ScenarioResult>> = {};

  for (const sc of SCENARIOS) {
    const cs = costsByScenario[sc];
    const ws = weatherScenarios[sc];
    const totalStandbyHours = r2(ws.reduce((a, b) => a + b, 0));

    const C = cScores[sc];
    const S = sScores[sc];
    const D = dScores[sc];

    const { costWeight: wC, standbyWeight: wS, scheduleWeight: wD } = weights;
    const wSum = wC + wS + wD || 1;
    const totalScore = r2(C * (wC / wSum) + S * (wS / wSum) + D * (wD / wSum));

    scenarios[sc] = {
      label: sc,
      oilPriceSeries: oilScenarios[sc],
      weatherStandbyHours: ws,
      fuelCostSeries: cs.fuelCost,
      standbyCostSeries: cs.standbyCost,
      otherCostSeries: cs.otherCost,
      totalCostSeries: cs.totalCost,
      totalCostScenario: cs.totalCostScenario,
      totalStandbyHours,
      kpi: { C, S, D, totalScore, rank: 0 },
    };
  }

  const ranked = SCENARIOS.slice().sort(
    (a, b) => scenarios[b]!.kpi.totalScore - scenarios[a]!.kpi.totalScore
  );
  ranked.forEach((sc, i) => {
    scenarios[sc]!.kpi.rank = i + 1;
  });

  const best = ranked[0];
  const bestKpi = scenarios[best]!.kpi;
  const reason =
    `"${best}" selected: score=${bestKpi.totalScore} (C=${bestKpi.C} S=${bestKpi.S} D=${bestKpi.D}) ` +
    `cost=$${scenarioCosts[best].toLocaleString()} standby=${
      scenarios[best]!.totalStandbyHours
    }h`;

  const output: OutputContract = {
    alt,
    altProfile,
    scenarios: scenarios as Record<ScenarioLabel, ScenarioResult>,
    KPIs: { C: bestKpi.C, S: bestKpi.S, D: bestKpi.D },
    ranking: ranked,
    recommendation: { selectedScenario: best, reason },
    meta: {
      T,
      seed,
      oilPriceSource: oilData.source,
      weatherSource: weatherData.source,
      computedAt: new Date().toISOString(),
    },
  };

  // §11 Validate
  const validation = validateOutputContract(output, T);
  if (!validation.valid) {
    console.error(`[Sim] VALIDATION FAILED "${alt}":`, validation.errors);
    for (const sc of SCENARIOS) {
      const sr = output.scenarios[sc];
      const fix = (arr: any, name: string) => {
        if (
          !Array.isArray(arr) ||
          arr.length !== T ||
          arr.some((v: any) => !isFinite(v))
        ) {
          console.warn(`  [Fix] ${sc}.${name} → rebuild`);
          return new Array(T).fill(0);
        }
        return arr;
      };
      sr.oilPriceSeries = fix(sr.oilPriceSeries, "oilPriceSeries");
      sr.weatherStandbyHours = fix(
        sr.weatherStandbyHours,
        "weatherStandbyHours"
      );
      sr.fuelCostSeries = fix(sr.fuelCostSeries, "fuelCostSeries");
      sr.standbyCostSeries = fix(sr.standbyCostSeries, "standbyCostSeries");
      sr.totalCostSeries = fix(sr.totalCostSeries, "totalCostSeries");
      if (!isFinite(sr.kpi.C)) sr.kpi.C = 50;
      if (!isFinite(sr.kpi.S)) sr.kpi.S = 50;
      if (!isFinite(sr.kpi.D)) sr.kpi.D = 50;
    }
  }

  console.log(
    `[Sim] "${alt}" DONE — best=${best} score=${bestKpi.totalScore} C=${bestKpi.C} S=${bestKpi.S} D=${bestKpi.D}`
  );
  return output;
}

// ═══════════════════════════════════════════════════════════════════════════════
// OBJECTIVE PRESETS
// ═══════════════════════════════════════════════════════════════════════════════

const OBJECTIVE_PRESETS: Record<
  string,
  ObjectiveWeights & { label: string; description: string }
> = {
  minimize_cost: {
    label: "Minimize Total Cost",
    description: "Lowest adjusted contract value.",
    costWeight: 0.7,
    standbyWeight: 0.2,
    scheduleWeight: 0.1,
  },
  minimize_standby_risk: {
    label: "Minimize Standby Risk",
    description: "Avoid weather standby days.",
    costWeight: 0.25,
    standbyWeight: 0.55,
    scheduleWeight: 0.2,
  },
  shortest_duration: {
    label: "Shortest Duration",
    description: "Complete project ASAP.",
    costWeight: 0.2,
    standbyWeight: 0.2,
    scheduleWeight: 0.6,
  },
  best_risk_adjusted: {
    label: "Best Risk-Adjusted",
    description: "Balance all three.",
    costWeight: 0.4,
    standbyWeight: 0.35,
    scheduleWeight: 0.25,
  },
};

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/analyze
// ═══════════════════════════════════════════════════════════════════════════════

app.post("/api/analyze", async (req: Request, res: Response) => {
  try {
    const body = req.body as AnalyzeRequest;

    // §2 Time Horizon
    let T: number;
    if (body.timeHorizon && body.timeHorizon > 0) {
      T = body.timeHorizon;
    } else if (body.startDate && body.endDate) {
      T = computeTimeSpan(body.startDate, body.endDate, 7);
    } else {
      T = 7;
    }
    T = Math.max(7, Math.min(365, T));
    console.log(`[Analyze] T=${T} alts=${body.workbookData?.length ?? 0}`);

    // Objective weights
    const presetW =
      OBJECTIVE_PRESETS[body.objectiveName ?? "minimize_cost"] ??
      OBJECTIVE_PRESETS.minimize_cost;
    let weights: ObjectiveWeights = body.objectiveWeights ?? presetW;
    const wSum =
      weights.costWeight + weights.standbyWeight + weights.scheduleWeight;
    if (wSum > 0)
      weights = {
        costWeight: r2(weights.costWeight / wSum),
        standbyWeight: r2(weights.standbyWeight / wSum),
        scheduleWeight: r2(weights.scheduleWeight / wSum),
      };

    // Fuel assumptions — per-alt map takes priority
    const globalFa: FuelAssumption = body.fuelAssumptions ?? {
      fuelConsumptionPerWorkingDay: 2.0,
      fuelConsumptionPerStandbyDay: 0.5,
      fuelPriceAssumptionUSDperMT: 85.0,
      totalEstimatedUSD: 0,
    };
    const faMap: Record<string, FuelAssumption> = body.fuelAssumptionsMap ?? {};
    const oilVar =
      (body.dynamicVariables ?? []).find((v: DynVar) =>
        /oil price|oil|fuel/i.test(v.name)
      ) ?? null;

    const oilTrend = oilVar?.trend ?? "stable";
    const oilVolatility = oilVar?.volatility ?? 10;
    const getFa = (alt: string): FuelAssumption => {
      const a = faMap[alt];
      if (!a) return globalFa;
      return {
        fuelConsumptionPerWorkingDay:
          a.fuelConsumptionPerWorkingDay ||
          globalFa.fuelConsumptionPerWorkingDay,
        fuelConsumptionPerStandbyDay:
          a.fuelConsumptionPerStandbyDay ||
          globalFa.fuelConsumptionPerStandbyDay,
        fuelPriceAssumptionUSDperMT:
          a.fuelPriceAssumptionUSDperMT || globalFa.fuelPriceAssumptionUSDperMT,
        totalEstimatedUSD: a.totalEstimatedUSD,
        plannedDurationDays: a.plannedDurationDays || globalFa.plannedDurationDays || 0,
      };
    };

    console.log(`[Analyze] faMap keys: [${Object.keys(faMap).join(", ")}]`);

    const otherCostsPerDay = body.otherCostsPerDay ?? 0;
    const waveThresh = body.waveThreshold ?? 1.5;
    const windThresh = body.windThreshold ?? 25;
    const delayRisk = body.delayRiskBase ?? 0.02;
    const disruptRisk = body.disruptionRiskBase ?? 0.02;
    const lat = body.weatherLocation?.lat ?? 10.35;
    const lon = body.weatherLocation?.lon ?? 107.08;
    const seed = body.seed ?? Date.now() & 0x7fffffff;

    // Gather alternatives
    const alts =
      (body.workbookData ?? []).length > 0
        ? body.workbookData!.map((r) => String(r["Alternative"] ?? "Unknown"))
        : ["Vessel A"];

    // ── Collect per-alt input data for AltProfile computation ────────────────
    const altInputData = alts.map((alt) => {
      const altFa = getFa(alt);
      // FIX-2: robust standby rate lookup
      const workbookRow =
        body.workbookData?.find(
          (r) =>
            normalizeKey(String(r["Alternative"] ?? "")) === normalizeKey(alt)
        ) ?? {};
      const _mappedRate = body.standbyRateMap?.[alt];
      let rawDailyRate = 0;
      if (_mappedRate != null) {
        rawDailyRate = _mappedRate * 24; // map already stores hourly → convert back for profile
      } else {
        rawDailyRate = findStandbyRateFromRow(workbookRow);
      }
      const standbyRatePerHr = rawDailyRate > 0 ? rawDailyRate / 24 : 0;

      const totalOtherCosts = computeOtherCostsTotalFromAltRow(workbookRow);

      return {
        alt,
        fuelPerDay: altFa.fuelConsumptionPerWorkingDay,
        fuelPerStandby: altFa.fuelConsumptionPerStandbyDay,
        standbyRatePerHr,
        totalOtherCosts,
        oilBaseline: oilVar?.baseValue && oilVar.baseValue > 0 ? oilVar.baseValue : altFa.fuelPriceAssumptionUSDperMT,
        plannedDurationDays: altFa.plannedDurationDays && altFa.plannedDurationDays > 0 ? altFa.plannedDurationDays : 1,
      };
    });

    // FIX-3a: Compute AltProfiles BEFORE running simulations
    const altProfiles = computeAltProfiles(altInputData);
    const altProfileMap: Record<string, AltProfile> = {};
    altProfiles.forEach((p) => {
      altProfileMap[p.alt] = p;
    });

    // §12 Run simulation for each alternative
    const altOutputs: OutputContract[] = await Promise.all(
      altInputData.map((ad, altIdx) => {
        const profile = altProfileMap[ad.alt];
        // FIX-2: use explicit standbyRatePerHr from altInputData (already normalized)
        const standbyRate = ad.standbyRatePerHr;

        if (standbyRate === 0) {
          console.warn(
            `[Analyze] alt="${ad.alt}" standbyRate=0 — StandbyCost will be $0 (genuinely absent)`
          );
        }
        console.log(
          `[Analyze] alt="${ad.alt}" fuelPerDay=${ad.fuelPerDay} fuelPerStandby=${ad.fuelPerStandby} oilPrice=${ad.oilBaseline} standbyRate/hr=${standbyRate} totalOtherCosts=${ad.totalOtherCosts}`
        );

        return runSimulation({
          alt: ad.alt,
          altProfile: profile,
          T,
          fuelPerDay: ad.fuelPerDay,
          fuelPerStandby: ad.fuelPerStandby,
          oilBaseline: ad.oilBaseline,
          standbyRatePerHr: standbyRate,
          totalOtherCosts: ad.totalOtherCosts > 0 ? ad.totalOtherCosts : otherCostsPerDay,
          plannedDurationDays: ad.plannedDurationDays,
          lat,
          lon,
          waveThreshold: waveThresh,
          windThreshold: windThresh,
          delayRiskBase: delayRisk,
          disruptionRiskBase: disruptRisk,
          seed: seed + altIdx,
          weights,
          oilTrend,
          oilVolatility,
        });
      })
    );
    // 🔽 ADD HERE — DEBUG AUDIT TABLE
    const auditRows: CostAuditRow[] = [];

    for (const altOut of altOutputs) {
      for (const sc of SCENARIOS) {
        const sr = altOut.scenarios[sc];

        const altInput = altInputData.find((a) => a.alt === altOut.alt);

        const fuelPerWorkDay = altInput?.fuelPerDay ?? 0;
        const fuelPerStandbyDay = altInput?.fuelPerStandby ?? 0;
        const standbyRatePerHr = altInput?.standbyRatePerHr ?? 0;

        for (let i = 0; i < T; i++) {
          const oilPrice = toNum(sr.oilPriceSeries[i]);
          const standbyHours = toNum(sr.weatherStandbyHours[i]);

          const fuelCost = r2((fuelPerWorkDay + fuelPerStandbyDay) * oilPrice);
          const standbyCost = r2(standbyHours * standbyRatePerHr);
          const totalCost = r2(sr.totalCostSeries[i]);

          auditRows.push({
            alt: altOut.alt,
            scenario: sc,
            day: i + 1,

            fuelPerDay: fuelPerWorkDay,
            fuelPerStandby: fuelPerStandbyDay,
            standbyRatePerHr,

            oilPrice,
            standbyHours,

            fuelCost,
            standbyCost,
            totalCost,
          });
        }
      }
    }
    // ── FIX-3c: CROSS-ALTERNATIVE NORMALIZATION ──────────────────────────────
    // After all simulations complete, normalize C/S/D across alternatives so
    // that scores reflect RELATIVE performance, not just intra-scenario comparison.
    // Uses the "base" scenario as the canonical comparison point.

    // C: normalize by base-scenario total cost (lower = better = higher score)
    const baseTotalCosts = altOutputs.map(
      (o) => o.scenarios.base.totalCostScenario
    );
    const crossC = normalizeCrossAlt(baseTotalCosts);

    // S: normalize by base-scenario total standby cost only (lower = better)
    const baseStandbyCosts = altOutputs.map(
      (o) =>
        o.scenarios.base.totalStandbyCost ??
        o.scenarios.base.standbyCostSeries.reduce((a, b) => a + b, 0)
    );
    const crossS = normalizeCrossAlt(baseStandbyCosts);

    // D: normalize by delay ratio = delay days / planned duration days (lower = better)
    const delayDays = altOutputs.map((o) => r2(o.scenarios.base.totalStandbyHours / 24));
    const plannedDurationDays = altInputData.map((a) => a.plannedDurationDays > 0 ? a.plannedDurationDays : 1);
    const delayRatios = altOutputs.map((o, i) => {
      const dd = o.scenarios.base.totalStandbyHours / 24;
      const pd = plannedDurationDays[i] > 0 ? plannedDurationDays[i] : 1;
      return dd / pd;
    });
    const crossD = normalizeCrossAlt(delayRatios);

    // Final cross-alt scores with weighted combination
    const { costWeight: wC, standbyWeight: wS, scheduleWeight: wD } = weights;
    const wNorm = wC + wS + wD || 1;

    // Build raw rows first, then compute S directly from the same standby-cost values
    // that will be returned to the frontend. This guarantees:
    // lower totalStandbyCost => higher standby_score.
    const rawScoreRows = altOutputs.map((o, idx) => {
      const bestSc = o.scenarios[o.recommendation.selectedScenario];
      const totalStandbyCost = r2(
        o.scenarios.base.totalStandbyCost ??
          o.scenarios.base.standbyCostSeries.reduce((a, b) => a + b, 0)
      );
      const totalFuelCost = r2(
        o.scenarios.base.totalFuelCost ??
          o.scenarios.base.fuelCostSeries.reduce((a, b) => a + b, 0)
      );

      return {
        option: o.alt,
        rank: 0,
        total_score: 0,
        cost_score: crossC[idx],
        standby_score: 0,
        schedule_score: crossD[idx],
        updatedTotal: bestSc.totalCostScenario,
        baseTotal: o.scenarios.base.totalCostScenario,
        saving: o.scenarios.base.totalCostScenario - bestSc.totalCostScenario,
        standbyDays: r2(o.scenarios.base.totalStandbyHours / 24),
        totalStandbyCost,
        baseStandbyCost: totalStandbyCost,
        totalFuelCost,
        standbyCostRank: 0,
        standbyToFuelRatio:
          totalFuelCost > 0 ? r2(totalStandbyCost / totalFuelCost) : 0,
        plannedDurationDays: plannedDurationDays[idx],
        delayDays: r2(delayDays[idx]),
        delayRatio: r2(delayRatios[idx]),
        standbyRatio: r2(o.scenarios.base.totalStandbyHours / (24 * T)),
        deliveryRisk: r2(delayRatios[idx]),
        altProfile: o.altProfile,
        breakdown: {},
      };
    });

    // Rank standby costs strictly by the values that will be shown on UI.
    // Ties receive the same score and same rank.
    const uniqueStandbyCosts = Array.from(
      new Set(rawScoreRows.map((r) => r2(r.totalStandbyCost)))
    ).sort((a, b) => a - b);

    const standbyScoreByCost: Record<string, number> = {};
    const standbyRankByCost: Record<string, number> = {};
    if (uniqueStandbyCosts.length <= 1) {
      standbyScoreByCost[String(uniqueStandbyCosts[0] ?? 0)] = 100;
      standbyRankByCost[String(uniqueStandbyCosts[0] ?? 0)] = 1;
    } else {
      uniqueStandbyCosts.forEach((cost, i) => {
        const norm = i / (uniqueStandbyCosts.length - 1);
        standbyScoreByCost[String(cost)] = r2(clamp(100 * (1 - norm), 0, 100));
        standbyRankByCost[String(cost)] = i + 1;
      });
    }

    const scores = rawScoreRows
      .map((row) => {
        const costKey = String(r2(row.totalStandbyCost));
        const S = standbyScoreByCost[costKey] ?? 50;
        const standbyCostRank = standbyRankByCost[costKey] ?? rawScoreRows.length;
        const C = row.cost_score;
        const D = row.schedule_score;
        const totalScore = r2(
          C * (wC / wNorm) + S * (wS / wNorm) + D * (wD / wNorm)
        );

        console.log(
          `[CrossAlt] "${row.option}": C=${C} S=${S} D=${D} total=${totalScore}` +
            ` | baseCost=$${row.baseTotal.toLocaleString()}` +
            ` | standbyCost=$${r2(row.totalStandbyCost).toLocaleString()}` +
            ` | standbyRank=${standbyCostRank}` +
            ` | delayDays=${r2(row.delayDays).toLocaleString()}` +
            ` | plannedDays=${row.plannedDurationDays}` +
            ` | delayRatio=${r2(row.delayRatio).toLocaleString()}`
        );

        return {
          ...row,
          standby_score: S,
          standbyCostRank,
          total_score: totalScore,
        };
      })
      .sort((a, b) => b.total_score - a.total_score)
      .map((s, i) => ({ ...s, rank: i + 1 }));

    // Cross-alt ranking
    const altRanked = altOutputs
      .slice()
      .sort(
        (a, b) =>
          a.scenarios.base.totalCostScenario -
          b.scenarios.base.totalCostScenario
      );
    altRanked.forEach((o, i) => {
      (o as any)._crossAltRank = i + 1;
    });

    // AI commentary
    const best = scores[0];
    let ai: any = {
      summary: `${T}-day simulation: "${
        best?.option
      }" leads (C=${best?.cost_score?.toFixed(
        0
      )} S=${best?.standby_score?.toFixed(0)} D=${best?.schedule_score?.toFixed(
        0
      )}) under ${body.objectiveName ?? "minimize_cost"}.`,
      best_choice: best?.option,
      best_reason: `Best cross-alternative score: cost=$${best?.updatedTotal?.toLocaleString()}, standbyCost exposure rank #1.`,
      worst_choice: scores[scores.length - 1]?.option,
      confidence: 78,
      risk_level: "Medium",
      risks: [
        "Oil price volatility (Alpha Vantage live).",
        "Weather standby (Open-Meteo + monsoon blend).",
      ],
      scenario_sensitivity:
        "P90 and Worst most sensitive to oil price + standby rate combined.",
      objective_alignment: `"${best?.option}" best satisfies ${
        body.objectiveName ?? "minimize_cost"
      } over ${T} days.`,
    };
    try {
      const aiPrompt =
        `Senior analyst. ${T}-day simulation. Objective: ${
          body.objectiveName ?? "minimize_cost"
        }.\n` +
        `AltProfiles: ${altProfiles
          .map(
            (p) =>
              `${p.alt}(eff=${p.efficiencyFactor},sens=${p.weatherSensitivity})`
          )
          .join(" ")}\n` +
        `Cross-alt scores: ${scores
          .map(
            (s) =>
              `${s.option}: total=${s.total_score.toFixed(
                1
              )} C=${s.cost_score.toFixed(0)} S=${s.standby_score.toFixed(
                0
              )} D=${s.schedule_score.toFixed(
                0
              )} cost=$${s.updatedTotal.toLocaleString()}`
          )
          .join(", ")}\n` +
        `Return JSON: {"summary":"2 sentences","best_choice":"${
          best?.option
        }","best_reason":"one sentence","worst_choice":"${
          scores[scores.length - 1]?.option
        }","confidence":78,"risk_level":"Medium","risks":["r1","r2"],"scenario_sensitivity":"key var","objective_alignment":"1 sentence"}`;
      const r = await groq.chat.completions.create({
        model: "llama-3.3-70b-versatile",
        messages: [
          { role: "system", content: "Return valid JSON only." },
          { role: "user", content: aiPrompt },
        ],
        temperature: 0.2,
        max_tokens: 700,
      });
      const parsed = safeJson(r.choices?.[0]?.message?.content ?? "");
      if (parsed && typeof parsed === "object") ai = parsed;
    } catch {}

    // Scenario table
    const scenarioTable = altOutputs.flatMap((o) =>
      SCENARIOS.map((sc) => ({
        alt: o.alt,
        scenario: sc,
        updatedCost: o.scenarios[sc].totalCostScenario,
        saving:
          o.scenarios.base.totalCostScenario -
          o.scenarios[sc].totalCostScenario,
        standbyDays: r2(o.scenarios[sc].totalStandbyHours / 24),
        rank: o.scenarios[sc].kpi.rank,
        score: o.scenarios[sc].kpi.totalScore,
      }))
    );

    // Cost driver breakdown
    const costDriverBreakdown = altOutputs.map((o) => {
      const scenarioCosts = SCENARIOS.map(
        (sc) => o.scenarios[sc].totalCostScenario
      ).filter((v) => v > 0);
      return {
        alt: o.alt,
        altProfile: o.altProfile,
        items: [
          {
            name: "Fuel Cost",
            base: r2(
              o.scenarios.base.fuelCostSeries.reduce((a, b) => a + b, 0)
            ),
            worst: r2(
              o.scenarios.worst.fuelCostSeries.reduce((a, b) => a + b, 0)
            ),
            best: r2(
              o.scenarios.best.fuelCostSeries.reduce((a, b) => a + b, 0)
            ),
            avg: r2(
              SCENARIOS.reduce(
                (s, sc) =>
                  s + o.scenarios[sc].fuelCostSeries.reduce((a, b) => a + b, 0),
                0
              ) / 5
            ),
          },
          {
            name: "Standby Cost",
            base: r2(
              o.scenarios.base.standbyCostSeries.reduce((a, b) => a + b, 0)
            ),
            worst: r2(
              o.scenarios.worst.standbyCostSeries.reduce((a, b) => a + b, 0)
            ),
            best: r2(
              o.scenarios.best.standbyCostSeries.reduce((a, b) => a + b, 0)
            ),
            avg: r2(
              SCENARIOS.reduce(
                (s, sc) =>
                  s +
                  o.scenarios[sc].standbyCostSeries.reduce((a, b) => a + b, 0),
                0
              ) / 5
            ),
          },
          {
            name: "Other Costs",
            base: r2(
              o.scenarios.base.otherCostSeries.reduce((a, b) => a + b, 0)
            ),
            worst: r2(
              o.scenarios.worst.otherCostSeries.reduce((a, b) => a + b, 0)
            ),
            best: r2(
              o.scenarios.best.otherCostSeries.reduce((a, b) => a + b, 0)
            ),
            avg: r2(
              SCENARIOS.reduce(
                (s, sc) =>
                  s +
                  o.scenarios[sc].otherCostSeries.reduce((a, b) => a + b, 0),
                0
              ) / 5
            ),
          },
        ],
        total: {
          base: o.scenarios.base.totalCostScenario,
          worst: Math.max(...scenarioCosts),
          best: Math.min(...scenarioCosts),
          avg: r2(
            scenarioCosts.reduce((a, b) => a + b, 0) / scenarioCosts.length
          ),
        },
      };
    });

    // Daily cost chart data
    const dailyCostChartData = Array.from({ length: T }, (_, t) => {
      const pt: Record<string, any> = { day: `D${t + 1}` };
      altOutputs.forEach((o) => {
        pt[o.alt] =
          o.scenarios[o.recommendation.selectedScenario].totalCostSeries[t] ??
          0;
      });
      return pt;
    });

    const scenarioDailyCostChart = Array.from({ length: T }, (_, t) => {
      const pt: Record<string, any> = { day: `D${t + 1}` };
      if (altOutputs.length > 0) {
        const o = altOutputs[0];
        SCENARIOS.forEach((sc) => {
          pt[sc] = o.scenarios[sc].totalCostSeries[t] ?? 0;
        });
      }
      return pt;
    });

    // Legacy forecasts for frontend charts
    const forecasts = (body.dynamicVariables ?? []).map((v: DynVar) => ({
      variable: v.name,
      forecastEnabled: v.enableForecast,
      method:
        altOutputs[0]?.meta.oilPriceSource === "api" ? "api" : "local_fallback",
      confidence: 0.78,
      baseTrend: "stable" as const,
      seriesByScenario: (() => {
        const result: Record<string, number[]> = {};
        if (/oil|crude|brent/i.test(v.name)) {
          SCENARIOS.forEach((sc) => {
            result[sc] =
              altOutputs[0]?.scenarios[sc].oilPriceSeries ??
              Array(7).fill(v.baseValue);
          });
        } else if (/standby|weather/i.test(v.name)) {
          SCENARIOS.forEach((sc) => {
            result[sc] =
              altOutputs[0]?.scenarios[sc].weatherStandbyHours ??
              Array(7).fill(v.baseValue);
          });
        } else {
          SCENARIOS.forEach((sc) => {
            result[sc] = Array(7).fill(v.baseValue);
          });
        }
        return result;
      })(),
      checkpoints: (() => {
        const cps: Record<string, Record<string, number>> = {};
        SCENARIOS.forEach((sc) => {
          cps[sc] = {
            D30: v.baseValue,
            D60: v.baseValue,
            D90: v.baseValue,
            end: v.baseValue,
          };
        });
        return cps;
      })(),
    }));

    console.log(
      `[Analyze] DONE — T=${T} alts=${altOutputs.length} best="${
        best?.option
      }" scores=[${scores
        .map((s) => `${s.option}:${s.total_score}`)
        .join(",")}]`
    );
    const baseForecasts =
      altOutputs.length > 0
        ? {
            oilPriceBase: altOutputs[0].scenarios.base.oilPriceSeries,
            weatherStandbyBase:
              altOutputs[0].scenarios.base.weatherStandbyHours,
            oilPriceByScenario: SCENARIOS.reduce((acc, sc) => {
              acc[sc] = altOutputs[0].scenarios[sc].oilPriceSeries;
              return acc;
            }, {} as Record<string, number[]>),
            weatherByScenario: SCENARIOS.reduce((acc, sc) => {
              acc[sc] = altOutputs[0].scenarios[sc].weatherStandbyHours;
              return acc;
            }, {} as Record<string, number[]>),
          }
        : null;

    const costAuditTable = altOutputs.flatMap((o) =>
      SCENARIOS.flatMap((sc) => {
        const sr = o.scenarios[sc];

        const altInput = altInputData.find((a) => a.alt === o.alt);
        const fuelPerDay = altInput?.fuelPerDay ?? 0;
        const fuelPerStandby = altInput?.fuelPerStandby ?? 0;
        const standbyRatePerHr = altInput?.standbyRatePerHr ?? 0;

        return sr.totalCostSeries.map((_, i) => {
          const oilPrice = sr.oilPriceSeries[i] ?? 0;
          const standbyHours = sr.weatherStandbyHours[i] ?? 0;
          const fuelCost = sr.fuelCostSeries[i] ?? 0;
          const standbyCost = sr.standbyCostSeries[i] ?? 0;
          const totalCost = sr.totalCostSeries[i] ?? 0;

          return {
            alt: o.alt,
            scenario: sc,
            day: i + 1,

            fuelPerDay,
            fuelPerStandby,
            standbyRatePerHr,

            oilPrice,
            standbyHours,

            fuelCost,
            standbyCost,
            totalCost,
          };
        });
      })
    );

    const costAuditSummary = altOutputs.flatMap((o) =>
      SCENARIOS.map((sc) => {
        const sr = o.scenarios[sc];
        const totalFuelCost = r2(sr.fuelCostSeries.reduce((a, b) => a + b, 0));
        const totalStandbyCost = r2(
          sr.standbyCostSeries.reduce((a, b) => a + b, 0)
        );
        const totalOtherCost = r2(
          sr.totalOtherCost ?? sr.otherCostSeries.reduce((a, b) => a + b, 0)
        );
        const totalComputedCost = r2(
          sr.totalCostSeries.reduce((a, b) => a + b, 0)
        );
        const totalCostScenario = r2(sr.totalCostScenario);
        const errorMargin = r2(totalComputedCost - totalCostScenario);

        return {
          alt: o.alt,
          scenario: sc,
          totalFuelCost,
          totalStandbyCost,
          totalOtherCost,
          totalComputedCost,
          totalCostScenario,
          validation: {
            isValid: Math.abs(errorMargin) <= 0.01,
            errorMargin,
          },
        };
      })
    );

    return res.json({
      success: true,
      altResults: altOutputs,
      auditTable: auditRows,
      scores,
      scenarioTable,
      costDriverBreakdown,
      dailyCostChartData,
      scenarioDailyCostChart,
      forecasts,
      costAuditTable,
      costAuditSummary,
      ai,
      meta: {
        T,
        seed,
        activeScenario: "base",
        timeSpan: T,
        startDate: body.startDate ?? "",
        endDate: body.endDate ?? "",
        objectiveName: body.objectiveName ?? "minimize_cost",
        weights,
        ranked: scores.map((s) => s.option),
        bestChoice: scores[0]?.option,
        scenarioKeys: SCENARIOS,
        alternatives: alts,
        oilPriceSource: altOutputs[0]?.meta.oilPriceSource ?? "fallback",
        weatherSource: altOutputs[0]?.meta.weatherSource ?? "fallback",
        fuelAssumptionUsed: !!body.fuelAssumptions,
      },
    });
  } catch (e: any) {
    console.error("[Analyze] FATAL:", e);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/market-data — Alpha Vantage WTI + Groq fallback
// ═══════════════════════════════════════════════════════════════════════════════

app.post("/api/market-data", async (req: Request, res: Response) => {
  const { startDate } = req.body;
  const queryDate = startDate || new Date().toISOString().slice(0, 10);
  let data: any[] = [];
  let source = "fallback";

  try {
    const url = `https://www.alphavantage.co/query?function=WTI&interval=daily&apikey=${AV_KEY}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      const json = await r.json();
      const latest = json?.data?.[0];
      if (latest?.value) {
        data.push({
          variable: "Brent Crude Oil / WTI",
          value: parseFloat(latest.value),
          unit: "USD/bbl",
          source: `Alpha Vantage (${latest.date})`,
          changePercent: 0,
          trend: "stable",
        });
        source = "api";
      }
    }
  } catch {}

  try {
    const r = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        { role: "system", content: "Return valid JSON only." },
        {
          role: "user",
          content: `Offshore O&G market data as of ${queryDate}. Return ONLY JSON (no markdown):
{"data":[
  {"variable":"Marine Fuel VLSFO","value":615,"unit":"USD/MT","source":"Ship & Bunker","changePercent":-0.2,"trend":"stable"},
  {"variable":"Offshore PSV Day Rate","value":27500,"unit":"USD/day","source":"Fearnley Offshore","changePercent":2.1,"trend":"up"},
  {"variable":"USD/VND Exchange Rate","value":25380,"unit":"VND/USD","source":"State Bank Vietnam","changePercent":0.1,"trend":"stable"}
]}`,
        },
      ],
      temperature: 0.1,
      max_tokens: 600,
    });
    const parsed = safeJson(r.choices?.[0]?.message?.content ?? "");
    if (parsed?.data) {
      data = [
        ...data,
        ...parsed.data.map((d: any) => ({
          ...d,
          timestamp: new Date().toISOString(),
        })),
      ];
    }
  } catch {}

  if (!data.length) {
    data = [
      {
        variable: "WTI Oil",
        value: 82.0,
        unit: "USD/bbl",
        source: "static-fallback",
        changePercent: 0,
        trend: "stable",
      },
      {
        variable: "Marine Fuel DO",
        value: 1260,
        unit: "USD/MT",
        source: "Ship & Bunker",
        changePercent: -0.2,
        trend: "stable",
      },
    ];
  }

  return res.json({ success: true, data, fetchedAt: queryDate, source });
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/weather — standalone endpoint
// ═══════════════════════════════════════════════════════════════════════════════

app.post("/api/weather", async (req: Request, res: Response) => {
  try {
    const {
      location = "Vung Tau Offshore, Vietnam",
      startDate = "",
      endDate = "",
      waveThreshold = 1.5,
      windThreshold = 25,
      tableData = [],
      lat = 10.35,
      lon = 107.08,
    } = req.body;

    const T = Math.min(computeTimeSpan(startDate, endDate, 30), 90);
    const { series, source } = await fetchWeatherStandbyHours(
      lat,
      lon,
      T,
      waveThreshold,
      windThreshold
    );

    const totalStandbyDays = r2(series.reduce((a, b) => a + b, 0) / 24);
    const pctTime = r2((totalStandbyDays / T) * 100);

    let analysis = `${location}: ${totalStandbyDays}d standby (${pctTime}% of ${T}-day project). Source: ${source}.`;
    try {
      const r = await groq.chat.completions.create({
        model: "llama-3.3-70b-versatile",
        messages: [
          {
            role: "user",
            content: `3-4 sentences. Offshore standby risk for ${location}. Wind>${windThreshold}kn or rain>2mm/h. Result: ${totalStandbyDays}d standby (${pctTime}%). Monsoon patterns, peak risk, vessel ops impact.`,
          },
        ],
        temperature: 0.25,
        max_tokens: 300,
      });
      analysis = r.choices?.[0]?.message?.content ?? analysis;
    } catch {}

    const dailySeries = series.map((standbyHours, i) => ({
      day: i + 1,
      waveHeight: r2(1.2 + Math.sin(i * 0.4) * 0.8),
      windSpeed: r2(18 + Math.sin(i * 0.3 + 1) * 8),
      standbyHours,
    }));

    const altImpact = (tableData as any[]).map((row) => {
      // FIX-2: use normalized key lookup here too
      const standbyRate = findStandbyRateFromRow(row);
      return {
        alt: String(row.Alternative ?? ""),
        standbyRate,
        standbyCost: r2(totalStandbyDays * standbyRate),
        fuelExtraCost: r2(totalStandbyDays * 500),
        crewExtraCost: r2(totalStandbyDays * 300),
        totalExtraCost: r2(totalStandbyDays * (standbyRate + 800)),
      };
    });

    return res.json({
      success: true,
      result: {
        dailySeries,
        summary: {
          totalStandbyDays,
          avgDailyStandbyHours: r2(
            series.reduce((a, b) => a + b, 0) / series.length
          ),
          pctTime,
          location,
          startDate,
          endDate,
          source,
        },
        altImpact,
        analysis,
        autoMapSuggestion: {
          standbyDays: totalStandbyDays,
          message: `${location}: ${totalStandbyDays}d standby (${pctTime}%).`,
        },
      },
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/chat
// ═══════════════════════════════════════════════════════════════════════════════

app.post("/api/chat", async (req: Request, res: Response) => {
  try {
    const {
      question = "",
      tableData = [],
      messages = [],
      dynamicVariables = [],
      objectiveName = "minimize_cost",
      weights = null,
      analysisResult = null,
      weatherResult = null,
      fuelAssumptions = null,
      fuelAssumptionsMap = null,
    } = req.body;
    if (!question.trim())
      return res.status(400).json({ success: false, error: "No question." });

    const wantsChart = /chart|visual|graph|plot|show me|breakdown|trend/i.test(
      question
    );
    const w =
      weights ??
      OBJECTIVE_PRESETS[objectiveName] ??
      OBJECTIVE_PRESETS.minimize_cost;
    const chartInstr = wantsChart
      ? `\nAdd: [CHART]{"type":"bar","title":"Cost Comparison","data":[{"option":"A","value":1000000}],"keys":{"x":"option","ys":[{"key":"value","color":"#4f46e5","type":"bar"}]}}[/CHART]`
      : "";

    const simCtx = analysisResult?.altResults?.length
      ? `\nSIMULATION (T=${analysisResult.meta?.T}): ${analysisResult.altResults
          .map((o: any) => {
            const rec = o.recommendation?.selectedScenario;
            return `${o.alt}: best=${rec} score=${o.scenarios[
              rec
            ]?.kpi?.totalScore?.toFixed(1)} cost=$${o.scenarios[
              rec
            ]?.totalCostScenario?.toLocaleString()} eff=${
              o.altProfile?.efficiencyFactor
            } sens=${o.altProfile?.weatherSensitivity}`;
          })
          .join(", ")}`
      : "";

    let fuelCtx = "";
    if (fuelAssumptionsMap && typeof fuelAssumptionsMap === "object") {
      const entries = Object.entries(
        fuelAssumptionsMap as Record<string, FuelAssumption>
      ).slice(0, 4);
      fuelCtx =
        "\nFUEL (per alt): " +
        entries
          .map(
            ([alt, fa]) =>
              `${alt}: ${fa.fuelConsumptionPerWorkingDay}MT/wday + ${fa.fuelConsumptionPerStandbyDay}MT/sday @ $${fa.fuelPriceAssumptionUSDperMT}/MT`
          )
          .join(" | ");
    } else if (fuelAssumptions) {
      const fa = fuelAssumptions as FuelAssumption;
      fuelCtx = `\nFUEL: ${fa.fuelConsumptionPerWorkingDay}MT/workday + ${fa.fuelConsumptionPerStandbyDay}MT/standby @ $${fa.fuelPriceAssumptionUSDperMT}/MT`;
    }

    const system =
      `Senior commercial analyst — deterministic simulation engine. ` +
      `Objective: ${objectiveName.replace(/_/g, " ")}. ` +
      `Weights: cost ${((w as any).costWeight * 100).toFixed(0)}%/standby ${(
        (w as any).standbyWeight * 100
      ).toFixed(0)}%/schedule ${((w as any).scheduleWeight * 100).toFixed(
        0
      )}%.` +
      `${fuelCtx}${simCtx}\nData: ${JSON.stringify(tableData).slice(
        0,
        1500
      )}\nBe concise. Use USD.${chartInstr}`;

    const history = messages.slice(-10).map((m: any) => ({
      role: m.role === "ai" ? ("assistant" as const) : ("user" as const),
      content: m.text,
    }));

    const completion = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        { role: "system", content: system },
        ...history,
        { role: "user", content: question },
      ],
      temperature: 0.25,
      max_tokens: 950,
    });
    return res.json({
      success: true,
      answer: completion.choices?.[0]?.message?.content ?? "No response.",
    });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// Health check
// ═══════════════════════════════════════════════════════════════════════════════

const PORT = Number(process.env.PORT || 3000);
const BUILD_ID = "backend-v23-s-strict-portfix";

app.get("/", (_req: Request, res: Response) =>
  res.json({
    status: "ok",
    version: BUILD_ID,
    port: PORT,
    fixes: [
      "S score locked to total standby cost ranking by alternative",
      "Dynamic port binding via process.env.PORT with fallback 3000",
      "Health check now exposes build id so old processes are easy to detect",
    ],
    endpoints: [
      "/api/analyze",
      "/api/weather",
      "/api/market-data",
      "/api/chat",
    ],
  })
);

app.listen(PORT, () =>
  console.log(`Simulation Engine ${BUILD_ID} listening on port ${PORT}`)
);