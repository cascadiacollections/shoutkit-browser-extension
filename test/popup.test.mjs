import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import sinon from 'sinon';

/**
 * A small stand-in for the popup DOM: only what popup.ts touches. Element
 * classes go on globalThis because popup.ts checks them with instanceof.
 */
class FakeElement {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.parent = null;
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.className = '';
    this.ownText = '';
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      contains: name => classes.has(name),
    };
  }

  get textContent() {
    return (
      this.ownText + this.children.map(child => child.textContent).join('')
    );
  }

  set textContent(value) {
    this.children = [];
    this.ownText = String(value);
  }

  // Station names and ICY titles come from strangers. The popup must never
  // parse them as markup.
  set innerHTML(_value) {
    throw new Error('popup used innerHTML');
  }

  set outerHTML(_value) {
    throw new Error('popup used outerHTML');
  }

  insertAdjacentHTML() {
    throw new Error('popup used insertAdjacentHTML');
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  addEventListener(type, listener) {
    (this.listeners[type] ??= []).push(listener);
  }

  dispatch(type) {
    const event = { type, preventDefault() {} };
    for (const listener of this.listeners[type] ?? []) {
      listener(event);
    }
  }

  click() {
    this.dispatch('click');
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.ownText = '';
    this.append(...nodes);
  }

  replaceWith(node) {
    const siblings = this.parent?.children ?? [];
    const index = siblings.indexOf(this);
    if (index !== -1) {
      siblings[index] = node;
      node.parent = this.parent;
    }
  }
}

class FakeHTMLElement extends FakeElement {}
class FakeButton extends FakeHTMLElement {}
class FakeForm extends FakeHTMLElement {}
class FakeInput extends FakeHTMLElement {
  constructor(tag, id) {
    super(tag, id);
    this.value = '';
  }
}

function fakeDocument() {
  const byId = {};
  const make = (Kind, tag, id) => {
    const element = new Kind(tag, id);
    byId[id] = element;
    return element;
  };
  make(FakeHTMLElement, 'p', 'station-name');
  make(FakeHTMLElement, 'p', 'track-name');
  make(FakeButton, 'button', 'transport');
  make(FakeButton, 'button', 'favorite');
  make(FakeForm, 'form', 'search-form');
  make(FakeInput, 'input', 'search');
  make(FakeHTMLElement, 'div', 'list');
  make(FakeHTMLElement, 'p', 'banner').hidden = true;
  make(FakeButton, 'button', 'metadata');
  const chips = [
    'popular',
    'saved',
    'rock',
    'jazz',
    'news',
    'classical',
    'electronic',
  ].map(name => {
    const button = new FakeButton('button');
    button.dataset['chip'] = name;
    return button;
  });
  // The window and the document, for `online` and `visibilitychange`.
  const view = new FakeElement('window');
  const root = new FakeElement('document');
  return {
    byId,
    chips,
    defaultView: view,
    visibilityState: 'visible',
    addEventListener: (type, listener) => root.addEventListener(type, listener),
    dispatchDocument: type => root.dispatch(type),
    getElementById: id => byId[id] ?? null,
    querySelectorAll: selector => (selector === '.chips button' ? chips : []),
    createElement: tag =>
      tag === 'button' ? new FakeButton(tag) : new FakeHTMLElement(tag),
  };
}

function stationNamed(name, id) {
  return {
    id,
    name,
    streamUrl: `https://example.com/${id}.mp3`,
    favicon: '',
    countryCode: 'US',
    tags: '',
    codec: 'MP3',
    bitrate: 128,
  };
}

function response(stations, listed = true) {
  return {
    ok: true,
    error: '',
    snapshot: {
      phase: 'idle',
      station: null,
      trackTitle: '',
      trackArtist: '',
      retryCount: 0,
      statusText: 'Pick a station',
    },
    favorites: [],
    stations,
    listed,
  };
}

/** `chrome` whose replies the test hands out one at a time. */
function fakeChrome(answer) {
  return {
    runtime: {
      sendMessage: message => answer(message),
      onMessage: { addListener() {} },
    },
    permissions: {
      contains: async () => true,
      request: async () => true,
    },
  };
}

function deferred() {
  let resolve = () => {};
  let reject = () => {};
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function settle() {
  for (let index = 0; index < 10; index += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  }
}

function listNames(doc) {
  return doc.byId['list'].children.map(row => row.textContent);
}

describe('popup', function () {
  const globals = [
    'chrome',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLFormElement',
    'HTMLInputElement',
  ];
  let saved;
  let initPopup;

  before(async function () {
    ({ initPopup } = await import('../app/scripts/popup.ts'));
  });

  beforeEach(function () {
    saved = globals.map(name => globalThis[name]);
    globalThis.HTMLElement = FakeHTMLElement;
    globalThis.HTMLButtonElement = FakeButton;
    globalThis.HTMLFormElement = FakeForm;
    globalThis.HTMLInputElement = FakeInput;
  });

  afterEach(function () {
    globals.forEach((name, index) => {
      globalThis[name] = saved[index];
    });
  });

  it('shows the genre picked last, not the slower answer', async function () {
    const rock = deferred();
    const jazz = deferred();
    globalThis.chrome = fakeChrome(async message => {
      if (message.type === 'tag') {
        return (message.tag === 'rock' ? rock : jazz).promise;
      }
      return response([]);
    });
    const doc = fakeDocument();
    initPopup(doc);
    await settle();

    doc.chips[2].click();
    doc.chips[3].click();
    jazz.resolve(response([stationNamed('Jazz FM', 'jazz-fm')]));
    await settle();
    rock.resolve(response([stationNamed('Rock FM', 'rock-fm')]));
    await settle();

    expect(doc.chips[3].getAttribute('aria-pressed')).to.equal('true');
    expect(listNames(doc).join(' ')).to.include('Jazz FM');
    expect(listNames(doc).join(' ')).to.not.include('Rock FM');
  });

  it('keeps the saved list when a genre answers after switching to Saved', async function () {
    const rock = deferred();
    globalThis.chrome = fakeChrome(async message => {
      if (message.type === 'tag') {
        return rock.promise;
      }
      return response([]);
    });
    const doc = fakeDocument();
    initPopup(doc);
    await settle();

    doc.chips[2].click();
    doc.chips[1].click();
    rock.resolve(response([stationNamed('Rock FM', 'rock-fm')]));
    await settle();

    expect(listNames(doc).join(' ')).to.include('No saved stations yet');
  });

  it('says saving is off, and disables hearts, while favorites cannot be read', async function () {
    const playing = {
      ...response([stationNamed('Rock FM', 'rock-fm')]),
      favoritesUnavailable: true,
    };
    playing.snapshot = {
      ...playing.snapshot,
      phase: 'playing',
      station: stationNamed('Rock FM', 'rock-fm'),
    };
    const sent = [];
    globalThis.chrome = fakeChrome(async message => {
      sent.push(message.type);
      return playing;
    });
    const doc = fakeDocument();
    initPopup(doc);
    await settle();

    const banner = doc.byId['banner'];
    expect(banner.hidden).to.equal(false);
    expect(banner.textContent).to.include("couldn't be read");
    expect(doc.byId['favorite'].disabled).to.equal(true);
    const heart = doc.byId['list'].children[0].children[1];
    expect(heart.disabled).to.equal(true);

    doc.chips[1].click();
    await settle();
    expect(listNames(doc).join(' ')).to.include("couldn't be read");
    expect(listNames(doc).join(' ')).to.not.include('No saved stations yet');
    expect(sent).to.not.include('toggle-favorite');
  });

  it('turns saving back on once favorites load', async function () {
    let unavailable = true;
    globalThis.chrome = fakeChrome(async () => ({
      ...response([stationNamed('Rock FM', 'rock-fm')]),
      favoritesUnavailable: unavailable,
    }));
    const doc = fakeDocument();
    initPopup(doc);
    await settle();
    expect(doc.byId['banner'].hidden).to.equal(false);

    unavailable = false;
    doc.chips[2].click();
    await settle();
    expect(doc.byId['banner'].hidden).to.equal(true);
    const heart = doc.byId['list'].children[0].children[1];
    expect(heart.disabled).to.equal(false);
  });

  it('tells the user when the background does not answer', async function () {
    globalThis.chrome = fakeChrome(async message => {
      if (message.type === 'snapshot') {
        return response([], false);
      }
      throw new Error(
        'Could not establish connection. Receiving end does not exist.'
      );
    });
    const doc = fakeDocument();
    initPopup(doc);
    await settle();

    const banner = doc.byId['banner'];
    expect(banner.hidden).to.equal(false);
    expect(banner.textContent).to.not.equal('');
    expect(listNames(doc).join(' ')).to.not.include('Loading');
  });

  it('shows markup in station names and song titles as text', async function () {
    const markup = '<img src=x onerror="alert(1)">';
    const hostile = {
      ...stationNamed(`${markup} FM`, 'hostile'),
      favicon: 'https://example.com/x.png',
    };
    let push = () => {};
    globalThis.chrome = {
      ...fakeChrome(async () => response([hostile])),
    };
    globalThis.chrome.runtime.onMessage = {
      addListener: listener => {
        push = listener;
      },
    };
    const doc = fakeDocument();
    initPopup(doc);
    await settle();
    expect(listNames(doc).join(' ')).to.include(`${markup} FM`);

    push({
      target: 'popup',
      type: 'state',
      snapshot: {
        phase: 'playing',
        station: hostile,
        trackTitle: `</p><script>alert(1)</script>`,
        trackArtist: markup,
        retryCount: 0,
        statusText: 'Live',
      },
      favorites: [hostile],
    });
    expect(doc.byId['station-name'].textContent).to.equal(`${markup} FM`);
    expect(doc.byId['track-name'].textContent).to.equal(
      `${markup} — </p><script>alert(1)</script>`
    );
    // Images only ever load a favicon over https.
    const images = [];
    const walk = node => {
      if (node.tagName === 'IMG') images.push(node);
      node.children.forEach(walk);
    };
    walk(doc.byId['list']);
    expect(images.map(image => image.src)).to.deep.equal([
      'https://example.com/x.png',
    ]);
  });

  it('keeps the full first character in a station monogram', async function () {
    const emoji = stationNamed('🎙️ FM', 'emoji');
    const accented = {
      ...stationNamed('e\u0301cho FM', 'accented'),
      favicon: 'https://example.com/echo.png',
    };
    globalThis.chrome = fakeChrome(async () => response([emoji, accented]));
    const doc = fakeDocument();
    initPopup(doc);
    await settle();

    const [firstRow, secondRow] = doc.byId['list'].children;
    expect(firstRow.children[0].children[0].textContent).to.equal('🎙️');

    const main = secondRow.children[0];
    main.children[0].dispatch('error');
    expect(main.children[0].textContent).to.equal('E\u0301');
  });

  describe('a list that failed to load', function () {
    function offlineThenOnline() {
      const state = { online: false, requests: [] };
      globalThis.chrome = fakeChrome(async message => {
        state.requests.push(message.type);
        if (message.type === 'snapshot' || state.online) {
          return response(
            [stationNamed('Back FM', 'back-fm')],
            message.type !== 'snapshot'
          );
        }
        return {
          ...response([], false),
          ok: false,
          error:
            "Couldn't reach Radio Browser. Check your connection and try again.",
        };
      });
      return state;
    }

    it('loads again when the browser comes back online', async function () {
      const state = offlineThenOnline();
      const doc = fakeDocument();
      initPopup(doc);
      await settle();
      expect(doc.byId['banner'].hidden).to.equal(false);

      state.online = true;
      doc.defaultView.dispatch('online');
      await settle();
      expect(doc.byId['banner'].hidden).to.equal(true);
      expect(listNames(doc).join(' ')).to.include('Back FM');
      expect(state.requests.filter(type => type === 'top')).to.have.length(2);
    });

    it('loads the failed genre again when the popup is shown again', async function () {
      const state = offlineThenOnline();
      const doc = fakeDocument();
      initPopup(doc);
      await settle();
      doc.chips[3].click();
      await settle();
      expect(doc.byId['banner'].hidden).to.equal(false);

      state.online = true;
      doc.visibilityState = 'hidden';
      doc.dispatchDocument('visibilitychange');
      await settle();
      expect(state.requests.filter(type => type === 'tag')).to.have.length(1);
      doc.visibilityState = 'visible';
      doc.dispatchDocument('visibilitychange');
      await settle();
      expect(state.requests.filter(type => type === 'tag')).to.have.length(2);
      expect(doc.byId['banner'].hidden).to.equal(true);
      expect(listNames(doc).join(' ')).to.include('Back FM');
    });

    it('sends nothing on return when the list loaded', async function () {
      const state = offlineThenOnline();
      state.online = true;
      const doc = fakeDocument();
      initPopup(doc);
      await settle();
      const before = state.requests.length;
      doc.defaultView.dispatch('online');
      doc.dispatchDocument('visibilitychange');
      await settle();
      expect(state.requests.length).to.equal(before);
    });

    it('does not reload a failed list the listener has left', async function () {
      const state = offlineThenOnline();
      const doc = fakeDocument();
      initPopup(doc);
      await settle();
      doc.chips[1].click();
      await settle();
      const before = state.requests.length;
      state.online = true;
      doc.defaultView.dispatch('online');
      await settle();
      expect(state.requests.length).to.equal(before);
    });

    it('clears stale stations and keeps the error banner across state pushes when a chip switch fails', async function () {
      const pop = stationNamed('Pop FM', 'pop-fm');
      let push = () => {};
      globalThis.chrome = fakeChrome(async message => {
        if (message.type === 'top') {
          return response([pop]);
        }
        if (message.type === 'tag' && message.tag === 'jazz') {
          return {
            ...response([], false),
            ok: false,
            error:
              "Couldn't reach Radio Browser. Check your connection and try again.",
          };
        }
        return response([], false);
      });
      globalThis.chrome.runtime.onMessage = {
        addListener: listener => {
          push = listener;
        },
      };
      const doc = fakeDocument();
      initPopup(doc);
      await settle();
      expect(listNames(doc).join(' ')).to.include('Pop FM');

      // Switch to Jazz while directory is unreachable.
      doc.chips[3].click();
      await settle();
      expect(doc.chips[3].getAttribute('aria-pressed')).to.equal('true');
      expect(listNames(doc).join(' ')).to.not.include('Pop FM');
      expect(listNames(doc).join(' ')).to.include('No stations loaded.');
      expect(doc.byId['banner'].hidden).to.equal(false);

      // A live ICY metadata push must not bring back Pop FM or clear the error banner.
      push({
        target: 'popup',
        type: 'state',
        snapshot: {
          phase: 'playing',
          station: pop,
          trackTitle: 'Song',
          trackArtist: 'Artist',
          retryCount: 0,
          statusText: 'Live',
        },
        favorites: [],
      });
      expect(listNames(doc).join(' ')).to.not.include('Pop FM');
      expect(listNames(doc).join(' ')).to.include('No stations loaded.');
      expect(doc.byId['banner'].hidden).to.equal(false);
      expect(doc.byId['banner'].textContent).to.include(
        "Couldn't reach Radio Browser"
      );
    });

    it('keeps the loading indicator instead of stale stations when a state push lands mid-load', async function () {
      const pop = stationNamed('Pop FM', 'pop-fm');
      const jazzReply = deferred();
      let push = () => {};
      globalThis.chrome = fakeChrome(async message => {
        if (message.type === 'top') {
          return response([pop]);
        }
        if (message.type === 'tag' && message.tag === 'jazz') {
          return jazzReply.promise;
        }
        return response([], false);
      });
      globalThis.chrome.runtime.onMessage = {
        addListener: listener => {
          push = listener;
        },
      };
      const doc = fakeDocument();
      initPopup(doc);
      await settle();
      expect(listNames(doc).join(' ')).to.include('Pop FM');

      doc.chips[3].click();
      expect(listNames(doc).join(' ')).to.include('Loading stations');

      push({
        target: 'popup',
        type: 'state',
        snapshot: {
          phase: 'playing',
          station: pop,
          trackTitle: 'Song',
          trackArtist: 'Artist',
          retryCount: 0,
          statusText: 'Live',
        },
        favorites: [],
      });
      expect(listNames(doc).join(' ')).to.include('Loading stations');
      expect(listNames(doc).join(' ')).to.not.include('Pop FM');

      jazzReply.resolve(response([stationNamed('Jazz FM', 'jazz-fm')]));
      await settle();
      expect(listNames(doc).join(' ')).to.include('Jazz FM');
    });
  });

  it('ignores an older search reply during the next input debounce', async function () {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    try {
      const jazzReply = deferred();
      const queries = [];
      globalThis.chrome = fakeChrome(async message => {
        if (message.type === 'search') {
          queries.push(message.query);
          return message.query === 'jazz'
            ? jazzReply.promise
            : response([stationNamed('Rock FM', 'rock-fm')]);
        }
        return response([]);
      });
      const doc = fakeDocument();
      initPopup(doc);
      await clock.tickAsync(0);

      const search = doc.byId['search'];
      search.value = 'jazz';
      search.dispatch('input');
      await clock.tickAsync(300);
      search.value = 'rock';
      search.dispatch('input');
      jazzReply.resolve(response([stationNamed('Jazz FM', 'jazz-fm')]));
      await clock.tickAsync(0);

      expect(queries).to.deep.equal(['jazz']);
      expect(listNames(doc).join(' ')).to.not.include('Jazz FM');

      await clock.tickAsync(300);
      expect(queries).to.deep.equal(['jazz', 'rock']);
      expect(listNames(doc).join(' ')).to.include('Rock FM');
    } finally {
      clock.restore();
    }
  });

  it('cancels a pending debounced search when a genre chip is picked', async function () {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    try {
      const rockRequests = [];
      globalThis.chrome = fakeChrome(async message => {
        if (message.type === 'tag' && message.tag === 'rock') {
          const pending = deferred();
          rockRequests.push(pending);
          return pending.promise;
        }
        return response([]);
      });
      const doc = fakeDocument();
      initPopup(doc);
      await clock.tickAsync(0);

      // Typing arms the 300 ms search debounce; clicking Rock before it fires
      // must cancel that timer so it does not later re-request Rock and drop
      // the in-flight response.
      doc.byId['search'].value = 'jazz';
      doc.byId['search'].dispatch('input');
      doc.chips[2].click();
      await clock.tickAsync(350);

      expect(rockRequests).to.have.length(1);
      rockRequests[0].resolve(response([stationNamed('Rock FM', 'rock-fm')]));
      await clock.tickAsync(0);

      expect(listNames(doc).join(' ')).to.include('Rock FM');
    } finally {
      clock.restore();
    }
  });

  it('keeps a genre or search started before the initial snapshot answers', async function () {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    try {
      const snapshotReply = deferred();
      const sent = [];
      globalThis.chrome = fakeChrome(async message => {
        sent.push(message.type);
        if (message.type === 'snapshot') {
          return snapshotReply.promise;
        }
        if (message.type === 'tag' && message.tag === 'jazz') {
          return response([stationNamed('Jazz FM', 'jazz-fm')]);
        }
        return response([stationNamed('Top FM', 'top-fm')]);
      });
      const doc = fakeDocument();
      initPopup(doc);

      // Pick Jazz before the cold service worker finishes answering snapshot.
      doc.chips[3].click();
      await clock.tickAsync(0);
      snapshotReply.resolve(response([], false));
      await clock.tickAsync(0);

      expect(sent).to.not.include('top');
      expect(doc.chips[3].getAttribute('aria-pressed')).to.equal('true');
      expect(listNames(doc).join(' ')).to.include('Jazz FM');

      // Also preserve an in-progress search typed before snapshot answers.
      const snapshotReply2 = deferred();
      const sent2 = [];
      globalThis.chrome = fakeChrome(async message => {
        sent2.push(message.type);
        if (message.type === 'snapshot') {
          return snapshotReply2.promise;
        }
        if (message.type === 'search') {
          return response([stationNamed('Ambient FM', 'ambient-fm')]);
        }
        return response([stationNamed('Top FM', 'top-fm')]);
      });
      const doc2 = fakeDocument();
      initPopup(doc2);

      doc2.byId['search'].value = 'ambient';
      doc2.byId['search'].dispatch('input');
      snapshotReply2.resolve(response([], false));
      await clock.tickAsync(0);

      expect(sent2).to.not.include('top');
      expect(doc2.byId['search'].value).to.equal('ambient');

      await clock.tickAsync(300);
      expect(sent2).to.include('search');
      expect(listNames(doc2).join(' ')).to.include('Ambient FM');
    } finally {
      clock.restore();
    }
  });

  it('announces errors to screen readers', function () {
    const html = readFileSync(
      new URL('../app/popup.html', import.meta.url),
      'utf8'
    );
    const banner = html.match(/<p[^>]*id="banner"[^>]*>/)?.[0] ?? '';
    expect(banner).to.match(/role="alert"/);
  });
});
