import { expect } from 'chai';

import { ShoutKitController } from '../app/scripts/controller.ts';

/**
 * The live-stream reconnect budget, matching shoutkit#324 and
 * shoutkit-android#377: reaching "playing" only refunds the three attempts
 * after the stream has stayed up for 30 s.
 */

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

const directory = {
  search: async () => [],
  topStations: async () => [],
  stationsByTag: async () => [],
  resolveStream: async value => value,
};

function memoryStore() {
  return {
    async load() {
      return { favorites: [], lastStation: null };
    },
    async save() {},
  };
}

function connectingPlayer() {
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
    refreshMetadata() {},
  };
  return player;
}

async function settle() {
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise(resolve => {
      setImmediate(resolve);
    });
  }
}

function harness() {
  const clock = { now: 5_000 };
  const player = connectingPlayer();
  const delays = [];
  const controller = new ShoutKitController({
    directory,
    player,
    store: memoryStore(),
    sleep: async ms => {
      delays.push(ms);
    },
    now: () => clock.now,
  });
  /** Keep the stream up for `ms`, then have the station hang up. */
  const dropAfter = async ms => {
    clock.now += ms;
    player.listener.unexpectedStop('ended');
    await settle();
    return controller.snapshot();
  };
  return { clock, player, delays, controller, dropAfter };
}

describe('stream reconnect budget', function () {
  it('gives up on a station that hangs up 5 s after every rejoin', async function () {
    const { player, delays, controller, dropAfter } = harness();
    await controller.play(station);
    expect(controller.snapshot().phase).to.equal('playing');

    for (let rejoin = 1; rejoin <= 3; rejoin += 1) {
      const snapshot = await dropAfter(5_000);
      expect(snapshot.phase).to.equal('playing');
      expect(player.urls).to.have.length(1 + rejoin);
    }
    const final = await dropAfter(5_000);
    expect(final.phase).to.equal('error');
    expect(final.statusText).to.equal('This station is unavailable.');
    expect(player.urls).to.have.length(4);
    expect(delays).to.deep.equal([2000, 4000, 8000]);

    // Nothing else is scheduled; the error with Retry stays.
    await settle();
    expect(player.urls).to.have.length(4);
    expect(controller.snapshot().phase).to.equal('error');
  });

  it('does not refund the budget for 29 s of playback', async function () {
    const { player, controller, dropAfter } = harness();
    await controller.play(station);
    await dropAfter(5_000);
    await dropAfter(29_000);
    await dropAfter(5_000);
    expect(controller.snapshot().phase).to.equal('playing');
    const final = await dropAfter(5_000);
    expect(final.phase).to.equal('error');
    expect(player.urls).to.have.length(4);
  });

  it('refunds the budget after 30 s of playback', async function () {
    const { player, delays, controller, dropAfter } = harness();
    await controller.play(station);
    await dropAfter(5_000);
    expect(controller.snapshot().retryCount).to.equal(1);
    // Up for 30 s: this drop starts a fresh budget and spends its first try.
    const refunded = await dropAfter(30_000);
    expect(refunded.phase).to.equal('playing');
    expect(refunded.retryCount).to.equal(1);
    await dropAfter(5_000);
    await dropAfter(5_000);
    expect(controller.snapshot().phase).to.equal('playing');
    expect(player.urls).to.have.length(5);
    const final = await dropAfter(5_000);
    expect(final.phase).to.equal('error');
    expect(player.urls).to.have.length(5);
    expect(delays).to.deep.equal([2000, 2000, 4000, 8000]);
  });

  it('gives a fresh budget when the listener presses play again', async function () {
    const { player, controller, dropAfter } = harness();
    await controller.play(station);
    for (let drop = 0; drop < 4; drop += 1) {
      await dropAfter(5_000);
    }
    expect(controller.snapshot().phase).to.equal('error');

    await controller.play(station);
    expect(controller.snapshot()).to.include({
      phase: 'playing',
      retryCount: 0,
    });
    for (let drop = 0; drop < 3; drop += 1) {
      await dropAfter(5_000);
    }
    expect(controller.snapshot().phase).to.equal('playing');
    expect((await dropAfter(5_000)).phase).to.equal('error');
    expect(player.urls).to.have.length(8);
  });
});
