import { hasPlainWrittenHost } from './hosts';
import { parseCount } from './numbers';
import { isPlayableStreamUrl } from './stations';

/**
 * Stations whose only URL is a playlist (`.pls`, `.m3u`, `.xspf`, `.asx`)
 * cannot be handed to an audio element: it plays media, not
 * lists. Before playing, such a URL is fetched and its entries become the
 * stream URLs to try, in order.
 *
 * Everything here treats the playlist as hostile: the body is capped, the
 * whole resolution has a deadline, nesting and the number of entries tried
 * are bounded, and every entry must pass the same rule as a station's own
 * stream URL (http or https, no credentials). HLS is still refused: a
 * station URL ending in `.m3u8` never gets here (see `stations.ts`), and a
 * body with `#EXT-X-` tags is refused, so an `.m3u8` entry inside a playlist
 * plays only if it is a plain M3U.
 */

export type PlaylistFormat = 'pls' | 'm3u' | 'xspf' | 'asx';

/** Largest playlist body read. Real ones are a few hundred bytes. */
export const PLAYLIST_MAX_BYTES = 64 * 1024;
/** Entries tried per play, nested playlists included. */
export const PLAYLIST_MAX_ENTRIES = 5;
/** A playlist may point to a playlist that points to a playlist; no deeper. */
export const PLAYLIST_MAX_NESTING = 2;
/** Deadline for the whole resolution, every request included. */
export const PLAYLIST_TIMEOUT_MS = 8000;
/**
 * A URL with no playlist or audio extension is checked by Content-Type. If
 * that check is slow or fails (no CORS, `ICY 200` reply), the URL is played
 * as it is, as before.
 */
export const PLAYLIST_PROBE_TIMEOUT_MS = 3000;
/** Entries kept from one body; the rest are never looked at. */
const MAX_PARSED_ENTRIES = 100;
const MAX_ENTRY_LENGTH = 2000;

export const PLAYLIST_NO_STREAM =
  "This station's playlist has no stream the extension can play.";
export const PLAYLIST_HLS =
  'This station only offers an HLS stream, which the extension cannot play.';
export const PLAYLIST_TOO_LARGE = "This station's playlist is too large.";
export const PLAYLIST_UNREACHABLE = "Couldn't load this station's playlist.";
export const PLAYLIST_STREAMS_FAILED =
  "None of the streams in this station's playlist would play.";

/** Failures that a reconnect cannot fix: the playlist itself is unusable. */
const FINAL_MESSAGES: ReadonlySet<string> = new Set([
  PLAYLIST_NO_STREAM,
  PLAYLIST_HLS,
  PLAYLIST_TOO_LARGE,
]);
const RETRYABLE_MESSAGES: ReadonlySet<string> = new Set([
  PLAYLIST_UNREACHABLE,
  PLAYLIST_STREAMS_FAILED,
]);

export class PlaylistError extends Error {
  readonly retryable: boolean;

  constructor(message: string) {
    super(message);
    this.name = 'PlaylistError';
    this.retryable = !FINAL_MESSAGES.has(message);
  }
}

/**
 * The error crosses the offscreen document's message channel as a string, so
 * the controller recognises it by its text. `null`: not a playlist failure.
 */
export function playlistFailure(message: string): { final: boolean } | null {
  if (FINAL_MESSAGES.has(message)) {
    return { final: true };
  }
  if (RETRYABLE_MESSAGES.has(message)) {
    return { final: false };
  }
  return null;
}

const PLAYLIST_EXTENSIONS: Readonly<Record<string, PlaylistFormat>> = {
  pls: 'pls',
  m3u: 'm3u',
  m3u8: 'm3u',
  xspf: 'xspf',
  asx: 'asx',
  wax: 'asx',
  wvx: 'asx',
};

/** Media the audio element is given directly, without a request first. */
const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'aac',
  'aacp',
  'flac',
  'm4a',
  'mp3',
  'mp4',
  'oga',
  'ogg',
  'opus',
  'wav',
  'weba',
  'webm',
]);

const PLAYLIST_TYPES: Readonly<Record<string, PlaylistFormat>> = {
  'audio/x-scpls': 'pls',
  'audio/scpls': 'pls',
  'application/pls+xml': 'pls',
  'audio/x-mpegurl': 'm3u',
  'audio/mpegurl': 'm3u',
  'application/x-mpegurl': 'm3u',
  'application/vnd.apple.mpegurl': 'm3u',
  'application/xspf+xml': 'xspf',
  'video/x-ms-asf': 'asx',
  'video/x-ms-asx': 'asx',
  'audio/x-ms-asx': 'asx',
  'audio/x-ms-wax': 'asx',
  'video/x-ms-wvx': 'asx',
};

function extensionOf(url: string): string {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return '';
  }
  const slash = path.lastIndexOf('/');
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
}

/** The playlist format a URL's file extension names, if any. */
export function playlistFormatFromUrl(url: string): PlaylistFormat | null {
  const ext = extensionOf(url);
  return Object.hasOwn(PLAYLIST_EXTENSIONS, ext)
    ? (PLAYLIST_EXTENSIONS[ext] ?? null)
    : null;
}

/** The playlist format a Content-Type names, if any. */
export function playlistFormatFromType(
  contentType: string | null
): PlaylistFormat | null {
  if (!contentType) {
    return null;
  }
  const type = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  return Object.hasOwn(PLAYLIST_TYPES, type)
    ? (PLAYLIST_TYPES[type] ?? null)
    : null;
}

/**
 * False for URLs that name an audio file: those go straight to the audio
 * element, as before. Everything else is checked for a playlist first.
 */
export function shouldInspectStream(url: string): boolean {
  return !AUDIO_EXTENSIONS.has(extensionOf(url));
}

function isMediaType(contentType: string | null): boolean {
  if (!contentType || playlistFormatFromType(contentType)) {
    return false;
  }
  const type = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  return (
    type.startsWith('audio/') ||
    type.startsWith('video/') ||
    type === 'application/ogg'
  );
}

function lines(text: string): string[] {
  return text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
}

/** Real HLS, master or media playlist. Refused as before. */
export function isHlsPlaylist(text: string): boolean {
  return /^[ \t]*#EXT-X-/im.test(text.replace(/^\uFEFF/, ''));
}

/**
 * `[playlist]` / `File1=…` / `NumberOfEntries=…`. Keys are matched without
 * regard to case, and entries are ordered by their number, not their line.
 * If the file uses sections, only `[playlist]` contains playable entries.
 */
export function parsePls(text: string): string[] {
  const found: { index: number; line: number; url: string }[] = [];
  const all = lines(text);
  const sectionHeader = /^\s*\[([^\]]+)\]\s*$/;
  let inPlaylist = !all.some(line => sectionHeader.test(line));
  for (let line = 0; line < all.length; line += 1) {
    const raw = all[line] ?? '';
    const section = sectionHeader.exec(raw);
    if (section) {
      inPlaylist = section[1]?.toLowerCase() === 'playlist';
      continue;
    }
    if (!inPlaylist) {
      continue;
    }
    const match = /^\s*file(\d{1,9})\s*=(.*)$/i.exec(raw);
    if (!match) {
      continue;
    }
    const url = (match[2] ?? '').trim();
    if (url) {
      found.push({ index: Number(match[1]), line, url });
    }
  }
  found.sort((a, b) => a.index - b.index || a.line - b.line);
  return found.map(entry => entry.url);
}

/** Plain and extended M3U: every line that is not blank or a `#` comment. */
export function parseM3u(text: string): string[] {
  const urls: string[] = [];
  for (const raw of lines(text)) {
    const line = raw.trim();
    if (line && !line.startsWith('#')) {
      urls.push(line);
    }
  }
  return urls;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * XML's five predefined entities and numeric references. Anything else,
 * including entities a DOCTYPE declares, is left as text: nothing external is
 * ever loaded or expanded.
 */
export function decodeXmlText(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/gi,
    (whole, name: string) => {
      if (name.startsWith('#')) {
        const hex = name[1] === 'x' || name[1] === 'X';
        const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (
          !Number.isInteger(code) ||
          code <= 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return whole;
        }
        return String.fromCodePoint(code);
      }
      return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    }
  );
}

/** Drop `<!-- … -->` so a commented-out entry is not played. Linear. */
function stripXmlComments(text: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf('<!--', cursor);
    if (open === -1) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, open);
    const close = text.indexOf('-->', open + 4);
    if (close === -1) {
      break;
    }
    cursor = close + 3;
  }
  return out;
}

function unwrapCdata(text: string): string {
  const trimmed = text.trim();
  const match = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(trimmed);
  return match ? (match[1] ?? '') : decodeXmlText(trimmed);
}

/** Most characters between `<location` and its `>`. */
const MAX_LOCATION_ATTRIBUTES = 200;
/** Most characters between `<ref ` or `<entryref ` and its `>`. */
const MAX_ASX_ATTRIBUTES = 2000;

/**
 * Finds the first `>` at or after a position, remembering it, so a run of
 * tag starts with no `>` between them shares one search. The positions
 * asked for must not go backwards; then the text is scanned once in all.
 */
class NextTagEnd {
  private readonly text: string;
  /** The last answer; `undefined` before the first search. */
  private found: number | undefined;

  constructor(text: string) {
    this.text = text;
  }

  /** The index of the first `>` at or after `from`, or -1. */
  from(from: number): number {
    if (this.found === undefined || (this.found !== -1 && this.found < from)) {
      this.found = this.text.indexOf('>', from);
    }
    return this.found;
  }
}

/**
 * The next `<location>` open tag at or after `from`, as the index just past
 * its `>`; -1 when there is none. Matches what
 * `/<location(?:\s[^>]{0,200})?>/gi` matches, without rescanning up to 200
 * characters from every `<location ` in a body made of nothing else.
 */
function nextLocationOpen(
  text: string,
  from: number,
  tagEnd: NextTagEnd
): number {
  const start = /<location/gi;
  start.lastIndex = from;
  for (let match = start.exec(text); match; match = start.exec(text)) {
    const after = start.lastIndex;
    const end = tagEnd.from(after);
    if (end === -1) {
      // No `>` from here on, so no later tag can close either.
      return -1;
    }
    if (
      end === after ||
      (/\s/.test(text.charAt(after)) &&
        end - (after + 1) <= MAX_LOCATION_ATTRIBUTES)
    ) {
      return end + 1;
    }
  }
  return -1;
}

/**
 * XSPF: each track's `<location>`. Read with bounded linear scans rather
 * than an XML parser, so no DTD or entity is processed, and so it runs in a
 * service worker, which has no DOMParser.
 */
export function parseXspf(text: string): string[] {
  const body = stripXmlComments(text);
  // The playlist element has its own <location> (where the list lives);
  // only the tracks' locations are streams.
  const trackList = body.search(/<trackList[\s>]/i);
  const tracks = trackList === -1 ? body : body.slice(trackList);
  const tagEnd = new NextTagEnd(tracks);
  const close = /<\/location\s*>/gi;
  const urls: string[] = [];
  let cursor = 0;
  for (;;) {
    const contentStart = nextLocationOpen(tracks, cursor, tagEnd);
    if (contentStart === -1) {
      break;
    }
    close.lastIndex = contentStart;
    const end = close.exec(tracks);
    if (!end) {
      break;
    }
    const url = unwrapCdata(tracks.slice(contentStart, end.index));
    if (url) {
      urls.push(url);
    }
    cursor = close.lastIndex;
  }
  return urls;
}

/**
 * ASX (also `.wax`, `.wvx`): `<ref href="…">` in document order, and
 * `<entryref href="…">`, which names another ASX file. Tag and attribute
 * names are not case-sensitive in ASX.
 *
 * This matches what `/<(?:ref|entryref)\s([^>]{0,2000})>/gi` matches: a tag
 * ends at the first `>`, at most 2000 characters on, and a tag start inside
 * a matched tag is skipped. That regex rescanned up to 2000 characters from
 * every `<ref `, so a 64 KiB body of nothing else cost about 26 million
 * steps. Here each tag start is found once and each `>` once, as in
 * shoutkit-android#383.
 */
export function parseAsx(text: string): string[] {
  const body = stripXmlComments(text);
  const start = /<(?:ref|entryref)\s/gi;
  const tagEnd = new NextTagEnd(body);
  const urls: string[] = [];
  for (let match = start.exec(body); match; match = start.exec(body)) {
    const attributesStart = start.lastIndex;
    const end = tagEnd.from(attributesStart);
    if (end === -1) {
      // No `>` from here on, so no later tag can close either.
      break;
    }
    if (end - attributesStart > MAX_ASX_ATTRIBUTES) {
      continue;
    }
    start.lastIndex = end + 1;
    const attributes = body.slice(attributesStart, end);
    const href = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(
      attributes
    );
    if (!href) {
      continue;
    }
    const url = decodeXmlText(href[1] ?? href[2] ?? href[3] ?? '').trim();
    if (url) {
      urls.push(url);
    }
  }
  return urls;
}

/**
 * The format a body is written in, read from the body alone: servers often
 * send a playlist under the wrong extension or Content-Type, such as a bare
 * URL list at `listen.pls`.
 */
export function sniffPlaylistFormat(text: string): PlaylistFormat {
  const head = text
    .slice(0, 1024)
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (/^\[playlist\]/i.test(head)) {
    return 'pls';
  }
  if (/^#EXTM3U/i.test(head)) {
    return 'm3u';
  }
  if (/<asx[\s>]/i.test(head)) {
    return 'asx';
  }
  if (/<playlist[\s>]/i.test(head)) {
    return 'xspf';
  }
  if (/^[ \t]*file\d{1,9}[ \t]*=/im.test(text)) {
    return 'pls';
  }
  if (/<(?:ref|entryref)\s/i.test(text)) {
    return 'asx';
  }
  if (/<location[\s>]/i.test(text)) {
    return 'xspf';
  }
  return 'm3u';
}

export function parsePlaylist(text: string, format: PlaylistFormat): string[] {
  switch (format) {
    case 'pls':
      return parsePls(text);
    case 'xspf':
      return parseXspf(text);
    case 'asx':
      return parseAsx(text);
    case 'm3u':
      return parseM3u(text);
  }
}

/**
 * One entry as an absolute stream URL, or null. Relative entries are
 * resolved against the playlist's own URL, but only when they look like a
 * path: an HTML error page or a stray `key=value` line read as M3U would
 * otherwise turn into a URL on the same host.
 */
export function entryUrl(raw: string, base: string): string | null {
  const value = raw.trim();
  if (!value || value.length > MAX_ENTRY_LENGTH) {
    return null;
  }
  if (/[\s<>"'`\\]/.test(value)) {
    return null;
  }
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(value);
  if (
    !absolute &&
    (!/^(?:\/|\.{1,2}\/|[A-Za-z0-9_~-])/.test(value) ||
      value.includes('://') ||
      /^[^/?#]*=/.test(value))
  ) {
    // `&xxe;`, `File1=http://…`, `Title=…`: not a path.
    return null;
  }
  // The host is checked as written: the parsed URL has already decoded
  // `%41.example` to `a.example`. A scheme-relative entry (`//host/live`)
  // brings its own host too.
  if (!hasPlainWrittenHost(value)) {
    return null;
  }
  let url: URL;
  try {
    url = absolute ? new URL(value) : new URL(value, base);
  } catch {
    return null;
  }
  const href = url.href;
  if (href.length > MAX_ENTRY_LENGTH || !isPlayableStreamUrl(href)) {
    return null;
  }
  return href;
}

export interface PlaylistEntries {
  /** The body is an HLS playlist; it has no entries for this extension. */
  hls: boolean;
  /** Absolute http(s) URLs without credentials, in playlist order. */
  urls: string[];
}

/** Parse a playlist body and keep only entries that may be played. */
export function playlistEntries(text: string, base: string): PlaylistEntries {
  const format = sniffPlaylistFormat(text);
  if (format === 'm3u' && isHlsPlaylist(text)) {
    return { hls: true, urls: [] };
  }
  const urls: string[] = [];
  for (const raw of parsePlaylist(text, format)) {
    if (urls.length >= MAX_PARSED_ENTRIES) {
      break;
    }
    const url = entryUrl(raw, base);
    if (url && !urls.includes(url)) {
      urls.push(url);
    }
  }
  return { hls: false, urls };
}

export interface ResolveOptions {
  fetchImpl: typeof fetch;
  /** Aborted when playback is stopped or replaced. */
  signal?: AbortSignal;
  timeoutMs?: number;
  probeTimeoutMs?: number;
  maxBytes?: number;
  maxEntries?: number;
}

export interface ResolvedStreams {
  /** Stream URLs to give the audio element, in order. Never empty. */
  streams: string[];
  /** True when the streams came out of a playlist. */
  fromPlaylist: boolean;
}

interface Fetched {
  body: string;
  /** The URL after redirects; relative entries resolve against it. */
  base: string;
}

interface Walk {
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  maxBytes: number;
  budget: number;
  seen: Set<string>;
  streams: string[];
  unreachable: boolean;
  hls: boolean;
  tooLarge: boolean;
}

/** Rejects once `signal` aborts, even if the fetch it wraps ignores it. */
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('Aborted');
}

function deadline(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function keyOf(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}

function hasBinary(bytes: Uint8Array, limit = 512): boolean {
  const end = Math.min(bytes.length, limit);
  for (let index = 0; index < end; index += 1) {
    if (bytes[index] === 0) {
      return true;
    }
  }
  return false;
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/**
 * Read at most `maxBytes`. `null` when the first bytes are binary: a live
 * stream mislabelled as a playlist, which the audio element should get.
 */
async function readCapped(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<string | null> {
  const declared = parseCount(response.headers.get('content-length'));
  if (declared !== null && declared > maxBytes) {
    await cancelBody(response);
    throw new PlaylistError(PLAYLIST_TOO_LARGE);
  }
  if (!response.body) {
    const text = await bounded(response.text(), signal);
    if (
      text.length > maxBytes ||
      new TextEncoder().encode(text).byteLength > maxBytes
    ) {
      throw new PlaylistError(PLAYLIST_TOO_LARGE);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const next = await bounded(reader.read(), signal);
      if (next.done) {
        break;
      }
      const chunk = next.value;
      if (!(chunk instanceof Uint8Array)) {
        throw new PlaylistError(PLAYLIST_UNREACHABLE);
      }
      if (received < 512 && hasBinary(chunk, 512 - received)) {
        return null;
      }
      received += chunk.length;
      if (received > maxBytes) {
        throw new PlaylistError(PLAYLIST_TOO_LARGE);
      }
      chunks.push(chunk);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  const buffer = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
}

/**
 * Request `url` as a playlist. `'media'` means the server sent audio: play
 * the URL itself. With no `hint`, only a playlist Content-Type makes it a
 * playlist.
 */
async function fetchPlaylist(
  url: string,
  hint: PlaylistFormat | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  maxBytes: number
): Promise<Fetched | 'media'> {
  let response: Response;
  try {
    response = await bounded(
      fetchImpl(url, {
        signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'follow',
      }),
      signal
    );
  } catch {
    throw new PlaylistError(PLAYLIST_UNREACHABLE);
  }
  const contentType = response.headers.get('content-type');
  const typed = playlistFormatFromType(contentType);
  const redirectedHint =
    response.url && isPlayableStreamUrl(response.url)
      ? playlistFormatFromUrl(response.url)
      : null;
  const effectiveHint = hint ?? redirectedHint;
  if (!response.ok) {
    await cancelBody(response);
    throw new PlaylistError(PLAYLIST_UNREACHABLE);
  }
  if (!typed && (isMediaType(contentType) || !effectiveHint)) {
    await cancelBody(response);
    return 'media';
  }
  if (!typed && /^\s*text\/html\b/i.test(contentType ?? '')) {
    // A login or error page where the playlist should be.
    await cancelBody(response);
    throw new PlaylistError(PLAYLIST_UNREACHABLE);
  }
  let body: string | null;
  try {
    body = await readCapped(response, maxBytes, signal);
  } catch (error) {
    if (error instanceof PlaylistError) {
      throw error;
    }
    throw new PlaylistError(PLAYLIST_UNREACHABLE);
  }
  if (body === null) {
    return 'media';
  }
  const finalUrl =
    response.url && isPlayableStreamUrl(response.url) ? response.url : url;
  return { body, base: finalUrl };
}

async function walk(
  urls: readonly string[],
  depth: number,
  state: Walk
): Promise<void> {
  for (const url of urls) {
    if (state.budget <= 0 || state.signal.aborted) {
      return;
    }
    const key = keyOf(url);
    if (state.seen.has(key)) {
      // The playlist itself, or one that led here.
      continue;
    }
    state.seen.add(key);
    state.budget -= 1;
    const format = playlistFormatFromUrl(url);
    if (!format) {
      state.streams.push(url);
      continue;
    }
    if (depth > PLAYLIST_MAX_NESTING) {
      continue;
    }
    let fetched: Fetched | 'media';
    try {
      fetched = await fetchPlaylist(
        url,
        format,
        state.fetchImpl,
        state.signal,
        state.maxBytes
      );
    } catch (error) {
      if (error instanceof PlaylistError && !error.retryable) {
        state.tooLarge = true;
      } else {
        state.unreachable = true;
      }
      continue;
    }
    if (fetched === 'media') {
      state.streams.push(url);
      continue;
    }
    state.seen.add(keyOf(fetched.base));
    const entries = playlistEntries(fetched.body, fetched.base);
    if (entries.hls) {
      state.hls = true;
      continue;
    }
    await walk(entries.urls, depth + 1, state);
  }
}

/**
 * The stream URLs to try for `url`. A URL that is not a playlist comes back
 * unchanged. Throws a PlaylistError whose message is shown to the listener
 * when the playlist yields nothing playable, or an abort error when
 * `options.signal` aborts.
 */
export async function resolveStreams(
  url: string,
  options: ResolveOptions
): Promise<ResolvedStreams> {
  const direct: ResolvedStreams = { streams: [url], fromPlaylist: false };
  if (!isPlayableStreamUrl(url) || !shouldInspectStream(url)) {
    return direct;
  }
  const signal = deadline(
    options.signal,
    options.timeoutMs ?? PLAYLIST_TIMEOUT_MS
  );
  const maxBytes = options.maxBytes ?? PLAYLIST_MAX_BYTES;
  const hint = playlistFormatFromUrl(url);
  let fetched: Fetched | 'media';
  try {
    fetched = await fetchPlaylist(
      url,
      hint,
      options.fetchImpl,
      hint
        ? signal
        : deadline(signal, options.probeTimeoutMs ?? PLAYLIST_PROBE_TIMEOUT_MS),
      maxBytes
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw abortReason(options.signal);
    }
    if (error instanceof PlaylistError && !error.retryable) {
      throw error;
    }
    if (!hint) {
      // Not named as a playlist and could not be checked: play it as before.
      return direct;
    }
    throw error;
  }
  if (fetched === 'media') {
    return direct;
  }
  const entries = playlistEntries(fetched.body, fetched.base);
  if (entries.hls) {
    throw new PlaylistError(PLAYLIST_HLS);
  }
  const state: Walk = {
    fetchImpl: options.fetchImpl,
    signal,
    maxBytes,
    budget: Math.max(1, options.maxEntries ?? PLAYLIST_MAX_ENTRIES),
    seen: new Set([keyOf(url), keyOf(fetched.base)]),
    streams: [],
    unreachable: false,
    hls: false,
    tooLarge: false,
  };
  await walk(entries.urls, 1, state);
  if (options.signal?.aborted) {
    throw abortReason(options.signal);
  }
  if (state.streams.length > 0) {
    return { streams: state.streams, fromPlaylist: true };
  }
  if (state.unreachable || signal.aborted) {
    throw new PlaylistError(PLAYLIST_UNREACHABLE);
  }
  if (state.hls) {
    throw new PlaylistError(PLAYLIST_HLS);
  }
  if (state.tooLarge) {
    throw new PlaylistError(PLAYLIST_TOO_LARGE);
  }
  throw new PlaylistError(PLAYLIST_NO_STREAM);
}
