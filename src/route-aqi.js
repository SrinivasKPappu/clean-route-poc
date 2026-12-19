// Core pipeline: geocode -> routes -> sample -> air-quality score.
// Pure logic, no WhatsApp here — testable standalone via src/test-route.js.
import 'dotenv/config';
import { aqiFromPollutants, aqiCategory } from './aqi.js';

// HeiGis API key (HeiGis is the successor to OpenRouteService; free at heigit.com).
// Env var name kept as ORS_API_KEY so existing .env files work unchanged.
const HEIGIS_KEY = process.env.ORS_API_KEY || null; // optional — OSRM demo works without a key

// ---------- Geocoding (Nominatim / OpenStreetMap — free, no key) ----------
// Nominatim usage policy: <= 1 request/second. Throttle globally so agent-mode
// callers (Claude can call geocode_place repeatedly) stay within the limit too.
let lastGeocodeAt = 0;
const NOMINATIM_MIN_INTERVAL_MS = 1100;
async function nominatimThrottle() {
  const wait = lastGeocodeAt + NOMINATIM_MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeocodeAt = Date.now();
}

export async function geocode(place) {
  await nominatimThrottle();
  const res = await fetch(
    `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(place)}&format=jsonv2&limit=1`,
    // Nominatim's usage policy asks for a User-Agent that identifies the app.
    { headers: { 'User-Agent': 'clean-route-poc/0.1 (personal POC)' } },
  );
  if (!res.ok) throw new Error(`Geocoding failed (${res.status}) for "${place}"`);
  const j = await res.json(); // array of matches, best first
  const f = j[0];
  if (!f) throw new Error(`No location found for "${place}" — try adding the city or state (e.g., "Connaught Place, New Delhi")`);
  // First two display_name parts give name + area/city context ("Ashoka Road, New Delhi"),
  // so replies show what was actually resolved. Parts carry a leading space — trim them.
  const parts = f.display_name.split(',').map((p) => p.trim());
  return { lat: Number(f.lat), lon: Number(f.lon), label: parts.slice(0, 2).join(', ') };
}

// ---------- Routing (HeiGis if you have a key; otherwise OSRM public demo) ----------
// api.openrouteservice.org was shut down 2026-11-24; the ORS API now lives under
// /openrouteservice/v2 on api.heigit.org.
async function heigitRoutes(a, b) {
  const res = await fetch(
    `https://api.heigit.org/openrouteservice/v2/directions/driving-car/geojson` +
      `?start=${a.lon},${a.lat}&end=${b.lon},${b.lat}` +
      `&alternatives=true&instructions=false`,
    { headers: { Authorization: HEIGIS_KEY } },
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`HeiGis ${res.status}: ${err.error || 'unknown error'}`);
  }
  const j = await res.json();
  return (j.features ?? []).map((f) => ({
    coords: f.geometry.coordinates, // [[lon, lat], ...]
    distanceKm: f.properties.distance / 1000,
    durationMin: Math.round(f.properties.duration / 60),
  }));
}

async function osrmRoutes(a, b) {
  const res = await fetch(
    `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}` +
      `?alternatives=true&overview=full&geometries=geojson`,
  );
  if (!res.ok) throw new Error(`OSRM routing failed (${res.status})`);
  const j = await res.json();
  if (j.code !== 'Ok' || !j.routes?.length) return [];
  return j.routes.map((r) => ({
    coords: r.geometry.coordinates, // [[lon, lat], ...]
    distanceKm: r.distance / 1000,
    durationMin: Math.round(r.duration / 60),
  }));
}

async function getRoutes(a, b) {
  if (HEIGIS_KEY) {
    try {
      return await heigitRoutes(a, b);
    } catch (e) {
      console.warn(`⚠️ HeiGis routing failed (${e.message}) — using OSRM demo server instead.`);
    }
  } else {
    console.log('ℹ️ No ORS_API_KEY set — using the free OSRM public demo server for routing.');
  }
  return osrmRoutes(a, b);
}

// ---------- Sampling: N points evenly spaced by arc length ----------
const hav = ([lo1, la1], [lo2, la2]) => {
  const R = 6371e3;
  const r = (d) => (d * Math.PI) / 180;
  return 2 * R * Math.asin(Math.hypot(
    Math.sin(r(la2 - la1) / 2),
    Math.cos(r(la1)) * Math.cos(r(la2)) * Math.sin(r(lo2 - lo1) / 2),
  ));
};

function sampleRoute(coords, n = 15) {
  if (coords.length < 2) return coords.slice();
  const segs = [];
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = hav(coords[i - 1], coords[i]);
    segs.push(d);
    total += d;
  }
  const pts = [coords[0]];
  let acc = 0, si = 0;
  for (let k = 1; k < n - 1; k++) {
    const target = (total * k) / n;
    while (si < segs.length - 1 && acc + segs[si] < target) {
      acc += segs[si];
      si++;
    }
    // Zero-length segment (duplicate consecutive coords): any t lands on the same point.
    const t = segs[si] > 0 ? Math.min(1, (target - acc) / segs[si]) : 0;
    pts.push([
      coords[si][0] + t * (coords[si + 1][0] - coords[si][0]),
      coords[si][1] + t * (coords[si + 1][1] - coords[si][1]),
    ]);
  }
  return [...pts, coords.at(-1)];
}

// ---------- Air quality: ONE batched Open-Meteo call for all points ----------
// Returns one hourly series per input point (same order): { time, pm2_5, pm10, no2, o3 }.
async function airQualitySeries(points) {
  // Dedupe identical points (alternative routes share endpoints), then map back.
  const seen = new Map();
  const unique = [];
  const idxOf = points.map((p) => {
    const key = `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
    if (!seen.has(key)) {
      seen.set(key, unique.length);
      unique.push(p);
    }
    return seen.get(key);
  });

  const res = await fetch(
    `https://air-quality-api.open-meteo.com/v1/air-quality` +
      `?latitude=${unique.map((p) => p[1]).join(',')}` +
      `&longitude=${unique.map((p) => p[0]).join(',')}` +
      `&hourly=pm2_5,pm10,nitrogen_dioxide,ozone&forecast_days=1&timezone=auto`,
  );
  if (!res.ok) {
    // Status only — the raw body can be an HTML error page and bot.js forwards e.message to WhatsApp.
    throw new Error(`Air quality API failed (${res.status})`);
  }
  const j = await res.json(); // multi-location -> array of per-location objects

  const series = (Array.isArray(j) ? j : [j]).map((loc) => ({
    time: loc.hourly.time,
    pm2_5: loc.hourly.pm2_5,
    pm10: loc.hourly.pm10,
    no2: loc.hourly.nitrogen_dioxide, // Open-Meteo field name -> aqi.js key
    o3: loc.hourly.ozone,             // ditto
  }));
  return idxOf.map((i) => series[i]);
}

// ---------- AQI helpers (full US EPA multi-pollutant via aqi.js) ----------
// Latest hour index with at least one pollutant reading (null if none).
function latestHour(s) {
  for (let i = s.time.length - 1; i >= 0; i--) {
    if (s.pm2_5[i] != null || s.pm10[i] != null || s.no2[i] != null || s.o3[i] != null) return i;
  }
  return null;
}

function hourAqi(s, i) {
  const r = aqiFromPollutants({ pm2_5: s.pm2_5[i], pm10: s.pm10[i], no2: s.no2[i], o3: s.o3[i] });
  return r ? r.aqi : null;
}

// Average AQI across a set of point-series at hour i (nulls skipped).
function avgAqiAt(pts, i) {
  const vals = pts.map((s) => hourAqi(s, i)).filter((v) => v != null);
  return vals.length ? Math.round(vals.reduce((x, y) => x + y, 0) / vals.length) : null;
}

// ---------- Single-point AQI (the agent's aqi_now tool) ----------
export async function aqiAt({ lat, lon }) {
  const [s] = await airQualitySeries([[lon, lat]]);
  const i = latestHour(s);
  if (i == null) return { time: null, aqi: null, category: 'Unknown', dominant: null, pollutants: {} };
  const r = aqiFromPollutants({ pm2_5: s.pm2_5[i], pm10: s.pm10[i], no2: s.no2[i], o3: s.o3[i] });
  return {
    time: s.time[i], // local time at the point (timezone=auto)
    aqi: r?.aqi ?? null,
    category: aqiCategory(r?.aqi ?? null),
    dominant: r?.dominant ?? null,
    pollutants: { pm2_5: s.pm2_5[i], pm10: s.pm10[i], no2: s.no2[i], o3: s.o3[i] },
  };
}

// ---------- Route planning with AQI (the agent's plan_routes tool) ----------
export async function planRoutes(a, b, { maxRoutes = 3, samplesPerRoute = 15 } = {}) {
  const routes = (await getRoutes(a, b)).slice(0, maxRoutes);
  if (!routes.length) throw new Error('No drivable route found between those places.');

  const sampled = routes.map((r) => sampleRoute(r.coords, samplesPerRoute));
  const series = await airQualitySeries(sampled.flat()); // single API call for everything

  let off = 0;
  for (const r of routes) {
    const pts = series.slice(off, off + samplesPerRoute);
    off += samplesPerRoute;

    // All points share the same local hourly grid (single-city commute).
    const time = pts[0].time;
    const idxs = pts.map(latestHour).filter((i) => i != null);
    const latest = idxs.length ? Math.max(...idxs) : null;

    // Per-hour route AQI across all sample points (null where no data yet).
    const hourlyAqi = time.map((_, i) => avgAqiAt(pts, i));

    r.currentAqi = latest != null ? hourlyAqi[latest] : null;

    // Projection: the next 3 hours after the latest reading.
    r.projection = [];
    if (latest != null) {
      for (let h = latest + 1; h <= Math.min(latest + 3, time.length - 1); h++) {
        r.projection.push({ time: time[h], aqi: hourlyAqi[h] });
      }
    }

    // Today's peak hour.
    let peak = null;
    for (let i = 0; i < hourlyAqi.length; i++) {
      if (hourlyAqi[i] != null && (peak == null || hourlyAqi[i] > peak.aqi)) {
        peak = { time: time[i], aqi: hourlyAqi[i] };
      }
    }
    r.peakHour = peak;

    // Full-day hourly profile (only hours with data) so the agent can answer
    // time-specific questions ("cleanest at 9am") from real readings.
    r.aqiByHour = time.map((t, i) => ({ hour: fmtHour(t), aqi: hourlyAqi[i] })).filter((x) => x.aqi != null);

    // Ranking score: avg AQI over the projection window, falling back to now.
    const win = r.projection.map((p) => p.aqi).filter((v) => v != null);
    r.windowAqi = win.length ? Math.round(win.reduce((x, y) => x + y, 0) / win.length) : null;
  }

  routes.sort((x, y) => (x.windowAqi ?? x.currentAqi ?? Infinity) - (y.windowAqi ?? y.currentAqi ?? Infinity));

  // Google Maps directions deep link for the O/D pair — no API key needed; tapping it on a
  // phone opens the route in Maps with live traffic. Same URL for every alternative.
  const mapsUrl = `https://www.google.com/maps/dir/?api=1&origin=${a.lat},${a.lon}&destination=${b.lat},${b.lon}&travelmode=driving`;

  // Drop raw geometries — callers only need distance/duration/AQI (keeps agent payloads small).
  for (const r of routes) {
    r.mapsUrl = mapsUrl;
    delete r.coords;
  }
  return routes;
}

// ---------- Orchestration: the deterministic "route A to B" command ----------
const fmtHour = (iso) => (typeof iso === 'string' && iso.length >= 16 ? iso.slice(11, 16) : '?'); // local "HH:MM"

export async function findCleanestRoute(placeA, placeB, { maxRoutes = 3, samplesPerRoute = 15 } = {}) {
  const a = await geocode(placeA); // geocode() self-throttles to Nominatim's <=1 req/s policy
  const b = await geocode(placeB);
  const routes = await planRoutes(a, b, { maxRoutes, samplesPerRoute });

  const text = [
    `🌿 Cleanest route: ${a.label} → ${b.label}`,
    ...routes.map((r, i) => {
      // windowAqi is the next-~3h average; currentAqi is a "now" fallback — label them differently.
      const aqi = r.windowAqi != null ? `AQI ${r.windowAqi} (next ~3h)` : r.currentAqi != null ? `AQI ${r.currentAqi} (now)` : 'AQI ?';
      return `${i + 1}. ${aqi} — ${r.distanceKm.toFixed(1)} km, ~${r.durationMin} min` +
        (r.peakHour ? `, peak today ${fmtHour(r.peakHour.time)} (AQI ${r.peakHour.aqi})` : '');
    }),
    `📍 Open in Google Maps (live traffic): ${routes[0].mapsUrl}`,
  ].join('\n');

  return { text, routes, from: a, to: b };
}
