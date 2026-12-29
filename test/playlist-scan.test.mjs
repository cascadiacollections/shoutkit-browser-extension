// The XSPF and ASX tag scans: they must match exactly what #287's regular
// expressions matched, and run in linear time on hostile bodies. The old
// parsers are kept below, unchanged, as the reference the new ones are
// compared against.
import { expect } from 'chai';
import * as fc from 'fast-check';

import {
  PLAYLIST_MAX_BYTES,
  decodeXmlText,
  parseAsx,
  parseM3u,
  parsePls,
  parseXspf,
  playlistEntries,
} from '../app/scripts/playlist.ts';

const RUNS = Number(process.env.FC_RUNS ?? 200);
const BASE = 'https://pl.example/dir/list.asx';
/** Generous: the linear parsers take about 1 ms on these bodies. */
const BUDGET_MS = 200;

// ---- #287's parsers, as merged (reference only) ----

function legacyStripXmlComments(text) {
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

function legacyUnwrapCdata(text) {
  const trimmed = text.trim();
  const match = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(trimmed);
  return match ? (match[1] ?? '') : decodeXmlText(trimmed);
}

function legacyParseXspf(text) {
  const body = legacyStripXmlComments(text);
  const trackList = body.search(/<trackList[\s>]/i);
  const tracks = trackList === -1 ? body : body.slice(trackList);
  const open = /<location(?:\s[^>]{0,200})?>/gi;
  const close = /<\/location\s*>/gi;
  const urls = [];
  for (;;) {
    const start = open.exec(tracks);
    if (!start) {
      break;
    }
    close.lastIndex = open.lastIndex;
    const end = close.exec(tracks);
    if (!end) {
      break;
    }
    const url = legacyUnwrapCdata(tracks.slice(open.lastIndex, end.index));
    if (url) {
      urls.push(url);
    }
    open.lastIndex = close.lastIndex;
  }
  return urls;
}

function legacyParseAsx(text) {
  const body = legacyStripXmlComments(text);
  const tag = /<(?:ref|entryref)\s([^>]{0,2000})>/gi;
  const urls = [];
  for (let match = tag.exec(body); match; match = tag.exec(body)) {
    const attributes = match[1] ?? '';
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

// ---- helpers ----

/** `pattern` repeated to exactly `bytes` characters. */
function repeatTo(pattern, bytes = PLAYLIST_MAX_BYTES) {
  return pattern.repeat(Math.ceil(bytes / pattern.length)).slice(0, bytes);
}

function elapsedMs(run) {
  const started = performance.now();
  run();
  return performance.now() - started;
}

const xml = value =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

describe('playlist tag scans', function () {
  describe('match the #287 regular expressions', function () {
    it('ends an ASX tag at the first >, at most 2000 characters on', function () {
      // The attributes, from after `<ref ` up to `>`, are `length` long.
      const tag = length => `<ref href=u ${'a'.repeat(length - 7)}>`;
      for (const length of [1999, 2000, 2001, 2002]) {
        expect(parseAsx(tag(length)), String(length)).to.deep.equal(
          legacyParseAsx(tag(length))
        );
      }
      expect(parseAsx(tag(2000))).to.deep.equal(['u']);
      expect(parseAsx(tag(2001))).to.deep.equal([]);
    });

    it('skips a tag start inside a matched ASX tag', function () {
      // One tag, up to the first `>`; the inner `<ref ` is not read again.
      const text = '<ref href=a <ref href=b><entryref href=next>';
      expect(parseAsx(text)).to.deep.equal(['a', 'next']);
      expect(parseAsx(text)).to.deep.equal(legacyParseAsx(text));
    });

    it('moves past an ASX tag start whose > is too far away', function () {
      for (const run of [1985, 1986, 1987, 2001]) {
        const text = `<ref ${'a'.repeat(run)}<ref href=late>`;
        expect(parseAsx(text), String(run)).to.deep.equal(legacyParseAsx(text));
      }
      // The first tag runs past 2000 characters; the second one is read.
      expect(parseAsx(`<ref ${'a'.repeat(1990)}<ref href=late>`)).to.deep.equal(
        ['late']
      );
      expect(parseAsx('<ref href=x')).to.deep.equal([]);
    });

    it('ends an XSPF location tag at the first >, at most 200 characters on', function () {
      for (const length of [199, 200, 201]) {
        const text = `<trackList><location ${'a'.repeat(length)}>u</location>`;
        expect(parseXspf(text), String(length)).to.deep.equal(
          legacyParseXspf(text)
        );
      }
      expect(
        parseXspf(`<location ${'a'.repeat(199)}>u</location>`)
      ).to.deep.equal(['u']);
      expect(
        parseXspf(`<location ${'a'.repeat(201)}>u</location>`)
      ).to.deep.equal([]);
      expect(
        parseXspf('<locationx>u</location><location>v</location>')
      ).to.deep.equal(['v']);
    });

    const asxName = fc.constantFrom(
      'ref',
      'REF',
      'Ref',
      'entryref',
      'ENTRYREF',
      'EntryRef'
    );
    const space = fc.constantFrom(' ', '\t', '\n', '\r\n', '  ', ' ');
    const url = fc.webUrl({ withQueryParameters: true, withFragments: true });
    // Sometimes just inside or outside a tag's length limit.
    const padding = limit =>
      fc.oneof(
        { weight: 4, arbitrary: fc.constant(0) },
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: limit - 30, max: limit + 10 })
      );
    const href = fc
      .tuple(
        fc.constantFrom('href', 'HREF', 'Href'),
        fc.constantFrom('', ' '),
        fc.constantFrom('', ' ', '\t'),
        fc.constantFrom('"', "'", ''),
        url
      )
      .map(
        ([name, before, after, quote, value]) =>
          `${name}${before}=${after}${quote}${quote ? xml(value) : value.replaceAll('&', '&amp;').replaceAll('>', '%3E').replaceAll("'", '%27').replaceAll('"', '%22')}${quote}`
      );
    const asxRef = fc
      .tuple(
        asxName,
        space,
        href,
        padding(2000),
        fc.boolean(),
        fc.constantFrom('/>', ' />', '></ref>', '>')
      )
      .map(([name, sp, attr, pad, padFirst, end]) => {
        const extra = pad > 0 ? `title="${'t'.repeat(pad)}"` : '';
        const attrs = padFirst ? [extra, attr] : [attr, extra];
        return `<${name}${sp}${attrs.filter(Boolean).join(sp)}${end}`;
      });
    const asxEntry = fc
      .tuple(
        asxRef,
        fc.constantFrom('', '<title>A &amp; B</title>'),
        fc.constantFrom('plain', 'entry', 'comment')
      )
      .map(([ref, title, wrap]) => {
        if (wrap === 'comment') {
          return `<!-- ${ref} -->`;
        }
        return wrap === 'entry' ? `<entry>${title}${ref}</entry>` : ref;
      });
    const asxDocument = fc
      .tuple(
        fc.constantFrom('', '﻿', '<?xml version="1.0"?>\n'),
        fc.constantFrom('<asx version="3.0">', '<ASX VERSION="3.0">'),
        fc.array(asxEntry, { maxLength: 12 }),
        space
      )
      .map(
        ([head, open, entries, sp]) =>
          `${head}${open}${sp}${entries.join(sp)}${sp}</asx>`
      );

    it('reads random well-formed ASX the same as #287', async function () {
      await fc.assert(
        fc.property(asxDocument, text => {
          expect(parseAsx(text)).to.deep.equal(legacyParseAsx(text));
        }),
        { numRuns: RUNS }
      );
    });

    const location = fc
      .tuple(
        fc.constantFrom('location', 'LOCATION', 'Location'),
        padding(200),
        url,
        fc.constantFrom('plain', 'cdata', 'spaced'),
        fc.constantFrom('', ' ', '\n')
      )
      .map(([name, pad, value, style, closeSpace]) => {
        const attrs = pad > 0 ? ` ${'a'.repeat(pad - 1)}` : '';
        const content =
          style === 'cdata'
            ? `<![CDATA[${value}]]>`
            : style === 'spaced'
              ? `\n  ${xml(value)}\n`
              : xml(value);
        return `<${name}${attrs}>${content}</${name}${closeSpace}>`;
      });
    const xspfDocument = fc
      .tuple(
        fc.constantFrom('', '<location>https://pl.example/own.xspf</location>'),
        fc.array(
          fc
            .tuple(location, fc.boolean())
            .map(([loc, commented]) =>
              commented
                ? `<!-- <track>${loc}</track> -->`
                : `<track>${loc}</track>`
            ),
          { maxLength: 10 }
        )
      )
      .map(
        ([own, tracks]) =>
          `<?xml version="1.0"?><playlist version="1">${own}<trackList>${tracks.join('\n')}</trackList></playlist>`
      );

    it('reads random well-formed XSPF the same as #287', async function () {
      await fc.assert(
        fc.property(xspfDocument, text => {
          expect(parseXspf(text)).to.deep.equal(legacyParseXspf(text));
        }),
        { numRuns: RUNS }
      );
    });

    // Tag pieces, long runs that straddle the limits, and noise.
    const soupToken = fc.constantFrom(
      '<ref ',
      '<REF\t',
      '<entryref ',
      '<ref',
      'ref ',
      'href=',
      'HREF = "',
      "href='",
      'http://a.example/s',
      '<location',
      '<location ',
      '<LOCATION>',
      '</location>',
      '</location >',
      '<trackList>',
      '<![CDATA[',
      ']]>',
      '<!--',
      '-->',
      '&amp;',
      '&#x41;',
      '"',
      "'",
      '>',
      '/>',
      ' ',
      '\n',
      ' ',
      'a'.repeat(190),
      'a'.repeat(1990)
    );
    const soup = fc
      .array(
        fc.oneof(
          { weight: 4, arbitrary: soupToken },
          fc.string({ maxLength: 8 })
        ),
        {
          maxLength: 80,
        }
      )
      .map(parts => parts.join(''));

    it('reads any tag soup the same as #287', async function () {
      await fc.assert(
        fc.property(soup, text => {
          expect(parseAsx(text)).to.deep.equal(legacyParseAsx(text));
          expect(parseXspf(text)).to.deep.equal(legacyParseXspf(text));
        }),
        { numRuns: RUNS }
      );
    });
  });

  describe('time on hostile bodies', function () {
    // Shapes that make a backtracking or bounded-repeat regex rescan: tag
    // starts with no end, long whitespace runs, unclosed comments, CDATA
    // and references.
    const hostile = {
      pls: [
        'File1=',
        'file1' + ' '.repeat(500),
        ' '.repeat(200) + 'file',
        '[playlist]\n',
        'a'.repeat(31) + '\n',
        '\r',
        ' ',
      ],
      m3u: ['#EXT-X-', ' \t'.repeat(100) + '#EXT', '#EXTM3U\n', '\r', ' '],
      xspf: [
        '<location ',
        '<location>',
        '<location ' + 'a'.repeat(195),
        '</location ',
        '<trackList><location>x</location' + ' '.repeat(1000),
        '<trackList',
        '<!--',
        '<![CDATA[',
        '&#x1;',
      ],
      asx: [
        '<ref ',
        '<entryref ',
        '<REF\t',
        '<ref href=',
        '<ref href="',
        '<ref ' + ' href  \t'.repeat(200) + '>',
        '<ref ' + 'a'.repeat(1990),
        '<!--',
        '&#x',
      ],
    };
    const parsers = {
      pls: parsePls,
      m3u: parseM3u,
      xspf: parseXspf,
      asx: parseAsx,
    };

    for (const [format, patterns] of Object.entries(hostile)) {
      it(`parses hostile 64 KiB ${format.toUpperCase()} in under ${BUDGET_MS} ms`, function () {
        const parse = parsers[format];
        for (const pattern of patterns) {
          const text = repeatTo(pattern);
          const label = `${format} on ${JSON.stringify(pattern.slice(0, 24))}`;
          expect(
            elapsedMs(() => parse(text)),
            label
          ).to.be.below(BUDGET_MS);
          expect(
            elapsedMs(() => playlistEntries(text, BASE)),
            `entries: ${label}`
          ).to.be.below(BUDGET_MS);
        }
      });
    }

    it('scans ASX and XSPF tags in linear time', function () {
      // 16 times the cap, so a per-tag rescan shows: #287's ASX regex took
      // about 0.8 s here on a desktop CPU, the scan about 2 ms.
      for (const [parse, pattern] of [
        [parseAsx, '<ref '],
        [parseAsx, '<entryref\t'],
        [parseXspf, '<location '],
      ]) {
        const text = repeatTo(pattern, 16 * PLAYLIST_MAX_BYTES);
        expect(
          elapsedMs(() => parse(text)),
          `${parse.name} on 1 MiB of ${JSON.stringify(pattern)}`
        ).to.be.below(BUDGET_MS);
      }
    });
  });
});
