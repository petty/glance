// Port of api/photos.go: GET /api/photos (Google Photos shared albums) and ?locate=<ids> (EXIF GPS -> place name).

import { requireAuth } from '../lib/auth';
import { getEnv } from '../lib/env';
import { errMsg, fetchWithTimeout, fieldsFunc, goRound, jsonResponse, methodNotAllowed, nowRFC3339, obj, readLimited, readLimitedText, sha1Hex, str } from '../lib/http';

const photosCacheTTL = 15 * 60 * 1000;
const photoLocationCacheTTL = 24 * 60 * 60 * 1000;
const maxPhotosPerRequest = 500;
const maxAlbumHTMLBytes = 12 * 1024 * 1024;
const maxLocateIDsPerReq = 6;
const exifRangeMaxBytes = 262144;
const maxLocationCacheSize = 2000;
const minValidPhotoEpochMs = 315532800000;
const maxValidPhotoEpochMs = 4102444800000;
const maxValidTzOffsetMs = 14 * 3600 * 1000;
const reverseGeocodeBaseURL = 'https://api.bigdatacloud.net/data/reverse-geocode-client';

const reGooglePhotoPW = /"(https:\/\/lh3\.googleusercontent\.com\/pw\/[^"\\=]+)(?:=[^"\\]*)?"\s*,\s*(\d{2,5})\s*,\s*(\d{2,5})/g;
const reGooglePhotoLegacy = /"(https:\/\/lh3\.googleusercontent\.com\/[A-Za-z0-9_-]{32,})(?:=[^"\\]*)?"\s*,\s*(\d{3,5})\s*,\s*(\d{3,5})/g;
const reValidGooglePhotoURL = /^https:\/\/lh3\.googleusercontent\.com\/(?:pw\/[^"\\=]+|[A-Za-z0-9_-]{32,})$/;

interface PhotoItem {
  id: string;
  fullUrl: string;
  tileUrl: string;
  width: number;
  height: number;
  aspect: number;
  takenAt?: number;
  takenDate?: string;
  location?: string;
  baseURL: string; // not serialized
}

const photosCache = new Map<string, { photos: PhotoItem[]; fetchedAt: number }>();
const photoBaseURLByID = new Map<string, string>();
let photoLocationCache = new Map<string, { location: string; fetchedAt: number }>();
let geoLabelCache = new Map<string, string>();

function serialize(p: PhotoItem): Record<string, unknown> {
  const out: Record<string, unknown> = { id: p.id, fullUrl: p.fullUrl, tileUrl: p.tileUrl, width: p.width, height: p.height, aspect: p.aspect };
  if (p.takenAt) out.takenAt = p.takenAt;
  if (p.takenDate) out.takenDate = p.takenDate;
  if (p.location) out.location = p.location;
  return out;
}

export async function photosHandler(req: Request): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
  const denied = await requireAuth(req);
  if (denied) return denied;
  const q = new URL(req.url).searchParams;
  const locateRaw = (q.get('locate') ?? '').trim();
  if (locateRaw) return handleLocatePhotos(req, locateRaw);

  const albumURLs = parsePhotoAlbumURLsFromEnv();
  const force = q.get('refresh') === '1';

  const allPhotos: PhotoItem[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  await Promise.all(
    albumURLs.map(async (u, i) => {
      let items: PhotoItem[];
      try {
        items = await fetchAlbumPhotosCached(u, force);
      } catch (e) {
        console.log(`[photos] album ${i + 1} fetch failed: ${errMsg(e)}`);
        warnings.push(`Album ${i + 1}: ${errMsg(e)}`);
        return;
      }
      for (const item of items) {
        if (allPhotos.length >= maxPhotosPerRequest) break;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        allPhotos.push(item);
      }
    }),
  );

  const now = Date.now();
  const out = allPhotos.map((p) => {
    const entry = photoLocationCache.get(p.baseURL);
    return entry && entry.location && now - entry.fetchedAt < photoLocationCacheTTL ? { ...p, location: entry.location } : p;
  });

  const body: Record<string, unknown> = {
    fetchedAt: nowRFC3339(),
    configured: albumURLs.length > 0,
    albumCount: albumURLs.length,
    photoCount: out.length,
    photos: out.map(serialize),
  };
  if (warnings.length) body.warnings = warnings;
  return jsonResponse(body, 200, 'private, no-store', req.method === 'HEAD');
}

function parsePhotoAlbumURLsFromEnv(): string[] {
  let raw = getEnv('PHOTOS_ALBUM_URLS').trim();
  if (!raw) raw = getEnv('PHOTOS_ALBUM_URL').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
        return parsed.map(normalizeAlbumURL).filter(Boolean);
      }
    } catch {
      /* fall through to separated list */
    }
  }
  return fieldsFunc(raw, ',\n\r').map(normalizeAlbumURL).filter(Boolean);
}

function normalizeAlbumURL(raw: string): string {
  const u = raw.replace(/^["']+|["']+$/g, '').trim();
  if (!u) return '';
  const lower = u.toLowerCase();
  if (!lower.startsWith('https://') && !lower.startsWith('http://')) return '';
  return u;
}

async function fetchAlbumPhotosCached(albumURL: string, force: boolean): Promise<PhotoItem[]> {
  if (!force) {
    const entry = photosCache.get(albumURL);
    if (entry && Date.now() - entry.fetchedAt < photosCacheTTL) return entry.photos;
  }
  let resp: Response;
  try {
    // Non-browser UA so photos.app.goo.gl answers with a plain 302 to photos.google.com/share/...
    resp = await fetchWithTimeout(albumURL, { timeoutMs: 12000, headers: { 'User-Agent': 'Glance/1.0', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
  } catch (e) {
    const entry = photosCache.get(albumURL);
    if (entry && entry.photos.length > 0) return entry.photos;
    throw e;
  }
  if (resp.status < 200 || resp.status >= 300) {
    resp.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${resp.status}`);
  }
  try {
    if (new URL(resp.url).host.toLowerCase().includes('accounts.google.')) {
      resp.body?.cancel().catch(() => {});
      throw new Error('album requires sign-in — enable link sharing');
    }
  } catch (e) {
    if (errMsg(e).startsWith('album requires')) throw e;
  }
  const html = await readLimitedText(resp, maxAlbumHTMLBytes);
  const items = await parseGooglePhotosAlbumHTML(html);
  if (items.length === 0) throw new Error('no photos found in shared album page');
  photosCache.set(albumURL, { photos: items, fetchedAt: Date.now() });
  for (const it of items) if (it.id && it.baseURL) photoBaseURLByID.set(it.id, it.baseURL);
  return items;
}

async function parseGooglePhotosAlbumHTML(html: string): Promise<PhotoItem[]> {
  const fromInit = await parseGooglePhotosFromInitData(html);
  if (fromInit.found) return fromInit.items;
  return parseGooglePhotosFromRegex(html);
}

const isWS = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r';

/** Like json.Decoder.Decode: parse the first JSON value starting at pos, ignoring what follows. */
function decodeFirstJSONArray(s: string, pos: number): unknown {
  let depth = 0;
  let inStr = false;
  for (let i = pos; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) return JSON.parse(s.slice(pos, i + 1));
    }
  }
  throw new Error('unterminated JSON');
}

const isInt = (v: unknown): v is number => typeof v === 'number' && isFinite(v) && Math.trunc(v) === v;

async function parseGooglePhotosFromInitData(html: string): Promise<{ items: PhotoItem[]; found: boolean }> {
  const marker = 'AF_initDataCallback(';
  const seen = new Set<string>();
  const out: PhotoItem[] = [];
  let found = false;
  let searchFrom = 0;
  for (;;) {
    const idx = html.indexOf(marker, searchFrom);
    if (idx < 0) break;
    const blockStart = idx + marker.length;
    const endRel = html.indexOf('</script>', blockStart);
    const blockEnd = endRel >= 0 ? endRel : html.length;
    searchFrom = blockStart;
    const block = html.slice(blockStart, blockEnd);
    const dataIdx = block.indexOf('data:');
    if (dataIdx < 0) continue;
    let pos = dataIdx + 5;
    while (pos < block.length && isWS(block[pos])) pos++;
    if (block.startsWith('function', pos)) {
      const ret = block.indexOf('return', pos);
      if (ret < 0) continue;
      pos = ret + 6;
      while (pos < block.length && isWS(block[pos])) pos++;
    }
    if (pos >= block.length || block[pos] !== '[') continue;
    let root: unknown;
    try {
      root = decodeFirstJSONArray(block, pos);
    } catch {
      continue;
    }
    if (!Array.isArray(root) || root.length < 2 || !Array.isArray(root[1]) || root[1].length === 0) continue;

    let listMatched = false;
    for (const entry of root[1] as unknown[]) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const tuple = entry[1];
      if (!Array.isArray(tuple) || tuple.length < 3) continue;
      const rawURL = tuple[0];
      if (typeof rawURL !== 'string' || !rawURL.startsWith('https://lh3.googleusercontent.com/')) continue;
      if (!isInt(tuple[1]) || !isInt(tuple[2])) continue;
      const w = tuple[1];
      const h = tuple[2];
      listMatched = true;
      if (isGooglePhotosVideoItem(entry)) continue;
      const base = normalizeGooglePhotoBaseURL(rawURL);
      if (!base || seen.has(base)) continue;
      if (w < 200 || h < 200 || w > 30000 || h > 30000) continue;
      seen.add(base);
      const { takenAt, takenDate } = extractGooglePhotosDate(entry);
      out.push(await buildPhotoItem(base, w, h, takenAt, takenDate));
      if (out.length >= maxPhotosPerRequest) break;
    }
    if (listMatched) {
      found = true;
      if (out.length >= maxPhotosPerRequest) break;
    }
  }
  return { items: out, found };
}

async function parseGooglePhotosFromRegex(html: string): Promise<PhotoItem[]> {
  let matches = [...html.matchAll(reGooglePhotoPW)];
  if (matches.length === 0) matches = [...html.matchAll(reGooglePhotoLegacy)];
  const seen = new Set<string>();
  const out: PhotoItem[] = [];
  for (const m of matches) {
    const base = m[1].trim();
    if (!base || seen.has(base)) continue;
    const w = parseInt(m[2], 10);
    const h = parseInt(m[3], 10);
    if (w < 200 || h < 200 || w > 30000 || h > 30000) continue;
    seen.add(base);
    out.push(await buildPhotoItem(base, w, h, 0, ''));
    if (out.length >= maxPhotosPerRequest) break;
  }
  return out;
}

async function buildPhotoItem(baseURL: string, w: number, h: number, takenAt: number, takenDate: string): Promise<PhotoItem> {
  const id = (await sha1Hex(baseURL)).slice(0, 16);
  const item: PhotoItem = { id, fullUrl: baseURL + '=w1600-h1200', tileUrl: baseURL + '=w1000-h1000', width: w, height: h, aspect: goRound((w / h) * 1000) / 1000, baseURL };
  if (takenAt) item.takenAt = takenAt;
  if (takenDate) item.takenDate = takenDate;
  return item;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function extractGooglePhotosDate(entry: unknown[]): { takenAt: number; takenDate: string } {
  if (entry.length < 3 || !isInt(entry[2])) return { takenAt: 0, takenDate: '' };
  const takenAt = entry[2];
  if (takenAt < minValidPhotoEpochMs || takenAt > maxValidPhotoEpochMs) return { takenAt: 0, takenDate: '' };
  let tz = 0;
  if (entry.length >= 5 && isInt(entry[4]) && entry[4] >= -maxValidTzOffsetMs && entry[4] <= maxValidTzOffsetMs) tz = entry[4];
  const d = new Date(takenAt + tz);
  return { takenAt, takenDate: `${MONTH_ABBR[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}` };
}

function isGooglePhotosVideoItem(entry: unknown[]): boolean {
  for (let i = 2; i < entry.length; i++) if (containsVideoMetadata(entry[i], 0)) return true;
  return false;
}

function containsVideoMetadata(node: unknown, depth: number): boolean {
  if (node === null || node === undefined || depth > 6) return false;
  if (Array.isArray(node)) return node.some((e) => containsVideoMetadata(e, depth + 1));
  if (typeof node === 'object') {
    const o = node as Record<string, unknown>;
    if (o['76647426'] !== undefined && o['76647426'] !== null) return true;
    return Object.values(o).some((v) => containsVideoMetadata(v, depth + 1));
  }
  if (typeof node === 'string') return node.includes('video-downloads.googleusercontent.com');
  return false;
}

function normalizeGooglePhotoBaseURL(raw: string): string {
  let u = raw.trim();
  const eq = u.indexOf('=');
  if (eq >= 0) u = u.slice(0, eq);
  return reValidGooglePhotoURL.test(u) ? u : '';
}

// ---------- ?locate= ----------

async function handleLocatePhotos(req: Request, locateRaw: string): Promise<Response> {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const part of locateRaw.split(',')) {
    const id = part.trim();
    if (!id || id.length > 32 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= maxLocateIDsPerReq) break;
  }
  const resolved = await resolvePhotoBaseURLs(ids);
  const locations: Record<string, string> = {};
  await Promise.all(
    [...resolved].map(async ([id, base]) => {
      const loc = await fetchPhotoLocation(base);
      if (loc) locations[id] = loc;
    }),
  );
  const sorted = Object.fromEntries(Object.keys(locations).sort().map((k) => [k, locations[k]]));
  return jsonResponse({ locations: sorted }, 200, 'private, no-store', req.method === 'HEAD');
}

async function resolvePhotoBaseURLs(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let missing = false;
  for (const id of ids) {
    const u = photoBaseURLByID.get(id);
    if (u) out.set(id, u);
    else missing = true;
  }
  if (!missing) return out;
  await Promise.all(parsePhotoAlbumURLsFromEnv().map((u) => fetchAlbumPhotosCached(u, false).catch(() => null)));
  for (const id of ids) {
    if (out.has(id)) continue;
    const u = photoBaseURLByID.get(id);
    if (u) out.set(id, u);
  }
  return out;
}

function setCachedPhotoLocation(base: string, location: string): void {
  if (!base) return;
  if (photoLocationCache.size >= maxLocationCacheSize) photoLocationCache = new Map();
  photoLocationCache.set(base, { location, fetchedAt: Date.now() });
}

async function fetchPhotoLocation(base: string): Promise<string> {
  const cached = photoLocationCache.get(base);
  if (cached && Date.now() - cached.fetchedAt < photoLocationCacheTTL) return cached.location;
  let resp: Response;
  try {
    resp = await fetchWithTimeout(base + '=d', { timeoutMs: 12000, headers: { 'User-Agent': 'Glance/1.0', Range: `bytes=0-${exifRangeMaxBytes - 1}` } });
  } catch {
    return '';
  }
  if (resp.status !== 200 && resp.status !== 206) {
    resp.body?.cancel().catch(() => {});
    return '';
  }
  let head: Uint8Array;
  try {
    head = await readLimited(resp, exifRangeMaxBytes);
  } catch {
    return '';
  }
  if (head.length < 32) return '';
  const gps = extractEXIFGPS(head);
  if (!gps) {
    setCachedPhotoLocation(base, '');
    return '';
  }
  try {
    const loc = await reverseGeocodeLocation(gps.lat, gps.lon);
    setCachedPhotoLocation(base, loc);
    return loc;
  } catch (e) {
    console.log(`[photos/geo] reverse geocode failed (${gps.lat.toFixed(2)}, ${gps.lon.toFixed(2)}): ${errMsg(e)}`);
    return '';
  }
}

const EXIF_SIGS: { magic: number[]; little: boolean }[] = [
  { magic: [0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 0x2a, 0x00], little: true },
  { magic: [0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0x00, 0x2a], little: false },
];

function indexOfBytes(data: Uint8Array, magic: number[], from: number): number {
  outer: for (let i = from; i + magic.length <= data.length; i++) {
    for (let j = 0; j < magic.length; j++) if (data[i + j] !== magic[j]) continue outer;
    return i;
  }
  return -1;
}

function extractEXIFGPS(data: Uint8Array): { lat: number; lon: number } | null {
  for (const sig of EXIF_SIGS) {
    let offset = 0;
    for (;;) {
      const at = indexOfBytes(data, sig.magic, offset);
      if (at < 0) break;
      const tiffStart = at + 6;
      offset = tiffStart + 4;
      const r = parseTIFFGPS(data.subarray(tiffStart), sig.little);
      if (r) return r;
    }
  }
  return null;
}

function parseTIFFGPS(tiff: Uint8Array, little: boolean): { lat: number; lon: number } | null {
  if (tiff.length < 8) return null;
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const u16 = (o: number) => dv.getUint16(o, little);
  const u32 = (o: number) => dv.getUint32(o, little);
  const ifd0 = u32(4);
  if (ifd0 < 8 || ifd0 + 2 > tiff.length) return null;
  const n = u16(ifd0);
  let gpsOffset = -1;
  for (let i = 0; i < n; i++) {
    const e = ifd0 + 2 + i * 12;
    if (e + 12 > tiff.length) break;
    if (u16(e) === 0x8825) {
      gpsOffset = u32(e + 8);
      break;
    }
  }
  if (gpsOffset < 8 || gpsOffset + 2 > tiff.length) return null;
  const gn = u16(gpsOffset);
  let latRef = '',
    lonRef = '',
    lat = 0,
    lon = 0,
    hasLat = false,
    hasLon = false;
  const rational = (o: number): number | null => {
    if (o + 8 > tiff.length) return null;
    const den = u32(o + 4);
    return den === 0 ? null : u32(o) / den;
  };
  for (let i = 0; i < gn; i++) {
    const e = gpsOffset + 2 + i * 12;
    if (e + 12 > tiff.length) break;
    const tag = u16(e);
    const typ = u16(e + 2);
    const cnt = u32(e + 4);
    if (tag === 0x0001 || tag === 0x0003) {
      if (typ !== 2 || cnt <= 0) continue;
      let raw: Uint8Array;
      if (cnt <= 4) raw = tiff.subarray(e + 8, e + 8 + cnt);
      else {
        const off = u32(e + 8);
        if (off + cnt > tiff.length) continue;
        raw = tiff.subarray(off, off + cnt);
      }
      const ref = String.fromCharCode(...raw).replace(/[\x00 ]+$/, '').toUpperCase();
      if (tag === 0x0001) latRef = ref;
      else lonRef = ref;
    } else if (tag === 0x0002 || tag === 0x0004) {
      if (typ !== 5 || cnt < 3) continue;
      const off = u32(e + 8);
      if (off + 24 > tiff.length) continue;
      const d = rational(off),
        m = rational(off + 8),
        s = rational(off + 16);
      if (d === null || m === null || s === null) continue;
      const val = d + m / 60 + s / 3600;
      if (tag === 0x0002) {
        lat = val;
        hasLat = true;
      } else {
        lon = val;
        hasLon = true;
      }
    }
  }
  if (!hasLat || !hasLon) return null;
  if (latRef === 'S') lat = -lat;
  if (lonRef === 'W') lon = -lon;
  if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  if (Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001) return null;
  return { lat, lon };
}

async function reverseGeocodeLocation(lat: number, lon: number): Promise<string> {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = geoLabelCache.get(key);
  if (cached !== undefined) return cached;
  const url = `${reverseGeocodeBaseURL}?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&localityLanguage=en`;
  const resp = await fetchWithTimeout(url, { timeoutMs: 6000, headers: { 'User-Agent': 'Glance/1.0', Accept: 'application/json' } });
  if (resp.status < 200 || resp.status >= 300) {
    resp.body?.cancel().catch(() => {});
    throw new Error(`reverse geocode HTTP ${resp.status}`);
  }
  const p = obj(JSON.parse(new TextDecoder().decode(await readLimited(resp, 64 * 1024))));
  const label = formatReverseGeocodeLabel(p);
  if (geoLabelCache.size >= maxLocationCacheSize) geoLabelCache = new Map();
  geoLabelCache.set(key, label);
  return label;
}

function formatReverseGeocodeLabel(p: Record<string, unknown>): string {
  let place = str(p.city).trim() || str(p.locality).trim() || str(p.principalSubdivision).trim();
  const cc = str(p.countryCode).trim().toUpperCase();
  let region = '';
  if (cc === 'US' || cc === 'CA') {
    const code = str(p.principalSubdivisionCode).trim();
    const dash = code.indexOf('-');
    if (dash >= 0 && dash + 1 < code.length) region = code.slice(dash + 1).toUpperCase();
    if (!region) region = str(p.principalSubdivision).trim();
  } else region = cleanCountryName(cc, str(p.countryName));
  if (!place) return region;
  if (!region || place.toLowerCase() === region.toLowerCase()) return place;
  return place + ', ' + region;
}

function cleanCountryName(cc: string, rawName: string): string {
  const fixed: Record<string, string> = { GB: 'UK', KR: 'South Korea', TW: 'Taiwan', HK: 'Hong Kong', MO: 'Macau', AE: 'UAE' };
  if (fixed[cc]) return fixed[cc];
  let name = rawName.trim();
  const idx = name.indexOf(' (');
  if (idx > 0) name = name.slice(0, idx).trim();
  return name;
}
