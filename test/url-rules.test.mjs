// One station address, every rule that reads it. A stream URL reaches the
// extension as a Radio-Browser record (`url_resolved`), a click response, a
// playlist entry, and a stored favorite or play message; the rules for each
// are written in different places. This differential test feeds the same
// text to all of them and fails when they disagree. It is the port of
// ShoutKit iOS's `url-rules` fuzz target (cascadiacollections/shoutkit#331),
// seeded with that target's minimized inputs (fixtures/url-rules/).
//
// FC_RUNS=200000 npm test searches longer.
import { expect } from 'chai';
import * as fc from 'fast-check';
import { readFileSync, readdirSync } from 'node:fs';
import { domainToUnicode } from 'node:url';

import { entryUrl, playlistEntries } from '../app/scripts/playlist.ts';
import { parseClickUrl } from '../app/scripts/radio-browser.ts';
import {
  isPlayableStreamUrl,
  mapStation,
  stationFromUnknown,
} from '../app/scripts/stations.ts';

const RUNS = Number(process.env.FC_RUNS ?? 200);
const BASE = 'https://radio.example/listen/station.pls';

const corpusDir = new URL('./fixtures/url-rules/', import.meta.url);
const iosCorpus = readdirSync(corpusDir).flatMap(name =>
  readFileSync(new URL(name, corpusDir), 'utf8').split(/\r\n|\r|\n/)
);

// The six classes shoutkit#331 found, written out, plus their neighbours.
const seeds = [
  'https://xn--a.example/live.mp3',
  'http://xn--/stream',
  'https://xn--l(-0fu/',
  'https://xn--bcher-kva.example/live',
  'https://radio／example/live',
  'https://user＠radio.example/live',
  'https://radio℀example/live',
  'http://%40',
  'https://radio%40.example/live',
  'http://İ%6B',
  'http://%41.example/live',
  'http://a%2Eb/live',
  'http://1.﻿',
  'http://1.﻿/live',
  'http://:%90:@i',
  'https://user:pw%90@ice.example/live',
  'https://us%90er@ice.example/live',
  'http://@ice.example/live',
  'http://:@ice.example/live',
  'http://[2001:db8::1]:8000/live',
  'http://[fe80::1%25en0]:8000/live',
  'http:ice.example/live',
  'http:\\\\ice.example/live',
  '//%41.example/live',
];

const tokens = [
  'http://',
  'https://',
  'HTTP://',
  'http:',
  '//',
  '/',
  '\\',
  '@',
  ':',
  ':@',
  'user:pass@',
  ':8000',
  ':65536',
  '[',
  ']',
  '[::1]',
  '[fe80::1%25en0]',
  '127.0.0.1',
  '0x7f.1',
  '1.',
  'xn--',
  'xn--a',
  'xn--bcher-kva',
  'xn--l(-0fu',
  'bücher',
  'İ',
  'example',
  '.example',
  '.',
  '%',
  '%00',
  '%25',
  '%2E',
  '%2F',
  '%40',
  '%41',
  '%6B',
  '%90',
  '%E2%80%8B',
  '﻿',
  '／',
  '＠',
  '．',
  '。',
  '℀',
  '​',
  '­',
  ' ',
  '�',
  '?',
  '#',
  '=',
  'live.mp3',
  'listen.pls',
  'live.m3u8',
];

const soup = fc
  .array(
    fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom(...tokens) },
      { weight: 1, arbitrary: fc.string({ maxLength: 4, unit: 'grapheme' }) },
      { weight: 1, arbitrary: fc.string({ maxLength: 3, unit: 'binary' }) }
    ),
    { maxLength: 12 }
  )
  .map(parts => parts.join(''));

/** A token soup that starts like a station address most of the time. */
const address = fc.oneof(
  { weight: 1, arbitrary: fc.constantFrom(...seeds, ...iosCorpus) },
  {
    weight: 4,
    arbitrary: fc
      .tuple(fc.constantFrom('http://', 'https://', 'HTTP://', 'http:'), soup)
      .map(([scheme, rest]) => scheme + rest),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom(...seeds, ...iosCorpus), soup, fc.nat(60))
      .map(([seed, rest, at]) => seed.slice(0, at) + rest + seed.slice(at)),
  },
  { weight: 1, arbitrary: soup }
);

function stored(text) {
  return (
    stationFromUnknown({ id: 'a', name: 'A', streamUrl: text })?.streamUrl ??
    null
  );
}

function directory(text) {
  return (
    mapStation({ stationuuid: 'a', name: 'A', url_resolved: text })
      ?.streamUrl ?? null
  );
}

function click(text) {
  try {
    return parseClickUrl(JSON.stringify({ url: text }));
  } catch {
    return null;
  }
}

const hls = text => {
  try {
    return new URL(text).pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
};

/** The host as the address writes it, before any decoding or IDNA. */
function writtenHost(text) {
  const match = /^[a-z][a-z0-9+.-]*:[/\\]*([^/\\?#]*)/i.exec(text);
  if (!match) return null;
  const authority = match[1] ?? '';
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  return host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1)
    : host.split(':')[0];
}

/**
 * Every rule that reads `text` agrees with every other, and whatever is
 * accepted is a URL the next reader takes as itself. Throws on a split.
 */
function checkAgreement(text) {
  const trimmed = text.trim();
  if (!trimmed) return;

  const entry = entryUrl(trimmed, BASE);
  if (entry !== null) {
    // What a playlist hands the player can be saved, listed and reported,
    // and reads back as itself (shoutkit-android#391's property).
    expect(new URL(entry).href, `entry ${JSON.stringify(trimmed)}`).to.equal(
      entry
    );
    expect(
      entryUrl(entry, BASE),
      `entry again ${JSON.stringify(entry)}`
    ).to.equal(entry);
    expect(isPlayableStreamUrl(entry)).to.equal(true);
    if (!hls(entry)) {
      expect(
        stored(entry),
        `favorite of entry ${JSON.stringify(entry)}`
      ).to.equal(entry);
      expect(
        directory(entry),
        `directory of entry ${JSON.stringify(entry)}`
      ).to.equal(entry);
    }
    expect(click(entry), `click of entry ${JSON.stringify(entry)}`).to.equal(
      entry
    );
  }

  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.length > 2000) return;

  // An absolute address: the favorite, directory and click rules all read
  // the text as it is, and must agree with the stream rule.
  const playable = isPlayableStreamUrl(trimmed);
  const label = JSON.stringify(trimmed);
  expect(click(trimmed) !== null, `click ${label}`).to.equal(playable);
  if (!hls(trimmed)) {
    expect(stored(trimmed) !== null, `favorite ${label}`).to.equal(playable);
    expect(directory(trimmed) !== null, `directory ${label}`).to.equal(
      playable
    );
  }
  if (playable) {
    const url = new URL(trimmed);
    expect(url.username, `user ${label}`).to.equal('');
    expect(url.password, `password ${label}`).to.equal('');
    expect(url.hostname, `host ${label}`).to.not.equal('');
    // shoutkit#331's policy: a host is written without percent escapes or
    // a byte-order mark, and its punycode decodes (Node's parser refuses
    // `xn--a`; Chrome's keeps it, so the extension checks it itself).
    expect(writtenHost(trimmed) ?? '', `written host ${label}`).to.not.match(
      /[%\uFEFF]/
    );
    for (const part of url.hostname.split('.')) {
      if (/^xn--/i.test(part)) {
        expect(domainToUnicode(part), `punycode ${label}`).to.not.equal('');
      }
    }
    // Its normalized form is accepted too, so saving it changes nothing.
    expect(isPlayableStreamUrl(url.href), `href ${label}`).to.equal(true);
  }
  if (entry !== null) {
    expect(playable, `entry but not playable ${label}`).to.equal(true);
    expect(entry).to.equal(new URL(trimmed).href);
  } else if (playable && !/[\s<>"'`\\]/.test(trimmed)) {
    expect.fail(`a playlist drops ${label}, which a favorite keeps`);
  }

  // The same entry inside each playlist format.
  if (entry !== null && !/[&\]]/.test(trimmed)) {
    for (const body of [
      `#EXTM3U\n${trimmed}\n`,
      `[playlist]\nFile1=${trimmed}\nNumberOfEntries=1\n`,
      `<playlist><trackList><track><location>${trimmed}</location></track></trackList></playlist>`,
    ]) {
      expect(playlistEntries(body, BASE).urls, body).to.deep.equal([entry]);
    }
  }
}

describe('URL rules agree (shoutkit#331 url-rules)', function () {
  this.timeout(0);

  it('agree on the iOS corpus and the six #331 classes', () => {
    for (const text of [...seeds, ...iosCorpus]) {
      checkAgreement(text);
    }
  });

  it('agree on generated addresses', async () => {
    await fc.assert(fc.property(address, checkAgreement), { numRuns: RUNS });
  });
});
