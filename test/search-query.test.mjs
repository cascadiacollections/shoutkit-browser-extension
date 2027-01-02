import { expect } from 'chai';

import { ShoutKitController } from '../app/scripts/controller.ts';

function controllerCapturing(calls) {
  const directory = {
    search: async (query, limit) => {
      calls.push({ query, limit });
      return [];
    },
    topStations: async () => [],
    stationsByTag: async () => [],
    resolveStream: async value => value,
  };
  const player = {
    play: async () => {},
    stop: async () => {},
    setListener: () => {},
    refreshMetadata: () => {},
  };
  const store = {
    load: async () => ({ favorites: [], lastStation: null }),
    save: async () => {},
  };
  return new ShoutKitController({ directory, player, store });
}

describe('search query length cap (controller)', function () {
  it('does not leave half of an emoji at the cap', async function () {
    const calls = [];
    const controller = controllerCapturing(calls);
    // 79 code units, then a surrogate pair that straddles the 80-unit cap.
    const query = `${'a'.repeat(79)}\u{1F600}`;

    await controller.search(query);

    expect(calls).to.have.length(1);
    expect(calls[0].query).to.equal('a'.repeat(79));
    expect(calls[0].query).to.not.match(/[\uD800-\uDBFF]$/);
  });

  it('keeps a whole emoji that fits under the cap', async function () {
    const calls = [];
    const controller = controllerCapturing(calls);
    const query = `${'a'.repeat(78)}\u{1F600}b`;

    await controller.search(query);

    expect(calls[0].query).to.equal(`${'a'.repeat(78)}\u{1F600}`);
  });
});
