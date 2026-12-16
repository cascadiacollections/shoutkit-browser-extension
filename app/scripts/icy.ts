import { parseCount } from './numbers';

export interface IcyTrack {
  title: string;
  artist: string;
}

const MAX_METAINT = 64 * 1024;

function isSeparator(character: string): boolean {
  return character === ';' || character === ',' || /\s/.test(character);
}

function isKeyCharacter(character: string): boolean {
  return /^[A-Za-z0-9_]$/.test(character);
}

/** Nested dialects go one level deep; this only stops a pathological block. */
const MAX_NESTING_DEPTH = 4;

/** Keys that are wire format even as the only field in a block. */
const SINGLE_FIELD_KEYS = new Set([
  'streamtitle',
  'streamurl',
  'title',
  'artist',
  'album',
  'text',
]);

/** Fields that bundle "Artist - Title", in priority order. */
const COMBINED_TITLE_KEYS = ['streamtitle', 'text'];

/** Triton Digital ad-break cues: they describe the break, not a song. */
const AD_CUE_MARKERS = new Set(['spot block start', 'spot block end']);

/**
 * `=` alone is allowed (`E=MC²`), but `="` or `='` left in a title is wire
 * format that did not decompose, and is not shown.
 */
const SOUP_MARKERS = ['="', "='"];

/**
 * True at the end of the block, or where the next `key=` field starts after
 * any separators. Dialects separate fields with `;`, `,` or a bare space
 * (Triton cue metadata), so this looks for the structure, not one character.
 */
function looksLikeFieldBoundary(text: string, index: number): boolean {
  let cursor = index;
  while (cursor < text.length && isSeparator(text.charAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return true;
  }
  let keyEnd = cursor;
  while (keyEnd < text.length && isKeyCharacter(text.charAt(keyEnd))) {
    keyEnd += 1;
  }
  return keyEnd !== cursor && text.charAt(keyEnd) === '=';
}

/** `;` is ICY's field terminator: a quote before one always ends the value. */
const QUOTE_THEN_TERMINATOR = /\s*;/y;

/**
 * Index of the quote that ends a value. An apostrophe inside a title
 * (`Don't Stop`, `Guns N' Roses`) is kept because no field break follows it.
 */
function findClosingQuote(text: string, from: number, quote: string): number {
  let search = from;
  while (search < text.length) {
    const index = text.indexOf(quote, search);
    if (index === -1) {
      return -1;
    }
    QUOTE_THEN_TERMINATOR.lastIndex = index + 1;
    if (
      QUOTE_THEN_TERMINATOR.test(text) ||
      looksLikeFieldBoundary(text, index + 1)
    ) {
      return index;
    }
    search = index + 1;
  }
  return -1;
}

/**
 * Lower-cased fields, or null when the text is not wire format: it does not
 * start with `key=`, or it is one field whose key means nothing on its own
 * (`E=MC² - Song`).
 */
function splitFields(raw: string): Map<string, string> | null {
  const fields = new Map<string, string>();
  let cursor = 0;
  while (cursor < raw.length) {
    while (cursor < raw.length && isSeparator(raw.charAt(cursor))) {
      cursor += 1;
    }
    if (cursor >= raw.length) {
      break;
    }
    const equals = raw.indexOf('=', cursor);
    if (equals === -1 && fields.size > 0) {
      // Trailing text after the last field (`StreamTitle='…';x`): keep
      // what was read.
      break;
    }
    if (equals <= cursor) {
      return null;
    }
    const key = raw.slice(cursor, equals).trim().toLowerCase();
    if (!/^[a-z0-9_]+$/.test(key)) {
      return null;
    }
    cursor = equals + 1;
    const quote = raw.charAt(cursor);
    if (quote === "'" || quote === '"') {
      cursor += 1;
      const close = findClosingQuote(raw, cursor, quote);
      if (close === -1) {
        fields.set(key, raw.slice(cursor));
        break;
      }
      fields.set(key, raw.slice(cursor, close));
      cursor = close + 1;
    } else {
      // An unquoted value can hold spaces and commas of its own
      // (`StreamTitle=Earth, Wind & Fire - September;`). It ends only at a
      // `;` or `,` that starts another field, or at the end. Ending it at the
      // first space showed `Earth` as the song.
      let end = cursor;
      while (end < raw.length) {
        const character = raw.charAt(end);
        if (
          (character === ';' || character === ',') &&
          looksLikeFieldBoundary(raw, end + 1)
        ) {
          break;
        }
        end += 1;
      }
      fields.set(key, raw.slice(cursor, end));
      cursor = end;
    }
  }
  if (fields.size === 0) {
    return null;
  }
  if (
    fields.size < 2 &&
    ![...fields.keys()].some(key => SINGLE_FIELD_KEYS.has(key))
  ) {
    return null;
  }
  return fields;
}

/**
 * Split at the first " - " of the untrimmed value: trimming first turned an
 * empty-artist value (` - Title`, which also hides nested cue blocks) into
 * the title `- Title`.
 */
function splitArtistTitle(value: string): IcyTrack {
  const separator = value.indexOf(' - ');
  if (separator === -1) {
    return { title: value.trim(), artist: '' };
  }
  return {
    title: value.slice(separator + 3).trim(),
    artist: value.slice(0, separator).trim(),
  };
}

function hasSoup(value: string): boolean {
  return SOUP_MARKERS.some(marker => value.includes(marker));
}

function trackOrNull(track: IcyTrack): IcyTrack | null {
  return track.title || track.artist ? track : null;
}

function parseLayer(raw: string, depth: number): IcyTrack | null {
  if (depth >= MAX_NESTING_DEPTH) {
    return null;
  }
  const fields = splitFields(raw);
  if (fields) {
    // A combined field can hold another layer of wire format (iHeart wraps a
    // Triton cue block in StreamTitle).
    for (const key of COMBINED_TITLE_KEYS) {
      const combined = fields.get(key);
      if (combined !== undefined) {
        return parseLayer(combined, depth + 1);
      }
    }
    if (fields.has('title') || fields.has('artist')) {
      const track = {
        title: (fields.get('title') ?? '').trim(),
        artist: (fields.get('artist') ?? '').trim(),
      };
      // `title=Song='x`: a split field can carry soup too.
      if (hasSoup(track.title) || hasSoup(track.artist)) {
        return null;
      }
      return trackOrNull(track);
    }
    // Wire format with no title in it (a cue's TrackId and length): hide it.
    return null;
  }
  const track = splitArtistTitle(raw);
  // Checked before the empty-title return: `StreamTitle='Ada='x - ';` left
  // `Ada='x` as the artist with no title.
  if (hasSoup(track.artist)) {
    return null;
  }
  if (!track.title) {
    return trackOrNull(track);
  }
  // A leading " - " hid a nested block from splitFields; check the title.
  if (splitFields(track.title)) {
    return parseLayer(track.title, depth + 1);
  }
  if (!track.artist && AD_CUE_MARKERS.has(track.title.toLowerCase())) {
    return null;
  }
  if (hasSoup(track.title)) {
    return null;
  }
  return track;
}

/**
 * Classic ICY (`StreamTitle='Artist - Song';`), already-split `title` /
 * `artist` pairs, Triton `text="Artist - Song"` cues, and iHeart's cue block
 * nested inside StreamTitle. Anything that does not carry a title is ignored
 * so cue metadata is not shown as the song. Follows the Android and iOS
 * ShoutKit parsers.
 */
export function parseIcyMetadataBlock(raw: string): IcyTrack | null {
  const trimmed = raw.replace(/\0/g, '').trim();
  if (!trimmed) {
    return null;
  }
  return parseLayer(trimmed, 0);
}

/**
 * ICY never named an encoding. Newer servers send UTF-8; many still send
 * Latin-1 or Windows-1252, which UTF-8 decoding turned into U+FFFD
 * (`Sólstöður` became `S�lst��ur`). Valid UTF-8 is almost never accidental, so
 * try it strictly first. Windows-1252 maps every byte, so it cannot fail.
 */
export function decodeIcyText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Pull the first metadata frame out of an ICY byte stream. */
export function extractIcyMetadata(
  buffer: Uint8Array,
  metaint: number
): string | null {
  if (!Number.isInteger(metaint) || metaint <= 0 || metaint > MAX_METAINT) {
    return null;
  }
  if (buffer.length < metaint + 1) {
    return null;
  }
  const length = (buffer[metaint] ?? 0) * 16;
  if (length === 0) {
    return null;
  }
  const start = metaint + 1;
  if (buffer.length < start + length) {
    return null;
  }
  return decodeIcyText(buffer.subarray(start, start + length));
}

function concatChunks(
  chunks: readonly Uint8Array[],
  received: number
): Uint8Array {
  const buffer = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return buffer;
}

/**
 * Open the stream just long enough to read one ICY title, then cancel.
 * Playback uses a separate audio element; this request is not the one
 * the listener hears.
 */
export async function sniffIcyTitle(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<IcyTrack | null> {
  if (!isHttpUrl(url)) {
    return null;
  }
  const init: RequestInit = {
    headers: { 'Icy-MetaData': '1' },
  };
  if (signal) {
    init.signal = signal;
  }
  const response = await fetchImpl(url, init);
  const metaint = parseCount(response.headers.get('icy-metaint'));
  if (
    !response.ok ||
    !response.body ||
    metaint === null ||
    metaint <= 0 ||
    metaint > MAX_METAINT
  ) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  // `needed` is at most metaint + 1 + 255 * 16, so this loop is bounded. A
  // cap on `received` used to be checked before it, and one large read that
  // already held the whole frame was refused.
  const pullUntil = async (needed: number): Promise<Uint8Array | null> => {
    while (received < needed) {
      const next = await reader.read();
      if (next.done || !next.value) {
        return null;
      }
      chunks.push(next.value);
      received += next.value.length;
    }
    return concatChunks(chunks, received);
  };
  try {
    const head = await pullUntil(metaint + 1);
    if (!head) {
      return null;
    }
    const metadataLength = (head[metaint] ?? 0) * 16;
    if (metadataLength === 0) {
      return null;
    }
    const frame = await pullUntil(metaint + 1 + metadataLength);
    if (!frame) {
      return null;
    }
    const raw = extractIcyMetadata(frame, metaint);
    return raw ? parseIcyMetadataBlock(raw) : null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}
