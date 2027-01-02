import type { PlaybackSnapshot } from './badge';
import { sanitizeStationList, toggleFavorite } from './favorites';
import { playlistFailure } from './playlist';
import { canRetryStream, streamRetryDelayMs } from './retry';
import type { RadioBrowserClient } from './radio-browser';
import {
  isPlayableStreamUrl,
  stationFromUnknown,
  type Station,
} from './stations';
import type { IcyTrack } from './icy';

export interface PlayerListener {
  /** `url` is the stream that was playing: a playlist's entry, not the list. */
  unexpectedStop: (reason: string, url?: string) => void;
  metadata: (track: IcyTrack) => void;
}

/** Audio output. Chrome uses an offscreen document; Firefox can use this directly. */
export interface Player {
  play: (url: string) => Promise<void>;
  stop: () => Promise<void>;
  setListener: (listener: PlayerListener | null) => void;
  refreshMetadata: () => void;
  /**
   * The stream URL that is audibly playing, or ''. On Chromium the offscreen
   * document outlives a stopped service worker, so a restarted worker asks.
   */
  current?: () => Promise<string>;
}

export interface LibrarySnapshot {
  favorites: Station[];
  lastStation: Station | null;
}

export interface LibraryStore {
  load: () => Promise<LibrarySnapshot>;
  save: (library: LibrarySnapshot) => Promise<void>;
}

export interface ShoutKitControllerDeps {
  directory: Pick<
    RadioBrowserClient,
    'search' | 'topStations' | 'stationsByTag' | 'resolveStream'
  >;
  player: Player;
  store: LibraryStore;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds on a clock that only moves forward. */
  now?: () => number;
  onChange?: (snapshot: PlaybackSnapshot) => void;
}

const LIST_LIMIT = 25;
const MAX_QUERY_LENGTH = 80;

/** Cuts a query to the cap, dropping a surrogate half left at the cut. */
function capQuery(text: string): string {
  const cut = text.slice(0, MAX_QUERY_LENGTH);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * How long a stream must stay up before its next drop gets a fresh reconnect
 * budget. A station that hangs up a few seconds after every rejoin spends
 * from the same three attempts and then shows the error with Retry, as in
 * ShoutKit for iOS and Android.
 */
export const STABLE_PLAYBACK_MS = 30_000;

function emptySnapshot(): PlaybackSnapshot {
  return {
    phase: 'idle',
    station: null,
    trackTitle: '',
    trackArtist: '',
    retryCount: 0,
    statusText: 'Pick a station',
  };
}

/**
 * Playback, favorites, and directory calls. Chrome-specific I/O stays outside
 * so this can be tested with fakes.
 */
export class ShoutKitController {
  readonly #directory: ShoutKitControllerDeps['directory'];
  readonly #player: Player;
  readonly #store: LibraryStore;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #onChange: ((snapshot: PlaybackSnapshot) => void) | null;
  #snapshot: PlaybackSnapshot = emptySnapshot();
  #favorites: Station[] = [];
  /**
   * False until storage has been read. Until then `#favorites` is not what is
   * stored, so nothing may write it: a load that failed left it empty, and the
   * next save replaced every stored favorite with the one just toggled.
   */
  #favoritesLoaded = false;
  #generation = 0;
  /**
   * What a reconnect plays: the station's stream as Radio Browser resolved
   * it, then, once a playlist entry has played, that entry. The station
   * itself keeps its own URL, which is what is saved: an entry can carry a
   * session token and stop working.
   */
  #resolvedUrl = '';
  /**
   * True while `start` loads. Chrome stops an idle worker while the
   * offscreen document keeps playing, and the document's next message (a
   * drop or a title) wakes it before storage has loaded. Those are kept here
   * and applied once the load knows the station.
   */
  #starting = false;
  #earlyDrop: { reason: string; url: string } | null = null;
  #earlyTrack: IcyTrack | null = null;
  #ready: Promise<void> = Promise.resolve();
  /** When the phase last became 'playing', on `#now`. */
  #playingSince = 0;

  constructor(deps: ShoutKitControllerDeps) {
    this.#directory = deps.directory;
    this.#player = deps.player;
    this.#store = deps.store;
    const defaultSleep = (ms: number): Promise<void> =>
      new Promise(resolve => {
        setTimeout(resolve, ms);
      });
    this.#sleep = deps.sleep ?? defaultSleep;
    this.#now = deps.now ?? ((): number => performance.now());
    this.#onChange = deps.onChange ?? null;
    this.#player.setListener({
      unexpectedStop: (reason, url) => {
        if (this.#starting) {
          this.#earlyDrop = { reason, url: url ?? '' };
          return;
        }
        if (this.#snapshot.phase !== 'playing') {
          return;
        }
        this.#dropped(reason, url ?? '');
      },
      metadata: track => {
        if (this.#starting) {
          this.#earlyTrack = track;
          return;
        }
        if (this.#snapshot.phase !== 'playing') {
          return;
        }
        this.#set({
          trackTitle: track.title,
          trackArtist: track.artist,
          statusText: 'Live',
        });
      },
    });
  }

  /**
   * Load favorites and the last station. A woken service worker can receive a
   * popup message or the keyboard command before this finishes, so every
   * public action waits for it (see `ready`).
   */
  start(): Promise<void> {
    this.#starting = true;
    const loading = this.#load().finally(() => {
      this.#starting = false;
      this.#earlyDrop = null;
      this.#earlyTrack = null;
    });
    this.#ready = loading.catch(() => undefined);
    return loading;
  }

  /** Resolves once `start` has loaded storage, whether or not that failed. */
  ready(): Promise<void> {
    return this.#ready;
  }

  async #load(): Promise<void> {
    const library = await this.#store.load();
    this.#favorites = sanitizeStationList(library.favorites);
    this.#favoritesLoaded = true;
    const last = stationFromUnknown(library.lastStation);
    let live = '';
    if (this.#player.current) {
      live = await this.#player.current().catch(() => '');
    }
    // No await from here on, so nothing more can arrive early.
    const drop = this.#earlyDrop;
    const track = this.#earlyTrack;
    this.#starting = false;
    if (live && last) {
      // The worker restarted while the offscreen document kept playing.
      this.#resolvedUrl = live;
      this.#set({
        phase: 'playing',
        station: last,
        trackTitle: track?.title ?? '',
        trackArtist: track?.artist ?? '',
        retryCount: 0,
        statusText: 'Live',
      });
      if (drop) {
        this.#dropped(drop.reason, drop.url || live);
      }
      return;
    }
    if (drop && last) {
      // The drop is what woke the worker: reconnect as an awake worker would,
      // with a fresh budget, instead of closing the document.
      this.#generation += 1;
      this.#resolvedUrl = '';
      this.#snapshot = {
        ...this.#snapshot,
        phase: 'connecting',
        station: last,
        trackTitle: '',
        trackArtist: '',
        retryCount: 0,
      };
      this.#dropped(drop.reason, drop.url);
      return;
    }
    if (this.#player.current) {
      // Audio with no station to show cannot be stopped from the popup. An
      // offscreen document that is still connecting (the worker stopped
      // mid-play or mid-reconnect) would start audio the popup shows as
      // stopped, so close that too.
      await this.#player.stop().catch(() => undefined);
    }
    this.#set({
      phase: 'idle',
      station: last,
      trackTitle: '',
      trackArtist: '',
      retryCount: 0,
      statusText: last ? 'Stopped' : 'Pick a station',
    });
  }

  snapshot(): PlaybackSnapshot {
    return {
      ...this.#snapshot,
      station: this.#snapshot.station ? { ...this.#snapshot.station } : null,
    };
  }

  favorites(): Station[] {
    return this.#favorites.map(station => ({ ...station }));
  }

  /** False while stored favorites could not be read; they cannot change then. */
  favoritesAvailable(): boolean {
    return this.#favoritesLoaded;
  }

  /**
   * Read stored favorites again if the last read failed. Resolves to whether
   * they are loaded now; never rejects.
   */
  async loadFavorites(): Promise<boolean> {
    await this.#ready;
    if (this.#favoritesLoaded) {
      return true;
    }
    let library: LibrarySnapshot;
    try {
      library = await this.#store.load();
    } catch {
      return false;
    }
    // Another caller's retry may have loaded, and changed, them meanwhile.
    if (!this.#favoritesLoaded) {
      this.#favorites = sanitizeStationList(library.favorites);
      this.#favoritesLoaded = true;
      const last = stationFromUnknown(library.lastStation);
      if (last && !this.#snapshot.station && this.#snapshot.phase === 'idle') {
        this.#set({
          station: last,
          statusText: 'Stopped',
        });
      } else {
        this.#onChange?.(this.snapshot());
      }
    }
    return true;
  }

  async search(query: string): Promise<Station[]> {
    return this.#directory.search(capQuery(query.trim()), LIST_LIMIT);
  }

  async topStations(): Promise<Station[]> {
    return this.#directory.topStations(LIST_LIMIT);
  }

  async stationsByTag(tag: string): Promise<Station[]> {
    return this.#directory.stationsByTag(tag, LIST_LIMIT);
  }

  async play(station: Station): Promise<void> {
    await this.#ready;
    const safe = stationFromUnknown(station);
    if (!safe) {
      this.#set({
        phase: 'error',
        statusText: 'That station has no playable stream.',
      });
      return;
    }
    this.#generation += 1;
    const generation = this.#generation;
    this.#resolvedUrl = '';
    this.#set({
      phase: 'connecting',
      station: safe,
      trackTitle: '',
      trackArtist: '',
      retryCount: 0,
      statusText: 'Connecting…',
    });
    await this.#attempt(safe, generation, true);
  }

  async stop(): Promise<void> {
    await this.#ready;
    const generation = ++this.#generation;
    this.#resolvedUrl = '';
    await this.#player.stop();
    if (generation !== this.#generation) {
      return;
    }
    this.#set({
      phase: 'idle',
      trackTitle: '',
      trackArtist: '',
      retryCount: 0,
      statusText: this.#snapshot.station ? 'Stopped' : 'Pick a station',
    });
  }

  async toggle(): Promise<void> {
    await this.#ready;
    if (
      this.#snapshot.phase === 'playing' ||
      this.#snapshot.phase === 'connecting'
    ) {
      await this.stop();
      return;
    }
    if (!this.#snapshot.station) {
      await this.loadFavorites();
      const { phase } = this.snapshot();
      if (phase === 'playing' || phase === 'connecting') {
        return;
      }
    }
    const station = this.#snapshot.station;
    if (!station) {
      return;
    }
    await this.play(station);
  }

  async toggleFavorite(station: Station): Promise<Station[]> {
    await this.#ready;
    const safe = stationFromUnknown(station);
    if (!safe || !(await this.loadFavorites())) {
      // Unreadable storage is left as it is; the popup says saving is off.
      return this.favorites();
    }
    this.#favorites = toggleFavorite(this.#favorites, safe);
    await this.#persist();
    this.#onChange?.(this.snapshot());
    return this.favorites();
  }

  refreshMetadata(): void {
    this.#player.refreshMetadata();
  }

  async #attempt(
    station: Station,
    generation: number,
    reportClick: boolean
  ): Promise<void> {
    let resolved = station;
    let streamUrl = station.streamUrl;
    if (reportClick) {
      try {
        resolved = await this.#directory.resolveStream(station);
      } catch {
        resolved = station;
      }
      if (generation !== this.#generation) {
        return;
      }
      this.#resolvedUrl = resolved.streamUrl;
      streamUrl = resolved.streamUrl;
      this.#set({ station: resolved });
    } else if (this.#resolvedUrl) {
      streamUrl = this.#resolvedUrl;
    }
    try {
      await this.#player.play(streamUrl);
    } catch (error) {
      if (generation !== this.#generation) {
        return;
      }
      const message =
        error instanceof Error ? error.message : 'playback failed';
      await this.#recover(generation, message);
      return;
    }
    if (generation !== this.#generation) {
      return;
    }
    this.#set({
      phase: 'playing',
      station: resolved,
      statusText: 'Live',
    });
    // The stream is playing either way. A failed save used to reject play(),
    // and the popup said Radio Browser was unreachable over live audio.
    await this.#persist().catch(() => undefined);
  }

  /**
   * A stream that had played stopped. Once an entry has played, reconnects
   * go to that entry only; Play rereads the station's playlist.
   */
  #dropped(reason: string, url: string): void {
    if (url && isPlayableStreamUrl(url)) {
      this.#resolvedUrl = url;
    }
    void this.#recover(this.#generation, reason);
  }

  async #recover(generation: number, reason: string): Promise<void> {
    if (generation !== this.#generation) {
      return;
    }
    if (
      this.#snapshot.phase === 'playing' &&
      this.#now() - this.#playingSince >= STABLE_PLAYBACK_MS
    ) {
      // Reaching 'playing' does not refund the budget; staying up does.
      this.#snapshot = { ...this.#snapshot, retryCount: 0 };
    }
    const station = this.#snapshot.station;
    if (!station) {
      this.#set({ phase: 'error', statusText: 'This station is unavailable.' });
      return;
    }
    // A playlist failure says what went wrong; an unusable playlist is not
    // retried, since a reconnect would read the same list.
    const playlist = playlistFailure(reason);
    if (playlist?.final || !canRetryStream(this.#snapshot.retryCount)) {
      await this.#player.stop().catch(() => undefined);
      if (generation !== this.#generation) {
        return;
      }
      this.#set({
        phase: 'error',
        statusText: playlist ? reason : 'This station is unavailable.',
      });
      return;
    }
    const retryIndex = this.#snapshot.retryCount;
    const nextRetry = retryIndex + 1;
    this.#set({
      phase: 'connecting',
      retryCount: nextRetry,
      trackTitle: '',
      trackArtist: '',
      statusText: `Reconnecting (${nextRetry}/3)…`,
    });
    await this.#sleep(streamRetryDelayMs(retryIndex));
    if (generation !== this.#generation) {
      return;
    }
    await this.#attempt(station, generation, false);
  }

  async #persist(): Promise<void> {
    if (!(await this.loadFavorites())) {
      // Saving now would store an empty list over the unread favorites.
      return;
    }
    await this.#store.save({
      favorites: this.#favorites,
      lastStation: this.#snapshot.station,
    });
  }

  #set(partial: Partial<PlaybackSnapshot>): void {
    const wasPlaying = this.#snapshot.phase === 'playing';
    this.#snapshot = { ...this.#snapshot, ...partial };
    if (this.#snapshot.phase === 'playing' && !wasPlaying) {
      this.#playingSince = this.#now();
    }
    this.#onChange?.(this.snapshot());
  }
}
