import { expect } from 'chai';
import * as fc from 'fast-check';

import { sniffIcyTitle } from '../app/scripts/icy.ts';
import { parseCount } from '../app/scripts/numbers.ts';
import { resolveStreams } from '../app/scripts/playlist.ts';
import { readCappedText } from '../app/scripts/radio-browser.ts';

/**
 * Header counts parse strictly (bauhaus-android#209's rule for dates):
 * `Number()` read `+16`, `1.6e1`, `0x10`, `0b10000` and `0o20` as 16.
 */
const JUNK_SIXTEEN = [
  '+16',
  '1.6e1',
  '0x10',
  '0X10',
  '0b10000',
  '0o20',
  '16.0',
  '16.',
];

/** 16 bytes of audio, then a 32-byte ICY frame. */
function icyBody() {
  const frame = new Uint8Array(32);
  frame.set(new TextEncoder().encode("StreamTitle='Band - Song';"));
  const body = new Uint8Array(16 + 1 + 32);
  body[16] = 2;
  body.set(frame, 17);
  return body;
}

function icyFetch(metaint) {
  return async () =>
    new Response(icyBody(), { headers: { 'icy-metaint': metaint } });
}

describe('strict header counts', function () {
  it('reads plain decimal counts', function () {
    expect(parseCount('0')).to.equal(0);
    expect(parseCount('16000')).to.equal(16000);
    expect(parseCount('999999999999999')).to.equal(999999999999999);
  });

  it('refuses signs, exponents, other bases, fractions and blanks', function () {
    for (const value of [
      ...JUNK_SIXTEEN,
      '',
      ' ',
      '-16',
      '16 ',
      'Infinity',
      'NaN',
      '１６',
      '1_6',
      '9999999999999999',
    ]) {
      expect(parseCount(value), value).to.equal(null);
    }
    expect(parseCount(null)).to.equal(null);
    expect(parseCount(undefined)).to.equal(null);
  });

  it('property: a count is accepted exactly when it is 1-15 ASCII digits, and prints back', async function () {
    await fc.assert(
      fc.property(fc.string({ maxLength: 20 }), value => {
        const parsed = parseCount(value);
        expect(parsed !== null).to.equal(/^[0-9]{1,15}$/.test(value));
        if (parsed !== null) {
          expect(Number.isSafeInteger(parsed)).to.equal(true);
          expect(String(parsed)).to.equal(value.replace(/^0+(?=\d)/, ''));
        }
      }),
      { numRuns: 5000 }
    );
  });

  it('fuzz: mutations of a real metaint never parse to something else', function () {
    // Seeded loop, like the other repos' property tests.
    let seed = 0x5eed;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    const alphabet = '0123456789+-.eExXbBoO _,;\t';
    for (let run = 0; run < 20_000; run += 1) {
      const chars = '16000'.split('');
      const edits = 1 + (next() % 3);
      for (let edit = 0; edit < edits; edit += 1) {
        const at = next() % (chars.length + 1);
        const char = alphabet[next() % alphabet.length];
        const kind = next() % 3;
        if (kind === 0) {
          chars.splice(at, 0, char);
        } else if (kind === 1) {
          chars.splice(at, 1);
        } else {
          chars[at % chars.length] = char;
        }
      }
      const value = chars.join('');
      const parsed = parseCount(value);
      if (parsed !== null) {
        expect(/^[0-9]+$/.test(value), value).to.equal(true);
        expect(parsed).to.equal(Number.parseInt(value, 10));
      }
    }
  });

  describe('icy-metaint', function () {
    it('reads a title at a plain metaint', async function () {
      const track = await sniffIcyTitle(
        'https://example.com/live',
        icyFetch('16')
      );
      expect(track).to.deep.equal({ title: 'Song', artist: 'Band' });
    });

    for (const junk of JUNK_SIXTEEN) {
      it(`reads no title when the metaint is ${JSON.stringify(junk)}`, async function () {
        const track = await sniffIcyTitle(
          'https://example.com/live',
          icyFetch(junk)
        );
        expect(track).to.equal(null);
      });
    }
  });

  describe('directory Content-Length', function () {
    it('reads a small body whose Content-Length is not a plain count', async function () {
      // `0x10` is not 16 bytes, so it says nothing; the read stays capped.
      const response = new Response('[{}]', {
        headers: { 'Content-Length': '0x10' },
      });
      expect(await readCappedText(response, 8)).to.equal('[{}]');
    });

    it('still refuses a plain Content-Length over the cap', async function () {
      const response = new Response('[{}]', {
        headers: { 'Content-Length': '16' },
      });
      let error = null;
      await readCappedText(response, 8).catch(caught => {
        error = caught;
      });
      expect(error?.message).to.equal('Directory response was too large');
    });
  });

  describe('playlist Content-Length', function () {
    it('reads a small playlist whose Content-Length is not a plain count', async function () {
      const fetchImpl = async () =>
        new Response('[playlist]\nFile1=https://stream.example/live.mp3\n', {
          headers: {
            'Content-Type': 'audio/x-scpls',
            'Content-Length': '0x20000',
          },
        });
      const resolved = await resolveStreams('https://a.example/listen.pls', {
        fetchImpl,
      });
      expect(resolved).to.deep.equal({
        streams: ['https://stream.example/live.mp3'],
        fromPlaylist: true,
      });
    });
  });
});
