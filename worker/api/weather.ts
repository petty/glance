// Port of api/weather.go: GET /api/weather (Open-Meteo forecast + air quality for every city).

import { requireAuth } from '../lib/auth';
import { CityConfig, loadNormalizedConfig } from '../lib/config';
import { arr, discardBody, errMsg, fetchWithTimeout, int, jsonError, jsonResponse, methodNotAllowed, nowRFC3339, num, obj, readLimitedText, str } from '../lib/http';

const openMeteoBaseURL = 'https://api.open-meteo.com/v1/forecast';
const openMeteoAirURL = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const WEATHER_CACHE_TTL_MS = 5 * 60 * 1000;

interface HourlyForecast {
  time: string;
  tempC: number;
  weatherCode: number;
  precipProb: number;
  isDay: boolean;
}

interface DailyForecast {
  date: string;
  weatherCode: number;
  highC: number;
  lowC: number;
  precipProbMax: number;
  precipSumMm?: number;
  uvIndexMax: number;
}

export interface CityWeather {
  cityId: string;
  utcOffsetSeconds: number;
  tempC: number;
  feelsLikeC: number;
  dewPointC: number;
  humidity: number;
  windKmh: number;
  visibilityM: number;
  weatherCode: number;
  isDay: boolean;
  cloudCover: number;
  highC: number;
  lowC: number;
  sunrise: string;
  sunset: string;
  precipSumMm: number;
  sunshineSeconds: number;
  tempDeltaYesterdayC: number | null;
  rainNowcast?: string;
  usAqi: number | null;
  pm25: number | null;
  uvIndex: number | null;
  hourly: HourlyForecast[];
  daily: DailyForecast[];
}

let weatherCache: { key: string; weather: CityWeather[]; fetchedAt: number } | null = null;

export async function weatherHandler(req: Request): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
  const denied = await requireAuth(req);
  if (denied) return denied;

  let cfg, version;
  try {
    ({ cfg, version } = await loadNormalizedConfig());
  } catch (e) {
    return jsonError(500, `invalid dashboard config: ${errMsg(e)}`);
  }

  const force = new URL(req.url).searchParams.get('refresh') === '1';
  let weather: CityWeather[];
  try {
    weather = await fetchAllWeatherCached(cfg.cities, force);
  } catch (e) {
    return jsonError(502, `failed to fetch weather: ${errMsg(e)}`);
  }

  return jsonResponse({ version, fetchedAt: nowRFC3339(), config: cfg, weather }, 200, 'private, no-store', req.method === 'HEAD');
}

function weatherCacheKey(cities: CityConfig[]): string {
  return cities.map((c) => `${c.id}:${c.lat.toFixed(4)},${c.lon.toFixed(4)}`).join('|');
}

async function fetchAllWeatherCached(cities: CityConfig[], force: boolean): Promise<CityWeather[]> {
  const key = weatherCacheKey(cities);
  if (!force && weatherCache && weatherCache.key === key && weatherCache.weather.length === cities.length && Date.now() - weatherCache.fetchedAt < WEATHER_CACHE_TTL_MS) {
    return weatherCache.weather;
  }
  try {
    const fresh = await fetchAllWeather(cities);
    weatherCache = { key, weather: fresh, fetchedAt: Date.now() };
    return fresh;
  } catch (e) {
    if (weatherCache && weatherCache.key === key && weatherCache.weather.length === cities.length) {
      console.log(`[weather] serving stale cache after upstream error: ${errMsg(e)}`);
      return weatherCache.weather;
    }
    throw e;
  }
}

async function weatherHTTPGet(url: string): Promise<string> {
  const resp = await fetchWithTimeout(url, { timeoutMs: 12000 });
  if (resp.status !== 200) {
    discardBody(resp);
    throw new Error(`upstream returned status ${resp.status}`);
  }
  return readLimitedText(resp, 4 * 1024 * 1024);
}

/** Open-Meteo returns an object for one location and an array for several. */
function decodeOpenMeteoSlice(body: string): Record<string, unknown>[] {
  const trimmed = body.trim();
  if (!trimmed) throw new Error('empty response body');
  const parsed = JSON.parse(trimmed);
  return (Array.isArray(parsed) ? parsed : [parsed]).map(obj);
}

async function fetchAllWeather(cities: CityConfig[]): Promise<CityWeather[]> {
  const latCSV = cities.map((c) => c.lat.toFixed(4)).join(',');
  const lonCSV = cities.map((c) => c.lon.toFixed(4)).join(',');

  const forecastParams = new URLSearchParams({
    current: 'temperature_2m,apparent_temperature,dew_point_2m,relative_humidity_2m,weather_code,wind_speed_10m,visibility,is_day,cloud_cover',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunshine_duration,uv_index_max,sunrise,sunset',
    forecast_days: '5',
    hourly: 'temperature_2m,weather_code,precipitation_probability,is_day',
    latitude: latCSV,
    longitude: lonCSV,
    minutely_15: 'precipitation',
    past_days: '1',
    temperature_unit: 'celsius',
    timezone: 'auto',
    wind_speed_unit: 'kmh',
  });
  const airParams = new URLSearchParams({ current: 'us_aqi,pm2_5,uv_index', latitude: latCSV, longitude: lonCSV, timezone: 'auto' });

  const [forecast, air] = await Promise.all([
    weatherHTTPGet(openMeteoBaseURL + '?' + forecastParams.toString())
      .then(decodeOpenMeteoSlice)
      .catch((e) => {
        console.log(`[weather/forecast] open-meteo fetch failed: ${errMsg(e)}`);
        throw e;
      }),
    weatherHTTPGet(openMeteoAirURL + '?' + airParams.toString())
      .then(decodeOpenMeteoSlice)
      .catch((e) => {
        console.log(`[weather/air] open-meteo air quality fetch failed: ${errMsg(e)}`);
        return [] as Record<string, unknown>[];
      }),
  ]);

  if (forecast.length !== cities.length) {
    throw new Error(`expected ${cities.length} weather entries, got ${forecast.length}`);
  }
  return forecast.map((loc, i) => mapLocationWeather(cities[i].id, loc, i < air.length ? air[i] : null));
}

const nums = (v: unknown) => arr(v).map(num);
const ints = (v: unknown) => arr(v).map(int);
const strs = (v: unknown) => arr(v).map(str);
const optNum = (v: unknown): number | null => (typeof v === 'number' && isFinite(v) ? v : null);

interface OMHourly {
  time: string[];
  temperature_2m: number[];
  weather_code: number[];
  precipitation_probability: number[];
  is_day: number[];
}
interface OMDaily {
  time: string[];
  weather_code: number[];
  temperature_2m_max: number[];
  temperature_2m_min: number[];
  precipitation_probability_max: number[];
  precipitation_sum: number[];
  sunshine_duration: number[];
  uv_index_max: number[];
  sunrise: string[];
  sunset: string[];
}

function mapLocationWeather(cityId: string, loc: Record<string, unknown>, air: Record<string, unknown> | null): CityWeather {
  const cur = obj(loc.current);
  const h = obj(loc.hourly);
  const d = obj(loc.daily);
  const m = obj(loc.minutely_15);
  const hourly: OMHourly = {
    time: strs(h.time),
    temperature_2m: nums(h.temperature_2m),
    weather_code: ints(h.weather_code),
    precipitation_probability: ints(h.precipitation_probability),
    is_day: ints(h.is_day),
  };
  const daily: OMDaily = {
    time: strs(d.time),
    weather_code: ints(d.weather_code),
    temperature_2m_max: nums(d.temperature_2m_max),
    temperature_2m_min: nums(d.temperature_2m_min),
    precipitation_probability_max: ints(d.precipitation_probability_max),
    precipitation_sum: nums(d.precipitation_sum),
    sunshine_duration: nums(d.sunshine_duration),
    uv_index_max: nums(d.uv_index_max),
    sunrise: strs(d.sunrise),
    sunset: strs(d.sunset),
  };
  const curTime = str(cur.time);
  const curTemp = num(cur.temperature_2m);
  const todayIdx = findTodayDailyIndex(curTime, daily.time);

  const at = <T>(a: T[], i: number, fb: T): T => (i < a.length ? a[i] : fb);
  const airCur = air ? obj(air.current) : {};

  const out: CityWeather = {
    cityId,
    utcOffsetSeconds: int(loc.utc_offset_seconds),
    tempC: curTemp,
    feelsLikeC: num(cur.apparent_temperature),
    dewPointC: num(cur.dew_point_2m),
    humidity: int(cur.relative_humidity_2m),
    windKmh: num(cur.wind_speed_10m),
    visibilityM: num(cur.visibility),
    weatherCode: int(cur.weather_code),
    isDay: int(cur.is_day) === 1,
    cloudCover: int(cur.cloud_cover),
    highC: at(daily.temperature_2m_max, todayIdx, 0),
    lowC: at(daily.temperature_2m_min, todayIdx, 0),
    sunrise: todayIdx < daily.sunrise.length ? extractClockHHMM(daily.sunrise[todayIdx], '06:30') : '06:30',
    sunset: todayIdx < daily.sunset.length ? extractClockHHMM(daily.sunset[todayIdx], '18:30') : '18:30',
    precipSumMm: at(daily.precipitation_sum, todayIdx, 0),
    sunshineSeconds: at(daily.sunshine_duration, todayIdx, 0),
    tempDeltaYesterdayC: computeTempDeltaYesterday(curTime, curTemp, hourly, daily, todayIdx),
    usAqi: air && typeof airCur.us_aqi === 'number' ? Math.trunc(airCur.us_aqi) : null,
    pm25: air ? optNum(airCur.pm2_5) : null,
    uvIndex: air ? optNum(airCur.uv_index) : null,
    hourly: extractNextHours(curTime, hourly, 24),
    daily: extractDailyForecast(daily, todayIdx, 5),
  };
  const nowcast = computeRainNowcast(curTime, strs(m.time), nums(m.precipitation));
  if (nowcast) {
    // keep Go's field order: rainNowcast sits between tempDeltaYesterdayC and usAqi
    const { usAqi, pm25, uvIndex, hourly: hh, daily: dd, ...head } = out;
    return { ...head, rainNowcast: nowcast, usAqi, pm25, uvIndex, hourly: hh, daily: dd };
  }
  return out;
}

function findTodayDailyIndex(currentISO: string, dailyTimes: string[]): number {
  if (dailyTimes.length === 0) return 0;
  if (currentISO.length >= 10) {
    const today = currentISO.slice(0, 10);
    const idx = dailyTimes.indexOf(today);
    if (idx >= 0) return idx;
  }
  return dailyTimes.length > 5 ? 1 : 0;
}

function computeTempDeltaYesterday(currentISO: string, currentTempC: number, hourly: OMHourly, daily: OMDaily, todayIdx: number): number | null {
  if (currentISO.length >= 13 && hourly.time.length >= 25 && hourly.temperature_2m.length === hourly.time.length) {
    const prefix = currentISO.slice(0, 13) + ':00';
    for (let i = 0; i < hourly.time.length; i++) {
      if (hourly.time[i] === prefix && i >= 24) return currentTempC - hourly.temperature_2m[i - 24];
    }
  }
  if (todayIdx >= 1 && todayIdx < daily.temperature_2m_max.length) {
    return daily.temperature_2m_max[todayIdx] - daily.temperature_2m_max[todayIdx - 1];
  }
  return null;
}

function computeRainNowcast(currentISO: string, times: string[], precip: number[]): string {
  const n = times.length;
  if (n === 0 || precip.length < n || currentISO.length < 16) return '';
  const cur = currentISO.slice(0, 16);
  let startIdx = -1;
  for (let i = 0; i < n; i++) {
    if (times[i] >= cur) {
      startIdx = i;
      break;
    }
  }
  if (startIdx < 0) return '';
  const threshold = 0.05;
  let maxSlots = 8;
  if (startIdx + maxSlots > n) maxSlots = n - startIdx;
  if (maxSlots < 2) return '';
  const rainingNow = precip[startIdx] >= threshold;
  for (let off = 1; off < maxSlots; off++) {
    const wet = precip[startIdx + off] >= threshold;
    if (!rainingNow && wet) return `Rain in ~${off * 15} min`;
    if (rainingNow && !wet) return `Rain ending in ~${off * 15} min`;
  }
  return '';
}

function extractClockHHMM(iso: string, fallback: string): string {
  const idx = iso.indexOf('T');
  if (idx === -1 || idx + 6 > iso.length) return fallback;
  return iso.slice(idx + 1, idx + 6);
}

function extractDailyForecast(daily: OMDaily, startIdx: number, limit: number): DailyForecast[] {
  const n = daily.time.length;
  if (n === 0 || limit <= 0 || startIdx >= n) return [];
  const end = Math.min(startIdx + limit, n);
  const out: DailyForecast[] = [];
  const at = (a: number[], i: number) => (i < a.length ? a[i] : 0);
  for (let i = startIdx; i < end; i++) {
    const item: DailyForecast = {
      date: daily.time[i],
      weatherCode: at(daily.weather_code, i),
      highC: at(daily.temperature_2m_max, i),
      lowC: at(daily.temperature_2m_min, i),
      precipProbMax: at(daily.precipitation_probability_max, i),
      uvIndexMax: at(daily.uv_index_max, i),
    };
    const ps = at(daily.precipitation_sum, i);
    out.push(ps !== 0 ? { date: item.date, weatherCode: item.weatherCode, highC: item.highC, lowC: item.lowC, precipProbMax: item.precipProbMax, precipSumMm: ps, uvIndexMax: item.uvIndexMax } : item);
  }
  return out;
}

function extractNextHours(currentISO: string, hourly: OMHourly, limit: number): HourlyForecast[] {
  const n = hourly.time.length;
  if (n === 0 || limit <= 0) return [];
  let startIdx = 0;
  if (currentISO.length >= 13) {
    const prefix = currentISO.slice(0, 13) + ':00';
    for (let i = 0; i < n; i++) {
      if (hourly.time[i] > prefix) {
        startIdx = i;
        break;
      }
    }
  }
  const out: HourlyForecast[] = [];
  for (let i = startIdx; i < n && out.length < limit; i++) {
    out.push({
      time: hourly.time[i],
      tempC: i < hourly.temperature_2m.length ? hourly.temperature_2m[i] : 0,
      weatherCode: i < hourly.weather_code.length ? hourly.weather_code[i] : 0,
      precipProb: i < hourly.precipitation_probability.length ? hourly.precipitation_probability[i] : 0,
      isDay: i < hourly.is_day.length ? hourly.is_day[i] === 1 : true,
    });
  }
  return out;
}
