// Property-based tests for input ShoutKit does not control: ICY metadata
// written by any station's server, station objects from the public
// directory, and favorites read back from storage. The example tests pin
// known cases; these generate inputs and check the contracts callers rely on.
import { expect } from 'chai';
import fc from 'fast-check';

import { sanitizeStationList } from '../app/scripts/favorites.ts';
import {
  extractIcyMetadata,
  parseIcyMetadataBlock,
} from '../app/scripts/icy.ts';
import {
  parseServerList,
  parseStationList,
} from '../app/scripts/radio-browser.ts';
import { mapStation, stationFromUnknown } from '../app/scripts/stations.ts';

const RUNS = Number(process.env.FC_RUNS ?? 200);
// Every property here is synchronous, so fc.assert throws rather than
// returning a promise. FC_RUNS=20000 npm test searches longer.
/** @param {import('fast-check').IProperty<unknown[]>} property */
function assert(property) {
  fc.assert(property, { numRuns: RUNS });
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
    it('parses any block without throwing, to null or a trimmed track', () => {
      assert(
        fc.property(fc.string({ maxLength: 300, unit: 'binary' }), raw => {
          const track = parseIcyMetadataBlock(raw);
          if (track === null) return;
          expect(track.title).to.equal(track.title.trim());
          expect(track.artist).to.equal(track.artist.trim());
          expect(track.title || track.artist).to.not.equal('');
        })
      );
    });

    it("round-trips StreamTitle='Artist - Title'; with either quote", () => {
      assert(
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

    it('keeps apostrophes inside a single-quoted title', () => {
      // `Don't Stop`, `Guns N' Roses`: an apostrophe that no field break
      // follows is part of the value.
      const withApostrophe = fc
        .tuple(words, words)
        .map(([a, b]) => `${a}'${b}`);
      assert(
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

    it('extracts exactly the frame the length byte announces', () => {
      assert(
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

    it('never reads past the buffer or accepts a bad metaint', () => {
      assert(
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

    it('a station that is saved comes back unchanged when favorites load', () => {
      // Favorites are stored as the Station the popup showed and re-checked
      // by sanitizeStationList on every load. If a second pass changes or
      // drops a station, a saved favorite silently changes or disappears.
      assert(
        fc.property(directoryStation, raw => {
          const station = mapStation(raw);
          if (!station) return;
          expect(stationFromUnknown(station)).to.deep.equal(station);
          expect(sanitizeStationList([station])).to.deep.equal([station]);
        })
      );
    });

    it('accepted stations have a playable, non-HLS stream and bounded fields', () => {
      assert(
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

    it('parses any directory body to stations or a DirectoryError', () => {
      assert(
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

    it('server discovery only ever yields radio-browser.info mirrors', () => {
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
      assert(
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
