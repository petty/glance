// GET /api/photos — photos from Apple iCloud shared albums (photos.icloud.com/shared/album/<token>).
//   ?img=<id>&v=full|tile  streams one image (Apple's download links expire after ~15 minutes, so the
//                          browser only ever sees these stable proxy URLs)
//   ?locate=<ids>          EXIF GPS of the originals -> place names
//
// Apple has no published API for these links. This follows what photos.icloud.com does for a signed-out
// visitor: CloudKit records/resolve on the short GUID returns the album's zone plus an anonymous access
// token, then records/query on the shared database lists CPLAsset/CPLMaster record pairs.

import { requireAuth } from '../lib/auth';
import { getEnv } from '../lib/env';
import { errMsg, fetchWithTimeout, fieldsFunc, goRound, jsonError, jsonResponse, methodNotAllowed, nowRFC3339, num, obj, readLimited, sha1Hex, str } from '../lib/http';

const photosCacheTTL = 10 * 60 * 1000; // under the ~15 min lifetime of Apple's download URLs
const photoLocationCacheTTL = 24 * 60 * 60 * 1000;
const maxPhotosPerRequest = 500;
const maxQueryPages = 10;
const queryPageSize = 200; // records, not photos: each photo is a CPLAsset + CPLMaster pair
const maxLocateIDsPerReq = 6;
const exifRangeMaxBytes = 262144;
const maxLocationCacheSize = 2000;
const minValidPhotoEpochMs = 315532800000;
const maxValidPhotoEpochMs = 4102444800000;
const maxValidTzOffsetSec = 14 * 3600;
const reverseGeocodeBaseURL = 'https://api.bigdatacloud.net/data/reverse-geocode-client';

const ckResolveURL =
  'https://ckdatabasews.icloud.com/database/1/com.apple.photos.cloud/production/public/records/resolve?remapEnums=true&getCurrentSyncToken=true';
const ckHeaders = { 'Content-Type': 'text/plain', Origin: 'https://photos.icloud.com', 'User-Agent': 'Glance/1.0' };
const reICloudAlbumToken = /^https:\/\/(?:www\.)?photos\.icloud\.com\/shared\/album\/([A-Za-z0-9_-]{10,64})\/?(?:[?#].*)?$/i;
const reAppleContentHost = /^https:\/\/[a-z0-9-]+\.icloud-content\.com(?:\.cn)?\//i;
const videoUTIs = ['public.mpeg-4', 'com.apple.quicktime-movie', 'public.movie', 'public.avi', 'public.mpeg'];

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
  // not serialized
  albumURL: string;
  fullSrc: string;
  tileSrc: string;
  originalSrc: string;
}

const photosCache = new Map<string, { photos: PhotoItem[]; fetchedAt: number }>();
const photoByID = new Map<string, PhotoItem>();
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
  const imgID = (q.get('img') ?? '').trim();
  if (imgID) return handlePhotoImage(req, imgID, q.get('v') === 'full' ? 'full' : 'tile');
  const locateRaw = (q.get('locate') ?? '').trim();
  if (locateRaw) return handleLocatePhotos(req, locateRaw);

  const { urls: albumURLs, invalid } = parsePhotoAlbumURLsFromEnv();
  const force = q.get('refresh') === '1';

  const allPhotos: PhotoItem[] = [];
  const warnings: string[] = invalid.map((n) => `Album ${n}: not an iCloud shared album link (https://photos.icloud.com/shared/album/...)`);
  const seen = new Set<string>();
  const results = await Promise.all(
    albumURLs.map((u, i) =>
      fetchAlbumPhotosCached(u, force).catch((e) => {
        console.log(`[photos] album ${i + 1} fetch failed: ${errMsg(e)}`);
        warnings.push(`Album ${i + 1}: ${errMsg(e)}`);
        return [] as PhotoItem[];
      }),
    ),
  );
  for (const items of results) {
    for (const item of items) {
      if (allPhotos.length >= maxPhotosPerRequest) break;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      allPhotos.push(item);
    }
  }

  const now = Date.now();
  const out = allPhotos.map((p) => {
    const entry = photoLocationCache.get(p.id);
    return entry && entry.location && now - entry.fetchedAt < photoLocationCacheTTL ? { ...p, location: entry.location } : p;
  });

  const body: Record<string, unknown> = {
    fetchedAt: nowRFC3339(),
    configured: albumURLs.length + invalid.length > 0,
    albumCount: albumURLs.length,
    photoCount: out.length,
    photos: out.map(serialize),
  };
  if (warnings.length) body.warnings = warnings;
  return jsonResponse(body, 200, 'private, no-store', req.method === 'HEAD');
}

function parsePhotoAlbumURLsFromEnv(): { urls: string[]; invalid: number[] } {
  let raw = getEnv('PHOTOS_ALBUM_URLS').trim();
  if (!raw) raw = getEnv('PHOTOS_ALBUM_URL').trim();
  if (!raw) return { urls: [], invalid: [] };
  let list: string[] | null = null;
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) list = parsed;
    } catch {
      /* fall through to separated list */
    }
  }
  if (!list) list = fieldsFunc(raw, ',\n\r');
  const urls: string[] = [];
  const invalid: number[] = [];
  list
    .map((s) => s.replace(/^["']+|["']+$/g, '').trim())
    .filter(Boolean)
    .forEach((u, i) => {
      if (reICloudAlbumToken.test(u)) urls.push(u);
      else invalid.push(i + 1);
    });
  return { urls, invalid };
}

async function fetchAlbumPhotosCached(albumURL: string, force: boolean): Promise<PhotoItem[]> {
  const entry = photosCache.get(albumURL);
  if (!force && entry && Date.now() - entry.fetchedAt < photosCacheTTL) return entry.photos;
  let items: PhotoItem[];
  try {
    items = await fetchICloudAlbum(albumURL);
  } catch (e) {
    // Stale photo metadata is still useful; its image URLs are refreshed on the next successful fetch.
    if (entry && entry.photos.length > 0) return entry.photos;
    throw e;
  }
  photosCache.set(albumURL, { photos: items, fetchedAt: Date.now() });
  for (const it of items) photoByID.set(it.id, it);
  return items;
}

async function ckPost(url: string, body: unknown): Promise<Record<string, unknown>> {
  const resp = await fetchWithTimeout(url, { method: 'POST', timeoutMs: 12000, headers: ckHeaders, body: JSON.stringify(body) });
  const text = new TextDecoder().decode(await readLimited(resp, 8 * 1024 * 1024));
  if (resp.status < 200 || resp.status >= 300) {
    let reason = '';
    try {
      reason = str(obj(JSON.parse(text)).reason);
    } catch {
      /* not JSON */
    }
    throw new Error(`iCloud HTTP ${resp.status}${reason ? ': ' + reason : ''}`);
  }
  return obj(JSON.parse(text));
}

async function fetchICloudAlbum(albumURL: string): Promise<PhotoItem[]> {
  const token = reICloudAlbumToken.exec(albumURL)![1];
  const resolved = await ckPost(ckResolveURL, { shortGUIDs: [{ value: token }] });
  const result = obj(Array.isArray(resolved.results) ? resolved.results[0] : null);
  const serverErr = obj(result.serverErrorCode !== undefined ? result : null);
  if (serverErr.serverErrorCode) throw new Error(`iCloud: ${str(serverErr.reason) || str(serverErr.serverErrorCode)}`);
  const zoneID = result.zoneID;
  const access = obj(result.anonymousPublicAccess);
  const accessToken = str(access.token);
  let partition = str(access.databasePartition).replace(/:443$/, '');
  if (!zoneID || !accessToken) throw new Error('album is not public — turn on Public Website in the album’s sharing options');
  if (!/^https:\/\/[a-z0-9-]+\.icloud\.com(?:\.cn)?$/i.test(partition)) partition = 'https://ckdatabasews.icloud.com';

  const qs = new URLSearchParams({ remapEnums: 'true', getCurrentSyncToken: 'true', sharing_url_key: token, publicAccessAuthToken: accessToken });
  const queryURL = `${partition}/database/1/com.apple.photos.cloud/production/shared/records/query?${qs}`;

  const masters = new Map<string, Record<string, unknown>>();
  const assets: Record<string, unknown>[] = [];
  let marker = '';
  for (let page = 0; page < maxQueryPages; page++) {
    const body: Record<string, unknown> = {
      query: {
        recordType: 'CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted',
        filterBy: [{ fieldName: 'direction', comparator: 'EQUALS', fieldValue: { value: 'DESCENDING', type: 'STRING' } }],
      },
      zoneID,
      resultsLimit: queryPageSize,
    };
    if (marker) body.continuationMarker = marker;
    const res = await ckPost(queryURL, body);
    for (const r of Array.isArray(res.records) ? res.records : []) {
      const rec = obj(r);
      if (rec.recordType === 'CPLMaster') masters.set(str(rec.recordName), obj(rec.fields));
      else if (rec.recordType === 'CPLAsset') assets.push(rec);
    }
    marker = str(res.continuationMarker);
    if (!marker || assets.length >= maxPhotosPerRequest) break;
  }

  const out: PhotoItem[] = [];
  for (const asset of assets) {
    const af = obj(asset.fields);
    const masterName = str(obj(obj(af.masterRef).value).recordName);
    const mf = masters.get(masterName);
    if (!mf) continue;
    const item = await buildPhotoItem(albumURL, str(asset.recordName), af, mf);
    if (item) out.push(item);
    if (out.length >= maxPhotosPerRequest) break;
  }
  if (out.length === 0) throw new Error(assets.length ? 'album has only videos' : 'album has no photos yet');
  return out;
}

const fval = (f: Record<string, unknown>, k: string): unknown => obj(f[k]).value;

interface Resource {
  url: string;
  width: number;
  height: number;
}

/** An image resource (e.g. resJPEGMed) from a record's fields, if present. */
function resource(f: Record<string, unknown>, name: string): Resource | null {
  const url = str(obj(fval(f, name + 'Res')).downloadURL);
  if (!reAppleContentHost.test(url)) return null;
  return { url: url.replace('${f}', 'photo.jpg'), width: num(fval(f, name + 'Width')), height: num(fval(f, name + 'Height')) };
}

/** Edited photos carry rendered JPEGs on the CPLAsset; otherwise the master's JPEG derivatives are the photo. */
function pickResource(af: Record<string, unknown>, mf: Record<string, unknown>, names: string[]): Resource | null {
  for (const f of [af, mf]) {
    for (const n of names) {
      const r = resource(f, n);
      if (r) return r;
    }
  }
  return null;
}

async function buildPhotoItem(albumURL: string, assetName: string, af: Record<string, unknown>, mf: Record<string, unknown>): Promise<PhotoItem | null> {
  const uti = str(fval(mf, 'itemType')).toLowerCase();
  if (videoUTIs.includes(uti) || uti.includes('movie') || uti.includes('video')) return null;
  const isJPEG = uti === 'public.jpeg';
  const full = pickResource(af, mf, isJPEG ? ['resJPEGFull', 'resJPEGLarge', 'resJPEGMed', 'resOriginal'] : ['resJPEGFull', 'resJPEGLarge', 'resJPEGMed']);
  const tile = pickResource(af, mf, ['resJPEGMed', 'resJPEGLarge', 'resJPEGFull', 'resJPEGThumb']) ?? full;
  if (!full || !tile) return null;
  const original = resource(mf, 'resOriginal');

  let w = full.width || num(fval(mf, 'resOriginalWidth'));
  let h = full.height || num(fval(mf, 'resOriginalHeight'));
  if (w <= 0 || h <= 0) return null;
  // EXIF orientations 5–8 are rotated 90°: the stored pixel size is sideways relative to how it displays.
  const orientation = num(fval(af, 'orientation')) || num(fval(mf, 'originalOrientation'));
  if (orientation >= 5 && orientation <= 8) [w, h] = [h, w];

  const id = (await sha1Hex(albumURL + '|' + assetName)).slice(0, 16);
  const item: PhotoItem = {
    id,
    fullUrl: `/api/photos?img=${id}&v=full`,
    tileUrl: `/api/photos?img=${id}&v=tile`,
    width: w,
    height: h,
    aspect: goRound((w / h) * 1000) / 1000,
    albumURL,
    fullSrc: full.url,
    tileSrc: tile.url,
    originalSrc: original && (uti === 'public.jpeg' || uti === 'public.heic') ? original.url : '',
  };
  const takenAt = num(fval(af, 'assetDate'));
  if (takenAt >= minValidPhotoEpochMs && takenAt <= maxValidPhotoEpochMs) {
    let tzSec = num(fval(af, 'timeZoneOffset'));
    if (Math.abs(tzSec) > maxValidTzOffsetSec) tzSec = 0;
    const d = new Date(takenAt + tzSec * 1000);
    item.takenAt = takenAt;
    item.takenDate = `${MONTH_ABBR[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
  }
  return item;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Finds a photo by id, refetching albums whose cached download URLs may have expired. */
async function lookupPhoto(id: string): Promise<PhotoItem | null> {
  let p = photoByID.get(id);
  const fresh = (x: PhotoItem) => {
    const e = photosCache.get(x.albumURL);
    return !!e && Date.now() - e.fetchedAt < photosCacheTTL;
  };
  if (p && fresh(p)) return p;
  const albums = p ? [p.albumURL] : parsePhotoAlbumURLsFromEnv().urls;
  await Promise.all(albums.map((u) => fetchAlbumPhotosCached(u, false).catch(() => null)));
  p = photoByID.get(id);
  return p ?? null;
}

// ---------- ?img= ----------

async function handlePhotoImage(req: Request, id: string, variant: 'full' | 'tile'): Promise<Response> {
  if (!/^[0-9a-f]{16}$/.test(id)) return jsonError(400, 'invalid photo id');
  const p = await lookupPhoto(id);
  if (!p) return jsonError(404, 'photo not found');
  let upstream: Response;
  try {
    upstream = await fetchWithTimeout(variant === 'full' ? p.fullSrc : p.tileSrc, { timeoutMs: 20000, headers: { 'User-Agent': 'Glance/1.0' } });
  } catch (e) {
    return jsonError(502, `image fetch failed: ${errMsg(e)}`);
  }
  if (upstream.status !== 200) {
    upstream.body?.cancel().catch(() => {});
    return jsonError(502, `image fetch failed: HTTP ${upstream.status}`);
  }
  const headers = new Headers({
    'Content-Type': 'image/jpeg',
    // The id names a fixed asset+variant, so the browser can keep it; private because the dashboard is PIN-locked.
    'Cache-Control': 'private, max-age=604800',
  });
  const len = upstream.headers.get('Content-Length');
  if (len) headers.set('Content-Length', len);
  return new Response(req.method === 'HEAD' ? null : upstream.body, { status: 200, headers });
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
  const locations: Record<string, string> = {};
  await Promise.all(
    ids.map(async (id) => {
      const loc = await fetchPhotoLocation(id);
      if (loc) locations[id] = loc;
    }),
  );
  const sorted = Object.fromEntries(Object.keys(locations).sort().map((k) => [k, locations[k]]));
  return jsonResponse({ locations: sorted }, 200, 'private, no-store', req.method === 'HEAD');
}

function setCachedPhotoLocation(id: string, location: string): void {
  if (photoLocationCache.size >= maxLocationCacheSize) photoLocationCache = new Map();
  photoLocationCache.set(id, { location, fetchedAt: Date.now() });
}

async function fetchPhotoLocation(id: string): Promise<string> {
  const cached = photoLocationCache.get(id);
  if (cached && Date.now() - cached.fetchedAt < photoLocationCacheTTL) return cached.location;
  const p = await lookupPhoto(id);
  if (!p) return '';
  // Apple's JPEG derivatives drop GPS, so read EXIF from the head of the original file.
  if (!p.originalSrc) {
    setCachedPhotoLocation(id, '');
    return '';
  }
  let resp: Response;
  try {
    resp = await fetchWithTimeout(p.originalSrc, { timeoutMs: 12000, headers: { 'User-Agent': 'Glance/1.0', Range: `bytes=0-${exifRangeMaxBytes - 1}` } });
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
    setCachedPhotoLocation(id, '');
    return '';
  }
  try {
    const loc = await reverseGeocodeLocation(gps.lat, gps.lon);
    setCachedPhotoLocation(id, loc);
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
