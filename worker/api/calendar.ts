// Port of api/calendar.go: GET /api/calendar (iCalendar feeds -> 42-day month grid + upcoming trips).

import { DateTime } from 'luxon';
import { requireAuth } from '../lib/auth';
import { loadNormalizedConfig } from '../lib/config';
import { getEnv } from '../lib/env';
import { errMsg, fetchWithTimeout, fieldsFunc, jsonError, jsonResponse, methodNotAllowed, nowRFC3339, obj, readLimitedText, sha1Hex, str } from '../lib/http';
import { addDate, fmtClock, fmtDate, goDate, goWeekday, loadTimezoneSafe, nowIn, unixSec } from '../lib/tz';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

interface CalendarSource {
  id: string;
  name: string;
  color: string;
  url: string;
  autoName: boolean;
  ics?: string;
}

interface CalendarEvent {
  id: string;
  calendarId: string;
  calendarName: string;
  color: string;
  title: string;
  location?: string;
  date: string;
  allDay: boolean;
  startMs: number;
  endMs: number;
  startTime?: string;
  endTime?: string;
}

interface CalendarTrip {
  id: string;
  calendarId: string;
  calendarName: string;
  color: string;
  title: string;
  displayName: string;
  location?: string;
  startDate: string;
  endDate: string;
  days: number;
}

interface RawEvent {
  uid: string;
  summary: string;
  location: string;
  status: string;
  start: DateTime | null;
  end: DateTime | null;
  hasEnd: boolean;
  durationMs: number;
  allDay: boolean;
  rrule: string;
  exDates: Set<number> | null;
  exDayKeys: Set<string> | null;
  recurrenceId: DateTime | null;
  recurrenceDK: string;
}

/** Parsed events always have start and end set. */
type ICSEvent = RawEvent & { start: DateTime; end: DateTime };

const defaultCalendarPalette = ['#38bdf8', '#a78bfa', '#34d399', '#fb923c', '#f472b6', '#fbbf24'];

const icsCache = new Map<string, { events: ICSEvent[]; calName: string; fetchedAt: number }>();

export async function calendarHandler(req: Request): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
  const denied = await requireAuth(req);
  if (denied) return denied;

  let cfg, version;
  try {
    ({ cfg, version } = await loadNormalizedConfig());
  } catch (e) {
    return jsonError(500, `invalid config: ${errMsg(e)}`);
  }

  let tzName = 'America/Los_Angeles';
  if (cfg.cities.length > 0 && cfg.cities[0].timezone.trim()) tzName = cfg.cities[0].timezone;
  const loc = loadTimezoneSafe(tzName);
  const nowLocal = nowIn(loc);

  const q = new URL(req.url).searchParams;
  let year = nowLocal.year;
  let month = nowLocal.month;
  const yStr = (q.get('year') ?? '').trim();
  if (/^[+-]?\d+$/.test(yStr)) {
    const y = Number(yStr);
    if (y >= 1900 && y <= 2100) year = y;
  }
  const mStr = (q.get('month') ?? '').trim();
  if (/^[+-]?\d+$/.test(mStr)) {
    const m = Number(mStr);
    if (m >= 1 && m <= 12) month = m;
  }
  const force = q.get('refresh') === '1';

  const sources = q.get('demo') === '1' ? demoCalendarSources(nowLocal) : await parseCalendarSourcesFromEnv();
  const calendars = sources.map((s) => ({ id: s.id, name: s.name, color: s.color }));
  const [winStart, winEnd] = monthGridWindowMonday(year, month, loc);

  const allEvents: CalendarEvent[] = [];
  let upcomingTrips: CalendarTrip[] = [];
  const warnings: string[] = [];

  await Promise.all(
    sources.map(async (s, calIdx) => {
      let parsed: ICSEvent[];
      let extractedName = '';
      try {
        if (s.ics) parsed = parseICSEventsFromLines(unfoldICSLines(s.ics), loc);
        else ({ events: parsed, calName: extractedName } = await fetchParsedICSCached(s.url, loc, force));
      } catch (e) {
        console.log(`[calendar] source "${s.name}" (${s.id}) fetch failed: ${errMsg(e)}`);
        warnings.push(`${s.name}: ${errMsg(e)}`);
        return;
      }
      let calName = s.name;
      if ((s.autoName || !calName) && extractedName) calName = extractedName;
      const overrides = buildRecurrenceOverrides(parsed);
      allEvents.push(...expandEventsForWindow(parsed, overrides, s.id, calName, s.color, winStart, winEnd, loc));
      upcomingTrips.push(...extractUpcomingTrips(parsed, overrides, s.id, calName, s.color, nowLocal, loc));
      if (calName !== s.name) calendars[calIdx].name = calName;
    }),
  );

  sortCalendarEvents(allEvents);
  upcomingTrips = normalizeUpcomingTrips(upcomingTrips);

  const body: Record<string, unknown> = {
    version,
    fetchedAt: nowRFC3339(),
    timezone: tzName,
    year,
    month,
    configured: sources.length > 0,
    calendars,
    events: allEvents,
  };
  if (upcomingTrips.length) body.upcomingTrips = upcomingTrips;
  if (warnings.length) body.warnings = warnings;
  return jsonResponse(body, 200, 'private, no-store', req.method === 'HEAD');
}

async function shortHash(s: string): Promise<string> {
  return (await sha1Hex(s)).slice(0, 10);
}

async function parseCalendarSourcesFromEnv(): Promise<CalendarSource[]> {
  let raw = getEnv('CALENDAR_ICS_URLS').trim();
  if (!raw) raw = getEnv('CALENDAR_ICS_URL').trim();
  if (!raw) return [];
  const sources: CalendarSource[] = [];

  if (raw.startsWith('[')) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (Array.isArray(parsed)) {
      for (let i = 0; i < parsed.length; i++) {
        const item = obj(parsed[i]);
        const u = normalizeCalendarURL(str(item.url));
        if (!u) continue;
        let name = str(item.name).trim();
        let autoName = false;
        if (!name) {
          autoName = true;
          name = parsed.length === 1 ? 'Calendar' : `Calendar ${i + 1}`;
        }
        const color = str(item.color).trim() || defaultCalendarPalette[i % defaultCalendarPalette.length];
        sources.push({ id: await shortHash(u), name, color, url: u, autoName });
      }
      return sources;
    }
  }

  let idx = 0;
  for (const p of fieldsFunc(raw, ', \t\n\r')) {
    const u = normalizeCalendarURL(p);
    if (!u) continue;
    sources.push({
      id: await shortHash(u),
      name: idx > 0 ? `Calendar ${idx + 1}` : 'Calendar',
      color: defaultCalendarPalette[idx % defaultCalendarPalette.length],
      url: u,
      autoName: true,
    });
    idx++;
  }
  return sources;
}

function cleanCalendarDisplayName(raw: string): string {
  const name = raw.trim();
  if (!name) return '';
  const at = name.indexOf('@');
  if (at > 0 && !name.includes(' ')) return name.slice(0, at);
  return name;
}

function normalizeCalendarURL(raw: string): string {
  let u = raw.trim();
  if (!u) return '';
  if (u.toLowerCase().startsWith('webcal://')) u = 'https://' + u.slice('webcal://'.length);
  const l = u.toLowerCase();
  if (!l.startsWith('http://') && !l.startsWith('https://')) return '';
  return u;
}

async function fetchParsedICSCached(url: string, loc: string, force: boolean): Promise<{ events: ICSEvent[]; calName: string }> {
  const key = url + '|' + loc;
  if (!force) {
    const e = icsCache.get(key);
    if (e && Date.now() - e.fetchedAt < 5 * 60 * 1000) return e;
  }
  const resp = await fetchWithTimeout(url, { timeoutMs: 10000, headers: { 'User-Agent': 'GlanceCalendar/1.0', Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.8' } });
  if (resp.status !== 200) {
    resp.body?.cancel().catch(() => {});
    throw new Error(`status ${resp.status}`);
  }
  const lines = unfoldICSLines(await readLimitedText(resp, 8 * 1024 * 1024));
  const events = parseICSEventsFromLines(lines, loc);
  const calName = cleanCalendarDisplayName(extractICSCalendarNameFromLines(lines));
  icsCache.set(key, { events, calName, fetchedAt: Date.now() });
  return { events, calName };
}

/** Exact 42-day Monday-start window covering (year, month). */
function monthGridWindowMonday(year: number, month: number, loc: string): [DateTime, DateTime] {
  const first = goDate(year, month, 1, 0, 0, 0, loc);
  const offset = (goWeekday(first) + 6) % 7;
  const start = addDate(first, 0, 0, -offset);
  return [start, addDate(start, 0, 0, 42)];
}

// ============================================================================
// RFC 5545 iCalendar parser & recurrence expander
// ============================================================================

function unfoldICSLines(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let hasCur = false;
  const flush = () => {
    if (hasCur && cur.length > 0) out.push(cur);
    cur = '';
    hasCur = false;
  };
  const n = raw.length;
  let i = 0;
  while (i < n) {
    const start = i;
    while (i < n && raw[i] !== '\n' && raw[i] !== '\r') i++;
    const line = raw.slice(start, i);
    if (i < n) i += raw[i] === '\r' && i + 1 < n && raw[i + 1] === '\n' ? 2 : 1;
    if (line.length > 0 && (line[0] === ' ' || line[0] === '\t')) {
      if (hasCur) cur += line.slice(1);
      continue;
    }
    flush();
    if (line !== '') {
      cur = line;
      hasCur = true;
    }
  }
  flush();
  return out;
}

function extractICSCalendarNameFromLines(lines: string[]): string {
  for (const line of lines) {
    if (line.startsWith('BEGIN:VEVENT')) break;
    const upper = line.toUpperCase();
    if (upper.startsWith('X-WR-CALNAME:') || upper.startsWith('X-WR-CALNAME;')) {
      const colon = line.indexOf(':');
      if (colon >= 0) return unescapeICSText(line.slice(colon + 1).trim());
    }
  }
  return '';
}

function newRaw(): RawEvent {
  return { uid: '', summary: '', location: '', status: '', start: null, end: null, hasEnd: false, durationMs: 0, allDay: false, rrule: '', exDates: null, exDayKeys: null, recurrenceId: null, recurrenceDK: '' };
}

function parseICSEventsFromLines(lines: string[], defaultLoc: string): ICSEvent[] {
  const events: ICSEvent[] = [];
  let cur: RawEvent | null = null;
  let inAlarm = false;
  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper === 'BEGIN:VALARM') {
      inAlarm = true;
      continue;
    }
    if (upper === 'END:VALARM') {
      inAlarm = false;
      continue;
    }
    if (inAlarm) continue;
    if (upper === 'BEGIN:VEVENT') {
      cur = newRaw();
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (cur && cur.start && cur.status.toUpperCase() !== 'CANCELLED') {
        if (!cur.hasEnd) {
          if (cur.durationMs !== 0) cur.end = cur.start.plus({ milliseconds: cur.durationMs });
          else if (cur.allDay) cur.end = addDate(cur.start, 0, 0, 1);
          else cur.end = cur.start.plus({ milliseconds: HOUR });
        }
        if (!cur.summary) cur.summary = '(No title)';
        events.push(cur as ICSEvent);
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const val = line.slice(colon + 1);
    const [propName, params] = parseICSPropAndParams(line.slice(0, colon));
    switch (propName) {
      case 'UID':
        cur.uid = val.trim();
        break;
      case 'SUMMARY':
        cur.summary = unescapeICSText(val.trim());
        break;
      case 'LOCATION':
        cur.location = unescapeICSText(val.trim());
        break;
      case 'STATUS':
        cur.status = val.trim();
        break;
      case 'DTSTART': {
        const r = parseICSDateTime(val, params, defaultLoc);
        if (r) {
          cur.start = r.t;
          cur.allDay = r.allDay;
        }
        break;
      }
      case 'DTEND': {
        const r = parseICSDateTime(val, params, defaultLoc);
        if (r) {
          cur.end = r.t;
          cur.hasEnd = true;
        }
        break;
      }
      case 'DURATION': {
        const d = parseICSDuration(val);
        if (d !== null) cur.durationMs = d;
        break;
      }
      case 'RRULE':
        cur.rrule = val.trim();
        break;
      case 'EXDATE':
        if (!cur.exDates) {
          cur.exDates = new Set();
          cur.exDayKeys = new Set();
        }
        for (const part of val.split(',')) {
          const r = parseICSDateTime(part.trim(), params, defaultLoc);
          if (r) {
            cur.exDates.add(unixSec(r.t));
            cur.exDayKeys!.add(fmtDate(r.t.setZone(defaultLoc)));
            if (r.allDay) cur.exDayKeys!.add(fmtDate(r.t));
          }
        }
        break;
      case 'RECURRENCE-ID': {
        const r = parseICSDateTime(val, params, defaultLoc);
        if (r) {
          cur.recurrenceId = r.t;
          cur.recurrenceDK = fmtDate(r.t.setZone(defaultLoc));
        }
        break;
      }
    }
  }
  return events;
}

function parseICSPropAndParams(propPart: string): [string, Record<string, string>] {
  if (!propPart.includes(';')) return [propPart.trim().toUpperCase(), {}];
  const parts = propPart.split(';');
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq <= 0) continue;
    params[p.slice(0, eq).trim().toUpperCase()] = p
      .slice(eq + 1)
      .trim()
      .replace(/^"+|"+$/g, '');
  }
  return [parts[0].trim().toUpperCase(), params];
}

function unescapeICSText(s: string): string {
  let b = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      if (next === 'n' || next === 'N') {
        b += ' ';
        i++;
        continue;
      }
      if (next === ',' || next === ';' || next === '\\') {
        b += next;
        i++;
        continue;
      }
    }
    b += s[i];
  }
  return b.trim();
}

function parseCompact(v: string, withTime: boolean, zone: string): DateTime | null {
  const m = withTime ? /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(v) : /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const [h, mi, s] = withTime ? [+m[4], +m[5], +m[6]] : [0, 0, 0];
  // Go's time.Parse rejects out-of-range fields rather than normalizing them
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate() || h > 23 || mi > 59 || s > 59) return null;
  return goDate(y, mo, d, h, mi, s, zone);
}

function parseICSDateTime(val: string, params: Record<string, string>, defaultLoc: string): { t: DateTime; allDay: boolean } | null {
  const v = val.trim();
  if (!v) return null;
  if ((params.VALUE ?? '').toUpperCase() === 'DATE' || v.length === 8) {
    const t = parseCompact(v, false, defaultLoc);
    return t ? { t, allDay: true } : null;
  }
  if (v.endsWith('Z') || v.endsWith('z')) {
    const t = parseCompact(v.slice(0, -1).toUpperCase(), true, 'UTC');
    return t ? { t, allDay: false } : null;
  }
  const zone = params.TZID ? loadTimezoneSafe(params.TZID) : defaultLoc;
  const t = parseCompact(v.toUpperCase(), true, zone);
  return t ? { t, allDay: false } : null;
}

function parseICSDuration(s: string): number | null {
  let v = s.trim().toUpperCase();
  if (!v) return null;
  let neg = false;
  if (v[0] === '-') {
    neg = true;
    v = v.slice(1);
  } else if (v[0] === '+') v = v.slice(1);
  if (!v.startsWith('P')) return null;
  v = v.slice(1);
  let total = 0;
  let inTime = false;
  let numStart = -1;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (ch === 'T') {
      inTime = true;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      if (numStart < 0) numStart = i;
      continue;
    }
    if (numStart >= 0) {
      const n = parseInt(v.slice(numStart, i), 10);
      numStart = -1;
      switch (ch) {
        case 'W':
          total += n * 7 * DAY;
          break;
        case 'D':
          total += n * DAY;
          break;
        case 'H':
          total += n * HOUR;
          break;
        case 'M':
          if (inTime) total += n * 60000;
          break;
        case 'S':
          total += n * 1000;
          break;
      }
    }
  }
  if (neg) total = -total;
  return total !== 0 ? total : null;
}

type Overrides = Map<string, Set<string>>;

function buildRecurrenceOverrides(events: ICSEvent[]): Overrides {
  const out: Overrides = new Map();
  for (const ev of events) {
    if (ev.recurrenceId && ev.uid) {
      let s = out.get(ev.uid);
      if (!s) out.set(ev.uid, (s = new Set()));
      s.add(ev.recurrenceDK);
      s.add(String(unixSec(ev.recurrenceId)));
    }
  }
  return out;
}

function eventDuration(ev: ICSEvent): number {
  const d = ev.end.toMillis() - ev.start.toMillis();
  if (d > 0) return d;
  return ev.allDay ? DAY : HOUR;
}

/** Occurrence starts of ev that are not excluded or overridden. */
function occurrenceStarts(ev: ICSEvent, overrides: Overrides, winStart: DateTime, winEnd: DateTime, loc: string): DateTime[] {
  const ov = overrides.get(ev.uid);
  return expandRRuleStarts(ev, winStart, winEnd, loc).filter((st) => {
    if (ev.exDates?.has(unixSec(st))) return false;
    const dayKey = fmtDate(st.setZone(loc));
    if (ev.allDay && ev.exDayKeys?.has(dayKey)) return false;
    if (ov && (ov.has(dayKey) || ov.has(String(unixSec(st))))) return false;
    return true;
  });
}

function expandEventsForWindow(events: ICSEvent[], overrides: Overrides, calID: string, calName: string, color: string, winStart: DateTime, winEnd: DateTime, loc: string): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  for (const ev of events) {
    const dur = eventDuration(ev);
    if (!ev.rrule) {
      emitEventOccurrences(out, ev, ev.start, ev.end, calID, calName, color, winStart, winEnd, loc);
      continue;
    }
    for (const st of occurrenceStarts(ev, overrides, winStart.minus({ milliseconds: dur }), winEnd, loc)) {
      emitEventOccurrences(out, ev, st, st.plus({ milliseconds: dur }), calID, calName, color, winStart, winEnd, loc);
    }
  }
  return out;
}

function emitEventOccurrences(out: CalendarEvent[], ev: ICSEvent, start: DateTime, end: DateTime, calID: string, calName: string, color: string, winStart: DateTime, winEnd: DateTime, loc: string): void {
  if (!(end > winStart) || !(start < winEnd)) return;
  const startLocal = start.setZone(loc);
  const endLocal = end.setZone(loc);
  const base = { calendarId: calID, calendarName: calName, color, title: ev.summary };

  if (ev.allDay) {
    let curDay = goDate(startLocal.year, startLocal.month, startLocal.day, 0, 0, 0, loc);
    let lastDay = goDate(endLocal.year, endLocal.month, endLocal.day, 0, 0, 0, loc);
    if (!(lastDay > curDay)) lastDay = addDate(curDay, 0, 0, 1);
    while (curDay < lastDay) {
      if (!(curDay < winStart) && curDay < winEnd) {
        const date = fmtDate(curDay);
        const e: CalendarEvent = { id: `${calID}-${ev.uid}-${date}`, ...base, date, allDay: true, startMs: curDay.toMillis(), endMs: addDate(curDay, 0, 0, 1).toMillis() };
        out.push(withLocation(e, ev.location, 'title'));
      }
      curDay = addDate(curDay, 0, 0, 1);
    }
    return;
  }
  const e: CalendarEvent = {
    id: `${calID}-${ev.uid}-${unixSec(start)}`,
    ...base,
    date: fmtDate(startLocal),
    allDay: false,
    startMs: start.toMillis(),
    endMs: end.toMillis(),
    startTime: fmtClock(startLocal),
    endTime: fmtClock(endLocal),
  };
  out.push(withLocation(e, ev.location, 'title'));
}

/** Insert location in Go's field order (right after `after`) when non-empty. */
function withLocation<T extends object>(e: T, location: string, after: string): T {
  if (!location) return e;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) {
    out[k] = v;
    if (k === after) out.location = location;
  }
  return out as T;
}

interface RRule {
  freq: string;
  interval: number;
  count: number;
  until: DateTime | null;
  byDay: string[];
  byMonthDay: number[];
  byMonth: number[];
}

function parseRRule(rule: string, defaultLoc: string): RRule {
  const rr: RRule = { freq: '', interval: 1, count: 0, until: null, byDay: [], byMonthDay: [], byMonth: [] };
  const atoi = (s: string) => (/^[+-]?\d+$/.test(s) ? Number(s) : NaN);
  for (const part of rule.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim().toUpperCase();
    const v = part.slice(eq + 1).trim().toUpperCase();
    switch (k) {
      case 'FREQ':
        rr.freq = v;
        break;
      case 'INTERVAL': {
        const n = atoi(v);
        if (n > 0) rr.interval = n;
        break;
      }
      case 'COUNT': {
        const n = atoi(v);
        if (n > 0) rr.count = n;
        break;
      }
      case 'UNTIL': {
        const r = parseICSDateTime(v, {}, defaultLoc);
        if (r) rr.until = r.t;
        break;
      }
      case 'BYDAY':
        for (const d of v.split(',')) if (d.trim()) rr.byDay.push(d.trim());
        break;
      case 'BYMONTHDAY':
        for (const md of v.split(',')) {
          const n = atoi(md.trim());
          if (!isNaN(n) && n !== 0) rr.byMonthDay.push(n);
        }
        break;
      case 'BYMONTH':
        for (const m of v.split(',')) {
          const n = atoi(m.trim());
          if (n >= 1 && n <= 12) rr.byMonth.push(n);
        }
        break;
    }
  }
  return rr;
}

const icsWeekdayMap: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function expandRRuleStarts(ev: ICSEvent, winStart: DateTime, winEnd: DateTime, displayLoc: string): DateTime[] {
  const rr = parseRRule(ev.rrule, displayLoc);
  if (!rr.freq) return [ev.start];
  const srcLoc = ev.start.zoneName ?? displayLoc;
  const orig = ev.start;
  const [hr, mn, sc] = [orig.hour, orig.minute, orig.second];

  let maxEnd = winEnd;
  if (rr.until && rr.until < maxEnd) maxEnd = rr.until.plus({ seconds: 1 });
  if (orig > maxEnd) return [];

  const results: DateTime[] = [];
  let totalEmitted = 0;
  const maxGuard = 20000;
  const accept = (t: DateTime): boolean => {
    if (t < orig) return true;
    if (rr.until && t > rr.until) return false;
    if (rr.count > 0) {
      totalEmitted++;
      if (totalEmitted > rr.count) return false;
    }
    if (!(t < maxEnd)) return false;
    if (!(t < winStart)) results.push(t);
    return true;
  };

  switch (rr.freq) {
    case 'DAILY': {
      let cur = orig;
      if (rr.count === 0 && cur < winStart) {
        const daysDiff = Math.trunc((winStart.toMillis() - cur.toMillis()) / DAY);
        const steps = Math.trunc(daysDiff / rr.interval);
        if (steps > 1) cur = addDate(cur, 0, 0, (steps - 1) * rr.interval);
      }
      for (let i = 0; i < maxGuard && cur < maxEnd; i++) {
        if (!accept(cur)) break;
        cur = addDate(cur, 0, 0, rr.interval);
      }
      break;
    }
    case 'WEEKLY': {
      let weekdays = rr.byDay.map((bd) => icsWeekdayMap[bd.length > 2 ? bd.slice(-2) : bd]).filter((w) => w !== undefined);
      if (weekdays.length === 0) weekdays = [goWeekday(orig)];
      const weekOffset = (goWeekday(orig) + 6) % 7;
      let weekMonday = goDate(orig.year, orig.month, orig.day - weekOffset, hr, mn, sc, srcLoc);
      if (rr.count === 0 && weekMonday < winStart) {
        const weeksDiff = Math.trunc((winStart.toMillis() - weekMonday.toMillis()) / (7 * DAY));
        const steps = Math.trunc(weeksDiff / rr.interval);
        if (steps > 1) weekMonday = addDate(weekMonday, 0, 0, (steps - 1) * 7 * rr.interval);
      }
      for (let i = 0; i < maxGuard && weekMonday < maxEnd; i++) {
        for (let d = 0; d < 7; d++) {
          const cand = addDate(weekMonday, 0, 0, d);
          if (!weekdays.includes(goWeekday(cand))) continue;
          if (!accept(cand)) return results;
        }
        weekMonday = addDate(weekMonday, 0, 0, 7 * rr.interval);
      }
      break;
    }
    case 'MONTHLY': {
      let y = orig.year;
      let m = orig.month;
      if (rr.count === 0 && orig < winStart) {
        const monthsDiff = (winStart.year - y) * 12 + (winStart.month - m);
        const steps = Math.trunc(monthsDiff / rr.interval);
        if (steps > 1) {
          const totalM = y * 12 + (m - 1) + (steps - 1) * rr.interval;
          y = Math.trunc(totalM / 12);
          m = (totalM % 12) + 1;
        }
      }
      for (let i = 0; i < maxGuard; i++) {
        if (!(goDate(y, m, 1, hr, mn, sc, srcLoc) < maxEnd)) break;
        for (const cand of monthlyCandidates(y, m, orig.day, hr, mn, sc, srcLoc, rr.byDay, rr.byMonthDay)) {
          if (!accept(cand)) return results;
        }
        const totalM = y * 12 + (m - 1) + rr.interval;
        y = Math.trunc(totalM / 12);
        m = (totalM % 12) + 1;
      }
      break;
    }
    case 'YEARLY': {
      let y = orig.year;
      if (rr.count === 0 && orig < winStart) {
        const steps = Math.trunc((winStart.year - y) / rr.interval);
        if (steps > 1) y += (steps - 1) * rr.interval;
      }
      const months = rr.byMonth.length ? rr.byMonth : [orig.month];
      for (let i = 0; i < maxGuard; i++) {
        if (goDate(y, 1, 1, 0, 0, 0, srcLoc) > maxEnd) break;
        for (const m of months) {
          for (const cand of monthlyCandidates(y, m, orig.day, hr, mn, sc, srcLoc, rr.byDay, rr.byMonthDay)) {
            if (!accept(cand)) return results;
          }
        }
        y += rr.interval;
      }
      break;
    }
  }
  return results;
}

function monthlyCandidates(year: number, month: number, defaultDay: number, hr: number, mn: number, sc: number, loc: string, byDay: string[], byMonthDay: number[]): DateTime[] {
  const daysInMonth = goDate(year, month + 1, 0, 0, 0, 0, loc).day;
  const out: DateTime[] = [];
  if (byDay.length > 0) {
    const firstWd = goWeekday(goDate(year, month, 1, 0, 0, 0, loc));
    for (const spec of byDay) {
      if (spec.length < 2) continue;
      const wd = icsWeekdayMap[spec.slice(-2)];
      if (wd === undefined) continue;
      const ordStr = spec.slice(0, -2);
      const matching: number[] = [];
      for (let d = 1 + ((wd - firstWd + 7) % 7); d <= daysInMonth; d += 7) matching.push(d);
      if (ordStr === '') {
        for (const d of matching) out.push(goDate(year, month, d, hr, mn, sc, loc));
        continue;
      }
      if (!/^[+-]?\d+$/.test(ordStr)) continue;
      const ord = Number(ordStr);
      if (ord === 0) continue;
      const idx = ord > 0 ? ord - 1 : matching.length + ord;
      if (idx >= 0 && idx < matching.length) out.push(goDate(year, month, matching[idx], hr, mn, sc, loc));
    }
  } else {
    for (const d of byMonthDay.length ? byMonthDay : [defaultDay]) {
      const actual = d < 0 ? daysInMonth + 1 + d : d;
      if (actual >= 1 && actual <= daysInMonth) out.push(goDate(year, month, actual, hr, mn, sc, loc));
    }
  }
  return out.sort((a, b) => a.toMillis() - b.toMillis());
}

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function sortCalendarEvents(events: CalendarEvent[]): void {
  events.sort((a, b) => {
    if (a.date !== b.date) return cmpStr(a.date, b.date);
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    return cmpStr(a.title, b.title);
  });
}

// ---------- trip detection ----------

const strongStayPrefixes = ['stay at ', 'stay in ', 'stay - ', 'hotel stay', 'hotel:'];
const lodgingKeywords = [
  'hotel', 'resort', 'airbnb', 'vrbo', 'ryokan', 'motel', 'hostel', 'bed and breakfast', 'b&b', 'lodge', 'marriott', 'hilton',
  'hyatt', 'westin', 'sheraton', 'intercontinental', 'fairmont', 'ritz-carlton', 'ritz carlton', 'four seasons', 'waldorf',
  'st. regis', 'st regis', 'conrad', 'kimpton', 'andaz', 'alila', 'doubletree', 'embassy suites', 'courtyard', 'hampton inn',
  'residence inn', 'homewood suites', 'holiday inn', 'crowne plaza', 'ac hotel', 'moxy', 'sofitel', 'novotel', 'shangri-la',
  'mandarin oriental', 'peninsula', 'banyan tree', 'hoshinoya', '酒店', '民宿', '入住',
];
const travelKeywords = ['vacation', 'getaway', 'cruise', 'road trip', 'ski trip', '度假', '旅游', '旅行'];

const TRIP_NONE = 0;
const TRIP_LODGING = 1;
const TRIP_TRAVEL = 2;

const isASCIIAlphaNum = (c: string | undefined) => !!c && /^[A-Za-z0-9]$/.test(c);

function containsWholeWord(lower: string, word: string): boolean {
  if (!word || lower.length < word.length) return false;
  let offset = 0;
  for (;;) {
    const start = lower.indexOf(word, offset);
    if (start < 0) return false;
    const end = start + word.length;
    if ((start === 0 || !isASCIIAlphaNum(lower[start - 1])) && (end === lower.length || !isASCIIAlphaNum(lower[end]))) return true;
    offset = start + 1;
  }
}

function classifyTripTitle(title: string): number {
  const lower = title.trim().toLowerCase();
  if (!lower) return TRIP_NONE;
  for (const p of strongStayPrefixes) if (lower.startsWith(p) || lower.includes(' ' + p)) return TRIP_LODGING;
  for (const kw of lodgingKeywords) if (lower.includes(kw)) return TRIP_LODGING;
  if (containsWholeWord(lower, 'inn') || containsWholeWord(lower, 'villa') || containsWholeWord(lower, 'cabin')) return TRIP_LODGING;
  if (containsWholeWord(lower, 'trip')) return TRIP_TRAVEL;
  for (const kw of travelKeywords) if (lower.includes(kw)) return TRIP_TRAVEL;
  return TRIP_NONE;
}

function cleanTripDisplayName(title: string): string {
  const trimmed = title.trim();
  const lower = trimmed.toLowerCase();
  for (const p of ['stay at ', 'stay in ', 'stay - ', 'hotel: ']) {
    if (lower.startsWith(p)) {
      const rest = trimmed.slice(p.length).trim();
      if (rest) return rest;
    }
  }
  return trimmed;
}

function calendarDaysSpan(startDay: DateTime, endExclDay: DateTime): number {
  const s = Date.UTC(startDay.year, startDay.month - 1, startDay.day);
  const e = Date.UTC(endExclDay.year, endExclDay.month - 1, endExclDay.day);
  return Math.max(1, Math.trunc((e - s) / DAY));
}

function extractUpcomingTrips(events: ICSEvent[], overrides: Overrides, calID: string, calName: string, color: string, nowLocal: DateTime, loc: string): CalendarTrip[] {
  const todayStart = goDate(nowLocal.year, nowLocal.month, nowLocal.day, 0, 0, 0, loc);
  const horizonEnd = addDate(todayStart, 1, 0, 0);
  const trips: CalendarTrip[] = [];

  const consider = (ev: ICSEvent, kind: number, start: DateTime, end: DateTime) => {
    if (!(end > todayStart) || !(start < horizonEnd)) return;
    const dur = end.toMillis() - start.toMillis();
    const sL = start.setZone(loc);
    const eL = end.setZone(loc);
    let startDay: DateTime, endInclDay: DateTime, days: number;
    if (ev.allDay) {
      startDay = goDate(sL.year, sL.month, sL.day, 0, 0, 0, loc);
      let endExcl = goDate(eL.year, eL.month, eL.day, 0, 0, 0, loc);
      if (!(endExcl > startDay)) endExcl = addDate(startDay, 0, 0, 1);
      if (!(endExcl > todayStart)) return;
      days = calendarDaysSpan(startDay, endExcl);
      endInclDay = addDate(endExcl, 0, 0, -1);
    } else {
      if (!(end > nowLocal)) return;
      startDay = goDate(sL.year, sL.month, sL.day, 0, 0, 0, loc);
      endInclDay = goDate(eL.year, eL.month, eL.day, 0, 0, 0, loc);
      if (endInclDay < startDay) endInclDay = startDay;
      days = calendarDaysSpan(startDay, addDate(endInclDay, 0, 0, 1));
    }
    const isTrip = (kind === TRIP_LODGING && (ev.allDay || dur >= 18 * HOUR)) || (kind === TRIP_TRAVEL && ((ev.allDay && days >= 2) || (!ev.allDay && dur >= 24 * HOUR)));
    if (!isTrip) return;
    const startDate = fmtDate(startDay);
    const trip: CalendarTrip = {
      id: `${calID}-${ev.uid}-${startDate}`,
      calendarId: calID,
      calendarName: calName,
      color,
      title: ev.summary,
      displayName: cleanTripDisplayName(ev.summary),
      startDate,
      endDate: fmtDate(endInclDay),
      days,
    };
    trips.push(withLocation(trip, ev.location, 'displayName'));
  };

  for (const ev of events) {
    const kind = classifyTripTitle(ev.summary);
    if (kind === TRIP_NONE) continue;
    const dur = eventDuration(ev);
    if (!ev.rrule) {
      consider(ev, kind, ev.start, ev.end);
      continue;
    }
    for (const st of occurrenceStarts(ev, overrides, todayStart.minus({ milliseconds: dur }), horizonEnd, loc)) {
      consider(ev, kind, st, st.plus({ milliseconds: dur }));
    }
  }
  return trips;
}

function normalizeUpcomingTrips(trips: CalendarTrip[]): CalendarTrip[] {
  if (trips.length === 0) return [];
  trips.sort((a, b) => {
    if (a.startDate !== b.startDate) return cmpStr(a.startDate, b.startDate);
    if (a.days !== b.days) return b.days - a.days;
    return cmpStr(a.title, b.title);
  });
  const seen = new Set<string>();
  const out: CalendarTrip[] = [];
  for (const t of trips) {
    const key = t.calendarId + '|' + t.startDate + '|' + t.displayName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= 10) break;
  }
  return out;
}

// ---------- demo calendars (?demo=1) ----------

interface DemoEvent {
  title: string;
  location?: string;
  day: number;
  start?: string;
  end?: string;
  days?: number;
  rrule?: string;
}

const demoCalendars: { id: string; name: string; color: string; events: DemoEvent[] }[] = [
  {
    id: 'demo-work',
    name: 'Work',
    color: '#a78bfa',
    events: [
      { title: 'Team standup', day: -63, start: '09:30', end: '09:45', rrule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR' },
      { title: '1:1 with Priya', day: -60, start: '14:00', end: '14:30', rrule: 'FREQ=WEEKLY;BYDAY=TH' },
      { title: 'Design review', location: 'Room 4B', day: 0, start: '11:00', end: '12:00' },
      { title: 'Customer demo', location: 'Zoom', day: -5, start: '13:00', end: '14:00' },
      { title: 'Quarterly planning', location: 'Atlas conference room', day: 2, start: '15:00', end: '16:30' },
      { title: 'Launch retro', day: 8, start: '10:00', end: '11:00' },
      { title: 'Team offsite', location: 'Half Moon Bay', day: 13, days: 2 },
    ],
  },
  {
    id: 'demo-personal',
    name: 'Personal',
    color: '#38bdf8',
    events: [
      { title: 'Morning run', day: -62, start: '07:00', end: '07:45', rrule: 'FREQ=WEEKLY;BYDAY=TU,TH' },
      { title: 'Lunch with Sam', location: 'Tartine', day: 0, start: '12:30', end: '13:30' },
      { title: 'Book club', location: "Kepler's Books", day: 0, start: '18:30', end: '20:00' },
      { title: 'Dinner with Alex & Jordan', day: -3, start: '19:00', end: '21:00' },
      { title: 'Dentist', day: 3, start: '08:00', end: '08:45' },
      { title: 'Haircut', day: 6, start: '10:00', end: '10:45' },
      { title: 'Ski trip to Tahoe', day: 19, days: 4 },
    ],
  },
  {
    id: 'demo-family',
    name: 'Family',
    color: '#34d399',
    events: [
      { title: 'Soccer practice', location: 'Ortega Park', day: -61, start: '10:00', end: '11:30', rrule: 'FREQ=WEEKLY;BYDAY=SA' },
      { title: "Mom's birthday", day: 4, days: 1 },
      { title: 'Parent-teacher conference', day: -8, start: '16:00', end: '16:30' },
      { title: 'Family movie night', day: 1, start: '19:30', end: '21:30' },
      { title: 'Pick up groceries', day: 0, start: '17:00', end: '17:30' },
      { title: 'Grandparents visit', day: 10, days: 3 },
    ],
  },
];

function demoCalendarSources(now: DateTime): CalendarSource[] {
  const today = goDate(now.year, now.month, now.day, 0, 0, 0, now.zoneName ?? 'UTC');
  return demoCalendars.map((c) => {
    let b = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Glance//Demo//EN\r\n';
    c.events.forEach((ev, i) => {
      const day = addDate(today, 0, 0, ev.day);
      const ymd = (t: DateTime) => t.toFormat('yyyyLLdd');
      b += `BEGIN:VEVENT\r\nUID:${c.id}-${i}@glance.demo\r\nSUMMARY:${ev.title}\r\n`;
      if (ev.location) b += `LOCATION:${ev.location}\r\n`;
      if (!ev.start) {
        const span = Math.max(1, ev.days ?? 1);
        b += `DTSTART;VALUE=DATE:${ymd(day)}\r\nDTEND;VALUE=DATE:${ymd(addDate(day, 0, 0, span))}\r\n`;
      } else {
        b += `DTSTART:${ymd(day)}T${ev.start.replace(':', '')}00\r\nDTEND:${ymd(day)}T${(ev.end ?? '').replace(':', '')}00\r\n`;
      }
      if (ev.rrule) b += `RRULE:${ev.rrule}\r\n`;
      b += 'END:VEVENT\r\n';
    });
    b += 'END:VCALENDAR\r\n';
    return { id: c.id, name: c.name, color: c.color, url: '', autoName: false, ics: b };
  });
}
