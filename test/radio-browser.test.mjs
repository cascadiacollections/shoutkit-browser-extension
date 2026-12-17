import { expect } from 'chai';
import { readFileSync } from 'node:fs';

import {
  ALL_MIRRORS,
  DirectoryError,
  FALLBACK_MIRRORS,
  RadioBrowserClient,
  parseServerList,
  parseStationList,
} from '../app/scripts/radio-browser.ts';

/**
 * Directory robustness, matching shoutkit-android#382 and shoutkit#324. All
 * responses are fixtures; nothing here reaches radio-browser.info.
 */

const MiB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

const mixedPage = readFileSync(
  new URL('./fixtures/radio-browser/stations-mixed.json', import.meta.url),
  'utf8'
);

const goodPage = JSON.stringify([
  {
    stationuuid: '595687e1-9fa0-49d7-8cb7-d6ed63f6d8b3',
    name: 'Example FM',
    url_resolved: 'https://example.com/live.mp3',
    codec: 'MP3',
    bitrate: 128,
    hls: 0,
  },
]);

function json(value, init = {}) {
  return new Response(typeof value === 'string' ? value : JSON.stringify(value), {
    status: 200,
    ...init,
  });
}

function servers(...names) {
  return json(names.map(name => ({ name })));
}

/**
 * A body that is only read on demand (high-water mark 0), so a test can see
 * how much of it the client pulled.
 */
function meteredBody(bytes, chunkSize) {
  const meter = { pulled: 0, cancelled: false };
  let offset = 0;
  const stream = new ReadableStream(
    {
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        meter.pulled += 1;
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
        offset += chunkSize;
      },
      cancel() {
        meter.cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );
  return { stream, meter };
}

/** A client whose fetch is `route(url, hostname, pathname)`; every request is logged. */
function clientFor(route, deps = {}) {
  const calls = [];
  const client = new RadioBrowserClient({
    fetchImpl: async input => {
      const href =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const parsed = new URL(href);
      calls.push({ hostname: parsed.hostname, pathname: parsed.pathname });
      return route(href, parsed.hostname, parsed.pathname);
    },
    sleep: async () => {},
    random: () => 0,
    now: () => 1_000_000_000_000,
    ...deps,
  });
  const stationCalls = () =>
    calls.filter(call => call.pathname !== '/json/servers');
  return { client, calls, stationCalls };
}

describe('Radio Browser robustness', function () {
  describe('records', function () {
    it('keeps the good records when others are mistyped, null, or blank', function () {
      const stations = parseStationList(mixedPage);
      expect(stations.map(station => station.name)).to.deep.equal([
        'Example FM',
        'Mistyped Bitrate',
        'Null Fields',
        'Padded Radio',
      ]);
      const [, mistyped, nulls] = stations;
      expect(mistyped.bitrate).to.equal(0);
      expect(nulls.streamUrl).to.equal('https://example.com/nulls.aac');
      expect(nulls.codec).to.equal('');
      expect(nulls.favicon).to.equal('');
    });

    it('trims padded stream URLs and station IDs', function () {
      const padded = parseStationList(mixedPage).find(
        station => station.name === 'Padded Radio'
      );
      expect(padded.id).to.equal('33333333-3333-4333-8333-333333333333');
      expect(padded.streamUrl).to.equal('https://example.com/padded.mp3');
      const original = parseStationList(
        JSON.stringify([
          {
            stationuuid: ' 33333333-3333-4333-8333-333333333333 ',
            name: 'Padded Radio',
            url: ' https://example.com/padded-original.mp3 ',
            url_resolved: '   ',
          },
        ])
      );
      expect(original[0].streamUrl).to.equal(
        'https://example.com/padded-original.mp3'
      );
    });

    it('lists a station the directory repeats once, keeping the first', function () {
      // A mirror can list one station twice; the popup showed two rows
      // (shoutkit#329, shoutkit-android RadioBrowserDirectory).
      const id = '595687e1-9fa0-49d7-8cb7-d6ed63f6d8b3';
      const stations = parseStationList(
        JSON.stringify([
          { stationuuid: id, name: 'First', url_resolved: 'https://a.example/1' },
          {
            stationuuid: '11111111-1111-4111-8111-111111111111',
            name: 'Other',
            url_resolved: 'https://b.example/s',
          },
          { stationuuid: ` ${id} `, name: 'Again', url_resolved: 'https://a.example/2' },
        ])
      );
      expect(stations.map(station => station.name)).to.deep.equal([
        'First',
        'Other',
      ]);
    });

    it('drops stations with a blank, null or non-text name, or no station ID', function () {
      const names = parseStationList(mixedPage).map(station => station.name);
      expect(names).to.not.include('   ');
      expect(names).to.not.include('');
      expect(names).to.not.include('No Station ID');
      expect(names).to.not.include('Numeric Station ID');
      expect(names).to.have.length(4);
    });

    it('keeps the server list when one entry has a null or missing name', function () {
      expect(
        parseServerList(
          JSON.stringify([
            { name: null, ip: '192.0.2.1' },
            { ip: '192.0.2.2' },
            null,
            { name: 'de2.api.radio-browser.info' },
            { name: 'de1.api.radio-browser.info', ip: '192.0.2.3' },
          ])
        )
      ).to.deep.equal([
        'https://de2.api.radio-browser.info',
        'https://de1.api.radio-browser.info',
      ]);
    });

    it('lists a whole page through the client despite bad records', async function () {
      const { client } = clientFor((url, hostname, pathname) =>
        pathname === '/json/servers'
          ? servers('de1.api.radio-browser.info')
          : json(mixedPage)
      );
      const found = await client.search('radio', 25);
      expect(found).to.have.length(4);
    });
  });

  describe('bodies that are not JSON', function () {
    const notJson = [
      ['an HTML error page', '<!DOCTYPE html><html><body>502</body></html>'],
      ['a parked mirror', '<html><h1>Welcome to nginx!</h1></html>'],
      ['plain text', 'Service Unavailable'],
      ['an empty body', ''],
      ['whitespace', ' \r\n\t '],
      ['a BOM and HTML', '﻿<html></html>'],
    ];
    for (const [label, body] of notJson) {
      it(`fails over to the next mirror on ${label} served with 200`, async function () {
        let served = 0;
        const { client, stationCalls } = clientFor(
          (url, hostname, pathname) => {
            if (pathname === '/json/servers') {
              return servers(
                'de1.api.radio-browser.info',
                'de2.api.radio-browser.info'
              );
            }
            served += 1;
            return json(served === 1 ? body : goodPage);
          }
        );
        const found = await client.search('example', 25);
        expect(found.map(station => station.name)).to.deep.equal([
          'Example FM',
        ]);
        expect(stationCalls()).to.have.length(2);
        expect(stationCalls()[0].hostname).to.not.equal(
          stationCalls()[1].hostname
        );
      });
    }

    it('reads a body that starts with a byte order mark', async function () {
      const { client } = clientFor((url, hostname, pathname) =>
        pathname === '/json/servers'
          ? servers('de1.api.radio-browser.info')
          : json(`﻿ \n${goodPage}`)
      );
      expect(await client.search('example', 25)).to.have.length(1);
    });

    it('gives up after three mirrors that all serve HTML', async function () {
      const { client, stationCalls } = clientFor((url, hostname, pathname) =>
        pathname === '/json/servers'
          ? servers('de1.api.radio-browser.info', 'de2.api.radio-browser.info')
          : json('<html>busy</html>')
      );
      let failure = null;
      try {
        await client.search('example', 25);
      } catch (error) {
        failure = error;
      }
      expect(failure).to.be.instanceOf(DirectoryError);
      expect(failure.retryable).to.equal(true);
      expect(stationCalls()).to.have.length(3);
    });

    it('still fails once on JSON that is not a station list', async function () {
      const { client, stationCalls } = clientFor((url, hostname, pathname) =>
        pathname === '/json/servers'
          ? servers('de1.api.radio-browser.info', 'de2.api.radio-browser.info')
          : json({ error: 'bad request' })
      );
      let failure = null;
      try {
        await client.search('example', 25);
      } catch (error) {
        failure = error;
      }
      expect(failure).to.be.instanceOf(DirectoryError);
      expect(failure.retryable).to.equal(false);
      expect(stationCalls()).to.have.length(1);
    });
  });

  describe('body size', function () {
    function oversizeRoute(meters, headers = {}) {
      let served = 0;
      return (url, hostname, pathname) => {
        if (pathname === '/json/servers') {
          return servers(
            'de1.api.radio-browser.info',
            'de2.api.radio-browser.info'
          );
        }
        served += 1;
        if (served > 1) {
          return json(goodPage);
        }
        // Valid JSON, so only the size can reject it.
        const text = `[${' '.repeat(8 * MiB)}]`;
        const { stream, meter } = meteredBody(
          new TextEncoder().encode(text),
          64 * 1024
        );
        meters.push(meter);
        return new Response(stream, { status: 200, headers });
      };
    }

    it('stops reading a body past 4 MiB and fails over', async function () {
      const meters = [];
      const { client, stationCalls } = clientFor(oversizeRoute(meters));
      const found = await client.search('example', 25);
      expect(found).to.have.length(1);
      expect(stationCalls()).to.have.length(2);
      // 4 MiB is 64 chunks of 64 KiB; the 65th goes over.
      expect(meters[0].pulled).to.be.at.most(66);
      expect(meters[0].cancelled).to.equal(true);
    });

    it('does not read a body whose Content-Length is over 4 MiB', async function () {
      const meters = [];
      const { client, stationCalls } = clientFor(
        oversizeRoute(meters, { 'Content-Length': String(8 * MiB + 2) })
      );
      const found = await client.search('example', 25);
      expect(found).to.have.length(1);
      expect(stationCalls()).to.have.length(2);
      expect(meters[0].pulled).to.equal(0);
    });

    it('reads a body of exactly 4 MiB', async function () {
      const text = `[${' '.repeat(4 * MiB - 2)}]`;
      const { client } = clientFor((url, hostname, pathname) => {
        if (pathname === '/json/servers') {
          return servers('de1.api.radio-browser.info');
        }
        const { stream } = meteredBody(
          new TextEncoder().encode(text),
          64 * 1024
        );
        return new Response(stream, { status: 200 });
      });
      expect(await client.search('example', 25)).to.deep.equal([]);
    });
  });

  describe('mirrors', function () {
    it('reaches all.api.radio-browser.info when three or more mirrors are discovered', async function () {
      const { client, stationCalls } = clientFor((url, hostname, pathname) => {
        if (pathname === '/json/servers') {
          return servers(
            'de1.api.radio-browser.info',
            'de2.api.radio-browser.info',
            'fi1.api.radio-browser.info',
            'fr1.api.radio-browser.info'
          );
        }
        if (`https://${hostname}` === ALL_MIRRORS) {
          return json(goodPage);
        }
        return new Response('', { status: 503 });
      });
      const found = await client.search('example', 25);
      expect(found).to.have.length(1);
      const hosts = stationCalls().map(call => `https://${call.hostname}`);
      expect(hosts).to.have.length(3);
      expect(hosts.at(-1)).to.equal(ALL_MIRRORS);
      expect(new Set(hosts).size).to.equal(3);
    });

    it('no longer falls back to the retired at1 and nl1 mirrors', async function () {
      expect(FALLBACK_MIRRORS).to.not.include(
        'https://at1.api.radio-browser.info'
      );
      expect(FALLBACK_MIRRORS).to.not.include(
        'https://nl1.api.radio-browser.info'
      );
      expect(FALLBACK_MIRRORS.at(-1)).to.equal(ALL_MIRRORS);

      for (const seed of [0, 0.3, 0.6, 0.99]) {
        const { client, stationCalls } = clientFor(
          () => {
            throw new TypeError('Failed to fetch');
          },
          { random: () => seed }
        );
        let failure = null;
        try {
          await client.search('example', 25);
        } catch (error) {
          failure = error;
        }
        expect(failure).to.be.instanceOf(DirectoryError);
        const hosts = stationCalls().map(call => `https://${call.hostname}`);
        expect(hosts).to.have.length(3);
        expect(hosts.at(-1)).to.equal(ALL_MIRRORS);
        expect(hosts.every(host => FALLBACK_MIRRORS.includes(host))).to.equal(
          true
        );
      }
    });
  });

  describe('clock changes', function () {
    function counted() {
      const counts = { servers: 0, top: 0 };
      const route = (url, hostname, pathname) => {
        if (pathname === '/json/servers') {
          counts.servers += 1;
          return servers('de1.api.radio-browser.info');
        }
        if (pathname === '/json/stations/topclick') {
          counts.top += 1;
        }
        return json(goodPage);
      };
      return { counts, route };
    }

    it('rediscovers mirrors when the clock is set back', async function () {
      let clock = 1_000_000_000_000;
      const { counts, route } = counted();
      const { client } = clientFor(route, { now: () => clock });
      await client.search('example', 25);
      clock += 60 * 60 * 1000;
      await client.search('example', 25);
      expect(counts.servers).to.equal(1);
      clock -= DAY_MS;
      await client.search('example', 25);
      expect(counts.servers).to.equal(2);
    });

    it('refetches top stations when the clock is set back', async function () {
      let clock = 1_000_000_000_000;
      const { counts, route } = counted();
      const { client } = clientFor(route, { now: () => clock });
      await client.topStations(25);
      clock += 30 * 1000;
      await client.topStations(25);
      expect(counts.top).to.equal(1);
      clock -= 60 * 60 * 1000;
      await client.topStations(25);
      expect(counts.top).to.equal(2);
    });
  });
});
