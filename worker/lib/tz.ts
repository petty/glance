// Go time.Time / time.Location semantics on top of Luxon.
//
// A Go time.Time carries a Location; here a Luxon DateTime carries its zone.
// time.Date() in Go normalizes out-of-range fields (day 0, month 13, ...);
// goDate() does the same before handing the wall clock to Luxon.

import { DateTime, IANAZone } from 'luxon';

/** Go's zero time.Time (0001-01-01T00:00:00Z) in Unix ms; used for unparsable dates. */
export const ZERO_TIME_MS = -62135596800000;

const ianaTZPrefixes = ['America/', 'Europe/', 'Asia/', 'Pacific/', 'Australia/', 'Africa/', 'Atlantic/'];

const windowsTimezoneMap: Record<string, string> = {
  'pacific standard time': 'America/Los_Angeles',
  'us/pacific': 'America/Los_Angeles',
  pst8pdt: 'America/Los_Angeles',
  'eastern standard time': 'America/New_York',
  'us/eastern': 'America/New_York',
  est5edt: 'America/New_York',
  'central standard time': 'America/Chicago',
  'us/central': 'America/Chicago',
  'mountain standard time': 'America/Denver',
  'us/mountain': 'America/Denver',
  'china standard time': 'Asia/Shanghai',
  'tokyo standard time': 'Asia/Tokyo',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'UTC',
  'coordinated universal time': 'UTC',
};

const tzCache = new Map<string, string>();

function validZone(name: string): boolean {
  if (name === 'UTC') return true;
  try {
    return IANAZone.isValidZone(name);
  } catch {
    return false;
  }
}

/** loadTimezoneSafe: resolve a TZID (IANA, Windows name, or path-prefixed) to a zone name, else UTC. */
export function loadTimezoneSafe(name: string): string {
  const clean = name.trim().replace(/^"+|"+$/g, '');
  if (clean === '') return 'UTC';
  const cached = tzCache.get(clean);
  if (cached) return cached;
  let lookup = clean;
  const mapped = windowsTimezoneMap[lookup.toLowerCase()];
  if (mapped) lookup = mapped;
  let zone = 'UTC';
  if (validZone(lookup)) {
    zone = lookup;
  } else {
    for (const prefix of ianaTZPrefixes) {
      const idx = lookup.indexOf(prefix);
      if (idx >= 0 && validZone(lookup.slice(idx))) {
        zone = lookup.slice(idx);
        break;
      }
    }
  }
  tzCache.set(clean, zone);
  return zone;
}

/** time.Date(year, month, day, hour, min, sec, 0, loc) with Go-style normalization. */
export function goDate(year: number, month: number, day: number, hour: number, minute: number, second: number, zone: string): DateTime {
  const norm = new Date(Date.UTC(2000, 0, 1, hour, minute, second));
  norm.setUTCFullYear(year, month - 1, day);
  return DateTime.fromObject(
    {
      year: norm.getUTCFullYear(),
      month: norm.getUTCMonth() + 1,
      day: norm.getUTCDate(),
      hour: norm.getUTCHours(),
      minute: norm.getUTCMinutes(),
      second: norm.getUTCSeconds(),
    },
    { zone },
  );
}

/** t.AddDate(years, months, days) */
export function addDate(t: DateTime, years: number, months: number, days: number): DateTime {
  return goDate(t.year + years, t.month + months, t.day + days, t.hour, t.minute, t.second, t.zoneName ?? 'UTC');
}

/** Midnight of t's calendar day in zone. */
export function startOfDay(t: DateTime, zone: string): DateTime {
  const l = t.setZone(zone);
  return goDate(l.year, l.month, l.day, 0, 0, 0, zone);
}

/** Go Weekday: Sunday=0 ... Saturday=6 */
export function goWeekday(t: DateTime): number {
  return t.weekday % 7;
}

export function fmtDate(t: DateTime): string {
  return t.toFormat('yyyy-LL-dd');
}

export function fmtClock(t: DateTime): string {
  return t.toFormat('HH:mm');
}

export function nowIn(zone: string): DateTime {
  return DateTime.now().setZone(zone);
}

export function fromMs(ms: number, zone: string): DateTime {
  return DateTime.fromMillis(ms, { zone });
}

export function unixSec(t: DateTime): number {
  return Math.floor(t.toMillis() / 1000);
}
