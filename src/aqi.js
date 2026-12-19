// US EPA Air Quality Index — full multi-pollutant computation.
// The official AQI is the MAX of per-pollutant sub-indexes, so we compute one each
// for PM2.5, PM10, NO2 and O3 (the four Open-Meteo provides) and take the max.
// Breakpoints: US EPA revised table effective Feb 2025.

const MOLAR_VOLUME = 24.45; // L/mol at 25 °C / 1 atm — EPA's standard conversion basis

// Open-Meteo reports NO2 and O3 in µg/m³, but EPA breakpoints are in ppb:
//   ppb = (µg/m³ × molar volume) ÷ molar mass
const POLLUTANTS = {
  pm2_5: { label: 'PM2.5', molarMass: null, bp: [
    [0, 9, 0, 50], [9.1, 35.4, 51, 100], [35.5, 55.4, 101, 150],
    [55.5, 150.4, 151, 200], [150.5, 250.4, 201, 300], [250.5, 500.4, 301, 500],
  ]},
  pm10: { label: 'PM10', molarMass: null, bp: [
    [0, 54, 0, 50], [55, 154, 51, 100], [155, 254, 101, 150],
    [255, 354, 151, 200], [355, 424, 201, 300], [425, 604, 301, 500],
  ]},
  no2: { label: 'NO₂', molarMass: 46, bp: [
    [0, 53, 0, 50], [54, 100, 51, 100], [101, 360, 101, 150],
    [361, 649, 151, 200], [650, 1249, 201, 300], [1250, 2049, 301, 500],
  ]},
  o3: { label: 'O₃', molarMass: 48, bp: [
    [0, 54, 0, 50], [55, 70, 51, 100], [71, 85, 101, 150],
    [86, 105, 151, 200], [106, 200, 201, 300], [201, 404, 301, 500],
  ]},
};

function subIndex(c, bp) {
  if (c == null || Number.isNaN(c)) return null;
  for (const [cl, ch, il, ih] of bp) {
    if (c <= ch) return Math.round(il + ((ih - il) * (c - cl)) / (ch - cl));
  }
  return 500; // above the top breakpoint
}

// p: concentrations in µg/m³ as returned by Open-Meteo ({pm2_5, pm10, no2, o3}).
// Returns { aqi, dominant, subs } or null when every input is missing.
export function aqiFromPollutants(p) {
  let best = null;
  let dominant = null;
  const subs = {};
  for (const [key, def] of Object.entries(POLLUTANTS)) {
    let c = p[key];
    if (c == null) continue;
    if (def.molarMass) c = (c * MOLAR_VOLUME) / def.molarMass; // µg/m³ -> ppb
    const si = subIndex(c, def.bp);
    subs[def.label] = si;
    if (si > (best ?? -1)) { best = si; dominant = def.label; }
  }
  return best == null ? null : { aqi: best, dominant, subs };
}

export function aqiCategory(a) {
  if (a == null) return 'Unknown';
  if (a <= 50) return 'Good';
  if (a <= 100) return 'Moderate';
  if (a <= 150) return 'Unhealthy for Sensitive Groups';
  if (a <= 200) return 'Unhealthy';
  if (a <= 300) return 'Very Unhealthy';
  return 'Hazardous';
}
