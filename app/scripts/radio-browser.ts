import { parseCount } from './numbers';
import { DIRECTORY_MAX_ATTEMPTS, directoryRetryDelayMs } from './retry';
import {
  mapStation,
  isRadioBrowserUuid,
  isPlayableStreamUrl,
  MAX_STREAM_URL_LENGTH,
  type Station,
} from './stations';
import { USER_AGENT } from './version';

/**
 * radio-browser.info has no single stable host. Clients are asked to discover
 * mirrors, spread load, fail over, send a speaking User-Agent, and report a
 * play with `/json/url/{stationuuid}`.
 *
 * A browser extension cannot do the documented DNS lookup of
 * `all.api.radio-browser.info`, so discovery uses the HTTP fallback
 * `GET /json/servers` on that same round-robin name, then the built-in mirror
 * list. `all.api.radio-browser.info` is always kept as the last resort.
 */
export const ALL_MIRRORS = 'https://all.api.radio-browser.info';
export const DISCOVERY_URL = `${ALL_MIRRORS}/json/servers`;

/**
 * Used when discovery fails. `at1` and `nl1` no longer resolve (checked
 * 2026-12-15), so each cost a failover attempt; they were dropped, as in
 * ShoutKit for Android.
 */
export const FALLBACK_MIRRORS: readonly string[] = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  ALL_MIRRORS,
];

const DIRECTORY_HOST =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*api\.radio-browser\.info$/;
const HOST_NAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;
const DISCOVERY_FAILURE_TTL_MS = 10 * 60 * 1000;
const TOP_CACHE_TTL_MS = 60 * 1000;

/**
 * The largest real answer, 100 stations, is a few hundred kB. A body over
 * this is not read further and the request fails over to the next mirror.
 */
export const MAX_DIRECTORY_BODY_BYTES = 4 * 1024 * 1024;

export class DirectoryError extends Error {
  readonly retryable: boolean;
  readonly status: number;

  constructor(message: string, retryable: boolean, status = 0) {
    super(message);
    this.name = 'DirectoryError';
    this.retryable = retryable;
    this.status = status;
  }
}

export function isDirectoryBase(value: string): boolean {
  return DIRECTORY_HOST.test(value);
}

export function toBaseUrl(name: string): string | null {
  const host = name.trim().replace(/\.+$/, '').toLowerCase();
  if (
    !host.endsWith('.api.radio-browser.info') &&
    host !== 'api.radio-browser.info'
  ) {
    return null;
  }
  if (!HOST_NAME.test(host)) {
    return null;
  }
  const base = `https://${host}`;
  return isDirectoryBase(base) ? base : null;
}

export function parseServerList(body: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const bases: string[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const name = (entry as Record<string, unknown>)['name'];
    if (typeof name !== 'string') {
      continue;
    }
    const base = toBaseUrl(name);
    if (base && !bases.includes(base)) {
      bases.push(base);
    }
  }
  return bases;
}

export function orderMirrors(
  mirrors: readonly string[],
  random: () => number = Math.random
): string[] {
  const unique: string[] = [];
  for (const base of mirrors) {
    if (
      !isDirectoryBase(base) ||
      base === ALL_MIRRORS ||
      unique.includes(base)
    ) {
      continue;
    }
    unique.push(base);
  }
  for (let index = unique.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const current = unique[index];
    const other = unique[swap];
    if (current === undefined || other === undefined) {
      continue;
    }
    unique[index] = other;
    unique[swap] = current;
  }
  return [...unique, ALL_MIRRORS];
}

/**
 * True when `storedAt` is less than `ttlMs` ago. A time in the future (the
 * clock was set back) is stale, or a day back would keep a day-old entry.
 */
export function isFresh(storedAt: number, now: number, ttlMs: number): boolean {
  const age = now - storedAt;
  return age >= 0 && age < ttlMs;
}

/**
 * The mirror for one attempt. `orderMirrors` puts `all.api.radio-browser.info`
 * last; with more mirrors than attempts, the last attempt goes there so a
 * stale discovered list can still reach a healthy mirror.
 */
export function mirrorForAttempt(
  mirrors: readonly string[],
  attempt: number,
  attempts: number = DIRECTORY_MAX_ATTEMPTS
): string {
  if (mirrors.length > attempts && attempt === attempts - 1) {
    return mirrors.at(-1) ?? ALL_MIRRORS;
  }
  return mirrors[attempt % mirrors.length] ?? ALL_MIRRORS;
}

/**
 * Whether a body could be a JSON answer at all. An HTML error page or a
 * parked mirror served with 200 is the mirror's fault (over HTTPS it is not a
 * captive portal), so it fails over instead of ending the request.
 */
export function looksLikeJson(body: string): boolean {
  const first = body
    .replace(/^\uFEFF/, '')
    .trimStart()
    .charAt(0);
  return first === '[' || first === '{';
}

/**
 * Read a body as text, streamed, stopping once it passes `maxBytes`. A
 * `Content-Length` already over the cap is refused before reading.
 */
export async function readCappedText(
  response: Response,
  maxBytes: number = MAX_DIRECTORY_BODY_BYTES
): Promise<string> {
  const tooLarge = (): DirectoryError =>
    new DirectoryError('Directory response was too large', true);
  const declared = parseCount(response.headers.get('Content-Length'));
  if (declared !== null && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  const stream = response.body;
  if (!stream) {
    return '';
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    if (error instanceof DirectoryError) {
      throw error;
    }
    // The connection dropped or timed out mid-body: another mirror may work.
    const message = error instanceof Error ? error.message : 'Read failed';
    throw new DirectoryError(message, true);
  }
  return text + decoder.decode();
}

export function parseStationList(body: string): Station[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new DirectoryError('Directory returned malformed JSON', false);
  }
  if (!Array.isArray(parsed)) {
    throw new DirectoryError('Directory returned an unexpected list', false);
  }
  const stations: Station[] = [];
  // A mirror can list one station twice; keep the first, so the popup shows
  // one row per station (shoutkit#329).
  const seen = new Set<string>();
  for (const entry of parsed) {
    const station = mapStation(entry);
    if (station && !seen.has(station.id)) {
      seen.add(station.id);
      stations.push(station);
    }
  }
  return stations;
}

export function parseClickUrl(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new DirectoryError('Click response was malformed', false);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new DirectoryError('Click response was empty', false);
  }
  const raw = (parsed as Record<string, unknown>)['url'];
  // Trimmed as a directory record's URL is, so both read the same text.
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (url.length > MAX_STREAM_URL_LENGTH || !isPlayableStreamUrl(url)) {
    throw new DirectoryError('Click response had no stream', false);
  }
  return url;
}

function directoryUrl(
  base: string,
  path: string,
  params: Record<string, string>
): string {
  if (!isDirectoryBase(base)) {
    throw new DirectoryError('Refusing a non-directory host', false);
  }
  const url = new URL(path, `${base}/`);
  if (!isDirectoryBase(url.origin)) {
    throw new DirectoryError('Refusing a non-directory host', false);
  }
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

export function buildSearchUrl(
  base: string,
  query: string,
  limit: number
): string {
  return directoryUrl(base, '/json/stations/search', {
    name: query,
    limit: String(limit),
    hidebroken: 'true',
    order: 'clickcount',
    reverse: 'true',
  });
}

export function buildTopClickUrl(base: string, limit: number): string {
  return directoryUrl(base, '/json/stations/topclick', {
    limit: String(limit),
    hidebroken: 'true',
  });
}

export function buildTagUrl(base: string, tag: string, limit: number): string {
  return directoryUrl(base, '/json/stations/search', {
    tag: tag.toLowerCase(),
    limit: String(limit),
    hidebroken: 'true',
    order: 'clickcount',
    reverse: 'true',
  });
}

export function buildClickUrl(base: string, stationUuid: string): string {
  if (!isRadioBrowserUuid(stationUuid)) {
    throw new DirectoryError(
      'Refusing to report a non-directory station',
      false
    );
  }
  return directoryUrl(base, `/json/url/${stationUuid}`, {});
}

export interface RadioBrowserDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  userAgent?: string;
}

interface MirrorSnapshot {
  bases: string[];
  storedAt: number;
  ttlMs: number;
}

/**
 * One directory client. Mirror discovery is cached, popular stations are
 * cached for a minute, and each logical call tries at most three mirrors.
 */
export class RadioBrowserClient {
  readonly #fetchImpl: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #userAgent: string;
  #mirrors: MirrorSnapshot | null = null;
  #topCache: { at: number; limit: number; stations: Station[] } | null = null;

  constructor(deps: RadioBrowserDeps = {}) {
    // `fetch` throws "Illegal invocation" in a service worker if it is detached
    // from the global and called as a bare function.
    this.#fetchImpl = deps.fetchImpl ?? fetch.bind(globalThis);
    const defaultSleep = (ms: number): Promise<void> =>
      new Promise(resolve => {
        setTimeout(resolve, ms);
      });
    this.#sleep = deps.sleep ?? defaultSleep;
    this.#now = deps.now ?? ((): number => Date.now());
    this.#random = deps.random ?? Math.random;
    this.#userAgent = deps.userAgent ?? USER_AGENT;
  }

  async search(query: string, limit: number): Promise<Station[]> {
    const name = query.trim();
    if (!name) {
      return [];
    }
    return this.#stations(base =>
      buildSearchUrl(base, name, clampLimit(limit))
    );
  }

  async topStations(limit: number): Promise<Station[]> {
    const clamped = clampLimit(limit);
    const cached = this.#topCache;
    if (
      cached &&
      cached.limit >= clamped &&
      isFresh(cached.at, this.#now(), TOP_CACHE_TTL_MS)
    ) {
      return cached.stations.slice(0, clamped);
    }
    const stations = await this.#stations(base =>
      buildTopClickUrl(base, clamped)
    );
    this.#topCache = { at: this.#now(), limit: clamped, stations };
    return stations;
  }

  async stationsByTag(tag: string, limit: number): Promise<Station[]> {
    const normalized = tag.trim().toLowerCase();
    if (!/^[a-z0-9 -]{1,40}$/.test(normalized)) {
      return [];
    }
    return this.#stations(base =>
      buildTagUrl(base, normalized, clampLimit(limit))
    );
  }

  /**
   * Count the play and prefer the fresh stream URL. A reporting failure
   * still returns the station so playback is not blocked on the statistic.
   * Automatic reconnects must not call this again.
   */
  async resolveStream(station: Station): Promise<Station> {
    if (!isRadioBrowserUuid(station.id)) {
      return station;
    }
    try {
      const url = await this.#request(
        base => buildClickUrl(base, station.id),
        parseClickUrl
      );
      if (
        isPlayableStreamUrl(url) &&
        !url.toLowerCase().split('?')[0]?.endsWith('.m3u8')
      ) {
        return { ...station, streamUrl: url };
      }
    } catch {
      return station;
    }
    return station;
  }

  async #stations(pathFor: (base: string) => string): Promise<Station[]> {
    return this.#request(pathFor, parseStationList);
  }

  async #request<T>(
    pathFor: (base: string) => string,
    parse: (body: string) => T
  ): Promise<T> {
    const mirrors = await this.#mirrorList();
    let last: DirectoryError | null = null;
    for (let attempt = 0; attempt < DIRECTORY_MAX_ATTEMPTS; attempt += 1) {
      const base = mirrorForAttempt(mirrors, attempt);
      try {
        const body = await this.#fetchText(pathFor(base));
        return parse(body);
      } catch (error) {
        last =
          error instanceof DirectoryError
            ? error
            : new DirectoryError('Directory request failed', false);
        if (!last.retryable || attempt === DIRECTORY_MAX_ATTEMPTS - 1) {
          break;
        }
        await this.#sleep(directoryRetryDelayMs(attempt));
      }
    }
    throw last ?? new DirectoryError('No directory mirror available', true);
  }

  async #mirrorList(): Promise<string[]> {
    const cached = this.#mirrors;
    if (cached && isFresh(cached.storedAt, this.#now(), cached.ttlMs)) {
      return orderMirrors(cached.bases, this.#random);
    }
    try {
      const body = await this.#fetchText(DISCOVERY_URL);
      const discovered = parseServerList(body);
      if (discovered.length === 0) {
        throw new DirectoryError('Directory returned no mirrors', true);
      }
      this.#mirrors = {
        bases: discovered,
        storedAt: this.#now(),
        ttlMs: DISCOVERY_TTL_MS,
      };
      return orderMirrors(discovered, this.#random);
    } catch {
      this.#mirrors = {
        bases: [...FALLBACK_MIRRORS],
        storedAt: this.#now(),
        ttlMs: DISCOVERY_FAILURE_TTL_MS,
      };
      return orderMirrors(FALLBACK_MIRRORS, this.#random);
    }
  }

  async #fetchText(url: string): Promise<string> {
    let response: Response;
    try {
      response = await this.#fetchImpl(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': this.#userAgent,
        },
        signal: AbortSignal.timeout(12_000),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Network error';
      throw new DirectoryError(message, true);
    }
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      throw new DirectoryError(
        `Directory responded ${response.status}`,
        retryable,
        response.status
      );
    }
    const body = await readCappedText(response);
    if (body.trim() === '') {
      throw new DirectoryError('Directory returned an empty body', true);
    }
    if (!looksLikeJson(body)) {
      throw new DirectoryError('Directory returned a page, not JSON', true);
    }
    return body.replace(/^\uFEFF/, '');
  }
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) {
    return 1;
  }
  return Math.min(100, Math.max(1, Math.floor(limit)));
}

export const DIRECTORY_UNAVAILABLE =
  "Couldn't reach Radio Browser. Check your connection and try again.";
