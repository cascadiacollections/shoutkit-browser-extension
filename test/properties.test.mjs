// Property-based tests for input ShoutKit does not control: ICY metadata
// written by any station's server, station objects from the public
// directory, and favorites read back from storage. The example tests pin
// known cases; these generate inputs and check the contracts callers rely on.
import { expect } from 'chai';
import * as fc from 'fast-check';

import { sanitizeStationList } from '../app/scripts/favorites.ts';
import {
  decodeIcyText,
  extractIcyMetadata,
  parseIcyMetadataBlock,
  sniffIcyTitle,
} from '../app/scripts/icy.ts';
import {
  parseServerList,
  parseStationList,
} from '../app/scripts/radio-browser.ts';
import { mapStation, stationFromUnknown } from '../app/scripts/stations.ts';

const RUNS = Number(process.env.FC_RUNS ?? 200);
// fast-check 5 always returns a promise from fc.assert. FC_RUNS=20000 npm
// test searches longer.
/** @param {import('fast-check').Property<unknown[]>} property */
async function assert(property) {
  await fc.assert(property, { numRuns: RUNS });
}

// Text a station might use for an artist or a title: no quote characters or
// " - " (which would make the split ambiguous), no NUL (stripped on read).
const words = fc
  .string({ minLength: 1, maxLength: 40, unit: 'grapheme' })
  .map(s =>
    s
      .replace(/['"\0;=]/g, '')
      .replace(/ - /g, ' ')
      .trim()
  )
  // Joined with " - ", a value that starts or ends with "-" next to a space
  // would make the split ambiguous ("a - - b").
  .filter(s => s.length > 0 && !` ${s} `.includes(' - '));

describe('properties', function () {
  this.timeout(60_000);

  describe('ICY metadata', () => {
    it('parses any block without throwing, to null or a trimmed track', async () => {
      await assert(
        fc.property(fc.string({ maxLength: 300, unit: 'binary' }), raw => {
          const track = parseIcyMetadataBlock(raw);
          if (track === null) return;
          expect(track.title).to.equal(track.title.trim());
          expect(track.artist).to.equal(track.artist.trim());
          expect(track.title || track.artist).to.not.equal('');
        })
      );
    });

    it('never shows key=" or key=\' wire format', async () => {
      // Token soup like the koplugin's `icy` fuzz target: binary strings
      // rarely put a quote right after an `=`.
      const token = fc.constantFrom(
        'StreamTitle=',
        'text=',
        'title=',
        'artist=',
        'amgTrackId=',
        'x=',
        '"',
        "'",
        '="',
        "='",
        ';',
        ',',
        ' ',
        ' - ',
        'Ada',
        'Night Drive',
        "Don't Stop",
        'E=MC²',
        'Spot Block End'
      );
      await assert(
        fc.property(fc.array(token, { maxLength: 12 }), parts => {
          const track = parseIcyMetadataBlock(parts.join(''));
          if (track === null) return;
          for (const shown of [track.title, track.artist]) {
            expect(shown).to.not.include('="');
            expect(shown).to.not.include("='");
          }
        })
      );
    });

    it("round-trips StreamTitle='Artist - Title'; with either quote", async () => {
      await assert(
        fc.property(
          words,
          words,
          fc.constantFrom("'", '"'),
          fc.constantFrom('', ';', ";StreamUrl='https://x';"),
          (artist, title, quote, tail) => {
            const raw = `StreamTitle=${quote}${artist} - ${title}${quote}${tail}`;
            expect(parseIcyMetadataBlock(raw)).to.deep.equal({ artist, title });
          }
        )
      );
    });

    it('keeps apostrophes inside a single-quoted title', async () => {
      // `Don't Stop`, `Guns N' Roses`: an apostrophe that no field break
      // follows is part of the value.
      const withApostrophe = fc
        .tuple(words, words)
        .map(([a, b]) => `${a}'${b}`);
      await assert(
        fc.property(withApostrophe, title => {
          expect(
            parseIcyMetadataBlock(`StreamTitle='${title}';`)
          ).to.deep.equal({
            title,
            artist: '',
          });
        })
      );
    });

    it('extracts exactly the frame the length byte announces', async () => {
      await assert(
        fc.property(
          fc.integer({ min: 1, max: 64 }),
          fc.integer({ min: 0, max: 4 }),
          fc.uint8Array({ maxLength: 200 }),
          (metaint, blocks, tail) => {
            const length = blocks * 16;
            const body = new TextEncoder().encode('x'.repeat(length));
            const buffer = new Uint8Array([
              ...new Uint8Array(metaint),
              blocks,
              ...body,
              ...tail,
            ]);
            const raw = extractIcyMetadata(buffer, metaint);
            expect(raw).to.equal(blocks === 0 ? null : 'x'.repeat(length));
          }
        )
      );
    });

    it('never reads past the buffer or accepts a bad metaint', async () => {
      await assert(
        fc.property(
          fc.uint8Array({ maxLength: 600 }),
          fc.oneof(
            fc.integer({ min: -10, max: 700 }),
            fc.constantFrom(Number.NaN, 0.5, Infinity, 64 * 1024 + 1)
          ),
          (buffer, metaint) => {
            const raw = extractIcyMetadata(buffer, metaint);
            if (raw === null) return;
            expect(Number.isInteger(metaint) && metaint > 0).to.equal(true);
            const announced = (buffer[metaint] ?? 0) * 16;
            expect(metaint + 1 + announced).to.be.at.most(buffer.length);
          }
        )
      );
    });
  });

  describe('ICY dialects', () => {
    // Field values with none of the characters that delimit them.
    const value = words
      .map(s => s.replace(/,/g, '').trim())
      .filter(s => s.length > 0 && !` ${s} `.includes(' - '));
    const keys = [
      'StreamTitle',
      'StreamUrl',
      'text',
      'title',
      'artist',
      'song_spot',
      'length',
      'amgTrackId',
    ];
    const block = fc
      .uniqueArray(
        fc.record({
          key: fc.constantFrom(...keys),
          artist: fc.option(value, { nil: '' }),
          title: value,
          quote: fc.constantFrom("'", '"', ''),
        }),
        {
          selector: field => field.key.toLowerCase(),
          minLength: 1,
          maxLength: 5,
        }
      )
      // One field with a key that means nothing alone is read as text, like
      // `E=MC² - Song`.
      .filter(
        fields =>
          fields.length > 1 ||
          !['song_spot', 'length', 'amgtrackid'].includes(
            fields[0].key.toLowerCase()
          )
      )
      .chain(fields =>
        fc.record({
          fields: fc.constant(fields),
          // An unquoted value runs to the next `;` or `,` field break, so a
          // bare space only separates quoted fields.
          separator: fields.some(field => field.quote === '')
            ? fc.constantFrom(';', ',', '; ', ', ')
            : fc.constantFrom(';', ',', ' ', '; ', ', '),
          end: fc.constantFrom('', ';'),
        })
      );

    function valueOf(field) {
      const combined = ['streamtitle', 'text'].includes(
        field.key.toLowerCase()
      );
      return combined && field.artist
        ? `${field.artist} - ${field.title}`
        : field.title;
    }

    /** What ShoutKit's Android and iOS parsers make of the same block. */
    function expected(fields) {
      const byKey = new Map(
        fields.map(field => [field.key.toLowerCase(), field])
      );
      const combined = byKey.get('streamtitle') ?? byKey.get('text');
      if (combined) {
        return combined.artist
          ? { title: combined.title, artist: combined.artist }
          : { title: combined.title, artist: '' };
      }
      if (byKey.has('title') || byKey.has('artist')) {
        return {
          title: byKey.has('title') ? valueOf(byKey.get('title')) : '',
          artist: byKey.has('artist') ? valueOf(byKey.get('artist')) : '',
        };
      }
      return null;
    }

    it('reads the title from any mix of fields, quotes and separators', async () => {
      await assert(
        fc.property(block, ({ fields, separator, end }) => {
          const raw =
            fields
              .map(
                field =>
                  `${field.key}=${field.quote}${valueOf(field)}${field.quote}`
              )
              .join(separator) + end;
          expect(parseIcyMetadataBlock(raw)).to.deep.equal(expected(fields));
        })
      );
    });

    it('reads a cue block nested in StreamTitle behind an empty artist', async () => {
      await assert(
        fc.property(words, fc.option(words, { nil: '' }), (title, artist) => {
          const text = artist ? `${artist} - ${title}` : title;
          const raw = `StreamTitle=' - text="${text}" amgTrackId="1"';`;
          expect(parseIcyMetadataBlock(raw)).to.deep.equal({ title, artist });
        })
      );
    });

    it('finishes quickly on deeply nested or repetitive blocks', async () => {
      await assert(
        fc.property(
          fc.integer({ min: 1, max: 400 }),
          fc.constantFrom(
            "StreamTitle=' - ",
            'text="',
            "a='",
            ' - ',
            "';",
            '=',
            "'"
          ),
          (count, piece) => {
            const started = performance.now();
            const track = parseIcyMetadataBlock(piece.repeat(count));
            expect(performance.now() - started).to.be.below(250);
            if (track) {
              expect(track.title || track.artist).to.not.equal('');
            }
          }
        )
      );
    });

    it('decodes valid UTF-8 unchanged and never throws on other bytes', async () => {
      await assert(
        fc.property(fc.string({ maxLength: 120, unit: 'grapheme' }), text => {
          expect(decodeIcyText(new TextEncoder().encode(text))).to.equal(text);
        })
      );
      await assert(
        fc.property(fc.uint8Array({ maxLength: 300 }), bytes => {
          const text = decodeIcyText(bytes);
          expect(text.length > 0).to.equal(bytes.length > 0);
        })
      );
    });

    it('decodes Latin-1 text that is not valid UTF-8 as Latin-1', async () => {
      const latin1 = fc.string({
        unit: fc
          .oneof(
            fc.integer({ min: 0x20, max: 0x7e }),
            fc.integer({ min: 0xa0, max: 0xff })
          )
          .map(code => String.fromCharCode(code)),
        minLength: 1,
        maxLength: 60,
      });
      await assert(
        fc.property(latin1, text => {
          const bytes = Uint8Array.from(text, c => c.charCodeAt(0));
          let utf8 = true;
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          } catch {
            utf8 = false;
          }
          fc.pre(!utf8);
          expect(decodeIcyText(bytes)).to.equal(text);
        })
      );
    });
  });

  describe('ICY sniffing', () => {
    function streamOf(bytes, cuts) {
      const points = [
        ...new Set(cuts.map(cut => cut % (bytes.length + 1))),
      ].sort((a, b) => a - b);
      return new ReadableStream({
        start(controller) {
          let from = 0;
          for (const point of [...points, bytes.length]) {
            if (point > from) {
              controller.enqueue(bytes.slice(from, point));
              from = point;
            }
          }
          controller.close();
        },
      });
    }

    it('reads the same title however the stream is chunked or cut short', async () => {
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 3000 }),
          fc.uint8Array({ minLength: 0, maxLength: 200 }),
          fc.uint8Array({ maxLength: 300 }),
          fc.array(fc.nat(), { maxLength: 8 }),
          fc.option(fc.nat(), { nil: undefined }),
          async (metaint, metadata, tail, cuts, truncate) => {
            const blocks = Math.ceil(metadata.length / 16);
            const full = new Uint8Array(
              metaint + 1 + blocks * 16 + tail.length
            );
            full[metaint] = blocks;
            full.set(metadata, metaint + 1);
            full.set(tail, metaint + 1 + blocks * 16);
            const body =
              truncate === undefined
                ? full
                : full.slice(0, truncate % (full.length + 1));
            let cancelled = false;
            const fetchImpl = async () => {
              const stream = streamOf(body, cuts);
              const reader = stream.getReader();
              return new Response(
                new ReadableStream({
                  async pull(controller) {
                    const next = await reader.read();
                    if (!next.done) {
                      controller.enqueue(next.value);
                    } else if (truncate !== undefined) {
                      controller.close();
                    } else {
                      // A live stream does not end: the sniff must stop
                      // after the frame instead of waiting for more.
                      await new Promise(() => {});
                    }
                  },
                  cancel() {
                    cancelled = true;
                  },
                }),
                { status: 200, headers: { 'icy-metaint': String(metaint) } }
              );
            };
            const track = await sniffIcyTitle(
              'https://example.com/live',
              fetchImpl
            );
            const raw = extractIcyMetadata(body, metaint);
            expect(track).to.deep.equal(
              raw === null ? null : parseIcyMetadataBlock(raw)
            );
            if (truncate === undefined) {
              // The stream was left, not drained.
              expect(cancelled).to.equal(true);
            }
          }
        ),
        { numRuns: RUNS }
      );
    });

    it('ignores any icy-metaint header it cannot use', async () => {
      await fc.assert(
        fc.property(
          fc.oneof(
            fc.string({ maxLength: 12 }),
            fc.constantFrom('0', '-1', '1.5', '65537', '8192, 8192', 'NaN')
          ),
          async header => {
            const metaint = Number(header);
            fc.pre(
              !(Number.isInteger(metaint) && metaint > 0 && metaint <= 65536)
            );
            let cancelled = false;
            const fetchImpl = async () =>
              new Response(
                new ReadableStream({
                  cancel() {
                    cancelled = true;
                  },
                }),
                { status: 200, headers: { 'icy-metaint': header } }
              );
            expect(
              await sniffIcyTitle('https://example.com/live', fetchImpl)
            ).to.equal(null);
            expect(cancelled).to.equal(true);
          }
        ),
        { numRuns: RUNS }
      );
    });
  });

  describe('stations', () => {
    const urlish = fc.oneof(
      fc.webUrl({ withQueryParameters: true, withFragments: true }),
      fc.string({ maxLength: 60 }),
      fc.constantFrom(
        'https://cdn.example/live.m3u8',
        'http://user:pw@host/stream',
        'javascript:alert(1)',
        'https://host/stream?x=1'
      )
    );
    const textish = fc.oneof(
      fc.string({ maxLength: 260 }),
      fc.string({ maxLength: 260, unit: 'grapheme' }),
      fc.constantFrom(
        'ß'.repeat(8),
        ' padded ',
        '\u00a0x\u00a0',
        // The 200-character name cap lands on a space.
        `${'a'.repeat(199)} b`
      )
    );
    const directoryStation = fc.record(
      {
        stationuuid: fc.oneof(fc.uuid(), fc.string({ maxLength: 90 })),
        name: textish,
        url: urlish,
        url_resolved: urlish,
        favicon: fc.oneof(
          urlish,
          // Spaces are percent-encoded when the URL is normalized, so this
          // grows past the 500-character cap after it is accepted.
          fc.webUrl().map(u => `${u}/${'a b'.repeat(130)}`)
        ),
        countrycode: textish,
        tags: textish,
        codec: textish,
        bitrate: fc.oneof(fc.double(), fc.integer(), fc.string()),
        hls: fc.oneof(fc.constantFrom(0, 1, '1', true, false), fc.anything()),
      },
      { requiredKeys: [] }
    );

    it('a station that is saved comes back unchanged when favorites load', async () => {
      // Favorites are stored as the Station the popup showed and re-checked
      // by sanitizeStationList on every load. If a second pass changes or
      // drops a station, a saved favorite silently changes or disappears.
      await assert(
        fc.property(directoryStation, raw => {
          const station = mapStation(raw);
          if (!station) return;
          expect(stationFromUnknown(station)).to.deep.equal(station);
          expect(sanitizeStationList([station])).to.deep.equal([station]);
        })
      );
    });

    it('accepted stations have a playable, non-HLS stream and bounded fields', async () => {
      await assert(
        fc.property(directoryStation, raw => {
          const station = mapStation(raw);
          if (!station) return;
          const url = new URL(station.streamUrl);
          expect(['http:', 'https:']).to.include(url.protocol);
          expect(url.username + url.password).to.equal('');
          expect(station.streamUrl.toLowerCase().split('?')[0]).to.not.match(
            /\.m3u8$/
          );
          expect(station.name.length).to.be.within(1, 200);
          expect(station.countryCode.length).to.be.at.most(8);
          expect(station.bitrate).to.be.within(0, 10000);
          if (station.favicon) {
            expect(new URL(station.favicon).protocol).to.equal('https:');
          }
        })
      );
    });

    it('parses any directory body to stations or a DirectoryError', async () => {
      await assert(
        fc.property(
          fc.oneof(
            fc.string({ maxLength: 200 }),
            fc.json(),
            fc.array(directoryStation, { maxLength: 5 }).map(JSON.stringify)
          ),
          body => {
            try {
              for (const station of parseStationList(body)) {
                expect(stationFromUnknown(station)).to.not.equal(null);
              }
            } catch (error) {
              expect(error.name).to.equal('DirectoryError');
            }
          }
        )
      );
    });

    it('a directory page lists each station ID once, the first kept', async () => {
      await assert(
        fc.property(
          fc
            .array(directoryStation, { maxLength: 6 })
            .chain(page =>
              fc
                .subarray(page)
                .map(repeats => [...page, ...repeats.map(r => ({ ...r, name: 'Again' }))])
            ),
          page => {
            const stations = parseStationList(JSON.stringify(page));
            const ids = stations.map(station => station.id);
            expect(new Set(ids).size).to.equal(ids.length);
            const firsts = new Map();
            for (const raw of page) {
              const station = mapStation(raw);
              if (station && !firsts.has(station.id)) {
                firsts.set(station.id, station);
              }
            }
            expect(stations).to.deep.equal([...firsts.values()]);
          }
        )
      );
    });

    it('stored favorites never yield a non-web stream or non-https artwork', async () => {
      // Storage can be edited (devtools, another extension version, a synced
      // profile). The popup puts favicon into an <img src> and the stream into
      // an <audio src>, so a javascript:, data: or file: URL must never come
      // back out of a load (shoutkit#329).
      const hostile = fc.constantFrom(
        'javascript:alert(1)',
        'JaVaScRiPt:alert(1)',
        ' javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'data:audio/mpeg;base64,AAAA',
        'file:///etc/passwd',
        'blob:https://example.com/x',
        'chrome-extension://abc/popup.html',
        'http:///no-host',
        'https:///no-host.png',
        '//example.com/protocol-relative',
        'http://example.com/a.png'
      );
      const stored = fc.record(
        {
          id: fc.oneof(fc.uuid(), fc.string({ maxLength: 90 })),
          name: textish,
          streamUrl: fc.oneof(urlish, hostile),
          favicon: fc.oneof(urlish, hostile),
          countryCode: textish,
          tags: textish,
          codec: textish,
          bitrate: fc.oneof(fc.double(), fc.integer(), fc.string()),
        },
        { requiredKeys: [] }
      );
      await assert(
        fc.property(fc.array(stored, { maxLength: 8 }), entries => {
          for (const station of sanitizeStationList(entries)) {
            const stream = new URL(station.streamUrl);
            expect(['http:', 'https:']).to.include(stream.protocol);
            expect(stream.hostname).to.not.equal('');
            if (station.favicon) {
              const icon = new URL(station.favicon);
              expect(icon.protocol).to.equal('https:');
              expect(icon.hostname).to.not.equal('');
            }
          }
        })
      );
    });

    it('server discovery only ever yields radio-browser.info mirrors', async () => {
      const name = fc.oneof(
        fc.domain(),
        fc.domain().map(d => `${d}.api.radio-browser.info`),
        fc.constantFrom(
          'de1.api.radio-browser.info.',
          'evil.com/.api.radio-browser.info',
          'x.api.radio-browser.info@evil.com',
          'API.Radio-Browser.Info'
        )
      );
      await assert(
        fc.property(
          fc.array(fc.record({ name: fc.oneof(name, fc.anything()) })),
          entries => {
            for (const base of parseServerList(JSON.stringify(entries))) {
              const url = new URL(base);
              expect(url.protocol).to.equal('https:');
              expect(url.pathname).to.equal('/');
              expect(url.username + url.password + url.port).to.equal('');
              expect(
                url.hostname === 'api.radio-browser.info' ||
                  url.hostname.endsWith('.api.radio-browser.info')
              ).to.equal(true);
            }
          }
        )
      );
    });
  });
});
