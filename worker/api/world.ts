// Port of api/world.go: GET /api/world (FX, ISS orbit, earthquakes, aurora Kp, tropical storms).

import { requireAuth } from '../lib/auth';
import { FXPairConfig, loadNormalizedConfig } from '../lib/config';
import { arr, discardBody, errMsg, fetchWithTimeout, goRound, int, jsonError, jsonResponse, methodNotAllowed, nowRFC3339, obj, readLimitedText, str } from '../lib/http';
import { ZERO_TIME_MS } from '../lib/tz';
import { buildStockQuote, ChartResult, fetchYahooChart, fetchYahooSparkBatched, hasValidPoints, RangeSpec } from './stocks';

interface FXQuote {
  symbol: string;
  base: string;
  quote: string;
  label: string;
  rate: number;
  change: number;
  changePct: number;
  sparkline: number[];
  unavailable?: boolean;
}

interface ISSOrbit {
  name: string;
  epochMs: number;
  inclinationDeg: number;
  raanDeg: number;
  eccentricity: number;
  argPerigeeDeg: number;
  meanAnomalyDeg: number;
  meanMotionRevPerDay: number;
  meanMotionDot: number;
}

interface EarthquakeEvent {
  id: string;
  mag: number;
  place: string;
  timeMs: number;
  lat: number;
  lon: number;
  depthKm: number;
  aftershocks?: number;
}

interface AuroraStatus {
  kp: number;
  maxKp24h: number;
  scale: string;
}

interface TrackPoint {
  lat: number;
  lon: number;
}

interface TropicalStorm {
  id: string;
  name: string;
  category: string;
  windKmh: number;
  lat: number;
  lon: number;
  alertLevel: string;
  track?: TrackPoint[];
  forecast?: TrackPoint[];
}

/** Single cached value with stale-on-error fallback (ttlCache[T] in Go). */
class TTLCache<T> {
  private val: T | null = null;
  private fetchedAt = 0;
  async getOrFetch(label: string, ttlMs: number, force: boolean, fetch: () => Promise<T>): Promise<T | null> {
    if (!force && this.fetchedAt && Date.now() - this.fetchedAt < ttlMs) return this.val;
    try {
      const v = await fetch();
      this.val = v;
      this.fetchedAt = Date.now();
      return v;
    } catch (e) {
      if (this.fetchedAt) {
        console.log(`[world/${label}] fetch failed (serving stale cache): ${errMsg(e)}`);
        return this.val;
      }
      console.log(`[world/${label}] fetch failed (no cache): ${errMsg(e)}`);
      return null;
    }
  }
}

const issCache = new TTLCache<ISSOrbit>();
const quakesCache = new TTLCache<EarthquakeEvent[]>();
const auroraCache = new TTLCache<AuroraStatus>();
const stormsCache = new TTLCache<TropicalStorm[]>();
let fxCache: { key: string; quotes: FXQuote[]; fetchedAt: number } | null = null;

const FX_TTL = 5 * 60 * 1000;
const ISS_TTL = 3 * 60 * 60 * 1000;
const QUAKES_TTL = 10 * 60 * 1000;
const AURORA_TTL = 15 * 60 * 1000;
const STORMS_TTL = 15 * 60 * 1000;

const satnogsISSTLEURL = 'https://db.satnogs.org/api/tle/?norad_cat_id=25544&format=json';
const whereTheISSTLEURL ='https://api.wheretheiss.at/v1/satellites/25544/tles';
const celestrakISSTLEURL = 'https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=TLE';
const usgsQuakesURL = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson';
const noaaSWPCKpURL = 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json';
const eonetStormsURL = 'https://eonet.gsfc.nasa.gov/api/v3/events?category=severeStorms&status=open&limit=20';

export async function worldHandler(req: Request): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
  const denied = await requireAuth(req);
  if (denied) return denied;

  let cfg, version;
  try {
    ({ cfg, version } = await loadNormalizedConfig());
  } catch (e) {
    return jsonError(500, `invalid config: ${errMsg(e)}`);
  }
  const force = new URL(req.url).searchParams.get('refresh') === '1';

  const [fx, iss, quakes, aurora, storms] = await Promise.all([
    fetchFXQuotesCached(cfg.world.fxPairs, force),
    issCache.getOrFetch('iss', ISS_TTL, force, fetchISSOrbit),
    quakesCache.getOrFetch('quakes', QUAKES_TTL, force, fetchUSGSQuakes),
    auroraCache.getOrFetch('aurora', AURORA_TTL, force, fetchNOAASWPCKp),
    stormsCache.getOrFetch('storms', STORMS_TTL, force, fetchEONETStorms),
  ]);

  const body: Record<string, unknown> = { version, fetchedAt: nowRFC3339(), fx };
  if (iss) body.iss = iss;
  if (quakes && quakes.length) body.quakes = quakes;
  if (aurora) body.aurora = aurora;
  if (storms && storms.length) body.storms = storms;
  return jsonResponse(body, 200, 'private, no-store', req.method === 'HEAD');
}

function unavailableFX(p: FXPairConfig): FXQuote {
  return { symbol: p.symbol, base: p.base, quote: p.quote, label: p.label, rate: 0, change: 0, changePct: 0, sparkline: [], unavailable: true };
}

async function fetchFXQuotesCached(pairs: FXPairConfig[], force: boolean): Promise<FXQuote[]> {
  if (pairs.length === 0) return [];
  const syms = pairs.map((p) => p.symbol);
  const key = syms.join(',').toUpperCase();
  if (!force && fxCache && fxCache.key === key && fxCache.quotes.length === pairs.length && Date.now() - fxCache.fetchedAt < FX_TTL) {
    return fxCache.quotes;
  }

  const spec: RangeSpec = { range: '1d', interval: '30m' };
  const sparkMap = await fetchYahooSparkBatched(syms, spec);
  const results: (ChartResult | null)[] = await Promise.all(
    pairs.map(async (p) => {
      const res = sparkMap.get(p.symbol.toUpperCase());
      if (hasValidPoints(res)) return res!;
      try {
        return await fetchYahooChart(p.symbol, spec, false);
      } catch (e) {
        console.log(`[world/fx] chart fallback failed for ${p.symbol}: ${errMsg(e)}`);
        return null;
      }
    }),
  );

  let anyValid = false;
  const out: FXQuote[] = pairs.map((p, i) => {
    const res = results[i];
    if (!res) return unavailableFX(p);
    const sq = buildStockQuote({ symbol: p.symbol, label: p.label, name: p.label, format: 'currency' }, '1d', res);
    if (sq.price <= 0) return unavailableFX(p);
    anyValid = true;
    return { symbol: p.symbol, base: p.base, quote: p.quote, label: p.label, rate: sq.price, change: sq.change, changePct: sq.changePct, sparkline: sq.sparkline };
  });

  if (anyValid) {
    fxCache = { key, quotes: out, fetchedAt: Date.now() };
    return out;
  }
  if (fxCache && fxCache.key === key && fxCache.quotes.length === pairs.length) {
    console.log(`[world/fx] all ${pairs.length} FX pairs unavailable (serving stale cache)`);
    return fxCache.quotes;
  }
  console.log(`[world/fx] all ${pairs.length} FX pairs unavailable (no cache)`);
  return out;
}

async function worldHTTPGet(url: string, maxBytes: number, label: string): Promise<string> {
  const resp = await fetchWithTimeout(url, { timeoutMs: 8000, headers: { 'User-Agent': 'GlanceDashboard/1.0' } });
  if (resp.status !== 200) {
    discardBody(resp);
    throw new Error(`${label} HTTP ${resp.status}`);
  }
  return readLimitedText(resp, maxBytes);
}

// ---------- ISS ----------

// wheretheiss.at and celestrak.org time out from Cloudflare's network, so the
// Worker asks SatNOGS (which mirrors Space-Track TLEs) first.
async function fetchISSOrbit(): Promise<ISSOrbit> {
  try {
    return await fetchISSFromSatNOGS();
  } catch (e) {
    console.log(`[world/iss] satnogs failed, falling back to wheretheiss: ${errMsg(e)}`);
  }
  try {
    return await fetchISSFromWhereTheISS();
  } catch (e) {
    console.log(`[world/iss] wheretheiss failed, falling back to celestrak: ${errMsg(e)}`);
    return fetchISSFromCelesTrak();
  }
}

async function fetchISSFromSatNOGS(): Promise<ISSOrbit> {
  const rows = arr(JSON.parse(await worldHTTPGet(satnogsISSTLEURL, 16 * 1024, 'satnogs')));
  if (rows.length === 0) throw new Error('satnogs: no TLE');
  const r = obj(rows[0]);
  const name = str(r.tle0).replace(/^0\s+/, '').trim() || 'ISS (ZARYA)';
  return parseISSTLE(name, str(r.tle1), str(r.tle2));
}

async function fetchISSFromWhereTheISS(): Promise<ISSOrbit> {
  const raw = obj(JSON.parse(await worldHTTPGet(whereTheISSTLEURL, 16 * 1024, 'wheretheiss')));
  const name = str(raw.header).trim() || 'ISS (ZARYA)';
  return parseISSTLE(name, str(raw.line1), str(raw.line2));
}

async function fetchISSFromCelesTrak(): Promise<ISSOrbit> {
  const body = await worldHTTPGet(celestrakISSTLEURL, 16 * 1024, 'celestrak');
  let name = '',
    line1 = '',
    line2 = '';
  for (const rawLine of body.replace(/\r\n/g, '\n').split('\n')) {
    const t = rawLine.trim();
    if (!t) continue;
    if (t.startsWith('1 ') && t.length >= 68) line1 = t;
    else if (t.startsWith('2 ') && t.length >= 68) line2 = t;
    else if (!name) name = t;
  }
  return parseISSTLE(name || 'ISS (ZARYA)', line1, line2);
}

/** strconv.ParseFloat: whole string must be a number. */
function parseFloatStrict(s: string): number {
  const t = s.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return NaN;
  return Number(t);
}

function parseISSTLE(name: string, line1: string, line2: string): ISSOrbit {
  const l1 = line1.replace(/[\r\n]+$/, '');
  const l2 = line2.replace(/[\r\n]+$/, '');
  if (l1.length < 43 || l2.length < 63 || !l1.startsWith('1 ') || !l2.startsWith('2 ')) throw new Error('invalid TLE format');
  const yearStr = l1.slice(18, 20).trim();
  if (!/^[+-]?\d+$/.test(yearStr)) throw new Error('invalid TLE epoch year');
  const year2 = Number(yearStr);
  const fullYear = year2 >= 57 ? 1900 + year2 : 2000 + year2;
  const dayOfYear = parseFloatStrict(l1.slice(20, 32));
  if (isNaN(dayOfYear) || dayOfYear < 1 || dayOfYear > 367) throw new Error('invalid TLE epoch day');
  const epochMs = Date.UTC(fullYear, 0, 1) + goRound((dayOfYear - 1) * 86400000);
  let ndot = parseFloatStrict(l1.slice(33, 43));
  if (isNaN(ndot)) ndot = 0;
  const inc = parseFloatStrict(l2.slice(8, 16));
  if (isNaN(inc)) throw new Error('invalid inclination');
  const raan = parseFloatStrict(l2.slice(17, 25));
  if (isNaN(raan)) throw new Error('invalid RAAN');
  const ecc = parseFloatStrict('0.' + l2.slice(26, 33).trim());
  if (isNaN(ecc) || ecc < 0 || ecc >= 1) throw new Error('invalid eccentricity');
  const argP = parseFloatStrict(l2.slice(34, 42));
  if (isNaN(argP)) throw new Error('invalid arg of perigee');
  const meanAnom = parseFloatStrict(l2.slice(43, 51));
  if (isNaN(meanAnom)) throw new Error('invalid mean anomaly');
  const meanMot = parseFloatStrict(l2.slice(52, 63));
  if (isNaN(meanMot) || meanMot <= 0) throw new Error('invalid mean motion');
  return {
    name,
    epochMs,
    inclinationDeg: inc,
    raanDeg: raan,
    eccentricity: ecc,
    argPerigeeDeg: argP,
    meanAnomalyDeg: meanAnom,
    meanMotionRevPerDay: meanMot,
    meanMotionDot: ndot,
  };
}

// ---------- earthquakes ----------

async function fetchUSGSQuakes(): Promise<EarthquakeEvent[]> {
  const raw = obj(JSON.parse(await worldHTTPGet(usgsQuakesURL, 512 * 1024, 'usgs')));
  const out: EarthquakeEvent[] = [];
  for (const f of arr(raw.features)) {
    const fo = obj(f);
    const props = obj(fo.properties);
    const coords = arr(obj(fo.geometry).coordinates).map((c) => (typeof c === 'number' ? c : NaN));
    if (typeof props.mag !== 'number' || coords.length < 2) continue;
    const mag = props.mag;
    if (isNaN(mag) || mag < 4.5) continue;
    const [lon, lat] = coords;
    if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    let depthKm = 0;
    if (coords.length >= 3 && !isNaN(coords[2])) depthKm = Math.max(0, coords[2]);
    out.push({
      id: str(fo.id),
      mag: goRound(mag * 10) / 10,
      place: str(props.place).trim(),
      timeMs: int(props.time),
      lat: goRound(lat * 1000) / 1000,
      lon: goRound(lon * 1000) / 1000,
      depthKm: goRound(depthKm * 10) / 10,
    });
  }
  out.sort((a, b) => (a.mag !== b.mag ? b.mag - a.mag : b.timeMs - a.timeMs));

  const clustered: EarthquakeEvent[] = [];
  for (const q of out) {
    const hit = clustered.find((c) => quakeDistanceKm(c.lat, c.lon, q.lat, q.lon) <= 250);
    if (hit) hit.aftershocks = (hit.aftershocks ?? 0) + 1;
    else clustered.push({ ...q });
  }
  return clustered.slice(0, 40);
}

function quakeDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const d2r = Math.PI / 180;
  const dLat = (lat2 - lat1) * d2r;
  const dLon = (lon2 - lon1) * d2r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * d2r) * Math.cos(lat2 * d2r) * Math.sin(dLon / 2) ** 2;
  return 6371.0 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ---------- aurora ----------

function describeKpScale(kp: number): string {
  if (kp >= 9) return 'G5 Extreme';
  if (kp >= 8) return 'G4 Severe';
  if (kp >= 7) return 'G3 Strong';
  if (kp >= 6) return 'G2 Moderate';
  if (kp >= 5) return 'G1 Minor';
  if (kp >= 4) return 'Active';
  if (kp >= 3) return 'Unsettled';
  return 'Quiet';
}

function parseFlexibleFloat(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const n = parseFloatStrict(v);
    return isFinite(n) ? n : null;
  }
  return null;
}

async function fetchNOAASWPCKp(): Promise<AuroraStatus> {
  const parsed = JSON.parse(await worldHTTPGet(noaaSWPCKpURL, 128 * 1024, 'noaa swpc'));
  const rows = arr(parsed);
  const kps: number[] = [];
  const isObjRows = rows.length > 0 && rows.every((r) => r && typeof r === 'object' && !Array.isArray(r));
  if (isObjRows) {
    for (const r of rows) {
      const o = obj(r);
      const raw = 'Kp' in o ? o.Kp : o.kp;
      const kp = parseFlexibleFloat(raw);
      if (kp === null || kp < 0 || kp > 9.5) continue;
      kps.push(goRound(kp * 10) / 10);
    }
  } else {
    if (rows.length < 2) throw new Error('empty kp table');
    for (let i = 1; i < rows.length; i++) {
      const r = arr(rows[i]);
      if (r.length < 2) continue;
      const kp = parseFlexibleFloat(r[1]);
      if (kp === null || kp < 0 || kp > 9.5) continue;
      kps.push(goRound(kp * 10) / 10);
    }
  }
  if (kps.length === 0) throw new Error('no valid kp rows');
  const latest = kps[kps.length - 1];
  let max24 = latest;
  for (let i = Math.max(0, kps.length - 8); i < kps.length; i++) if (kps[i] > max24) max24 = kps[i];
  return { kp: latest, maxKp24h: max24, scale: describeKpScale(latest) };
}

// ---------- tropical storms ----------

const stormTitlePrefixes = ['tropical cyclone ', 'tropical storm ', 'typhoon ', 'hurricane ', 'cyclone '];

function classifyStormWind(w: number): string {
  if (w >= 252) return 'Cat 5';
  if (w >= 209) return 'Cat 4';
  if (w >= 178) return 'Cat 3';
  if (w >= 154) return 'Cat 2';
  if (w >= 119) return 'Cat 1';
  if (w >= 63) return 'Tropical Storm';
  return 'Depression';
}

function stormAlertFromWind(w: number): string {
  if (w >= 178) return 'Red';
  if (w >= 119) return 'Orange';
  return 'Green';
}

function cleanStormTitle(title: string): string {
  let n = title.trim();
  const lower = n.toLowerCase();
  for (const p of stormTitlePrefixes) {
    if (lower.startsWith(p)) {
      n = n.slice(p.length).trim();
      break;
    }
  }
  return n || 'Cyclone';
}

function wrapLon(d: number): number {
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

interface Fix {
  t: number;
  lat: number;
  lon: number;
}

function projectStormForecast(fixes: Fix[]): TrackPoint[] | undefined {
  const n = fixes.length;
  if (n < 2) return undefined;
  const last = fixes[n - 1];
  let ref = fixes[n - 2];
  for (let i = n - 2; i >= 0; i--) {
    const dt = (last.t - fixes[i].t) / 3600000;
    if (dt >= 6) {
      ref = fixes[i];
      if (dt <= 24) break;
    }
  }
  const dtHours = (last.t - ref.t) / 3600000;
  if (dtHours < 1 || dtHours > 72) return undefined;
  let vLat = (last.lat - ref.lat) / dtHours;
  let vLon = wrapLon(last.lon - ref.lon) / dtHours;
  const speed = Math.hypot(vLat, vLon);
  if (speed < 0.03) return undefined;
  if (speed > 0.65) {
    vLat *= 0.65 / speed;
    vLon *= 0.65 / speed;
  }
  const out: TrackPoint[] = [{ lat: goRound(last.lat * 100) / 100, lon: goRound(last.lon * 100) / 100 }];
  for (const hrs of [12, 24, 36]) {
    const fLat = Math.min(75, Math.max(-75, last.lat + vLat * hrs));
    const fLon = wrapLon(last.lon + vLon * hrs);
    out.push({ lat: goRound(fLat * 100) / 100, lon: goRound(fLon * 100) / 100 });
  }
  return out;
}

function parseRFC3339(s: string): number {
  const t = s.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(t)) return ZERO_TIME_MS;
  const ms = Date.parse(t);
  return isNaN(ms) ? ZERO_TIME_MS : ms;
}

async function fetchEONETStorms(): Promise<TropicalStorm[]> {
  const payload = obj(JSON.parse(await worldHTTPGet(eonetStormsURL, 512 * 1024, 'eonet storms')));
  const out: TropicalStorm[] = [];
  for (const evRaw of arr(payload.events)) {
    const ev = obj(evRaw);
    const geoms = arr(ev.geometry);
    if (geoms.length === 0) continue;
    const fixes: (Fix & { windKmh: number })[] = [];
    for (const gRaw of geoms) {
      const g = obj(gRaw);
      if (str(g.type).trim().toLowerCase() !== 'point') continue;
      const coords = arr(g.coordinates);
      if (coords.length < 2 || !coords.every((c) => typeof c === 'number')) continue;
      const [lon, lat] = coords as number[];
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
      const t = parseRFC3339(str(g.date));
      let windKmh = 0;
      const mv = g.magnitudeValue;
      if (typeof mv === 'number' && mv > 0) {
        const unit = str(g.magnitudeUnit).trim().toLowerCase();
        if (unit === 'kt' || unit === 'kts' || unit === 'knots') windKmh = mv * 1.852;
        else if (unit === 'mph') windKmh = mv * 1.60934;
        else windKmh = mv;
      }
      fixes.push({ t, lat, lon, windKmh: goRound(windKmh) });
    }
    if (fixes.length === 0) continue;
    fixes.sort((a, b) => a.t - b.t); // Array.prototype.sort is stable

    let track: TrackPoint[] = [];
    const projFixes: Fix[] = [];
    for (const fx of fixes) {
      const pt = { lat: goRound(fx.lat * 100) / 100, lon: goRound(fx.lon * 100) / 100 };
      const prev = track[track.length - 1];
      if (prev && prev.lat === pt.lat && prev.lon === pt.lon) continue;
      track.push(pt);
      projFixes.push({ t: fx.t, lat: fx.lat, lon: fx.lon });
    }
    if (track.length > 40) track = track.slice(track.length - 40);

    const last = fixes[fixes.length - 1];
    let windKmh = last.windKmh;
    if (windKmh === 0) {
      for (let i = fixes.length - 1; i >= 0; i--) {
        if (fixes[i].windKmh > 0) {
          windKmh = fixes[i].windKmh;
          break;
        }
      }
    }
    const idStr = str(ev.id).trim().toLowerCase() || `${last.lat.toFixed(1)}-${last.lon.toFixed(1)}`;
    const storm: TropicalStorm = {
      id: 'eonet-' + idStr,
      name: cleanStormTitle(str(ev.title)),
      category: classifyStormWind(windKmh),
      windKmh,
      lat: goRound(last.lat * 100) / 100,
      lon: goRound(last.lon * 100) / 100,
      alertLevel: stormAlertFromWind(windKmh),
    };
    if (track.length) storm.track = track;
    const forecast = projectStormForecast(projFixes);
    if (forecast && forecast.length) storm.forecast = forecast;
    out.push(storm);
  }
  out.sort((a, b) => (a.windKmh !== b.windKmh ? b.windKmh - a.windKmh : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out.slice(0, 15);
}
