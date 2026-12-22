import { sniffIcyTitle, type IcyTrack } from './icy';
import {
  PLAYLIST_STREAMS_FAILED,
  resolveStreams,
  shouldInspectStream,
} from './playlist';
import type { Player, PlayerListener } from './controller';

const FIRST_SNIFF_MS = 1500;
const SNIFF_INTERVAL_MS = 45_000;
const MAX_SNIFF_FAILURES = 2;

/**
 * How long one playlist entry may take to start before the next is tried.
 * Falling over before anything has played does not spend a reconnect.
 */
export const ENTRY_STALL_MS = 8000;

/**
 * How long one play() may take in all, playlist read included. It stays
 * under Chrome's 30 s, after which an offscreen document that plays no audio
 * is closed. The last entry gets what is left; a stream that has not
 * started by then is silenced and the play fails, so a reconnect is spent.
 */
export const CONNECT_DEADLINE_MS = 25_000;

export const STREAM_STALLED = 'Timed out starting playback';

export interface DomAudioPlayerOptions {
  entryStallMs?: number;
  connectDeadlineMs?: number;
  /** Milliseconds on a clock that only moves forward. */
  now?: () => number;
}

/**
 * Plays a stream with the document's audio element and reads ICY titles on a
 * short-lived side request. Used in the Chrome offscreen document and, where
 * the background context still has a DOM, directly in that background page.
 */
export class DomAudioPlayer implements Player {
  #audio: HTMLAudioElement | null = null;
  #listener: PlayerListener | null = null;
  #token = 0;
  #intentional = false;
  #url = '';
  #timer: ReturnType<typeof setTimeout> | null = null;
  #sniffAbort: AbortController | null = null;
  /** Bumped on every sniff cancel so an aborted sniff cannot re-arm over a newer one. */
  #sniffGeneration = 0;
  /** Aborts a playlist fetch when playback stops or changes. */
  #resolveAbort: AbortController | null = null;
  /** Cancels an in-flight audio.play() wait on stop or stream switch. */
  #cancelStart: (() => void) | null = null;
  #sniffFailures = 0;
  #tail: Promise<unknown> = Promise.resolve();
  /** True once play() resolved, until a stop, error, or end. */
  #live = false;
  /** Bumped by every stop, so a play queued before it never starts. */
  #stops = 0;
  /** Bumped by every play, so a queued play superseded by a newer one is skipped. */
  #playGeneration = 0;
  readonly #entryStallMs: number;
  readonly #connectDeadlineMs: number;
  readonly #now: () => number;

  constructor(options: DomAudioPlayerOptions = {}) {
    this.#entryStallMs = options.entryStallMs ?? ENTRY_STALL_MS;
    this.#connectDeadlineMs = options.connectDeadlineMs ?? CONNECT_DEADLINE_MS;
    this.#now = options.now ?? ((): number => performance.now());
  }

  setListener(listener: PlayerListener | null): void {
    this.#listener = listener;
  }

  play(url: string): Promise<void> {
    const stops = this.#stops;
    const generation = ++this.#playGeneration;
    this.#halt();
    return this.#enqueue(() => {
      if (stops !== this.#stops || generation !== this.#playGeneration) {
        return Promise.resolve();
      }
      return this.#play(url);
    });
  }

  /**
   * Halt now rather than queue behind a play(): `audio.play()` does not settle
   * until the stream starts, which a slow or dead station can delay for a long
   * time. Pausing also rejects that pending play().
   */
  stop(): Promise<void> {
    this.#stops += 1;
    this.#halt();
    return this.#enqueue(() => {
      this.#halt();
    });
  }

  current(): Promise<string> {
    return Promise.resolve(this.#live ? this.#url : '');
  }

  /**
   * Song titles were just allowed. Read one now and keep polling: two failed
   * reads without the permission had stopped the timer, so a single read
   * left the title stuck on the first song.
   */
  refreshMetadata(): void {
    this.#sniffFailures = 0;
    if (!this.#live || !this.#url) {
      // play() arms the timer once the stream starts.
      return;
    }
    this.#armSniff(this.#url, this.#token, 0);
  }

  async #play(url: string): Promise<void> {
    const token = ++this.#token;
    const deadline = this.#now() + this.#connectDeadlineMs;
    this.#intentional = false;
    this.#live = false;
    this.#url = url;
    this.#sniffFailures = 0;
    this.#cancelSniff();
    const audio = this.#element();
    let streams = [url];
    let fromPlaylist = false;
    if (shouldInspectStream(url)) {
      // Not an audio file by name: it may be a playlist. The previous station
      // stops while it is read.
      audio.pause();
      try {
        ({ streams, fromPlaylist } = await this.#resolve(url));
      } catch (error) {
        if (token !== this.#token) {
          return;
        }
        this.#url = '';
        throw error instanceof Error ? error : new Error('Playback failed');
      }
      if (token !== this.#token) {
        return;
      }
    }
    let failure: unknown = null;
    for (const [index, stream] of streams.entries()) {
      const left = deadline - this.#now();
      if (left <= 0) {
        failure = new Error(STREAM_STALLED);
        break;
      }
      // Before anything has played, a stalled entry falls over to the next.
      const last = index === streams.length - 1;
      this.#url = stream;
      audio.src = stream;
      try {
        await this.#start(
          audio,
          last ? left : Math.min(this.#entryStallMs, left)
        );
        failure = null;
        break;
      } catch (error) {
        if (token !== this.#token) {
          return;
        }
        failure = error;
      }
    }
    if (failure !== null) {
      this.#url = '';
      // A stalled entry may still start later: nothing may play now.
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (fromPlaylist) {
        throw new Error(PLAYLIST_STREAMS_FAILED);
      }
      throw failure instanceof Error ? failure : new Error('Playback failed');
    }
    if (token !== this.#token) {
      this.#halt();
      return;
    }
    this.#live = true;
    this.#armSniff(this.#url, token, FIRST_SNIFF_MS);
  }

  /** `audio.play()`, failing once `ms` pass without the stream starting. */
  #start(audio: HTMLAudioElement, ms: number): Promise<void> {
    const playing = audio.play();
    playing.catch(() => undefined);
    return new Promise<void>((resolve, reject) => {
      const finish = (done: () => void): void => {
        clearTimeout(timer);
        if (this.#cancelStart === cancel) {
          this.#cancelStart = null;
        }
        done();
      };
      const cancel = (): void => {
        finish(() => {
          reject(new Error('Playback interrupted'));
        });
      };
      const timer = setTimeout(() => {
        finish(() => {
          reject(new Error(STREAM_STALLED));
        });
      }, ms);
      this.#cancelStart = cancel;
      playing.then(
        () => {
          finish(resolve);
        },
        (error: unknown) => {
          finish(() => {
            reject(
              error instanceof Error ? error : new Error('Playback failed')
            );
          });
        }
      );
    });
  }

  #resolve(url: string): ReturnType<typeof resolveStreams> {
    this.#resolveAbort?.abort();
    if (typeof fetch !== 'function') {
      return Promise.resolve({ streams: [url], fromPlaylist: false });
    }
    const abort = new AbortController();
    this.#resolveAbort = abort;
    // Same fetch as the ICY title reader; bound late so tests can replace it.
    return resolveStreams(url, {
      fetchImpl: fetch.bind(globalThis),
      signal: abort.signal,
    }).finally(() => {
      if (this.#resolveAbort === abort) {
        this.#resolveAbort = null;
      }
    });
  }

  #halt(): void {
    this.#token += 1;
    this.#intentional = true;
    this.#live = false;
    this.#url = '';
    this.#cancelSniff();
    this.#resolveAbort?.abort();
    this.#resolveAbort = null;
    this.#cancelStart?.();
    this.#cancelStart = null;
    const audio = this.#audio;
    if (!audio) {
      return;
    }
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }

  #element(): HTMLAudioElement {
    if (this.#audio) {
      return this.#audio;
    }
    if (typeof Audio !== 'function') {
      throw new Error('Audio playback is unavailable in this context.');
    }
    const audio = new Audio();
    audio.preload = 'none';
    audio.setAttribute('data-shoutkit-player', 'true');
    if (typeof document !== 'undefined' && document.body) {
      document.body.append(audio);
    }
    // A drop names the entry that was playing: a reconnect goes back to it.
    audio.addEventListener('error', () => {
      if (!this.#live || this.#intentional) {
        return;
      }
      const token = this.#token;
      const url = this.#url;
      queueMicrotask(() => {
        if (token !== this.#token || this.#intentional || !this.#live) {
          return;
        }
        this.#live = false;
        this.#cancelSniff();
        this.#listener?.unexpectedStop('error', url);
      });
    });
    audio.addEventListener('ended', () => {
      if (this.#intentional || !this.#live || !this.#url) {
        return;
      }
      this.#live = false;
      this.#cancelSniff();
      this.#listener?.unexpectedStop('ended', this.#url);
    });
    this.#audio = audio;
    return audio;
  }

  #armSniff(url: string, token: number, delay: number): void {
    this.#cancelSniff();
    const sniff = this.#sniffGeneration;
    this.#timer = setTimeout(() => {
      void this.#sniffOnce(url, token, sniff).finally(() => {
        if (
          sniff !== this.#sniffGeneration ||
          token !== this.#token ||
          !this.#live ||
          this.#sniffFailures >= MAX_SNIFF_FAILURES
        ) {
          return;
        }
        this.#armSniff(url, token, SNIFF_INTERVAL_MS);
      });
    }, delay);
  }

  async #sniffOnce(url: string, token: number, sniff: number): Promise<void> {
    this.#sniffAbort?.abort();
    const abort = new AbortController();
    this.#sniffAbort = abort;
    try {
      const track = await sniffIcyTitle(
        url,
        fetch.bind(globalThis),
        abort.signal
      );
      if (
        sniff !== this.#sniffGeneration ||
        token !== this.#token ||
        !this.#live ||
        !track
      ) {
        return;
      }
      this.#sniffFailures = 0;
      const payload: IcyTrack = { title: track.title, artist: track.artist };
      this.#listener?.metadata(payload);
    } catch {
      if (
        abort.signal.aborted ||
        sniff !== this.#sniffGeneration ||
        token !== this.#token ||
        !this.#live
      ) {
        return;
      }
      this.#sniffFailures += 1;
    }
  }

  #cancelSniff(): void {
    this.#sniffGeneration += 1;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#sniffAbort?.abort();
    this.#sniffAbort = null;
  }

  #enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const run = this.#tail.then(task, task);
    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}
