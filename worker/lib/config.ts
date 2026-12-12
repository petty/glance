// Port of config/config.go + config/currency.go.
//
// config/dashboard.config.json is bundled into the Worker at build time (the
// Go version embedded it with //go:embed), so editing it and redeploying is how
// the dashboard is reconfigured.

import rawConfigText from '../../config/dashboard.config.json';
import { deploymentId } from './env';
import { arr, int, num, obj, sha256Hex, str } from './http';

export interface CityConfig {
  id: string;
  name: string;
  region: string;
  lat: number;
  lon: number;
  timezone: string;
}

export interface StockSymbolConfig {
  symbol: string;
  label: string;
  name: string;
  format: string;
}

export interface FXPairConfig {
  symbol: string;
  base: string;
  quote: string;
  label: string;
}

interface CarouselStep {
  slide: string;
  seconds: number;
}

interface HolidayTheme {
  enabled: boolean;
  start?: string;
  end?: string;
}

export interface DashboardConfig {
  units: string;
  timeFormat: string;
  idleResetSeconds: number;
  nightMode: { enabled: boolean; startHour: number; endHour: number; dimOpacity: number };
  ambient: { enabled: boolean; resumeAfterSeconds: number };
  refresh: { pollMinutes: number; dailyReloadHour: number };
  slides: { weather: boolean; stocks: boolean; calendar: boolean; world: boolean; news: boolean; photos: boolean };
  carousel: { autoRotate: boolean; intervalSeconds: number; manualPauseSeconds: number; schedule?: CarouselStep[] };
  calendar: { tripCountdownDays: number; holidayCountdownDays: number };
  photos: { slideIntervalSeconds: number; holidayThemes?: Record<string, HolidayTheme> };
  world: { homeCurrency?: string; currencies?: string[]; fxPairs: FXPairConfig[] };
  cities: CityConfig[];
  stocks: { defaultRange: string; symbols: StockSymbolConfig[] | null };
}

let cached: { cfg: DashboardConfig; version: string; deployment: string } | null = null;
let cachedErr: Error | null = null;

/** LoadNormalizedConfig: returns the normalized config and its version hash. */
export async function loadNormalizedConfig(): Promise<{ cfg: DashboardConfig; version: string }> {
  const dep = deploymentId();
  if (cached && cached.deployment === dep) return cached;
  if (cachedErr) throw cachedErr;
  try {
    const cfg = parseAndNormalizeConfig(rawConfigText as unknown as string);
    // Mixing in the deployment id makes every redeploy bump the version, which
    // tells open dashboards to reload (Vercel used VERCEL_GIT_COMMIT_SHA).
    const version = (await sha256Hex((rawConfigText as unknown as string) + (dep ? '|' + dep : ''))).slice(0, 12);
    cached = { cfg, version, deployment: dep };
    return cached;
  } catch (e) {
    cachedErr = e instanceof Error ? e : new Error(String(e));
    throw cachedErr;
  }
}

function optBool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

export function parseAndNormalizeConfig(raw: string): DashboardConfig {
  const root = obj(JSON.parse(raw));

  const cities: CityConfig[] = arr(root.cities).map((c) => {
    const o = obj(c);
    return { id: str(o.id), name: str(o.name), region: str(o.region), lat: num(o.lat), lon: num(o.lon), timezone: str(o.timezone) };
  });
  if (cities.length === 0) throw new Error('config must contain at least one city');

  let units = str(root.units).trim().toUpperCase();
  if (units !== 'C' && units !== 'F') units = 'F';

  const timeFormat = str(root.timeFormat) === '24h' ? '24h' : '12h';

  let idleResetSeconds = int(root.idleResetSeconds);
  if (idleResetSeconds < 5) idleResetSeconds = 60;

  const nm = obj(root.nightMode);
  let dimOpacity = num(nm.dimOpacity);
  if (dimOpacity <= 0 || dimOpacity > 0.9) dimOpacity = 0.55;
  const nightMode = { enabled: nm.enabled === true, startHour: int(nm.startHour), endHour: int(nm.endHour), dimOpacity };

  const am = obj(root.ambient);
  let resumeAfterSeconds = int(am.resumeAfterSeconds);
  if (resumeAfterSeconds < 10) resumeAfterSeconds = 60;
  const ambient = { enabled: optBool(am.enabled) ?? true, resumeAfterSeconds };

  const rf = obj(root.refresh);
  let pollMinutes = int(rf.pollMinutes);
  if (pollMinutes < 1) pollMinutes = 10;
  const refresh = { pollMinutes, dailyReloadHour: int(rf.dailyReloadHour) };

  const sl = obj(root.slides);
  const slides = {
    weather: optBool(sl.weather) ?? true,
    stocks: optBool(sl.stocks) ?? true,
    calendar: optBool(sl.calendar) ?? true,
    world: optBool(sl.world) ?? true,
    news: optBool(sl.news) ?? true,
    photos: optBool(sl.photos) ?? true,
  };
  if (!slides.weather && !slides.stocks && !slides.calendar && !slides.world && !slides.news && !slides.photos) {
    slides.weather = true;
  }

  const cr = obj(root.carousel);
  let intervalSeconds = int(cr.intervalSeconds);
  if (intervalSeconds < 5) intervalSeconds = 15;
  let manualPauseSeconds = int(cr.manualPauseSeconds);
  if (manualPauseSeconds < 0) manualPauseSeconds = 300;
  const carousel = {
    autoRotate: cr.autoRotate === true,
    intervalSeconds,
    manualPauseSeconds,
    schedule: normalizeCarouselSchedule(arr(cr.schedule), intervalSeconds),
  };

  const cal = obj(root.calendar);
  let tripCountdownDays = int(cal.tripCountdownDays);
  if (tripCountdownDays <= 0) tripCountdownDays = 90;
  let holidayCountdownDays = int(cal.holidayCountdownDays);
  if (holidayCountdownDays <= 0) holidayCountdownDays = 28;

  const ph = obj(root.photos);
  let slideIntervalSeconds = int(ph.slideIntervalSeconds);
  if (slideIntervalSeconds < 3) slideIntervalSeconds = 15;
  const photos: DashboardConfig['photos'] = { slideIntervalSeconds };
  const rawThemes = obj(ph.holidayThemes);
  const themeKeys = Object.keys(rawThemes);
  if (themeKeys.length > 0) {
    const themes: Record<string, HolidayTheme> = {};
    for (const rawID of themeKeys) {
      const id = rawID.trim().toLowerCase();
      if (!id) continue;
      const t = obj(rawThemes[rawID]);
      const theme: HolidayTheme = { enabled: optBool(t.enabled) ?? true };
      const start = str(t.start).trim();
      const end = str(t.end).trim();
      if (start) theme.start = start;
      if (end) theme.end = end;
      themes[id] = theme;
    }
    // Go encodes maps with sorted keys
    photos.holidayThemes = Object.fromEntries(Object.keys(themes).sort().map((k) => [k, themes[k]]));
  }

  const wd = obj(root.world);
  const homeCurrency = str(wd.homeCurrency).trim().toUpperCase();
  const currencies = arr(wd.currencies).map(str);
  const world: DashboardConfig['world'] = { fxPairs: [] };
  if (homeCurrency) world.homeCurrency = homeCurrency;
  if (currencies.length) world.currencies = currencies;
  world.fxPairs = normalizeFXPairs(arr(wd.fxPairs), homeCurrency, currencies, cities);
  // keep Go field order: homeCurrency, currencies, fxPairs
  const worldOut: DashboardConfig['world'] = {} as DashboardConfig['world'];
  if (world.homeCurrency) worldOut.homeCurrency = world.homeCurrency;
  if (world.currencies) worldOut.currencies = world.currencies;
  worldOut.fxPairs = world.fxPairs;

  const st = obj(root.stocks);
  let defaultRange = str(st.defaultRange);
  if (defaultRange.trim() === '') defaultRange = '1d';
  const symbols = Array.isArray(st.symbols)
    ? st.symbols.map((s) => {
        const o = obj(s);
        const symbol = str(o.symbol);
        const label = str(o.label).trim() === '' ? symbol : str(o.label);
        const format = str(o.format) === '' ? 'currency' : str(o.format);
        return { symbol, label, name: str(o.name), format };
      })
    : null;

  return {
    units,
    timeFormat,
    idleResetSeconds,
    nightMode,
    ambient,
    refresh,
    slides,
    carousel,
    calendar: { tripCountdownDays, holidayCountdownDays },
    photos,
    world: worldOut,
    cities,
    stocks: { defaultRange, symbols },
  };
}

function normalizeCarouselSlideName(raw: string): string {
  switch (raw.trim().toLowerCase()) {
    case 'weather':
      return 'weather';
    case 'stock':
    case 'stocks':
      return 'stocks';
    case 'calendar':
      return 'calendar';
    case 'photo':
    case 'photos':
      return 'photos';
    case 'world':
    case 'map':
      return 'world';
    case 'news':
    case 'headlines':
      return 'news';
    default:
      return '';
  }
}

function normalizeCarouselSchedule(raw: unknown[], fallbackSeconds: number): CarouselStep[] {
  const out: CarouselStep[] = [];
  for (const s of raw) {
    const o = obj(s);
    const slide = normalizeCarouselSlideName(str(o.slide));
    if (!slide) continue;
    let sec = int(o.seconds);
    if (sec < 5) sec = fallbackSeconds;
    out.push({ slide, seconds: sec });
  }
  if (out.length === 0) {
    return [
      { slide: 'photos', seconds: 60 },
      { slide: 'weather', seconds: 15 },
      { slide: 'photos', seconds: 60 },
      { slide: 'stocks', seconds: 15 },
      { slide: 'photos', seconds: 60 },
      { slide: 'calendar', seconds: 15 },
      { slide: 'photos', seconds: 60 },
      { slide: 'world', seconds: 15 },
      { slide: 'photos', seconds: 60 },
      { slide: 'news', seconds: 30 },
    ];
  }
  return out;
}

function normalizeFXPairs(rawPairs: unknown[], homeCurrency: string, currencies: string[], cities: CityConfig[]): FXPairConfig[] {
  const out: FXPairConfig[] = [];
  for (const p of rawPairs) {
    const o = obj(p);
    const sym = str(o.symbol).trim();
    if (!sym) continue;
    let base = str(o.base).trim().toUpperCase();
    let quote = str(o.quote).trim().toUpperCase();
    let label = str(o.label).trim();
    if (!base) base = 'USD';
    if (!quote) quote = sym.toUpperCase().replace(/=X$/, '');
    if (!label) label = base + ' / ' + quote;
    out.push({ symbol: sym, base, quote, label });
  }
  if (out.length > 0) return out;

  if (currencies.length > 0) {
    let base = homeCurrency.trim().toUpperCase();
    if (!base && cities.length > 0) base = currencyForTimezone(cities[0].timezone);
    if (!base) base = 'USD';
    const seen = new Set([base]);
    const pairs: FXPairConfig[] = [];
    for (const rawCur of currencies) {
      const quote = rawCur.trim().toUpperCase();
      if (!quote || seen.has(quote)) continue;
      seen.add(quote);
      pairs.push({ symbol: base !== 'USD' ? base + quote + '=X' : quote + '=X', base, quote, label: base + ' / ' + quote });
    }
    if (pairs.length > 0) return pairs;
  }
  return deriveFXPairs(cities);
}

const timezoneCurrency: Record<string, string> = {
  'America/New_York': 'USD', 'America/Chicago': 'USD', 'America/Denver': 'USD', 'America/Phoenix': 'USD',
  'America/Los_Angeles': 'USD', 'America/Anchorage': 'USD', 'America/Detroit': 'USD', 'America/Boise': 'USD',
  'Pacific/Honolulu': 'USD', 'America/Puerto_Rico': 'USD',
  'America/Toronto': 'CAD', 'America/Vancouver': 'CAD', 'America/Edmonton': 'CAD', 'America/Winnipeg': 'CAD',
  'America/Halifax': 'CAD', 'America/St_Johns': 'CAD', 'America/Mexico_City': 'MXN', 'America/Cancun': 'MXN',
  'America/Tijuana': 'MXN', 'America/Sao_Paulo': 'BRL', 'America/Argentina/Buenos_Aires': 'ARS',
  'America/Santiago': 'CLP', 'America/Bogota': 'COP', 'America/Lima': 'PEN', 'America/Panama': 'USD',
  'Europe/Paris': 'EUR', 'Europe/Berlin': 'EUR', 'Europe/Madrid': 'EUR', 'Europe/Rome': 'EUR',
  'Europe/Amsterdam': 'EUR', 'Europe/Brussels': 'EUR', 'Europe/Vienna': 'EUR', 'Europe/Dublin': 'EUR',
  'Europe/Lisbon': 'EUR', 'Europe/Helsinki': 'EUR', 'Europe/Athens': 'EUR', 'Europe/Luxembourg': 'EUR',
  'Europe/Monaco': 'EUR', 'Europe/Tallinn': 'EUR', 'Europe/Riga': 'EUR', 'Europe/Vilnius': 'EUR',
  'Europe/Bratislava': 'EUR', 'Europe/Ljubljana': 'EUR', 'Europe/Zagreb': 'EUR', 'Europe/Malta': 'EUR',
  'Asia/Nicosia': 'EUR',
  'Europe/London': 'GBP', 'Europe/Zurich': 'CHF', 'Europe/Stockholm': 'SEK', 'Europe/Oslo': 'NOK',
  'Europe/Copenhagen': 'DKK', 'Europe/Warsaw': 'PLN', 'Europe/Prague': 'CZK', 'Europe/Budapest': 'HUF',
  'Europe/Bucharest': 'RON', 'Europe/Istanbul': 'TRY', 'Atlantic/Reykjavik': 'ISK',
  'Asia/Shanghai': 'CNY', 'Asia/Chongqing': 'CNY', 'Asia/Urumqi': 'CNY', 'Asia/Hong_Kong': 'HKD',
  'Asia/Macau': 'MOP', 'Asia/Taipei': 'TWD', 'Asia/Tokyo': 'JPY', 'Asia/Seoul': 'KRW', 'Asia/Singapore': 'SGD',
  'Asia/Kuala_Lumpur': 'MYR', 'Asia/Bangkok': 'THB', 'Asia/Jakarta': 'IDR', 'Asia/Manila': 'PHP',
  'Asia/Ho_Chi_Minh': 'VND', 'Asia/Saigon': 'VND', 'Asia/Kolkata': 'INR', 'Asia/Calcutta': 'INR',
  'Asia/Dubai': 'AED', 'Asia/Riyadh': 'SAR', 'Asia/Qatar': 'QAR', 'Asia/Jerusalem': 'ILS', 'Asia/Tel_Aviv': 'ILS',
  'Australia/Sydney': 'AUD', 'Australia/Melbourne': 'AUD', 'Australia/Brisbane': 'AUD', 'Australia/Perth': 'AUD',
  'Australia/Adelaide': 'AUD', 'Australia/Hobart': 'AUD', 'Australia/Darwin': 'AUD', 'Pacific/Auckland': 'NZD',
  'Africa/Johannesburg': 'ZAR', 'Africa/Cairo': 'EGP', 'Africa/Lagos': 'NGN', 'Africa/Nairobi': 'KES',
  'Africa/Casablanca': 'MAD',
};

export function currencyForTimezone(tz: string): string {
  return timezoneCurrency[tz.trim()] ?? '';
}

function deriveFXPairs(cities: CityConfig[]): FXPairConfig[] {
  if (cities.length === 0) return [];
  const base = currencyForTimezone(cities[0].timezone);
  if (!base) return [];
  const seen = new Set([base]);
  const pairs: FXPairConfig[] = [];
  for (const c of cities.slice(1)) {
    const quote = currencyForTimezone(c.timezone);
    if (!quote || seen.has(quote)) continue;
    seen.add(quote);
    pairs.push({ symbol: base !== 'USD' ? base + quote + '=X' : quote + '=X', base, quote, label: base + ' / ' + quote });
  }
  return pairs;
}
