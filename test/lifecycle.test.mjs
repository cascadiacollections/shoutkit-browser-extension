import { expect } from 'chai';
import sinon from 'sinon';

import { DomAudioPlayer } from '../app/scripts/audio-engine.ts';
import { ShoutKitController } from '../app/scripts/controller.ts';
import { OffscreenPlayer } from '../app/scripts/offscreen-player.ts';
import { PLAYLIST_NO_STREAM } from '../app/scripts/playlist.ts';

const station = {
  id: '595687e1-9fa0-49d7-8cb7-d6ed63f6d8b3',
  name: 'Example FM',
  streamUrl: 'https://example.com/live.mp3',
  favicon: '',
  countryCode: 'US',
  tags: 'jazz',
  codec: 'MP3',
  bitrate: 128,
};

const other = {
  ...station,
  id: '11111111-2222-3333-4444-555555555555',
  name: 'Other FM',
  streamUrl: 'https://example.org/other.mp3',
};

const directory = {
  search: async () => [],
  topStations: async () => [],
  stationsByTag: async () => [],
  resolveStream: async value => value,
};

function delay(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/** Resolves to 'done' if `promise` settles within `ms`, else 'blocked'. */
function settlesWithin(promise, ms) {
  return Promise.race([
    promise.then(
      () => 'done',
      () => 'done'
    ),
    delay(ms).then(() => 'blocked'),
  ]);
}

function gate() {
  let open = () => {};
  const opened = new Promise(resolve => {
    open = resolve;
  });
  return { opened, open };
}

/** A store whose first load waits, like chrome.storage after a worker wakes. */
function slowStore(initial, until) {
  const saved = { ...initial };
  return {
    saved,
    async load() {
      await until;
      return { favorites: saved.favorites, lastStation: saved.lastStation };
    },
    async save(library) {
      saved.favorites = library.favorites;
      saved.lastStation = library.lastStation;
    },
  };
}

/**
 * A store whose first `failures` loads reject, like chrome.storage.local.get
 * failing in a worker that just woke. Records every save.
 */
function failingStore(initial, failures) {
  const saved = { ...initial };
  const store = {
    saved,
    saves: [],
    loads: 0,
    async load() {
      store.loads += 1;
      if (store.loads <= failures) {
        throw new Error('storage unavailable');
      }
      return { favorites: saved.favorites, lastStation: saved.lastStation };
    },
    async save(library) {
      store.saves.push(library);
      saved.favorites = library.favorites;
      saved.lastStation = library.lastStation;
    },
  };
  return store;
}

function recordingPlayer(currentUrl = '') {
  const player = {
    urls: [],
    stopped: 0,
    listener: null,
    setListener(listener) {
      player.listener = listener;
    },
    async play(url) {
      player.urls.push(url);
    },
    async stop() {
      player.stopped += 1;
    },
    async current() {
      return currentUrl;
    },
    refreshMetadata() {},
  };
  return player;
}

/** Just enough of `chrome` for OffscreenPlayer and background.ts. */
function fakeChrome({ documentOpen = false, statusUrl = '', storage = {} }) {
  const env = {
    documentOpen,
    sent: [],
    listeners: [],
    commandListeners: [],
    badges: [],
    popupsOpened: 0,
    storageGate: Promise.resolve(),
    storage: { ...storage },
  };
  env.chrome = {
    runtime: {
      onMessage: {
        addListener: listener => {
          env.listeners.push(listener);
        },
      },
      sendMessage: async message => {
        env.sent.push(message);
        if (message?.target === 'offscreen' && message.type === 'status') {
          return env.documentOpen ? { url: statusUrl } : undefined;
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
          await env.storageGate;
          const out = {};
          for (const key of keys) {
            if (key in env.storage) {
              out[key] = env.storage[key];
            }
          }
          return out;
        },
        set: async values => {
          Object.assign(env.storage, values);
        },
      },
    },
    action: {
      setBadgeText: async ({ text }) => {
        env.badges.push(text);
      },
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
      openPopup: async () => {
        env.popupsOpened += 1;
      },
    },
    commands: {
      onCommand: {
        addListener: listener => {
          env.commandListeners.push(listener);
        },
      },
    },
  };
  return env;
}

/** An audio element whose play() waits until the test lets it start. */
class FakeAudio {
  static instances = [];
  static autoplay = false;

  constructor() {
    this.paused = true;
    this.src = '';
    this.preload = '';
    this.events = {};
    this.pending = null;
    FakeAudio.instances.push(this);
  }

  addEventListener(type, listener) {
    (this.events[type] ??= []).push(listener);
  }

  setAttribute() {}

  removeAttribute(name) {
    if (name === 'src') {
      this.src = '';
    }
  }

  load() {}

  play() {
    this.paused = false;
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      if (FakeAudio.autoplay) {
        this.pending = null;
        resolve();
      }
    });
  }

  pause() {
    this.paused = true;
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      const error = new Error(
        'The play() request was interrupted by a call to pause().'
      );
      error.name = 'AbortError';
      pending.reject(error);
    }
  }
}

describe('playback lifecycle', function () {
  let savedChrome;
  let savedAudio;

  beforeEach(function () {
    savedChrome = globalThis.chrome;
    savedAudio = globalThis.Audio;
    FakeAudio.instances = [];
    FakeAudio.autoplay = false;
  });

  afterEach(function () {
    globalThis.chrome = savedChrome;
    globalThis.Audio = savedAudio;
  });

  describe('controller before storage has loaded', function () {
    it('plays the last station when the shortcut wakes the worker', async function () {
      const loaded = gate();
      const player = recordingPlayer();
      const controller = new ShoutKitController({
        directory,
        player,
        store: slowStore(
          { favorites: [], lastStation: station },
          loaded.opened
        ),
        sleep: async () => {},
      });
      const starting = controller.start();
      const toggled = controller.toggle();
      loaded.open();
      await starting;
      await toggled;
      expect(player.urls).to.deep.equal([station.streamUrl]);
      expect(controller.snapshot().phase).to.equal('playing');
    });

    it('does not overwrite stored favorites with a save made before the load', async function () {
      const loaded = gate();
      const store = slowStore(
        { favorites: [station], lastStation: null },
        loaded.opened
      );
      const controller = new ShoutKitController({
        directory,
        player: recordingPlayer(),
        store,
        sleep: async () => {},
      });
      const starting = controller.start();
      const saving = controller.toggleFavorite(other);
      loaded.open();
      await starting;
      await saving;
      expect(store.saved.favorites.map(item => item.id)).to.deep.equal([
        other.id,
        station.id,
      ]);
      expect(controller.favorites().map(item => item.id)).to.deep.equal([
        other.id,
        station.id,
      ]);
    });
  });

  describe('favorites that fail to load', function () {
    function controllerWith(store, player = recordingPlayer()) {
      return new ShoutKitController({
        directory,
        player,
        store,
        sleep: async () => {},
      });
    }

    it('does not overwrite stored favorites when a toggle follows a failed load', async function () {
      const store = failingStore(
        { favorites: [station], lastStation: station },
        Infinity
      );
      const controller = controllerWith(store);
      await controller.start().catch(() => undefined);
      expect(controller.favoritesAvailable()).to.equal(false);

      const result = await controller.toggleFavorite(other);

      expect(store.saves).to.have.length(0);
      expect(store.saved.favorites.map(item => item.id)).to.deep.equal([
        station.id,
      ]);
      expect(result).to.deep.equal([]);
      expect(controller.favoritesAvailable()).to.equal(false);
    });

    it('does not overwrite stored favorites when a station plays after a failed load', async function () {
      const store = failingStore(
        { favorites: [station], lastStation: station },
        Infinity
      );
      const player = recordingPlayer();
      const controller = controllerWith(store, player);
      await controller.start().catch(() => undefined);

      await controller.play(other);

      expect(player.urls).to.deep.equal([other.streamUrl]);
      expect(controller.snapshot().phase).to.equal('playing');
      expect(store.saves).to.have.length(0);
      expect(store.saved.favorites.map(item => item.id)).to.deep.equal([
        station.id,
      ]);
    });

    it('reads storage again before a toggle, and applies the toggle to what is stored', async function () {
      const store = failingStore(
        { favorites: [station], lastStation: null },
        1
      );
      const changes = [];
      const controller = new ShoutKitController({
        directory,
        player: recordingPlayer(),
        store,
        sleep: async () => {},
        onChange: () => {
          changes.push(controller.favoritesAvailable());
        },
      });
      await controller.start().catch(() => undefined);
      expect(controller.favoritesAvailable()).to.equal(false);

      await controller.toggleFavorite(other);

      expect(controller.favoritesAvailable()).to.equal(true);
      expect(store.saved.favorites.map(item => item.id)).to.deep.equal([
        other.id,
        station.id,
      ]);
      expect(changes.at(-1)).to.equal(true);
    });

    it('keeps one toggle when two race the same retried load', async function () {
      const store = failingStore({ favorites: [], lastStation: null }, 1);
      const controller = controllerWith(store);
      await controller.start().catch(() => undefined);

      await Promise.all([
        controller.toggleFavorite(station),
        controller.toggleFavorite(other),
      ]);

      expect(
        store.saved.favorites.map(item => item.id).sort()
      ).to.deep.equal([station.id, other.id].sort());
    });

    it('recovers when asked to load again, without a toggle', async function () {
      const store = failingStore(
        { favorites: [station], lastStation: null },
        1
      );
      const controller = controllerWith(store);
      await controller.start().catch(() => undefined);

      await controller.loadFavorites();

      expect(controller.favoritesAvailable()).to.equal(true);
      expect(controller.favorites().map(item => item.id)).to.deep.equal([
        station.id,
      ]);
      expect(store.saves).to.have.length(0);
    });

    it('preserves stored lastStation when toggling a favorite after a failed initial load', async function () {
      const store = failingStore(
        { favorites: [station], lastStation: station },
        1
      );
      const controller = controllerWith(store);
      await controller.start().catch(() => undefined);

      await controller.toggleFavorite(other);

      expect(controller.snapshot().station?.id).to.equal(station.id);
      expect(controller.snapshot().statusText).to.equal('Stopped');
      expect(store.saved.lastStation?.id).to.equal(station.id);
    });

    it('restores lastStation when storage recovers and lets toggle play it', async function () {
      const store = failingStore(
        { favorites: [], lastStation: station },
        1
      );
      const player = recordingPlayer();
      const controller = controllerWith(store, player);
      await controller.start().catch(() => undefined);

      await controller.toggle();

      expect(player.urls).to.deep.equal([station.streamUrl]);
      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station?.id).to.equal(station.id);
    });

    it('keeps the newly played station when storage recovers during playback', async function () {
      const store = failingStore(
        { favorites: [station], lastStation: station },
        1
      );
      const player = recordingPlayer();
      const controller = controllerWith(store, player);
      await controller.start().catch(() => undefined);

      await controller.play(other);

      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station?.id).to.equal(other.id);
      expect(store.saved.lastStation?.id).to.equal(other.id);
      expect(store.saved.favorites.map(item => item.id)).to.deep.equal([
        station.id,
      ]);
    });
  });

  describe('worker restart while audio keeps playing', function () {
    it('reports the station that is still playing and lets toggle stop it', async function () {
      const player = recordingPlayer(station.streamUrl);
      const controller = new ShoutKitController({
        directory,
        player,
        store: slowStore(
          { favorites: [], lastStation: station },
          Promise.resolve()
        ),
        sleep: async () => {},
      });
      await controller.start();
      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station.id).to.equal(station.id);
      await controller.toggle();
      expect(player.stopped).to.equal(1);
      expect(player.urls).to.deep.equal([]);
      expect(controller.snapshot().phase).to.equal('idle');
    });

    it('asks an open offscreen document what it is playing', async function () {
      const env = fakeChrome({
        documentOpen: true,
        statusUrl: station.streamUrl,
      });
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();
      expect(await player.current()).to.equal(station.streamUrl);

      env.documentOpen = false;
      expect(await player.current()).to.equal('');
    });

    it('answers a status request from the offscreen document', async function () {
      const env = fakeChrome({});
      globalThis.chrome = env.chrome;
      globalThis.Audio = FakeAudio;
      FakeAudio.autoplay = true;
      await import('../app/scripts/offscreen.ts');
      const listener = env.listeners.at(-1);
      const status = () =>
        new Promise(resolve => {
          const async = listener(
            { target: 'offscreen', type: 'status' },
            {},
            resolve
          );
          expect(async).to.equal(true);
        });
      try {
        expect(await status()).to.deep.equal({ url: '' });
        listener({
          target: 'offscreen',
          type: 'play',
          url: station.streamUrl,
          request: 1,
        });
        await delay(0);
        expect(await status()).to.deep.equal({ url: station.streamUrl });
      } finally {
        // Also cancels the ICY title timer the play armed.
        listener({ target: 'offscreen', type: 'stop' });
        await delay(0);
      }
      expect(await status()).to.deep.equal({ url: '' });
    });

    it('restores a playing snapshot and badge in a restarted background', async function () {
      const env = fakeChrome({
        documentOpen: true,
        statusUrl: station.streamUrl,
        storage: { favorites: [station], lastStation: station },
      });
      const loaded = gate();
      env.storageGate = loaded.opened;
      globalThis.chrome = env.chrome;
      globalThis.Audio = undefined;
      await import('../app/scripts/background.ts');
      // The controller's listener is the one that takes sendResponse.
      const listener = env.listeners.find(item => item.length === 3);
      let response = null;
      const handled = listener(
        { target: 'controller', type: 'snapshot' },
        {},
        value => {
          response = value;
        }
      );
      expect(handled).to.equal(true);
      loaded.open();
      for (let tries = 0; tries < 50 && !response; tries += 1) {
        await delay(0);
      }
      expect(response.snapshot.phase).to.equal('playing');
      expect(response.snapshot.station.id).to.equal(station.id);
      expect(response.favorites).to.have.length(1);
      expect(env.badges.at(-1)).to.equal('ON');

      env.commandListeners[0]('toggle-playback');
      for (let tries = 0; tries < 50 && env.documentOpen; tries += 1) {
        await delay(0);
      }
      expect(env.sent.some(message => message.type === 'stop')).to.equal(true);
      expect(env.documentOpen).to.equal(false);
      expect(env.popupsOpened).to.equal(0);
    });
  });

  describe('worker restart while a stream is still connecting', function () {
    it('closes an offscreen document that is not playing yet', async function () {
      // The worker stopped mid-play or mid-reconnect. The document's audio
      // element may still start; the restarted popup would show Stopped.
      const env = fakeChrome({ documentOpen: true, statusUrl: '' });
      globalThis.chrome = env.chrome;
      const controller = new ShoutKitController({
        directory,
        player: new OffscreenPlayer(),
        store: slowStore(
          { favorites: [], lastStation: station },
          Promise.resolve()
        ),
        sleep: async () => {},
      });
      await controller.start();
      expect(controller.snapshot().phase).to.equal('idle');
      expect(controller.snapshot().station.id).to.equal(station.id);
      expect(env.sent.some(message => message.type === 'stop')).to.equal(true);
      expect(env.documentOpen).to.equal(false);
    });

    it('still plays when the worker wakes with no document', async function () {
      const env = fakeChrome({});
      globalThis.chrome = env.chrome;
      const controller = new ShoutKitController({
        directory,
        player: new OffscreenPlayer(),
        store: slowStore(
          { favorites: [], lastStation: station },
          Promise.resolve()
        ),
        sleep: async () => {},
      });
      await controller.start();
      const playing = controller.play(station);
      for (let tries = 0; tries < 20; tries += 1) {
        if (env.sent.some(message => message.type === 'play')) {
          break;
        }
        await delay(0);
      }
      const play = env.sent.find(message => message.type === 'play');
      expect(play.url).to.equal(station.streamUrl);
      for (const listener of env.listeners) {
        listener({
          target: 'offscreen-player',
          event: 'playing',
          request: play.request,
        });
      }
      await playing;
      expect(controller.snapshot().phase).to.equal('playing');
      expect(env.documentOpen).to.equal(true);
    });
  });

  describe('saving while playing', function () {
    it('keeps playing and reports no error when storage refuses the save', async function () {
      const player = recordingPlayer();
      const controller = new ShoutKitController({
        directory,
        player,
        store: {
          load: async () => ({ favorites: [], lastStation: null }),
          save: async () => {
            throw new Error('QUOTA_BYTES quota exceeded');
          },
        },
        sleep: async () => {},
      });
      await controller.start();
      await controller.play(station);
      expect(player.urls).to.deep.equal([station.streamUrl]);
      expect(controller.snapshot().phase).to.equal('playing');
    });
  });

  describe('song titles enabled after playback started', function () {
    let clock;
    let savedFetch;

    beforeEach(function () {
      savedFetch = globalThis.fetch;
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(function () {
      clock.restore();
      globalThis.fetch = savedFetch;
    });

    function icyResponse(title) {
      const meta = new TextEncoder().encode(`StreamTitle='${title}';`);
      const blocks = Math.ceil(meta.length / 16);
      const body = new Uint8Array(4 + 1 + blocks * 16);
      body[4] = blocks;
      body.set(meta, 5);
      return new Response(body, {
        status: 200,
        headers: { 'icy-metaint': '4' },
      });
    }

    it('keeps reading titles after the permission is granted', async function () {
      globalThis.Audio = FakeAudio;
      FakeAudio.autoplay = true;
      let allowed = false;
      let song = 0;
      let requests = 0;
      globalThis.fetch = async () => {
        requests += 1;
        if (!allowed) {
          // Without host access the cross-origin read is refused.
          throw new TypeError('Failed to fetch');
        }
        song += 1;
        return icyResponse(`Ada - Song ${song}`);
      };
      const titles = [];
      const player = new DomAudioPlayer();
      player.setListener({
        unexpectedStop() {},
        metadata: track => {
          titles.push(track.title);
        },
      });
      await player.play(station.streamUrl);
      // The first read and one retry fail, then polling stops.
      await clock.tickAsync(1_500 + 45_000 + 45_000);
      expect(requests).to.equal(2);
      expect(titles).to.deep.equal([]);

      allowed = true;
      player.refreshMetadata();
      await clock.tickAsync(0);
      expect(titles).to.deep.equal(['Song 1']);
      await clock.tickAsync(45_000 * 2);
      expect(titles).to.deep.equal(['Song 1', 'Song 2', 'Song 3']);
      await player.stop();
    });

    it('waits for the stream to start before reading a title', async function () {
      globalThis.Audio = FakeAudio;
      let requests = 0;
      globalThis.fetch = async () => {
        requests += 1;
        return icyResponse('Ada - Song');
      };
      const player = new DomAudioPlayer();
      const playing = player.play(station.streamUrl).catch(() => undefined);
      await clock.tickAsync(0);
      player.refreshMetadata();
      await clock.tickAsync(0);
      expect(requests).to.equal(0);
      FakeAudio.instances[0].pending.resolve();
      await playing;
      await clock.tickAsync(1_500);
      expect(requests).to.equal(1);
      await player.stop();
    });

    it('clears live state and defers titles when switching from a playing station', async function () {
      globalThis.Audio = FakeAudio;
      FakeAudio.autoplay = true;
      let requests = 0;
      globalThis.fetch = async () => {
        requests += 1;
        return icyResponse('Ada - Song');
      };
      const player = new DomAudioPlayer();
      await player.play(station.streamUrl);
      expect(await player.current()).to.equal(station.streamUrl);

      // Switch directly to another station whose audio.play() is still pending.
      FakeAudio.autoplay = false;
      const switching = player.play(other.streamUrl).catch(() => undefined);
      await clock.tickAsync(0);
      expect(await player.current()).to.equal('');

      player.refreshMetadata();
      await clock.tickAsync(0);
      expect(requests).to.equal(0);

      FakeAudio.instances[0].pending.resolve();
      await switching;
      expect(await player.current()).to.equal(other.streamUrl);
      await clock.tickAsync(1_500);
      expect(requests).to.equal(1);
      await player.stop();
    });

    it('reads a title immediately when refreshMetadata interrupts an in-flight sniff', async function () {
      globalThis.Audio = FakeAudio;
      FakeAudio.autoplay = true;
      let requests = 0;
      let firstAborted = false;
      globalThis.fetch = (_url, init) => {
        requests += 1;
        if (requests === 1) {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener(
              'abort',
              () => {
                firstAborted = true;
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true }
            );
          });
        }
        return Promise.resolve(icyResponse('Ada - Fresh Song'));
      };
      const titles = [];
      const player = new DomAudioPlayer();
      player.setListener({
        unexpectedStop() {},
        metadata: track => {
          titles.push(track.title);
        },
      });
      await player.play(station.streamUrl);
      await clock.tickAsync(1_500);
      expect(requests).to.equal(1);

      player.refreshMetadata();
      await clock.tickAsync(0);
      expect(firstAborted).to.equal(true);
      expect(requests).to.equal(2);
      expect(titles).to.deep.equal(['Fresh Song']);
      await player.stop();
    });

    it('stops metadata polling when the stream drops', async function () {
      globalThis.Audio = FakeAudio;
      FakeAudio.autoplay = true;
      let requests = 0;
      let aborted = false;
      globalThis.fetch = (_url, init) => {
        requests += 1;
        if (requests === 1) {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true }
            );
          });
        }
        return Promise.resolve(icyResponse('Ada - Ghost Song'));
      };
      const drops = [];
      const titles = [];
      const player = new DomAudioPlayer();
      player.setListener({
        unexpectedStop: reason => {
          drops.push(reason);
        },
        metadata: track => {
          titles.push(track.title);
        },
      });
      await player.play(station.streamUrl);
      await clock.tickAsync(1_500);
      expect(requests).to.equal(1);

      // An audio error ends live playback and must cancel the in-flight sniff
      // without re-arming polling.
      for (const listener of FakeAudio.instances[0].events['error'] ?? []) {
        listener();
      }
      await clock.tickAsync(0);
      expect(drops).to.deep.equal(['error']);
      expect(aborted).to.equal(true);

      await clock.tickAsync(45_000 * 2);
      expect(requests).to.equal(1);
      expect(titles).to.deep.equal([]);

      // An ended event before the first sniff fires must cancel the armed timer.
      await player.play(other.streamUrl);
      for (const listener of FakeAudio.instances[0].events['ended'] ?? []) {
        listener();
      }
      expect(drops).to.deep.equal(['error', 'ended']);
      await clock.tickAsync(1_500 + 45_000);
      expect(requests).to.equal(1);
      await player.stop();
    });
  });

  describe('stop while a stream is still connecting', function () {
    it('does not wait for the offscreen document to answer the play', async function () {
      const env = fakeChrome({ documentOpen: true });
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();
      const playing = player.play(station.streamUrl).catch(() => 'cancelled');
      for (let tries = 0; tries < 20; tries += 1) {
        if (env.sent.some(message => message.type === 'play')) {
          break;
        }
        await delay(0);
      }
      expect(await settlesWithin(player.stop(), 200)).to.equal('done');
      expect(await settlesWithin(playing, 200)).to.equal('done');
      expect(env.documentOpen).to.equal(false);
    });

    it('pauses the audio element instead of waiting for play() to start', async function () {
      globalThis.Audio = FakeAudio;
      const player = new DomAudioPlayer();
      const playing = player.play(station.streamUrl).catch(() => 'cancelled');
      await delay(0);
      const audio = FakeAudio.instances[0];
      expect(audio.paused).to.equal(false);
      expect(await settlesWithin(player.stop(), 200)).to.equal('done');
      expect(audio.paused).to.equal(true);
      expect(await settlesWithin(playing, 200)).to.equal('done');
      expect(await player.current()).to.equal('');
    });

    it('does not start a play that was queued before the stop', async function () {
      globalThis.Audio = FakeAudio;
      const player = new DomAudioPlayer();
      const first = player.play(station.streamUrl).catch(() => undefined);
      const second = player.play(other.streamUrl).catch(() => undefined);
      await delay(0);
      await settlesWithin(player.stop(), 200);
      await settlesWithin(Promise.all([first, second]), 200);
      const audio = FakeAudio.instances[0];
      expect(audio.paused).to.equal(true);
      expect(await player.current()).to.equal('');
    });
  });

  describe('stale stop and recovery against newer playback', function () {
    it('does not overwrite a newer play with idle when an earlier stop finishes late', async function () {
      const stopEntered = gate();
      const stopRelease = gate();
      const player = recordingPlayer();
      const controller = new ShoutKitController({
        directory,
        player,
        store: slowStore(
          { favorites: [], lastStation: null },
          Promise.resolve()
        ),
        sleep: async () => {},
      });
      await controller.start();
      await controller.play(station);

      player.stop = async () => {
        player.stopped += 1;
        stopEntered.open();
        await stopRelease.opened;
      };

      const stopping = controller.stop();
      await stopEntered.opened;

      const playing = controller.play(other);
      await playing;
      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station.id).to.equal(other.id);

      stopRelease.open();
      await stopping;

      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station.id).to.equal(other.id);
      expect(controller.snapshot().statusText).to.equal('Live');
    });

    it('does not overwrite a newer play with error when terminal recovery stop finishes late', async function () {
      const stopEntered = gate();
      const stopRelease = gate();
      const player = recordingPlayer();
      player.play = async url => {
        player.urls.push(url);
        if (url === station.streamUrl) {
          throw new Error(PLAYLIST_NO_STREAM);
        }
      };
      const controller = new ShoutKitController({
        directory,
        player,
        store: slowStore(
          { favorites: [], lastStation: null },
          Promise.resolve()
        ),
        sleep: async () => {},
      });
      await controller.start();

      player.stop = async () => {
        player.stopped += 1;
        stopEntered.open();
        await stopRelease.opened;
      };

      const failing = controller.play(station);
      await stopEntered.opened;

      const playing = controller.play(other);
      await playing;
      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station.id).to.equal(other.id);

      stopRelease.open();
      await failing;

      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station.id).to.equal(other.id);
      expect(controller.snapshot().statusText).to.equal('Live');
    });
  });

  describe('switching streams while a play is still connecting', function () {
    it('preempts a stalled audio.play() instead of waiting for its timeout', async function () {
      globalThis.Audio = FakeAudio;
      const player = new DomAudioPlayer({
        entryStallMs: 5_000,
        connectDeadlineMs: 10_000,
      });
      try {
        const first = player.play(station.streamUrl).catch(() => 'aborted');
        await delay(0);
        expect(FakeAudio.instances[0].src).to.equal(station.streamUrl);

        // Switch to a second station that starts immediately while the first is stalled.
        FakeAudio.autoplay = true;
        const second = player.play(other.streamUrl);
        expect(await settlesWithin(second, 200)).to.equal('done');
        expect(await settlesWithin(first, 200)).to.equal('done');
        expect(await player.current()).to.equal(other.streamUrl);
      } finally {
        await player.stop();
      }
    });

    it('preempts a hanging playlist fetch instead of waiting for its timeout', async function () {
      globalThis.Audio = FakeAudio;
      const savedFetch = globalThis.fetch;
      let aborted = false;
      globalThis.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('Aborted'));
          });
        });
      const player = new DomAudioPlayer({
        entryStallMs: 5_000,
        connectDeadlineMs: 10_000,
      });
      try {
        const first = player
          .play('https://example.com/slow.pls')
          .catch(() => 'aborted');
        await delay(0);

        FakeAudio.autoplay = true;
        const second = player.play(other.streamUrl);
        expect(await settlesWithin(second, 200)).to.equal('done');
        expect(await settlesWithin(first, 200)).to.equal('done');
        expect(aborted).to.equal(true);
        expect(await player.current()).to.equal(other.streamUrl);
      } finally {
        await player.stop();
        globalThis.fetch = savedFetch;
      }
    });
  });
});
