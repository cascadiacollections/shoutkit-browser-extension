// Messages reach the background from the popup and the offscreen document,
// and the station objects in them started as directory data anyone can
// write. These tests send malformed and hostile messages and check what the
// background lets through: which URLs reach the player, which hosts are
// fetched, and what is saved.
import { expect } from 'chai';
import fc from 'fast-check';

import { stationFromUnknown } from '../app/scripts/stations.ts';

const RUNS = Number(process.env.FC_RUNS ?? 200);

const uuid = '595687e1-9fa0-49d7-8cb7-d6ed63f6d8b3';
const hostileUrls = [
  'javascript:alert(1)',
  'data:audio/mpeg;base64,AAAA',
  'file:///etc/passwd',
  'chrome-extension://abc/popup.html',
  'https://user:pw@example.com/live',
  'blob:https://example.com/1',
  'https://example.com/live.m3u8',
];

function station(overrides = {}) {
  return {
    id: uuid,
    name: 'Example FM',
    streamUrl: 'https://example.com/live.mp3',
    favicon: '',
    countryCode: 'US',
    tags: 'jazz',
    codec: 'MP3',
    bitrate: 128,
    ...overrides,
  };
}

function isSafeStreamUrl(value) {
  const url = new URL(value);
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    !url.pathname.toLowerCase().endsWith('.m3u8')
  );
}

/**
 * A fresh background.ts against a fake `chrome`: the offscreen document
 * answers every play, and the directory serves hostile records.
 */
async function startBackground(tag) {
  const env = {
    storage: {},
    listeners: [],
    played: [],
    fetched: [],
    documentOpen: false,
  };
  const broadcast = message => {
    for (const listener of env.listeners) {
      listener(message, {}, () => {});
    }
  };
  globalThis.Audio = undefined;
  globalThis.fetch = async (input, _init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    env.fetched.push(url);
    if (url.pathname === '/json/servers') {
      return Response.json([{ name: 'de1.api.radio-browser.info' }]);
    }
    if (url.pathname.startsWith('/json/url/')) {
      return Response.json({ url: 'javascript:alert(1)' });
    }
    return Response.json(
      hostileUrls.map((streamUrl, index) => ({
        stationuuid: `00000000-0000-4000-8000-00000000000${index}`,
        name: `<b>Station ${index}</b>`,
        url: streamUrl,
        url_resolved: streamUrl,
        favicon: 'javascript:alert(1)',
      }))
    );
  };
  globalThis.chrome = {
    runtime: {
      onMessage: {
        addListener: listener => {
          env.listeners.push(listener);
        },
      },
      sendMessage: async message => {
        if (message?.target === 'offscreen' && message.type === 'play') {
          env.played.push(message.url);
          queueMicrotask(() => {
            broadcast({
              target: 'offscreen-player',
              event: 'playing',
              request: message.request,
            });
          });
        }
        if (message?.target === 'offscreen' && message.type === 'status') {
          return { url: '' };
        }
        return undefined;
      },
    },
    offscreen: {
      hasDocument: async () => env.documentOpen,
      createDocument: async () => {
        env.documentOpen = true;
      },
      closeDocument: async () => {
        env.documentOpen = false;
      },
    },
    storage: {
      local: {
        get: async keys => {
          const out = {};
          for (const key of keys) {
            if (key in env.storage) out[key] = env.storage[key];
          }
          return out;
        },
        set: async values => {
          Object.assign(env.storage, structuredClone(values));
        },
      },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    commands: { onCommand: { addListener() {} } },
  };
  // A query string loads a separate module instance, so each test gets its
  // own background with this test's `chrome`.
  await import(
    new URL(`../app/scripts/background.ts?test=${tag}`, import.meta.url).href
  );
  const controller = env.listeners.find(listener => listener.length === 3);
  env.send = message =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer')), 2000);
      const handled = controller(message, {}, value => {
        clearTimeout(timer);
        resolve(value);
      });
      if (handled !== true) {
        clearTimeout(timer);
        resolve(undefined);
      }
    });
  return env;
}

describe('background messages', function () {
  this.timeout(60_000);
  const globals = ['chrome', 'fetch', 'Audio'];
  let saved;
  let instance = 0;

  beforeEach(function () {
    saved = globals.map(name => globalThis[name]);
  });

  afterEach(function () {
    globals.forEach((name, index) => {
      globalThis[name] = saved[index];
    });
  });

  it('ignores messages for other contexts and answers unknown requests', async function () {
    const env = await startBackground((instance += 1));
    for (const message of [
      null,
      'play',
      42,
      { type: 'play', station: station() },
      { target: 'offscreen', type: 'play', url: 'https://example.com/x' },
      { target: 'popup', type: 'state' },
    ]) {
      expect(await env.send(message)).to.equal(undefined);
    }
    const unknown = await env.send({ target: 'controller', type: 'eval' });
    expect(unknown.ok).to.equal(false);
    expect(env.played).to.deep.equal([]);
  });

  it('refuses to play or save a station with an unsafe stream', async function () {
    const env = await startBackground((instance += 1));
    for (const streamUrl of hostileUrls) {
      const played = await env.send({
        target: 'controller',
        type: 'play',
        station: station({ streamUrl }),
      });
      expect(played.ok).to.equal(false);
      const saved = await env.send({
        target: 'controller',
        type: 'toggle-favorite',
        station: station({ streamUrl }),
      });
      expect(saved.favorites).to.deep.equal([]);
    }
    expect(env.played).to.deep.equal([]);
    expect(env.storage.favorites ?? []).to.deep.equal([]);
  });

  it('drops hostile directory records and an unsafe play-report URL', async function () {
    const env = await startBackground((instance += 1));
    const listed = await env.send({
      target: 'controller',
      type: 'search',
      query: 'x',
    });
    // Every record in the hostile list has an unplayable stream.
    expect(listed.stations.map(item => item.streamUrl)).to.deep.equal([]);
    const played = await env.send({
      target: 'controller',
      type: 'play',
      station: station(),
    });
    expect(played.ok).to.equal(true);
    // The click report answered javascript:, so the known stream plays.
    expect(env.played).to.deep.equal(['https://example.com/live.mp3']);
    for (const url of env.fetched) {
      expect(url.hostname.endsWith('.api.radio-browser.info')).to.equal(true);
      expect(url.protocol).to.equal('https:');
    }
  });

  it('survives any sequence of malformed controller messages', async function () {
    const env = await startBackground((instance += 1));
    const stationish = fc.oneof(
      fc.constant(station()),
      fc.record(
        {
          id: fc.oneof(fc.uuid(), fc.string({ maxLength: 90 })),
          name: fc.string({ maxLength: 40 }),
          streamUrl: fc.oneof(
            fc.constantFrom(...hostileUrls),
            fc.webUrl(),
            fc.string({ maxLength: 40 })
          ),
          favicon: fc.oneof(fc.webUrl(), fc.string({ maxLength: 20 })),
          bitrate: fc.anything(),
        },
        { requiredKeys: [] }
      ),
      fc.anything()
    );
    const message = fc.record(
      {
        target: fc.constant('controller'),
        type: fc.constantFrom(
          'snapshot',
          'search',
          'top',
          'tag',
          'play',
          'stop',
          'toggle',
          'toggle-favorite',
          'metadata-enabled',
          'bogus'
        ),
        query: fc.oneof(fc.string({ maxLength: 120 }), fc.anything()),
        tag: fc.oneof(
          fc.constantFrom('rock', '../json/servers', 'a&b=c'),
          fc.anything()
        ),
        station: stationish,
      },
      { requiredKeys: ['target', 'type'] }
    );
    await fc.assert(
      fc.asyncProperty(message, async request => {
        const answer = await env.send(request);
        expect(answer.ok).to.be.a('boolean');
        expect(answer.snapshot).to.be.an('object');
        expect(answer.favorites).to.be.an('array');
        for (const item of [...answer.favorites, ...answer.stations]) {
          expect(stationFromUnknown(item)).to.deep.equal(item);
          expect(isSafeStreamUrl(item.streamUrl)).to.equal(true);
        }
      }),
      { numRuns: RUNS }
    );
    for (const url of env.played) {
      expect(isSafeStreamUrl(url)).to.equal(true);
    }
    for (const url of env.fetched) {
      expect(url.hostname.endsWith('.api.radio-browser.info')).to.equal(true);
    }
    for (const item of env.storage.favorites ?? []) {
      expect(stationFromUnknown(item)).to.deep.equal(item);
    }
  });

  it('offscreen document plays only string URLs and reports a failed start', async function () {
    const sent = [];
    let listener = () => undefined;
    let fail = false;
    globalThis.Audio = class {
      addEventListener() {}
      setAttribute() {}
      removeAttribute() {}
      load() {}
      pause() {}
      play() {
        return fail
          ? Promise.reject(new Error('NotSupportedError'))
          : Promise.resolve();
      }
    };
    globalThis.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    globalThis.chrome = {
      runtime: {
        onMessage: {
          addListener: added => {
            listener = added;
          },
        },
        sendMessage: async message => {
          sent.push(message);
        },
      },
    };
    await import(
      new URL(
        `../app/scripts/offscreen.ts?test=${(instance += 1)}`,
        import.meta.url
      ).href
    );
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    for (const message of [
      null,
      { target: 'controller', type: 'play', url: 'https://example.com/a' },
      { target: 'offscreen', type: 'play', url: 42, request: 1 },
      { target: 'offscreen', type: 'play', request: 2 },
      { target: 'offscreen', type: 'eval' },
    ]) {
      expect(listener(message, {}, () => {})).to.equal(undefined);
    }
    await settle();
    expect(sent).to.deep.equal([]);

    fail = true;
    listener(
      {
        target: 'offscreen',
        type: 'play',
        url: 'https://example.com/a',
        request: 3,
      },
      {},
      () => {}
    );
    await settle();
    expect(sent).to.deep.equal([
      {
        target: 'offscreen-player',
        event: 'error',
        request: 3,
        detail: 'NotSupportedError',
      },
    ]);
    listener({ target: 'offscreen', type: 'refresh-metadata' }, {}, () => {});
    listener({ target: 'offscreen', type: 'stop' }, {}, () => {});
    await settle();
  });
});
