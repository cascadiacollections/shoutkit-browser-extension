import { expect } from 'chai';
import fc from 'fast-check';

import { DomAudioPlayer } from '../app/scripts/audio-engine.ts';
import { ShoutKitController } from '../app/scripts/controller.ts';
import { OffscreenPlayer } from '../app/scripts/offscreen-player.ts';

/**
 * Reconnect and fall-over rules shared with ShoutKit for Android
 * (shoutkit-android#383), smodr-winui3#58 and radio-slate#47:
 * - before anything has played, a failed or stalled entry falls over to the
 *   next one without spending the reconnect budget;
 * - once an entry has played, a reconnect goes to that entry only.
 * Plus what a Chrome service worker that slept through playback must keep.
 */

const PLAYLIST = 'https://radio.example/listen.pls';
const FIRST = 'https://a.example/stall.mp3';
const SECOND = 'https://b.example/live.mp3?token=secret-session';

const station = {
  id: '595687e1-9fa0-49d7-8cb7-d6ed63f6d8b3',
  name: 'Example FM',
  streamUrl: PLAYLIST,
  favicon: '',
  countryCode: 'US',
  tags: 'jazz',
  codec: 'MP3',
  bitrate: 128,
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

function settlesWithin(promise, ms) {
  return Promise.race([
    promise.then(
      () => 'resolved',
      () => 'rejected'
    ),
    delay(ms).then(() => 'blocked'),
  ]);
}

async function until(check, tries = 100) {
  for (let index = 0; index < tries && !check(); index += 1) {
    await delay(1);
  }
}

function gate() {
  let open = () => {};
  const opened = new Promise(resolve => {
    open = resolve;
  });
  return { opened, open };
}

function memoryStore(initial, loaded = Promise.resolve()) {
  const store = {
    saved: { ...initial },
    saves: [],
    async load() {
      await loaded;
      return {
        favorites: store.saved.favorites,
        lastStation: store.saved.lastStation,
      };
    },
    async save(library) {
      store.saves.push(structuredClone(library));
      store.saved = { ...library };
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

/**
 * An audio element. `play()` hangs for a URL in `StallingAudio.stalls`, like
 * a server that accepts the connection and never sends audio; it starts for
 * any other URL.
 */
class StallingAudio {
  static stalls = new Set();
  static instances = [];

  constructor() {
    this.src = '';
    this.events = {};
    this.pending = null;
    StallingAudio.instances.push(this);
  }

  addEventListener(type, listener) {
    (this.events[type] ??= []).push(listener);
  }

  fire(type) {
    for (const listener of this.events[type] ?? []) {
      listener({ type });
    }
  }

  setAttribute() {}

  removeAttribute(name) {
    if (name === 'src') {
      this.src = '';
    }
  }

  load() {
    this.#abort();
  }

  play() {
    if (StallingAudio.stalls.has(this.src)) {
      return new Promise((resolve, reject) => {
        this.pending = { resolve, reject };
      });
    }
    return Promise.resolve();
  }

  pause() {
    this.#abort();
  }

  #abort() {
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      const error = new Error('The play() request was interrupted.');
      error.name = 'AbortError';
      pending.reject(error);
    }
  }
}

function playlistFetch(entries) {
  return async url => {
    if (url === PLAYLIST) {
      const body = [
        '[playlist]',
        ...entries.map((entry, index) => `File${index + 1}=${entry}`),
        `NumberOfEntries=${entries.length}`,
      ].join('\n');
      return new Response(body, {
        headers: { 'content-type': 'audio/x-scpls' },
      });
    }
    // An ICY title read: no metadata.
    return new Response('', { status: 404 });
  };
}

describe('stream recovery', function () {
  const saved = {};

  beforeEach(function () {
    for (const name of ['Audio', 'fetch', 'chrome', 'document']) {
      saved[name] = globalThis[name];
    }
    globalThis.Audio = StallingAudio;
    StallingAudio.stalls = new Set();
    StallingAudio.instances = [];
  });

  afterEach(function () {
    for (const [name, value] of Object.entries(saved)) {
      globalThis[name] = value;
    }
  });

  describe('audio engine before anything has played', function () {
    it('falls over from a stalled playlist entry to the next one', async function () {
      globalThis.fetch = playlistFetch([FIRST, SECOND]);
      StallingAudio.stalls.add(FIRST);
      const engine = new DomAudioPlayer({
        entryStallMs: 30,
        connectDeadlineMs: 2000,
      });
      try {
        const outcome = await settlesWithin(engine.play(PLAYLIST), 1000);
        expect(outcome).to.equal('resolved');
        expect(await engine.current()).to.equal(SECOND);
      } finally {
        await engine.stop();
      }
    });

    it('gives up on a stream that never starts, and silences it', async function () {
      // Firefox plays in the background page with no offscreen timeout: a
      // stalled stream used to stay "Connecting" for good.
      StallingAudio.stalls.add('https://a.example/only.mp3');
      const engine = new DomAudioPlayer({
        entryStallMs: 30,
        connectDeadlineMs: 60,
      });
      const outcome = await settlesWithin(
        engine.play('https://a.example/only.mp3'),
        1000
      );
      expect(outcome).to.equal('rejected');
      const audio = StallingAudio.instances[0];
      expect(audio.src).to.equal('');
      expect(audio.pending).to.equal(null);
      expect(await engine.current()).to.equal('');
    });

    it('reports a stalled playlist as one the reconnect can retry', async function () {
      globalThis.fetch = playlistFetch([FIRST, 'https://c.example/also.mp3']);
      StallingAudio.stalls.add(FIRST);
      StallingAudio.stalls.add('https://c.example/also.mp3');
      // The last entry gets what is left of the deadline.
      const engine = new DomAudioPlayer({
        entryStallMs: 20,
        connectDeadlineMs: 100,
      });
      let message = '';
      await engine.play(PLAYLIST).catch(error => {
        message = error.message;
      });
      expect(message).to.equal(
        "None of the streams in this station's playlist would play."
      );
    });

    it('ignores audio error events emitted by a failed playlist entry before playback starts', async function () {
      class ErroringFirstAudio extends StallingAudio {
        play() {
          if (this.src === FIRST) {
            this.fire('error');
            return Promise.reject(new Error('load failed'));
          }
          return Promise.resolve();
        }
      }
      globalThis.Audio = ErroringFirstAudio;
      globalThis.fetch = playlistFetch([FIRST, SECOND]);
      const engine = new DomAudioPlayer({
        entryStallMs: 30,
        connectDeadlineMs: 2000,
      });
      const drops = [];
      engine.setListener({
        unexpectedStop: (reason, url) => drops.push({ reason, url }),
        metadata() {},
      });
      try {
        await engine.play(PLAYLIST);
        await delay(0);
        expect(drops).to.deep.equal([]);
        expect(await engine.current()).to.equal(SECOND);
      } finally {
        await engine.stop();
      }
    });
  });

  describe('audio engine after an entry has played', function () {
    it('names the entry that dropped', async function () {
      globalThis.fetch = playlistFetch([FIRST, SECOND]);
      StallingAudio.stalls.add(FIRST);
      const engine = new DomAudioPlayer({
        entryStallMs: 20,
        connectDeadlineMs: 2000,
      });
      const drops = [];
      engine.setListener({
        unexpectedStop: (reason, url) => drops.push({ reason, url }),
        metadata() {},
      });
      try {
        await engine.play(PLAYLIST);
        StallingAudio.instances[0].fire('error');
        await delay(0);
        expect(drops).to.deep.equal([{ reason: 'error', url: SECOND }]);
      } finally {
        await engine.stop();
      }
    });
  });

  describe('offscreen messages', function () {
    it('carry the dropped entry from the document to the worker', async function () {
      const listeners = [];
      const sent = [];
      globalThis.chrome = {
        runtime: {
          onMessage: { addListener: listener => listeners.push(listener) },
          sendMessage: async message => {
            sent.push(message);
          },
        },
      };
      globalThis.fetch = playlistFetch([SECOND]);
      // A fresh copy: lifecycle.test.mjs already imported offscreen.ts.
      await import(
        `${new URL('../app/scripts/offscreen.ts', import.meta.url).href}?drop`
      );
      const document = listeners.at(-1);
      try {
        document({
          target: 'offscreen',
          type: 'play',
          url: PLAYLIST,
          request: 1,
        });
        await until(() => sent.some(message => message.event === 'playing'));
        StallingAudio.instances.at(-1).fire('error');
        await until(() => sent.some(message => message.event === 'ended'));
        const ended = sent.find(message => message.event === 'ended');
        expect(ended.url).to.equal(SECOND);
      } finally {
        document({ target: 'offscreen', type: 'stop' });
        await delay(0);
      }

      // The worker side passes it on.
      const player = new OffscreenPlayer();
      const drops = [];
      player.setListener({
        unexpectedStop: (reason, url) => drops.push({ reason, url }),
        metadata() {},
      });
      listeners.at(-1)({
        target: 'offscreen-player',
        event: 'ended',
        detail: 'error',
        url: SECOND,
      });
      expect(drops).to.deep.equal([{ reason: 'error', url: SECOND }]);
    });
  });

  describe('controller', function () {
    it('reconnects to the entry that played, and keeps the station URL', async function () {
      const player = recordingPlayer();
      const store = memoryStore({ favorites: [], lastStation: null });
      const controller = new ShoutKitController({
        directory,
        player,
        store,
        sleep: async () => {},
      });
      await controller.start();
      await controller.play(station);
      player.listener.unexpectedStop('error', SECOND);
      await until(() => player.urls.length === 2);
      await delay(0);
      expect(player.urls).to.deep.equal([PLAYLIST, SECOND]);
      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station.streamUrl).to.equal(PLAYLIST);
      // The entry, and its session token, never reach storage.
      for (const save of store.saves) {
        expect(save.lastStation.streamUrl).to.equal(PLAYLIST);
      }
    });

    it('rereads the playlist when Play is pressed again', async function () {
      const player = recordingPlayer();
      const controller = new ShoutKitController({
        directory,
        player,
        store: memoryStore({ favorites: [], lastStation: null }),
        sleep: async () => {},
      });
      await controller.start();
      await controller.play(station);
      player.listener.unexpectedStop('error', SECOND);
      await until(() => player.urls.length === 2);
      await controller.stop();
      await controller.toggle();
      expect(player.urls.at(-1)).to.equal(PLAYLIST);
    });

    it('keeps the station URL when a restarted worker finds an entry playing', async function () {
      const player = recordingPlayer(SECOND);
      const store = memoryStore({ favorites: [], lastStation: station });
      const controller = new ShoutKitController({
        directory,
        player,
        store,
        sleep: async () => {},
      });
      await controller.start();
      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().station.streamUrl).to.equal(PLAYLIST);
      // Saving the playing station keeps the URL that can be played later.
      await controller.toggleFavorite(controller.snapshot().station);
      expect(store.saved.favorites[0].streamUrl).to.equal(PLAYLIST);
      expect(store.saved.lastStation.streamUrl).to.equal(PLAYLIST);
      // A drop still goes back to the entry that was playing.
      player.listener.unexpectedStop('ended', SECOND);
      await until(() => player.urls.length === 1);
      expect(player.urls).to.deep.equal([SECOND]);
    });

    it('reconnects when a drop is what woke the worker', async function () {
      // Chrome stops an idle service worker while the offscreen document
      // keeps playing. The document's "ended" message wakes it, and arrives
      // before storage has loaded; it used to be ignored, and the load then
      // closed the document: playback stopped with no reconnect.
      const loaded = gate();
      const player = recordingPlayer('');
      const controller = new ShoutKitController({
        directory,
        player,
        store: memoryStore(
          { favorites: [], lastStation: station },
          loaded.opened
        ),
        sleep: async () => {},
      });
      const starting = controller.start();
      player.listener.unexpectedStop('error', SECOND);
      loaded.open();
      await starting;
      await until(() => controller.snapshot().phase === 'playing');
      expect(player.urls).to.deep.equal([SECOND]);
      expect(controller.snapshot().station.streamUrl).to.equal(PLAYLIST);
      expect(controller.snapshot().retryCount).to.equal(1);
    });

    it('reconnects when the drop lands while the woken worker asks what plays', async function () {
      const asked = gate();
      const answer = gate();
      const player = recordingPlayer('');
      player.current = async () => {
        asked.open();
        await answer.opened;
        return SECOND;
      };
      const controller = new ShoutKitController({
        directory,
        player,
        store: memoryStore({ favorites: [], lastStation: station }),
        sleep: async () => {},
      });
      const starting = controller.start();
      await asked.opened;
      answer.open();
      player.listener.unexpectedStop('ended', SECOND);
      await starting;
      await until(() => player.urls.length === 1);
      expect(player.urls).to.deep.equal([SECOND]);
    });

    it('does not resume after a drop when no station is stored', async function () {
      const loaded = gate();
      const player = recordingPlayer('');
      const controller = new ShoutKitController({
        directory,
        player,
        store: memoryStore({ favorites: [], lastStation: null }, loaded.opened),
        sleep: async () => {},
      });
      const starting = controller.start();
      player.listener.unexpectedStop('error', SECOND);
      loaded.open();
      await starting;
      await delay(5);
      expect(player.urls).to.deep.equal([]);
      expect(controller.snapshot().phase).to.equal('idle');
    });

    it('shows the title that woke the worker', async function () {
      const loaded = gate();
      const player = recordingPlayer(SECOND);
      const controller = new ShoutKitController({
        directory,
        player,
        store: memoryStore(
          { favorites: [], lastStation: station },
          loaded.opened
        ),
        sleep: async () => {},
      });
      const starting = controller.start();
      player.listener.metadata({ title: 'Song', artist: 'Band' });
      loaded.open();
      await starting;
      expect(controller.snapshot().phase).to.equal('playing');
      expect(controller.snapshot().trackTitle).to.equal('Song');
      expect(controller.snapshot().trackArtist).to.equal('Band');
    });

    it('property: drops after playing only ever reconnect to the playing entry', async function () {
      const entry = fc
        .webPath()
        .map(path => `https://entry.example/s${path.replace(/[?#].*$/, '')}`);
      await fc.assert(
        fc.asyncProperty(
          entry,
          fc.integer({ min: 1, max: 6 }),
          fc.boolean(),
          async (url, drops, restarted) => {
            const player = recordingPlayer(restarted ? url : '');
            const store = memoryStore({
              favorites: [],
              lastStation: restarted ? station : null,
            });
            const controller = new ShoutKitController({
              directory,
              player,
              store,
              sleep: async () => {},
            });
            await controller.start();
            if (!restarted) {
              await controller.play(station);
            }
            const before = player.urls.length;
            for (let drop = 0; drop < drops; drop += 1) {
              if (controller.snapshot().phase !== 'playing') {
                break;
              }
              player.listener.unexpectedStop('error', url);
              await until(
                () =>
                  controller.snapshot().phase !== 'connecting' &&
                  player.urls.length > before + drop,
                20
              );
              await delay(0);
            }
            for (const played of player.urls.slice(before)) {
              expect(played).to.equal(url);
            }
            expect(controller.snapshot().station.streamUrl).to.equal(PLAYLIST);
            for (const save of store.saves) {
              expect(save.lastStation?.streamUrl ?? PLAYLIST).to.equal(
                PLAYLIST
              );
            }
            await controller.stop();
          }
        ),
        { numRuns: 60 }
      );
    });
  });
});
