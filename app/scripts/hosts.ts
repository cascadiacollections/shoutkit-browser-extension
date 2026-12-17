// Host rules shared by every place a station's stream URL is accepted: the
// directory, click responses, playlist entries and stored favorites. They
// match ShoutKit iOS (cascadiacollections/shoutkit#331) and shoutkit-android,
// so a stream one client plays, the others play too.

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 0x80;
const MAX_CODE_POINT = 0x10ffff;

function adapt(delta: number, points: number, first: boolean): number {
  let scaled = first ? Math.floor(delta / DAMP) : delta >> 1;
  scaled += Math.floor(scaled / points);
  let k = 0;
  while (scaled > ((BASE - T_MIN) * T_MAX) >> 1) {
    scaled = Math.floor(scaled / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * scaled) / (scaled + SKEW));
}

function digitOf(code: number): number {
  if (code >= 0x30 && code <= 0x39) {
    return code - 22;
  }
  if (code >= 0x41 && code <= 0x5a) {
    return code - 0x41;
  }
  if (code >= 0x61 && code <= 0x7a) {
    return code - 0x61;
  }
  return BASE;
}

/** RFC 3492 decoding of a label without its `xn--`, or null. */
export function decodePunycode(input: string): number[] | null {
  const delimiter = input.lastIndexOf('-');
  const output: number[] = [];
  for (let index = 0; index < Math.max(delimiter, 0); index += 1) {
    const code = input.charCodeAt(index);
    if (code >= 0x80) {
      return null;
    }
    output.push(code);
  }
  let n = INITIAL_N;
  let bias = INITIAL_BIAS;
  let i = 0;
  for (let index = delimiter > 0 ? delimiter + 1 : 0; index < input.length;) {
    const old = i;
    let weight = 1;
    for (let k = BASE; ; k += BASE) {
      if (index >= input.length) {
        return null;
      }
      const digit = digitOf(input.charCodeAt(index));
      index += 1;
      if (digit >= BASE) {
        return null;
      }
      i += digit * weight;
      if (i > MAX_CODE_POINT * (output.length + 1)) {
        return null;
      }
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
      if (digit < t) {
        break;
      }
      weight *= BASE - t;
    }
    const points = output.length + 1;
    bias = adapt(i - old, points, old === 0);
    n += Math.floor(i / points);
    i %= points;
    if (n > MAX_CODE_POINT || (n >= 0xd800 && n <= 0xdfff)) {
      return null;
    }
    output.splice(i, 0, n);
    i += 1;
  }
  return output;
}

/**
 * Whether an `xn--` label names a real internationalized label: its
 * punycode decodes, and the URL parser turns the decoded text back into the
 * same label. That leaves the IDNA rules (which code points a host may hold,
 * how it is written) to the browser that will open the stream.
 *
 * Chrome keeps `xn--a` (U+0080) and `xn--` as written and would send them
 * to DNS; ShoutKit iOS and Android refuse them, and so does Node's URL
 * parser, which runs this extension's tests. A label that decodes to
 * something odd, such as `xn--l(-0fu` (`l(₩`), still passes, as it does on
 * iOS. A label that starts `xn--xn--` is refused: Chrome takes
 * `xn--xn---9ia` (`¿xn--`, typed as `http://¿xn--`) and Node's parser does
 * not, so without this the same address passed in the browser and failed in
 * the tests.
 */
export function isDecodableAceLabel(label: string): boolean {
  const ace = label.toLowerCase();
  const body = ace.slice(4);
  if (body.startsWith('xn--')) {
    return false;
  }
  const decoded = decodePunycode(body);
  if (!decoded || decoded.length === 0) {
    return false;
  }
  try {
    return (
      new URL(`http://${String.fromCodePoint(...decoded)}/`).hostname === ace
    );
  } catch {
    return false;
  }
}

/**
 * Whether a parsed URL's host name is one a station may use. An IP literal
 * passes. A name may not hold `%`: Chrome maps U+00A0 and other spaces to a
 * space and writes it `%20` (`http://\u00A0/` has the host `%20`), where
 * Node's parser refuses it. Nor may it hold a quote or backtick, which IDNA
 * makes of full-width ones (`http://＂` is `http://"/`) and which a
 * playlist entry may not contain. Every `xn--` label must decode.
 */
export function hasValidHostName(hostname: string): boolean {
  if (!hostname) {
    return false;
  }
  if (hostname.startsWith('[')) {
    return true;
  }
  if (/[%"'`]/.test(hostname)) {
    return false;
  }
  return hostname
    .split('.')
    .every(label => !/^xn--/i.test(label) || isDecodableAceLabel(label));
}

/**
 * The host and port as `text` writes them, before the URL parser decodes or
 * maps anything; `null` when `text` names no host of its own (a path).
 * Follows the WHATWG URL rules for http(s): any run of `/` and `\` after the
 * scheme, the authority up to the next `/`, `\`, `?` or `#`, and userinfo up
 * to its last `@`.
 */
export function writtenHost(text: string): string | null {
  // The URL parser strips C0 controls and spaces from the ends, and tabs
  // and line breaks from anywhere.
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  while (end > start && text.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }
  const value = text.slice(start, end).replace(/[\t\n\r]/g, '');
  const match = /^(?:[a-z][a-z0-9+.-]*:)?([/\\]*)([^/\\?#]*)/i.exec(value);
  if (!match) {
    return null;
  }
  const schemed = /^[a-z][a-z0-9+.-]*:/i.test(value);
  if (!schemed && (match[1] ?? '').length < 2) {
    return null;
  }
  const authority = match[2] ?? '';
  return authority.slice(authority.lastIndexOf('@') + 1);
}

/**
 * Whether the host `text` writes is the one it names. A percent escape in a
 * host (`http://%41.example`, `http://İ%6B`) is decoded by browsers into
 * another name, and ShoutKit iOS and Android refuse it; no real station
 * address has one. A U+FEFF (byte-order mark) in a host is dropped by IDNA,
 * so `http://1.\uFEFF/live` named `0.0.0.1`; iOS refuses it too. Trimmed
 * from the ends of the text, a BOM is padding, as it is everywhere else.
 * IPv6 zones (`%25en0`), which iOS allows, are refused by every browser.
 * An IPv6 literal is written alone: Chrome drops a soft hyphen or zero-width
 * space beside the brackets (`http://[::1]\u00AD`) and Node's parser does
 * not.
 */
export function hasPlainWrittenHost(text: string): boolean {
  const host = writtenHost(text);
  if (host === null) {
    return true;
  }
  if (/[%\uFEFF]/.test(host)) {
    return false;
  }
  return !/[[\]]/.test(host) || /^\[[0-9A-Fa-f:.]+\](?::[0-9]*)?$/.test(host);
}
