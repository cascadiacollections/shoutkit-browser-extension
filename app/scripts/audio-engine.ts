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
  /** Aborts a playlist fetch when playback stops or changes. */
  #resolveAbort: AbortController | null = null;
  #sniffFailures = 0;
  #tail: Promise<unknown> = Promise.resolve();
  /** True once play() resolved, until a stop, error, or end. */
  #live = false;
  /** Bumped by every stop, so a play queued before it never starts. */
  #stops = 0;

  setListener(listener: PlayerListener | null): void {
    this.#listener = listener;
  }

  play(url: string): Promise<void> {
    const stops = this.#stops;
    return this.#enqueue(() => {
      if (stops !== this.#stops) {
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
    this.#intentional = false;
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
    for (const stream of streams) {
      this.#url = stream;
      audio.src = stream;
      try {
        await audio.play();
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
    audio.addEventListener('error', () => {
      const token = this.#token;
      queueMicrotask(() => {
        if (token !== this.#token || this.#intentional) {
          return;
        }
        this.#live = false;
        this.#listener?.unexpectedStop('error');
      });
    });
    audio.addEventListener('ended', () => {
      if (this.#intentional || !this.#url) {
        return;
      }
      this.#live = false;
      this.#listener?.unexpectedStop('ended');
    });
    this.#audio = audio;
    return audio;
  }

  #armSniff(url: string, token: number, delay: number): void {
    this.#cancelSniff();
    this.#timer = setTimeout(() => {
      void this.#sniffOnce(url, token).finally(() => {
        if (
          token !== this.#token ||
          this.#sniffFailures >= MAX_SNIFF_FAILURES
        ) {
          return;
        }
        this.#armSniff(url, token, SNIFF_INTERVAL_MS);
      });
    }, delay);
  }

  async #sniffOnce(url: string, token: number): Promise<void> {
    this.#sniffAbort?.abort();
    const abort = new AbortController();
    this.#sniffAbort = abort;
    try {
      const track = await sniffIcyTitle(
        url,
        fetch.bind(globalThis),
        abort.signal
      );
      if (token !== this.#token || !track) {
        return;
      }
      this.#sniffFailures = 0;
      const payload: IcyTrack = { title: track.title, artist: track.artist };
      this.#listener?.metadata(payload);
    } catch {
      if (abort.signal.aborted || token !== this.#token) {
        return;
      }
      this.#sniffFailures += 1;
    }
  }

  #cancelSniff(): void {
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
