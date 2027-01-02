import { hasPlainWrittenHost, hasValidHostName } from './hosts';

export interface Station {
  id: string;
  name: string;
  streamUrl: string;
  favicon: string;
  countryCode: string;
  tags: string;
  codec: string;
  bitrate: number;
}

const STATION_ID = /^[A-Za-z0-9_-]{1,80}$/;
const RADIO_BROWSER_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRadioBrowserUuid(id: string): boolean {
  return RADIO_BROWSER_UUID.test(id);
}

/**
 * Whether `value` may be handed to the audio element: http(s), no user name
 * or password, and a host that is written as itself, holds no `%` and
 * whose punycode decodes (see hosts.ts). Every way a stream URL arrives
 * goes through this.
 */
export function isPlayableStreamUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return false;
    }
    if (url.username || url.password) {
      return false;
    }
    return hasValidHostName(url.hostname) && hasPlainWrittenHost(value);
  } catch {
    return false;
  }
}

export function isHlsStreamUrl(streamUrl: string): boolean {
  try {
    return new URL(streamUrl).pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
}

function isHls(streamUrl: string, hlsFlag: unknown): boolean {
  if (hlsFlag === 1 || hlsFlag === '1' || hlsFlag === true) {
    return true;
  }
  return isHlsStreamUrl(streamUrl);
}

/** The longest stream URL kept, as for a playlist entry. */
export const MAX_STREAM_URL_LENGTH = 2000;

/**
 * A stream URL, trimmed, or '' when it is longer than the cap. Cutting it to
 * the cap instead, as other text is, made a different URL that could still
 * pass the stream rules; a playlist entry that long is refused.
 */
function streamText(value: unknown): string {
  const raw = text(value, Number.POSITIVE_INFINITY);
  return raw.length > MAX_STREAM_URL_LENGTH ? '' : raw;
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') {
    return '';
  }
  const trimmed = value.trim();
  if (trimmed.length <= max) {
    return trimmed;
  }
  const cut = trimmed.slice(0, max);
  // A cut between the two halves of an emoji leaves a lone high surrogate,
  // which renders as a replacement glyph. Drop it.
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function upper(value: unknown): unknown {
  return typeof value === 'string' ? value.toUpperCase() : value;
}

function bitrateOf(value: unknown): number {
  const number = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(number) || number <= 0) {
    return 0;
  }
  return Math.min(Math.round(number), 10000);
}

const MAX_FAVICON_URL_LENGTH = 500;

function httpsUrl(value: unknown): string {
  const raw = text(value, Number.POSITIVE_INFINITY);
  // Truncating a URL can point to a different image.
  if (!raw || raw.length > MAX_FAVICON_URL_LENGTH) {
    return '';
  }
  try {
    const url = new URL(raw);
    const normalized = url.toString();
    // Normalization can expand the URL, e.g. by percent-encoding spaces.
    return url.protocol === 'https:' && normalized.length <= MAX_FAVICON_URL_LENGTH
      ? normalized
      : '';
  } catch {
    return '';
  }
}

export function stationFromUnknown(value: unknown): Station | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const id = text(raw['id'], 80);
  const name = text(raw['name'], 200);
  const streamUrl = streamText(raw['streamUrl']);
  if (!STATION_ID.test(id) || !name || !isPlayableStreamUrl(streamUrl)) {
    return null;
  }
  if (isHls(streamUrl, raw['hls'])) {
    return null;
  }
  return {
    id,
    name,
    streamUrl,
    favicon: httpsUrl(raw['favicon']),
    // Upper-case before the cap: "ß" becomes "SS", so capping first let the
    // code grow past 8 and change again on the next load.
    countryCode: text(upper(raw['countryCode']), 8),
    tags: text(raw['tags'], 300),
    codec: text(raw['codec'], 20),
    bitrate: bitrateOf(raw['bitrate']),
  };
}

/**
 * Map one radio-browser.info station object. HLS playlists are dropped:
 * Chrome's audio element does not play them, and ShoutKit's native apps use
 * a platform player that does.
 */
export function mapStation(value: unknown): Station | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const resolved = streamText(raw['url_resolved']);
  const original = streamText(raw['url']);
  const streamUrl = resolved || original;
  return stationFromUnknown({
    id: text(raw['stationuuid'], 80),
    name: text(raw['name'], 200),
    streamUrl,
    favicon: raw['favicon'],
    countryCode: text(raw['countrycode'], 8),
    tags: text(raw['tags'], 300),
    codec: text(raw['codec'], 20),
    bitrate: raw['bitrate'],
    hls: raw['hls'],
  });
}

export function stationSubtitle(station: Station): string {
  const parts: string[] = [];
  if (station.countryCode) {
    parts.push(station.countryCode);
  }
  if (station.codec) {
    parts.push(station.codec.toUpperCase());
  }
  if (station.bitrate > 0) {
    parts.push(`${station.bitrate} kbps`);
  }
  return parts.join(' · ');
}

export function trackLabel(title: string, artist: string): string {
  if (artist && title) {
    return `${artist} — ${title}`;
  }
  return title || artist;
}
