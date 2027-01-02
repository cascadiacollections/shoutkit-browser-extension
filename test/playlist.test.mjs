// Playlist resolution: the parsers, the resolver's limits, and the play path
// through DomAudioPlayer and the controller. Fixtures are hand-written in
// the shape real stations serve; nothing here touches the network.
import { expect } from 'chai';
import * as fc from 'fast-check';
import { readFileSync } from 'node:fs';

import { DomAudioPlayer } from '../app/scripts/audio-engine.ts';
import { ShoutKitController } from '../app/scripts/controller.ts';
import {
  PLAYLIST_HLS,
  PLAYLIST_MAX_BYTES,
  PLAYLIST_MAX_ENTRIES,
  PLAYLIST_NO_STREAM,
  PLAYLIST_STREAMS_FAILED,
  PLAYLIST_TOO_LARGE,
  PLAYLIST_UNREACHABLE,
  PlaylistError,
  decodeXmlText,
  entryUrl,
  isHlsPlaylist,
  parseAsx,
  parseM3u,
  parsePls,
  parseXspf,
  playlistEntries,
  playlistFailure,
  playlistFormatFromType,
  playlistFormatFromUrl,
  resolveStreams,
  shouldInspectStream,
  sniffPlaylistFormat,
} from '../app/scripts/playlist.ts';
import { isPlayableStreamUrl } from '../app/scripts/stations.ts';

const RUNS = Number(process.env.FC_RUNS ?? 200);

function fixture(name) {
  return readFileSync(
    new URL(`./fixtures/playlists/${name}`, import.meta.url),
    'utf8'
  );
}

function delay(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/**
 * A fetch that serves `routes[url]`: a body string, a function returning a
 * Response, or nothing (network error, as a CORS refusal looks). Honors the
 * abort signal like the real one.
 */
function fakeNetwork(routes) {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    requests.push(url);
    const signal = init.signal;
    if (signal?.aborted) {
      throw signal.reason;
    }
    const route = routes[url];
    if (route === undefined) {
      throw new TypeError('Failed to fetch');
    }
    if (typeof route === 'function') {
      return route(signal);
    }
    const { body, type } =
      typeof route === 'string' ? { body: route, type: null } : route;
    const headers = type ? { 'content-type': type } : {};
    return new Response(body, { status: 200, headers });
  };
  return { fetchImpl, requests };
}

/** A body that never ends, counting what was pulled and whether it was cancelled. */
function endlessBody(type, chunk = 'x'.repeat(16 * 1024)) {
  const state = { pulled: 0, cancelled: false };
  const bytes = new TextEncoder().encode(chunk);
  const respond = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          state.pulled += bytes.length;
          controller.enqueue(bytes);
        },
        cancel() {
          state.cancelled = true;
        },
      }),
      { status: 200, headers: { 'content-type': type } }
    );
  return { state, respond };
}

/** A fetch whose answer never comes; only the abort signal ends it. */
function hangingRoute(signal) {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

describe('playlists', function () {
  describe('detection', function () {
    it('names playlists by extension, ignoring query and case', function () {
      expect(playlistFormatFromUrl('http://a.example/listen.pls')).to.equal(
        'pls'
      );
      expect(playlistFormatFromUrl('http://a.example/LIVE.M3U?x=1')).to.equal(
        'm3u'
      );
      expect(playlistFormatFromUrl('http://a.example/live.m3u8')).to.equal(
        'm3u'
      );
      expect(playlistFormatFromUrl('http://a.example/s.xspf#x')).to.equal(
        'xspf'
      );
      expect(playlistFormatFromUrl('http://a.example/s.asx')).to.equal('asx');
      expect(playlistFormatFromUrl('http://a.example/s.mp3')).to.equal(null);
      expect(playlistFormatFromUrl('http://a.example/pls')).to.equal(null);
      expect(playlistFormatFromUrl('http://a.example/x?f=a.pls')).to.equal(
        null
      );
      expect(
        playlistFormatFromUrl('http://a.example/live.constructor')
      ).to.equal(null);
      expect(playlistFormatFromUrl('http://a.example/live.__proto__')).to.equal(
        null
      );
    });

    it('names playlists by Content-Type', function () {
      expect(playlistFormatFromType('audio/x-scpls')).to.equal('pls');
      expect(playlistFormatFromType('Audio/X-MpegURL; charset=utf-8')).to.equal(
        'm3u'
      );
      expect(playlistFormatFromType('application/xspf+xml')).to.equal('xspf');
      expect(playlistFormatFromType('video/x-ms-asf')).to.equal('asx');
      expect(playlistFormatFromType('audio/mpeg')).to.equal(null);
      expect(playlistFormatFromType('constructor')).to.equal(null);
      expect(playlistFormatFromType('__proto__')).to.equal(null);
      expect(playlistFormatFromType(null)).to.equal(null);
    });

    it('falls back to direct playback for prototype-named URL extensions', async function () {
      const { fetchImpl } = fakeNetwork({});
      const result = await resolveStreams(
        'https://a.example/live.constructor',
        { fetchImpl }
      );
      expect(result).to.deep.equal({
        streams: ['https://a.example/live.constructor'],
        fromPlaylist: false,
      });
    });

    it('sends audio files straight to the audio element', function () {
      expect(shouldInspectStream('https://a.example/live.mp3')).to.equal(false);
      expect(shouldInspectStream('https://a.example/live.AAC?x=1')).to.equal(
        false
      );
      expect(shouldInspectStream('https://a.example/stream')).to.equal(true);
      expect(shouldInspectStream('https://a.example/listen.pls')).to.equal(
        true
      );
    });

    it('reads the format from the body, not the name', function () {
      expect(sniffPlaylistFormat('[playlist]\nFile1=x', 'm3u')).to.equal('pls');
      expect(sniffPlaylistFormat('﻿  #EXTM3U\n', 'pls')).to.equal('m3u');
      expect(sniffPlaylistFormat('<asx version="3.0">', null)).to.equal('asx');
      expect(sniffPlaylistFormat('<?xml?><playlist>', null)).to.equal('xspf');
      expect(sniffPlaylistFormat('File1=http://x', 'pls')).to.equal('pls');
      expect(sniffPlaylistFormat('http://x', null)).to.equal('m3u');
    });
  });

  describe('PLS', function () {
    it('reads a SomaFM playlist in order', function () {
      expect(parsePls(fixture('somafm-groovesalad.pls'))).to.deep.equal([
        'https://ice1.somafm.com/groovesalad-128-mp3',
        'https://ice2.somafm.com/groovesalad-128-mp3',
        'https://ice4.somafm.com/groovesalad-128-mp3',
        'https://ice5.somafm.com/groovesalad-128-mp3',
        'https://ice6.somafm.com/groovesalad-128-mp3',
      ]);
    });

    it('reads mixed-case keys, CRLF, and out-of-order numbers', function () {
      expect(parsePls(fixture('shoutcast-tunein.pls'))).to.deep.equal([
        'http://203.0.113.10:8000/;stream.nsv',
        'http://203.0.113.20:8010/stream',
        'http://203.0.113.30:8000/',
      ]);
    });

    it('only plays File entries inside the playlist section', function () {
      const text = [
        'File1=https://stream.example/preamble.mp3',
        '[metadata]',
        'File1=https://stream.example/metadata.mp3',
        ' \t[PlAyLiSt]  ',
        'File2=https://stream.example/second.mp3',
        'File1=https://stream.example/first.mp3',
        '[archive]',
        'File1=https://stream.example/archive.mp3',
      ].join('\r\n');
      expect(playlistEntries(text, 'https://station.example/listen.pls')).to.deep.equal({
        hls: false,
        urls: [
          'https://stream.example/first.mp3',
          'https://stream.example/second.mp3',
        ],
      });
    });

    it('still reads headerless PLS playlists', function () {
      expect(parsePls('File2=backup\nFile1=primary')).to.deep.equal([
        'primary',
        'backup',
      ]);
    });

    it('ignores titles, lengths and blank entries', function () {
      expect(
        parsePls('[playlist]\nTitle1=http://not.example/\nFile1=\nFile2= x ')
      ).to.deep.equal(['x']);
    });
  });

  describe('M3U', function () {
    it('reads a one-line playlist', function () {
      expect(parseM3u(fixture('radiofeeds.m3u'))).to.deep.equal([
        'http://stream.live.vc.bbcmedia.co.uk/bbc_radio_fourfm',
      ]);
    });

    it('reads extended M3U with a BOM, CRLF and comments', function () {
      expect(parseM3u(fixture('extended.m3u'))).to.deep.equal([
        'https://stream.radio.example.net/examplefm.aac',
        'http://backup.radio.example.net:8000/examplefm',
        'mms://legacy.radio.example.net/examplefm',
      ]);
    });

    it('tells real HLS from a plain M3U saved as .m3u8', function () {
      expect(isHlsPlaylist(fixture('bbc-hls-master.m3u8'))).to.equal(true);
      expect(isHlsPlaylist(fixture('icecast-mount.m3u8'))).to.equal(false);
      expect(isHlsPlaylist(fixture('extended.m3u'))).to.equal(false);
    });
  });

  describe('XSPF', function () {
    it("reads an Icecast mount's tracks, not the playlist's own location", function () {
      expect(parseXspf(fixture('icecast-mount.xspf'))).to.deep.equal([
        'http://icecast.example.org:8000/jazz-cafe.ogg?type=live&quality=high',
        'https://cdn.example.org/jazz-cafe.mp3?a=1&b=2',
      ]);
    });

    it('expands no DTD entity', function () {
      const urls = parseXspf(fixture('xxe.xspf'));
      expect(urls).to.deep.equal([
        '&xxe;',
        '&lol2;',
        'file:///etc/passwd',
        'https://safe.example.org/live.mp3',
      ]);
      expect(
        playlistEntries(fixture('xxe.xspf'), 'https://pl.example/x.xspf').urls
      ).to.deep.equal(['https://safe.example.org/live.mp3']);
    });

    it('decodes only predefined and numeric entities', function () {
      expect(
        decodeXmlText('a&amp;b&#233;&#x41;&lt;&nbsp;&#0;&#xD800;')
      ).to.equal('a&béA<&nbsp;&#0;&#xD800;');
    });

    it('stops at an unclosed location', function () {
      expect(
        parseXspf(
          '<trackList><location>http://a.example/1</location><location>x'
        )
      ).to.deep.equal(['http://a.example/1']);
    });
  });

  describe('ASX', function () {
    it('reads REF and ENTRYREF in any case, skipping comments', function () {
      expect(parseAsx(fixture('windows-media.asx'))).to.deep.equal([
        'mms://wm.example.com/classical',
        'http://wm.example.com/classical?MSWMExt=.asf&id=7',
        'http://wm2.example.com/classical',
        'http://wm.example.com/more.asx',
      ]);
    });

    it('keeps only http(s) entries', function () {
      expect(
        playlistEntries(
          fixture('windows-media.asx'),
          'http://wm.example.com/x.asx'
        ).urls
      ).to.deep.equal([
        'http://wm.example.com/classical?MSWMExt=.asf&id=7',
        'http://wm2.example.com/classical',
        'http://wm.example.com/more.asx',
      ]);
    });
  });

  describe('entries', function () {
    const base = 'https://radio.example/playlists/live.m3u';

    it('applies the stream URL rules', function () {
      expect(entryUrl('https://a.example/s', base)).to.equal(
        'https://a.example/s'
      );
      expect(entryUrl('file:///etc/passwd', base)).to.equal(null);
      expect(entryUrl('data:audio/mpeg;base64,AAAA', base)).to.equal(null);
      expect(entryUrl('javascript:alert(1)', base)).to.equal(null);
      expect(entryUrl('JaVaScRiPt:alert(1)', base)).to.equal(null);
      expect(entryUrl('http://user:pw@a.example/s', base)).to.equal(null);
      expect(entryUrl('mms://a.example/s', base)).to.equal(null);
      expect(entryUrl('rtsp://a.example/s', base)).to.equal(null);
      expect(entryUrl('http://', base)).to.equal(null);
    });

    it('resolves relative paths against the playlist only when they look like paths', function () {
      expect(entryUrl('stream.mp3', base)).to.equal(
        'https://radio.example/playlists/stream.mp3'
      );
      expect(entryUrl('/live', base)).to.equal('https://radio.example/live');
      expect(entryUrl('//cdn.example/live', base)).to.equal(
        'https://cdn.example/live'
      );
      expect(entryUrl('&xxe;', base)).to.equal(null);
      expect(entryUrl('File1=http://a.example/', base)).to.equal(null);
      expect(entryUrl('<html>', base)).to.equal(null);
      expect(entryUrl('two words', base)).to.equal(null);
    });

    it('drops duplicates and refuses HLS bodies', function () {
      expect(
        playlistEntries(
          'http://a.example/1\nhttp://a.example/1\nhttp://a.example/2',
          base
        )
      ).to.deep.equal({
        hls: false,
        urls: ['http://a.example/1', 'http://a.example/2'],
      });
      expect(
        playlistEntries(fixture('bbc-hls-master.m3u8'), base)
      ).to.deep.equal({ hls: true, urls: [] });
    });

    it('classifies the messages the controller shows', function () {
      expect(playlistFailure(PLAYLIST_NO_STREAM)).to.deep.equal({
        final: true,
      });
      expect(playlistFailure(PLAYLIST_HLS)).to.deep.equal({ final: true });
      expect(playlistFailure(PLAYLIST_TOO_LARGE)).to.deep.equal({
        final: true,
      });
      expect(playlistFailure(PLAYLIST_UNREACHABLE)).to.deep.equal({
        final: false,
      });
      expect(playlistFailure(PLAYLIST_STREAMS_FAILED)).to.deep.equal({
        final: false,
      });
      expect(playlistFailure('error')).to.equal(null);
    });
  });

  describe('resolveStreams', function () {
    const top = 'https://radio.example/listen.pls';

    it('returns an audio URL unchanged without a request', async function () {
      const net = fakeNetwork({});
      expect(
        await resolveStreams('https://radio.example/live.mp3', net)
      ).to.deep.equal({
        streams: ['https://radio.example/live.mp3'],
        fromPlaylist: false,
      });
      expect(net.requests).to.deep.equal([]);
    });

    it('turns a PLS into its streams', async function () {
      const net = fakeNetwork({ [top]: fixture('somafm-groovesalad.pls') });
      const result = await resolveStreams(top, net);
      expect(result.fromPlaylist).to.equal(true);
      expect(result.streams).to.have.length(PLAYLIST_MAX_ENTRIES);
      expect(result.streams[0]).to.equal(
        'https://ice1.somafm.com/groovesalad-128-mp3'
      );
    });

    it('finds a playlist by Content-Type when the URL has no extension', async function () {
      const url = 'http://203.0.113.5:8000/listen';
      const net = fakeNetwork({
        [url]: { body: fixture('shoutcast-tunein.pls'), type: 'audio/x-scpls' },
      });
      expect((await resolveStreams(url, net)).streams[0]).to.equal(
        'http://203.0.113.10:8000/;stream.nsv'
      );
    });

    it('plays an extensionless stream as before, closing the check request', async function () {
      const url = 'http://203.0.113.5:8000/stream';
      const audio = endlessBody('audio/mpeg');
      const net = fakeNetwork({ [url]: audio.respond });
      expect(await resolveStreams(url, net)).to.deep.equal({
        streams: [url],
        fromPlaylist: false,
      });
      expect(audio.state.cancelled).to.equal(true);
    });

    it('plays an extensionless URL as before when it cannot be checked', async function () {
      const url = 'http://203.0.113.5:8000/;';
      const refused = fakeNetwork({});
      expect((await resolveStreams(url, refused)).streams).to.deep.equal([url]);
      const slow = fakeNetwork({ [url]: hangingRoute });
      const started = Date.now();
      expect(
        (await resolveStreams(url, { ...slow, probeTimeoutMs: 30 })).streams
      ).to.deep.equal([url]);
      expect(Date.now() - started).to.be.below(1000);
    });

    it('plays a playlist-named URL that turns out to be audio', async function () {
      const named = endlessBody('application/octet-stream', '\u0000ID3');
      const net = fakeNetwork({ [top]: named.respond });
      expect((await resolveStreams(top, net)).streams).to.deep.equal([top]);
      expect(named.state.cancelled).to.equal(true);
    });

    it('follows nested playlists two levels deep and no further', async function () {
      const net = fakeNetwork({
        'https://a.example/0.m3u': 'https://a.example/1.pls',
        'https://a.example/1.pls': '[playlist]\nFile1=https://a.example/2.xspf',
        'https://a.example/2.xspf':
          '<playlist><trackList><track><location>https://a.example/3.asx</location></track>' +
          '<track><location>https://a.example/two-deep.mp3</location></track></trackList></playlist>',
        'https://a.example/3.asx':
          '<asx><entry><ref href="https://a.example/too-deep.mp3"/></entry></asx>',
      });
      const result = await resolveStreams('https://a.example/0.m3u', net);
      expect(result.streams).to.deep.equal(['https://a.example/two-deep.mp3']);
      expect(net.requests).to.not.include('https://a.example/3.asx');
    });

    it('tries at most five entries, nested ones included', async function () {
      const many = Array.from(
        { length: 40 },
        (_, index) => `https://a.example/nested-${index}.m3u`
      ).join('\n');
      const routes = { [top]: many };
      for (let index = 0; index < 40; index += 1) {
        routes[`https://a.example/nested-${index}.m3u`] = Array.from(
          { length: 10 },
          (_, inner) => `https://a.example/${index}-${inner}.mp3`
        ).join('\n');
      }
      const net = fakeNetwork(routes);
      const result = await resolveStreams(top, net);
      expect(result.streams).to.deep.equal([
        'https://a.example/0-0.mp3',
        'https://a.example/0-1.mp3',
        'https://a.example/0-2.mp3',
        'https://a.example/0-3.mp3',
      ]);
      expect(net.requests).to.have.length(2);
    });

    it('rejects a playlist that points to itself', async function () {
      const net = fakeNetwork({
        [top]: `[playlist]\nFile1=${top}\nFile2=${top}#again\nFile3=listen.pls`,
      });
      const error = await resolveStreams(top, net).catch(caught => caught);
      expect(error).to.be.instanceOf(PlaylistError);
      expect(error.message).to.equal(PLAYLIST_NO_STREAM);
      expect(net.requests).to.deep.equal([top]);
    });

    it('stops a loop between two playlists', async function () {
      const net = fakeNetwork({
        'https://a.example/a.m3u': 'https://a.example/b.m3u',
        'https://a.example/b.m3u': 'https://a.example/a.m3u',
      });
      const error = await resolveStreams('https://a.example/a.m3u', net).catch(
        caught => caught
      );
      expect(error.message).to.equal(PLAYLIST_NO_STREAM);
      expect(net.requests).to.have.length(2);
    });

    it('stops reading a huge body at the cap', async function () {
      const huge = endlessBody(
        'audio/x-mpegurl',
        'http://a.example/x\n'.repeat(900)
      );
      const net = fakeNetwork({ [top]: huge.respond });
      const error = await resolveStreams(top, net).catch(caught => caught);
      expect(error.message).to.equal(PLAYLIST_TOO_LARGE);
      expect(huge.state.cancelled).to.equal(true);
      expect(huge.state.pulled).to.be.below(PLAYLIST_MAX_BYTES * 2);
    });

    it('refuses a declared Content-Length over the cap without reading', async function () {
      const net = fakeNetwork({
        [top]: () =>
          new Response('[playlist]\nFile1=http://a.example/s', {
            headers: { 'content-length': String(PLAYLIST_MAX_BYTES + 1) },
          }),
      });
      const error = await resolveStreams(top, net).catch(caught => caught);
      expect(error.message).to.equal(PLAYLIST_TOO_LARGE);
    });

    it('refuses real HLS', async function () {
      const url = 'https://a.example/bbc_radio_one.m3u8';
      const net = fakeNetwork({ [url]: fixture('bbc-hls-master.m3u8') });
      const error = await resolveStreams(url, net).catch(caught => caught);
      expect(error.message).to.equal(PLAYLIST_HLS);
    });

    it('refuses a BOM-prefixed HLS playlist without #EXTM3U', async function () {
      const url = 'https://a.example/live.m3u8';
      const bomHls =
        '\uFEFF#EXT-X-VERSION:3\n#EXTINF:10,\nhttps://a.example/seg.ts\n';
      expect(isHlsPlaylist(bomHls)).to.equal(true);
      expect(playlistEntries(bomHls, url)).to.deep.equal({
        hls: true,
        urls: [],
      });
      const net = fakeNetwork({ [url]: bomHls });
      const error = await resolveStreams(url, net).catch(caught => caught);
      expect(error).to.be.instanceOf(PlaylistError);
      expect(error.message).to.equal(PLAYLIST_HLS);
    });

    it('detects binary streams split across initial chunks', async function () {
      const url = 'https://a.example/listen.pls';
      const net = fakeNetwork({
        [url]: () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([0x49]));
                controller.enqueue(
                  new Uint8Array([0x44, 0x33, 0x03, 0x00, 0x00, 0x00])
                );
                controller.close();
              },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
            }
          ),
      });
      expect(await resolveStreams(url, net)).to.deep.equal({
        streams: [url],
        fromPlaylist: false,
      });
    });

    it('ignores NUL bytes after the first 512 bytes when split across chunks', async function () {
      const url = 'https://a.example/listen.pls';
      const head = new TextEncoder().encode(
        '[playlist]\nFile1=https://stream.example/live.mp3\n'
      );
      const pad = new Uint8Array(512 - head.length).fill(0x20);
      const net = fakeNetwork({
        [url]: () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(head);
                controller.enqueue(pad);
                controller.enqueue(new Uint8Array([0x00]));
                controller.close();
              },
            }),
            {
              status: 200,
              headers: { 'content-type': 'audio/x-scpls' },
            }
          ),
      });
      expect(await resolveStreams(url, net)).to.deep.equal({
        streams: ['https://stream.example/live.mp3'],
        fromPlaylist: true,
      });
    });

    it('enforces the UTF-8 byte cap when response.body is unavailable', async function () {
      const url = 'https://a.example/listen.pls';
      const body = 'é'.repeat(40_000);
      const net = fakeNetwork({
        [url]: () => ({
          ok: true,
          url,
          headers: new Headers({ 'content-type': 'audio/x-scpls' }),
          body: null,
          text: async () => body,
        }),
      });
      const error = await resolveStreams(url, net).catch(caught => caught);
      expect(error).to.be.instanceOf(PlaylistError);
      expect(error.message).to.equal(PLAYLIST_TOO_LARGE);
    });

    it('resolves an extensionless URL that redirects to a playlist served as text/plain', async function () {
      const url = 'https://radio.example/listen';
      const net = fakeNetwork({
        [url]: () => {
          const response = new Response(fixture('somafm-groovesalad.pls'), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
          Object.defineProperty(response, 'url', {
            value: 'https://cdn.example/groovesalad.pls',
          });
          return response;
        },
      });
      const result = await resolveStreams(url, net);
      expect(result.fromPlaylist).to.equal(true);
      expect(result.streams[0]).to.equal(
        'https://ice1.somafm.com/groovesalad-128-mp3'
      );
    });

    it('refuses HLS when an extensionless URL redirects to .m3u8 served as text/plain', async function () {
      const url = 'https://radio.example/listen';
      const net = fakeNetwork({
        [url]: () => {
          const response = new Response(fixture('bbc-hls-master.m3u8'), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
          Object.defineProperty(response, 'url', {
            value: 'https://cdn.example/master.m3u8',
          });
          return response;
        },
      });
      const error = await resolveStreams(url, net).catch(caught => caught);
      expect(error).to.be.instanceOf(PlaylistError);
      expect(error.message).to.equal(PLAYLIST_HLS);
    });

    it('surfaces PLAYLIST_TOO_LARGE instead of falling back to direct playback on an extensionless playlist', async function () {
      const url = 'https://radio.example/live';
      const huge = endlessBody(
        'audio/x-mpegurl',
        'http://a.example/x\n'.repeat(900)
      );
      const net = fakeNetwork({ [url]: huge.respond });
      const error = await resolveStreams(url, net).catch(caught => caught);
      expect(error).to.be.instanceOf(PlaylistError);
      expect(error.message).to.equal(PLAYLIST_TOO_LARGE);
      expect(huge.state.cancelled).to.equal(true);
    });

    it('reads a plain M3U named .m3u8', async function () {
      const url = 'https://a.example/jazz.m3u8';
      const net = fakeNetwork({ [url]: fixture('icecast-mount.m3u8') });
      expect((await resolveStreams(url, net)).streams).to.deep.equal([
        'http://icecast.example.org:8000/jazz-cafe.ogg',
      ]);
    });

    it('gives up on a playlist that never answers', async function () {
      const net = fakeNetwork({ [top]: hangingRoute });
      const started = Date.now();
      const error = await resolveStreams(top, {
        ...net,
        timeoutMs: 30,
      }).catch(caught => caught);
      expect(error.message).to.equal(PLAYLIST_UNREACHABLE);
      expect(Date.now() - started).to.be.below(1000);
    });

    it('gives up even if fetch ignores the abort signal', async function () {
      const fetchImpl = () => new Promise(() => undefined);
      const error = await resolveStreams(top, {
        fetchImpl,
        timeoutMs: 30,
      }).catch(caught => caught);
      expect(error.message).to.equal(PLAYLIST_UNREACHABLE);
    });

    it('treats an error page or HTTP error as unreachable', async function () {
      const page = fakeNetwork({
        [top]: { body: '<html>Login</html>', type: 'text/html' },
      });
      expect(
        (await resolveStreams(top, page).catch(caught => caught)).message
      ).to.equal(PLAYLIST_UNREACHABLE);
      const missing = fakeNetwork({
        [top]: () => new Response('nope', { status: 404 }),
      });
      expect(
        (await resolveStreams(top, missing).catch(caught => caught)).message
      ).to.equal(PLAYLIST_UNREACHABLE);
    });

    it('aborts when playback is stopped', async function () {
      const net = fakeNetwork({ [top]: hangingRoute });
      const abort = new AbortController();
      const pending = resolveStreams(top, { ...net, signal: abort.signal });
      abort.abort();
      const error = await pending.catch(caught => caught);
      expect(error).to.not.be.instanceOf(PlaylistError);
    });
  });

  describe('play path', function () {
    let savedAudio;
    let savedFetch;

    /** Plays succeed only for URLs in `FakeAudio.live`. */
    class FakeAudio {
      static instances = [];
      static live = new Set();
      static tried = [];

      constructor() {
        this.src = '';
        this.paused = true;
        this.events = {};
        FakeAudio.instances.push(this);
      }

      addEventListener(type, listener) {
        (this.events[type] ??= []).push(listener);
      }

      setAttribute() {}

      removeAttribute() {
        this.src = '';
      }

      load() {}

      pause() {
        this.paused = true;
      }

      async play() {
        FakeAudio.tried.push(this.src);
        if (!FakeAudio.live.has(this.src)) {
          throw new Error('NotSupportedError');
        }
        this.paused = false;
      }
    }

    beforeEach(function () {
      savedAudio = globalThis.Audio;
      savedFetch = globalThis.fetch;
      globalThis.Audio = FakeAudio;
      FakeAudio.instances = [];
      FakeAudio.live = new Set();
      FakeAudio.tried = [];
    });

    afterEach(function () {
      globalThis.Audio = savedAudio;
      globalThis.fetch = savedFetch;
    });

    function station(streamUrl) {
      return {
        id: '595687e1-9fa0-49d7-8cb7-d6ed63f6d8b3',
        name: 'Example FM',
        streamUrl,
        favicon: '',
        countryCode: 'US',
        tags: '',
        codec: 'MP3',
        bitrate: 128,
      };
    }

    function controllerWith(player) {
      const sleeps = [];
      const controller = new ShoutKitController({
        directory: {
          search: async () => [],
          topStations: async () => [],
          stationsByTag: async () => [],
          resolveStream: async value => value,
        },
        player,
        store: {
          load: async () => ({ favorites: [], lastStation: null }),
          save: async () => undefined,
        },
        sleep: async ms => {
          sleeps.push(ms);
        },
      });
      return { controller, sleeps };
    }

    it('plays the first working stream from a playlist', async function () {
      const pls = 'https://radio.example/listen.pls';
      const net = fakeNetwork({
        [pls]:
          '[playlist]\nFile1=https://dead.example/s\nFile2=https://ok.example/s.mp3',
      });
      globalThis.fetch = net.fetchImpl;
      FakeAudio.live.add('https://ok.example/s.mp3');
      const player = new DomAudioPlayer();
      await player.play(pls);
      expect(FakeAudio.tried).to.deep.equal([
        'https://dead.example/s',
        'https://ok.example/s.mp3',
      ]);
      expect(await player.current()).to.equal('https://ok.example/s.mp3');
      await player.stop();
    });

    it('plays through nested playlists', async function () {
      const net = fakeNetwork({
        'https://radio.example/a.m3u': 'nested/b.xspf',
        'https://radio.example/nested/b.xspf': {
          body: fixture('icecast-mount.xspf'),
          type: 'application/xspf+xml',
        },
      });
      globalThis.fetch = net.fetchImpl;
      FakeAudio.live.add('https://cdn.example.org/jazz-cafe.mp3?a=1&b=2');
      const { controller } = controllerWith(new DomAudioPlayer());
      await controller.start();
      await controller.play(station('https://radio.example/a.m3u'));
      expect(controller.snapshot().phase).to.equal('playing');
      expect(FakeAudio.tried).to.have.length(2);
      await controller.stop();
    });

    it('shows a clear error, without retrying, when no entry is playable', async function () {
      const pls = 'https://radio.example/listen.pls';
      const net = fakeNetwork({
        [pls]: [
          '[playlist]',
          'File1=file:///etc/passwd',
          'File2=data:audio/mpeg;base64,AAAA',
          'File3=javascript:alert(1)',
          'File4=http://user:secret@radio.example/live',
          'File5=mms://radio.example/live',
        ].join('\n'),
      });
      globalThis.fetch = net.fetchImpl;
      const { controller, sleeps } = controllerWith(new DomAudioPlayer());
      await controller.start();
      await controller.play(station(pls));
      const snapshot = controller.snapshot();
      expect(snapshot.phase).to.equal('error');
      expect(snapshot.statusText).to.equal(PLAYLIST_NO_STREAM);
      expect(sleeps).to.deep.equal([]);
      expect(FakeAudio.tried).to.deep.equal([]);
      expect(net.requests).to.deep.equal([pls]);
    });

    it('shows a clear error for a playlist that points to itself', async function () {
      const pls = 'https://radio.example/self.pls';
      const net = fakeNetwork({ [pls]: `[playlist]\nFile1=self.pls` });
      globalThis.fetch = net.fetchImpl;
      const { controller } = controllerWith(new DomAudioPlayer());
      await controller.start();
      await controller.play(station(pls));
      expect(controller.snapshot().statusText).to.equal(PLAYLIST_NO_STREAM);
      expect(net.requests).to.deep.equal([pls]);
    });

    it('shows a clear error for a huge playlist body', async function () {
      const pls = 'https://radio.example/huge.m3u';
      const huge = endlessBody(
        'audio/x-mpegurl',
        '#EXTINF:-1,x\n'.repeat(2000)
      );
      globalThis.fetch = fakeNetwork({ [pls]: huge.respond }).fetchImpl;
      const { controller } = controllerWith(new DomAudioPlayer());
      await controller.start();
      await controller.play(station(pls));
      expect(controller.snapshot().phase).to.equal('error');
      expect(controller.snapshot().statusText).to.equal(PLAYLIST_TOO_LARGE);
      expect(huge.state.cancelled).to.equal(true);
    });

    it('retries when every stream in the playlist fails, then says so', async function () {
      const pls = 'https://radio.example/listen.pls';
      const net = fakeNetwork({
        [pls]:
          '[playlist]\nFile1=https://a.example/1\nFile2=https://a.example/2',
      });
      globalThis.fetch = net.fetchImpl;
      const { controller, sleeps } = controllerWith(new DomAudioPlayer());
      await controller.start();
      await controller.play(station(pls));
      expect(sleeps).to.have.length(3);
      expect(controller.snapshot().phase).to.equal('error');
      expect(controller.snapshot().statusText).to.equal(
        PLAYLIST_STREAMS_FAILED
      );
      expect(net.requests).to.have.length(4);
    });

    it('refuses an HLS station with its own message', async function () {
      // No `.m3u8` in the name, so only the Content-Type and the
      // `#EXT-X-` tags say it is HLS.
      const url = 'https://radio.example/live';
      globalThis.fetch = fakeNetwork({
        [url]: {
          body: fixture('bbc-hls-master.m3u8'),
          type: 'application/vnd.apple.mpegurl',
        },
      }).fetchImpl;
      const { controller, sleeps } = controllerWith(new DomAudioPlayer());
      await controller.start();
      await controller.play(station(url));
      expect(controller.snapshot().statusText).to.equal(PLAYLIST_HLS);
      expect(sleeps).to.deep.equal([]);
      expect(FakeAudio.tried).to.deep.equal([]);
    });

    it('stops the playlist request when playback stops', async function () {
      const pls = 'https://radio.example/slow.pls';
      let aborted = false;
      globalThis.fetch = fakeNetwork({
        [pls]: signal => {
          signal?.addEventListener('abort', () => {
            aborted = true;
          });
          return hangingRoute(signal);
        },
      }).fetchImpl;
      const player = new DomAudioPlayer();
      const playing = player.play(pls).catch(() => 'cancelled');
      await delay(5);
      await player.stop();
      await playing;
      expect(aborted).to.equal(true);
      expect(FakeAudio.tried).to.deep.equal([]);
      expect(await player.current()).to.equal('');
    });
  });

  describe('properties', function () {
    const base = 'https://pl.example/dir/list.m3u';

    // Pieces of every format, plus things a hostile server might send, so
    // generated bodies hit the parsers' branches rather than plain text.
    const token = fc.constantFrom(
      '[playlist]',
      '[Playlist]\r\n',
      'File1=',
      'FILE2=',
      'file10=',
      'Title1=',
      '#EXTM3U\n',
      '#EXTINF:-1,',
      '#EXT-X-STREAM-INF:',
      '<asx>',
      '<ref href="',
      '<REF HREF=',
      "<entryref href='",
      '<playlist>',
      '<trackList>',
      '<location>',
      '</location>',
      '<![CDATA[',
      ']]>',
      '<!--',
      '-->',
      '&amp;',
      '&#x',
      '&#',
      '&xxe;',
      '"',
      "'",
      '>',
      '/>',
      '\n',
      '\r\n',
      '\r',
      ' ',
      '\u0000',
      '﻿',
      'http://a.example/s',
      'https://b.example/live.mp3',
      'https://c.example/next.pls',
      'http://user:pw@d.example/',
      'file:///etc/passwd',
      'data:audio/mpeg;base64,AA',
      'javascript:alert(1)',
      'mms://e.example/',
      '//f.example/x',
      '../up',
      '?q=1',
      'stream.mp3'
    );
    const body = fc.oneof(
      fc.string({ maxLength: 400 }),
      fc.string({ maxLength: 200, unit: 'grapheme' }),
      fc
        .array(fc.oneof(token, fc.string({ maxLength: 8 })), { maxLength: 120 })
        .map(parts => parts.join(''))
    );

    it('parsers never throw and return trimmed, non-empty strings', async function () {
      await fc.assert(
        fc.property(body, text => {
          for (const parse of [parsePls, parseM3u, parseXspf, parseAsx]) {
            const out = parse(text);
            expect(out).to.be.an('array');
            for (const entry of out) {
              expect(entry).to.be.a('string');
              expect(entry.length).to.be.above(0);
            }
          }
          expect(
            parsePls(text).every(entry => entry === entry.trim())
          ).to.equal(true);
          expect(
            parseM3u(text).every(entry => entry === entry.trim())
          ).to.equal(true);
        }),
        { numRuns: RUNS }
      );
    });

    it('only playable, credential-free http(s) URLs come out', async function () {
      await fc.assert(
        fc.property(body, text => {
          const { hls, urls } = playlistEntries(text, base);
          if (hls) {
            expect(urls).to.deep.equal([]);
          }
          expect(urls.length).to.be.at.most(100);
          expect(new Set(urls).size).to.equal(urls.length);
          for (const url of urls) {
            expect(isPlayableStreamUrl(url)).to.equal(true);
            const parsed = new URL(url);
            expect(['http:', 'https:']).to.include(parsed.protocol);
            expect(parsed.username + parsed.password).to.equal('');
            expect(url.length).to.be.at.most(2000);
          }
        }),
        { numRuns: RUNS }
      );
    });

    it('round-trips generated playlists in every format', async function () {
      const xml = value =>
        value
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('"', '&quot;');
      await fc.assert(
        fc.property(
          fc.array(fc.webUrl({ withQueryParameters: true }), {
            minLength: 1,
            maxLength: 8,
          }),
          urls => {
            const pls = [
              '[playlist]',
              `NumberOfEntries=${urls.length}`,
              ...urls.map((url, index) => `File${index + 1}=${url}`),
            ].join('\r\n');
            const m3u = [
              '#EXTM3U',
              ...urls.flatMap(url => ['#EXTINF:-1,x', url]),
            ].join('\n');
            const xspf = `<playlist><trackList>${urls
              .map(url => `<track><location>${xml(url)}</location></track>`)
              .join('')}</trackList></playlist>`;
            const asx = `<asx>${urls
              .map(url => `<entry><ref href="${xml(url)}"/></entry>`)
              .join('')}</asx>`;
            expect(parsePls(pls)).to.deep.equal(urls);
            expect(parseM3u(m3u)).to.deep.equal(urls);
            expect(parseXspf(xspf)).to.deep.equal(urls);
            expect(parseAsx(asx)).to.deep.equal(urls);
          }
        ),
        { numRuns: RUNS }
      );
    });

    it('parse a capped body of adversarial repeats in bounded time', function () {
      const patterns = [
        '<ref ',
        '<location>',
        '<location ',
        '<!--',
        '<trackList',
        'File1=',
        '&#x1;',
        '#EXT-X-',
        'a'.repeat(31) + '\n',
        '\r',
      ];
      for (const pattern of patterns) {
        const text = pattern
          .repeat(Math.ceil(PLAYLIST_MAX_BYTES / pattern.length))
          .slice(0, PLAYLIST_MAX_BYTES);
        for (const parse of [parsePls, parseM3u, parseXspf, parseAsx]) {
          const started = performance.now();
          parse(text);
          const elapsed = performance.now() - started;
          expect(
            elapsed,
            `${parse.name} on ${JSON.stringify(pattern)}`
          ).to.be.below(500);
        }
        const started = performance.now();
        playlistEntries(text, base);
        expect(performance.now() - started).to.be.below(500);
      }
    });

    it('resolution over any network stays within its limits', async function () {
      const route = fc.oneof(
        body,
        fc.record({
          body,
          type: fc.constantFrom(
            'audio/x-scpls',
            'audio/mpeg',
            'text/html',
            'application/xspf+xml'
          ),
        }),
        fc.constant(undefined)
      );
      await fc.assert(
        fc.property(
          fc.dictionary(
            fc.constantFrom(
              'https://pl.example/top.pls',
              'https://c.example/next.pls',
              'https://pl.example/dir/next.pls',
              'https://pl.example/top.m3u'
            ),
            route
          ),
          fc.constantFrom(
            'https://pl.example/top.pls',
            'https://pl.example/stream'
          ),
          async (routes, url) => {
            const clean = Object.fromEntries(
              Object.entries(routes).filter(([, value]) => value !== undefined)
            );
            const net = fakeNetwork(clean);
            let result;
            try {
              result = await resolveStreams(url, { ...net, timeoutMs: 200 });
            } catch (error) {
              expect(error).to.be.instanceOf(PlaylistError);
              return;
            }
            expect(result.streams.length).to.be.within(1, PLAYLIST_MAX_ENTRIES);
            for (const stream of result.streams) {
              expect(isPlayableStreamUrl(stream)).to.equal(true);
            }
            expect(net.requests.length).to.be.at.most(1 + PLAYLIST_MAX_ENTRIES);
          }
        ),
        { numRuns: Math.min(RUNS, 200) }
      );
    });
  });
});
