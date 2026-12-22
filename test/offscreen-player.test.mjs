// OffscreenPlayer against a scripted `chrome`: the retry when the first play
// message finds no listener yet, creating a document that already exists, and
// stops that land in between.
import { expect } from 'chai';

import { OffscreenPlayer } from '../app/scripts/offscreen-player.ts';

const URL_A = 'https://example.com/a.mp3';

function delay(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

async function until(check, tries = 200) {
  for (let index = 0; index < tries && !check(); index += 1) {
    await delay(1);
  }
  expect(check()).to.equal(true);
}

/**
 * `chrome` whose play messages fail `playFailures` times before they reach
 * the document, like a document whose listener is not registered yet.
 */
function scriptedChrome({
  documentOpen = false,
  playFailures = 0,
  createError = null,
} = {}) {
  const env = {
    documentOpen,
    playFailures,
    sent: [],
    listeners: [],
    creates: 0,
    closes: 0,
    /** Replaced to hold play messages until the test releases them. */
    holdPlay: Promise.resolve(),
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
        if (message.type === 'play') {
          await env.holdPlay;
          if (env.playFailures > 0) {
            env.playFailures -= 1;
            throw new Error(
              'Could not establish connection. Receiving end does not exist.'
            );
          }
        }
        return undefined;
      },
    },
    offscreen: {
      hasDocument: async () => env.documentOpen,
      createDocument: async () => {
        env.creates += 1;
        if (createError) {
          // Another context created it first, or creation failed outright.
          throw createError(env);
        }
        env.documentOpen = true;
      },
      closeDocument: async () => {
        env.closes += 1;
        if (!env.documentOpen) {
          throw new Error('No current offscreen document.');
        }
        env.documentOpen = false;
      },
    },
  };
  /** What the offscreen document sends back for a play request. */
  env.answer = (request, event = 'playing', detail) => {
    for (const listener of env.listeners) {
      listener({ target: 'offscreen-player', event, request, detail });
    }
  };
  env.plays = () => env.sent.filter(message => message.type === 'play');
  return env;
}

describe('OffscreenPlayer', function () {
  let savedChrome;
  let unhandled;
  const onUnhandled = reason => {
    unhandled.push(reason);
  };

  beforeEach(function () {
    savedChrome = globalThis.chrome;
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(async function () {
    // Let any late rejection surface before checking.
    await delay(5);
    process.off('unhandledRejection', onUnhandled);
    globalThis.chrome = savedChrome;
    expect(unhandled.map(String)).to.deep.equal([]);
  });

  describe('when the first play message fails', function () {
    it('sends it once more and plays', async function () {
      const env = scriptedChrome({ playFailures: 1 });
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();

      const playing = player.play(URL_A);
      await until(() => env.plays().length === 2);
      const [first, second] = env.plays();
      expect(second).to.deep.equal(first);
      env.answer(second.request);

      await playing;
      expect(env.creates).to.equal(1);
    });

    it('rejects with the first error when the retry fails too', async function () {
      const env = scriptedChrome({ playFailures: 2 });
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();

      const error = await player.play(URL_A).then(
        () => null,
        caught => caught
      );

      expect(error.message).to.match(/Receiving end does not exist/);
      expect(env.plays()).to.have.length(2);
      // A late answer for the abandoned request changes nothing.
      env.answer(env.plays()[0].request);
    });

    it('does not send the retry after a stop', async function () {
      const env = scriptedChrome({ playFailures: 1 });
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();

      const playing = player.play(URL_A).then(
        () => 'played',
        caught => caught.message
      );
      await until(() => env.plays().length === 1);
      // Inside the 50 ms wait before the retry.
      await player.stop();

      expect(await playing).to.equal('stopped');
      await delay(80);
      expect(env.plays()).to.have.length(1);
      expect(env.documentOpen).to.equal(false);
    });
  });

  it('does not leave an unhandled rejection when stop lands while the play message is in flight', async function () {
    const env = scriptedChrome();
    let release = () => {};
    env.holdPlay = new Promise(resolve => {
      release = resolve;
    });
    globalThis.chrome = env.chrome;
    const player = new OffscreenPlayer();

    const playing = player.play(URL_A).then(
      () => 'played',
      caught => caught.message
    );
    await until(() => env.plays().length === 1);
    const stopping = player.stop();
    // The pending play is rejected now, before #play awaits it.
    await delay(5);
    release();

    expect(await playing).to.equal('stopped');
    await stopping;
    expect(env.documentOpen).to.equal(false);
  });

  describe('creating the offscreen document', function () {
    it('uses a document that is already open', async function () {
      const env = scriptedChrome({ documentOpen: true });
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();

      const playing = player.play(URL_A);
      await until(() => env.plays().length === 1);
      env.answer(env.plays()[0].request);
      await playing;

      expect(env.creates).to.equal(0);
    });

    it('plays when creating fails because the document already exists', async function () {
      const env = scriptedChrome({
        createError: state => {
          state.documentOpen = true;
          return new Error('Only a single offscreen document may be created.');
        },
      });
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();

      const playing = player.play(URL_A);
      await until(() => env.plays().length === 1);
      env.answer(env.plays()[0].request);
      await playing;

      expect(env.creates).to.equal(1);
    });

    it('rejects when creating fails with no document, and tries again on the next play', async function () {
      let failures = 1;
      const env = scriptedChrome({
        createError: () => new Error('Offscreen document failed to load.'),
      });
      const create = env.chrome.offscreen.createDocument;
      env.chrome.offscreen.createDocument = async options => {
        if (failures > 0) {
          failures -= 1;
          return create(options);
        }
        env.creates += 1;
        env.documentOpen = true;
      };
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();

      const error = await player.play(URL_A).then(
        () => null,
        caught => caught
      );
      expect(error.message).to.equal('Offscreen document failed to load.');
      expect(env.plays()).to.have.length(0);

      const playing = player.play(URL_A);
      await until(() => env.plays().length === 1);
      env.answer(env.plays()[0].request);
      await playing;
      expect(env.creates).to.equal(2);
    });

    it('rejects when offscreen documents are unavailable', async function () {
      const env = scriptedChrome();
      env.chrome.offscreen = undefined;
      globalThis.chrome = env.chrome;
      const player = new OffscreenPlayer();

      const error = await player.play(URL_A).then(
        () => null,
        caught => caught
      );
      expect(error.message).to.equal('Offscreen playback is unavailable.');
      await player.stop();
    });
  });

  it('passes an error answer through as the rejection', async function () {
    const env = scriptedChrome({ documentOpen: true });
    globalThis.chrome = env.chrome;
    const player = new OffscreenPlayer();

    const playing = player.play(URL_A).then(
      () => null,
      caught => caught.message
    );
    await until(() => env.plays().length === 1);
    env.answer(env.plays()[0].request, 'error', 'NotSupportedError');

    expect(await playing).to.equal('NotSupportedError');
  });

  it('preempts a pending play when a newer play starts', async function () {
    const URL_B = 'https://example.com/b.mp3';
    const env = scriptedChrome({ documentOpen: true });
    globalThis.chrome = env.chrome;
    const player = new OffscreenPlayer();

    try {
      const first = player.play(URL_A).then(
        () => 'played',
        caught => caught.message
      );
      await until(() => env.plays().length === 1);

      const second = player.play(URL_B);
      await until(() => env.plays().length === 2, 50);
      expect(await first).to.equal('superseded');
      expect(env.plays()[1].url).to.equal(URL_B);

      env.answer(env.plays()[1].request);
      await second;
    } finally {
      await player.stop();
    }
  });
});
