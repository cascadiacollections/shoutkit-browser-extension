// Station host rules shared with ShoutKit iOS (cascadiacollections/shoutkit#331)
// and shoutkit-android. Each case is a split the `url-rules` differential
// test or the Chrome/Node comparison found; url-rules.test.mjs checks that
// every reader of a stream URL agrees.
import { expect } from 'chai';

import {
  decodePunycode,
  hasPlainWrittenHost,
  hasValidHostName,
  isDecodableAceLabel,
  writtenHost,
} from '../app/scripts/hosts.ts';
import { entryUrl } from '../app/scripts/playlist.ts';
import { parseClickUrl } from '../app/scripts/radio-browser.ts';
import {
  isPlayableStreamUrl,
  mapStation,
  stationFromUnknown,
} from '../app/scripts/stations.ts';

const BASE = 'https://radio.example/listen/station.pls';

/** Every place a stream URL is accepted, as accepted (true) or refused. */
function verdicts(url) {
  let click;
  try {
    click = parseClickUrl(JSON.stringify({ url })) !== '';
  } catch {
    click = false;
  }
  return {
    stream: isPlayableStreamUrl(url),
    playlist: entryUrl(url, BASE) !== null,
    favorite:
      stationFromUnknown({ id: 'a', name: 'A', streamUrl: url }) !== null,
    directory:
      mapStation({ stationuuid: 'a', name: 'A', url_resolved: url }) !== null,
    click,
  };
}

function everywhere(value) {
  return {
    stream: value,
    playlist: value,
    favorite: value,
    directory: value,
    click: value,
  };
}

describe('station hosts (shoutkit#331 parity)', () => {
  describe('percent escapes in a host', () => {
    // Browsers decode these into another name (`http://İ%6B` played
    // `xn--ik-rub`); iOS and Android refuse them.
    for (const url of [
      'http://İ%6B',
      'http://%41.example/live',
      'http://a%2Eb/live',
      'https://user@%41.example/live',
    ]) {
      it(`refuses ${JSON.stringify(url)} everywhere`, () => {
        expect(verdicts(url)).to.deep.equal(everywhere(false));
      });
    }

    it('refuses one in a scheme-relative playlist entry', () => {
      expect(entryUrl('//%41.example/live', BASE)).to.equal(null);
      expect(entryUrl('//cdn.example/live', BASE)).to.equal(
        'https://cdn.example/live'
      );
    });

    it('keeps escapes in the path, query and fragment', () => {
      const url = 'http://radio.example/a%20b?q=%41#%42';
      expect(verdicts(url)).to.deep.equal(everywhere(true));
    });

    it('refuses an IPv6 zone, as browsers do', () => {
      expect(verdicts('http://[fe80::1%25en0]:8000/live')).to.deep.equal(
        everywhere(false)
      );
    });

    it('refuses a host Chrome writes with %20', () => {
      // `http://` and a no-break space has the host `%20` in Chrome; Node refuses it.
      expect(hasValidHostName('%20')).to.equal(false);
      expect(hasValidHostName('a%20b.example')).to.equal(false);
    });
  });

  describe('punycode', () => {
    it('refuses labels that do not decode, which Chrome keeps', () => {
      for (const label of [
        'xn--',
        'xn--a',
        'xn--example',
        'xn---9ia',
        'xn--abc-',
      ]) {
        expect(isDecodableAceLabel(label), label).to.equal(false);
      }
      expect(hasValidHostName('xn--a.example')).to.equal(false);
      expect(hasValidHostName('radio.xn--')).to.equal(false);
    });

    it('refuses xn--xn-- labels, which Chrome takes and Node does not', () => {
      expect(isDecodableAceLabel('xn--xn---9ia')).to.equal(false);
      expect(isPlayableStreamUrl('http://¿xn--/')).to.equal(false);
    });

    it('keeps labels that decode, odd ones included, as iOS does', () => {
      for (const label of ['xn--bcher-kva', 'XN--BCHER-KVA', 'xn--l(-0fu']) {
        expect(isDecodableAceLabel(label), label).to.equal(true);
      }
      expect(verdicts('https://xn--bcher-kva.example/live')).to.deep.equal(
        everywhere(true)
      );
      expect(verdicts('https://xn--l(-0fu/')).to.deep.equal(everywhere(true));
      expect(verdicts('https://bücher.example/live').stream).to.equal(true);
    });

    it('decodes as the RFC 3492 reference does', () => {
      // Expected values from Node's punycode module.
      const cases = {
        'bcher-kva': [0x62, 0xfc, 0x63, 0x68, 0x65, 0x72],
        'l(-0fu': [0x6c, 0x28, 0x20a9],
        a: [0x80],
        '': [],
        '-9ia': null,
        'xn---9ia': [0xbf, 0x78, 0x6e, 0x2d, 0x2d],
        '0fu': [0x60fd],
        'b\u00fc-x': null,
      };
      for (const [body, expected] of Object.entries(cases)) {
        expect(decodePunycode(body), body).to.deep.equal(expected);
      }
    });
  });

  describe('hosts IDNA maps into quotes', () => {
    it('refuses full-width quotes and backticks everywhere', () => {
      // Found by url-rules: `http://＂` was a playlist entry `http://"/`
      // that the playlist rules refused when read again.
      for (const url of [
        'http://\uFF02',
        'http://\uFF40/',
        'http://\uFF07.example/',
      ]) {
        expect(verdicts(url), url).to.deep.equal(everywhere(false));
      }
      expect(hasValidHostName('a"b')).to.equal(false);
    });
  });

  describe('byte-order marks', () => {
    it('refuses one inside a host, which IDNA drops', () => {
      expect(verdicts('http://1.﻿/live')).to.deep.equal(everywhere(false));
      expect(verdicts('http://ra﻿dio.example/live')).to.deep.equal(
        everywhere(false)
      );
    });

    it('reads one at the end of the text as padding', () => {
      // Every reader trims a stream URL first, and String.prototype.trim
      // removes U+FEFF; the stream rule alone sees the untrimmed text.
      expect(verdicts('http://1.﻿')).to.deep.equal({
        ...everywhere(true),
        stream: false,
      });
      expect(isPlayableStreamUrl('http://1.')).to.equal(true);
    });
  });

  describe('credentials', () => {
    it('refuses credentials that do not decode as UTF-8', () => {
      // iOS read these as no credentials (fixed in #331); the URL parser
      // here keeps them percent-encoded, and they are refused.
      for (const url of [
        'http://:%90:@i',
        'https://user:pw%90@ice.example/live',
        'https://us%90er@ice.example/live',
      ]) {
        expect(verdicts(url), url).to.deep.equal(everywhere(false));
      }
    });
  });

  describe('IPv6 literals', () => {
    it('keeps a bracketed address with a port', () => {
      expect(verdicts('http://[2001:db8::1]:8000/live')).to.deep.equal(
        everywhere(true)
      );
    });

    it('refuses anything written beside the brackets', () => {
      // Chrome drops a soft hyphen or zero-width space there; Node refuses.
      for (const url of [
        'http://[::1]­/',
        'http://[::1]​:8000/',
        'http://­[::1]/',
      ]) {
        expect(hasPlainWrittenHost(url), url).to.equal(false);
      }
      expect(hasPlainWrittenHost('http://[::1]:8000/')).to.equal(true);
    });
  });

  describe('written host', () => {
    it('reads the host the way the URL parser splits it', () => {
      expect(writtenHost('http://user:pw@a.example:80/p')).to.equal(
        'a.example:80'
      );
      expect(writtenHost('http:\\\\a.example\\p')).to.equal('a.example');
      expect(writtenHost('http:a.example')).to.equal('a.example');
      expect(writtenHost('http://a@b@c.example?x')).to.equal('c.example');
      expect(writtenHost('//cdn.example/live')).to.equal('cdn.example');
      expect(writtenHost('live.mp3')).to.equal(null);
      expect(writtenHost('/live')).to.equal(null);
    });
  });

  describe('long stream URLs', () => {
    it('refuses one over 2000 characters instead of cutting it', () => {
      // Cut to 2000, a directory or stored URL became another URL that still
      // passed; a playlist entry that long was refused.
      const url = `https://radio.example/${'a'.repeat(2000)}`;
      expect(verdicts(url)).to.deep.equal({
        ...everywhere(false),
        stream: true,
      });
      const fits = `https://radio.example/${'a'.repeat(1978)}`;
      expect(fits).to.have.length(2000);
      expect(verdicts(fits)).to.deep.equal(everywhere(true));
    });
  });

  describe('click responses', () => {
    it('trim the URL as directory records do', () => {
      expect(
        parseClickUrl('{"url":" https://radio.example/live\\n"}')
      ).to.equal('https://radio.example/live');
    });
  });
});
