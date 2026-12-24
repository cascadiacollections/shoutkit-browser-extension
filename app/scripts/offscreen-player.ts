/// <reference types="chrome-types" />

import { CONNECT_DEADLINE_MS, STREAM_STALLED } from './audio-engine';
import type { Player, PlayerListener } from './controller';

const PLAY_ANSWER_TIMEOUT_MS = CONNECT_DEADLINE_MS + 5000;

interface PendingPlay {
  request: number;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Chrome MV3 service workers have no DOM, so audio lives in an offscreen
 * document created with the AUDIO_PLAYBACK reason. That document outlives
 * the toolbar popup.
 */
export class OffscreenPlayer implements Player {
  #listener: PlayerListener | null = null;
  #pending: PendingPlay | null = null;
  #request = 0;
  #creating: Promise<void> | null = null;
  #tail: Promise<unknown> = Promise.resolve();
  /** Bumped by every stop, so a play queued before it never starts. */
  #stops = 0;
  /** Bumped by every play, so a newer play preempts and skips older queued ones. */
  #playGeneration = 0;

  constructor() {
    chrome.runtime.onMessage.addListener(message => {
      if (!message || message.target !== 'offscreen-player') {
        return undefined;
      }
      const request =
        typeof message.request === 'number' ? message.request : -1;
      if (message.event === 'playing' || message.event === 'error') {
        const pending = this.#pending;
        if (!pending || pending.request !== request) {
          return undefined;
        }
        this.#pending = null;
        if (message.event === 'playing') {
          pending.resolve();
        } else {
          const detail =
            typeof message.detail === 'string'
              ? message.detail
              : 'Playback failed';
          pending.reject(new Error(detail));
        }
        return undefined;
      }
      if (message.event === 'ended') {
        const detail =
          typeof message.detail === 'string' ? message.detail : 'ended';
        const url = typeof message.url === 'string' ? message.url : '';
        this.#listener?.unexpectedStop(detail, url);
      } else if (message.event === 'metadata') {
        this.#listener?.metadata({
          title: typeof message.title === 'string' ? message.title : '',
          artist: typeof message.artist === 'string' ? message.artist : '',
        });
      }
      return undefined;
    });
  }

  setListener(listener: PlayerListener | null): void {
    this.#listener = listener;
  }

  play(url: string): Promise<void> {
    const stops = this.#stops;
    const generation = ++this.#playGeneration;
    this.#rejectPending(this.#pending?.request ?? -1, new Error('superseded'));
    return this.#enqueue(() => this.#play(url, stops, generation));
  }

  /**
   * Stop must not queue behind a play that is still waiting for the stream:
   * that wait can last until the 20s timeout. Cancel it now, then close the
   * document in order.
   */
  stop(): Promise<void> {
    this.#stops += 1;
    this.#rejectPending(this.#pending?.request ?? -1, new Error('stopped'));
    return this.#enqueue(() => this.#stop());
  }

  async current(): Promise<string> {
    if (
      !chrome.offscreen ||
      typeof chrome.offscreen.hasDocument !== 'function' ||
      !(await chrome.offscreen.hasDocument())
    ) {
      return '';
    }
    try {
      const response: unknown = await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'status',
      });
      if (response && typeof response === 'object') {
        const url = (response as Record<string, unknown>)['url'];
        return typeof url === 'string' ? url : '';
      }
    } catch {
      return '';
    }
    return '';
  }

  refreshMetadata(): void {
    void chrome.runtime
      .sendMessage({ target: 'offscreen', type: 'refresh-metadata' })
      .catch(() => undefined);
  }

  async #play(url: string, stops: number, generation: number): Promise<void> {
    if (stops !== this.#stops) {
      throw new Error('stopped');
    }
    if (generation !== this.#playGeneration) {
      throw new Error('superseded');
    }
    const request = ++this.#request;
    await this.#ensure();
    if (stops !== this.#stops) {
      throw new Error('stopped');
    }
    if (generation !== this.#playGeneration) {
      throw new Error('superseded');
    }
    const result = new Promise<void>((resolve, reject) => {
      this.#pending = { request, resolve, reject };
    });
    // A stop or the timeout can reject this while the play message is still
    // in flight, before it is awaited below. Without a handler by then, Chrome
    // logged "Uncaught (in promise) Error: stopped" on the extension.
    result.catch(() => undefined);
    // The document gives up first (CONNECT_DEADLINE_MS). This only catches a
    // document that went away, which Chrome does after 30 s without audio.
    const timeout = setTimeout(() => {
      this.#rejectPending(request, new Error(STREAM_STALLED));
    }, PLAY_ANSWER_TIMEOUT_MS);
    try {
      try {
        await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'play',
          url,
          request,
        });
      } catch (error) {
        await new Promise(resolve => {
          setTimeout(resolve, 50);
        });
        if (stops !== this.#stops || generation !== this.#playGeneration) {
          // Stopped or superseded during the wait: sending the play now would
          // start a stale station. `result` is already rejected.
          await result;
          return;
        }
        try {
          await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'play',
            url,
            request,
          });
        } catch {
          this.#rejectPending(
            request,
            error instanceof Error ? error : new Error('Playback failed')
          );
        }
      }
      await result;
    } finally {
      clearTimeout(timeout);
    }
  }

  #rejectPending(request: number, error: Error): void {
    if (this.#pending?.request !== request) {
      return;
    }
    const pending = this.#pending;
    this.#pending = null;
    pending.reject(error);
  }

  async #stop(): Promise<void> {
    const pending = this.#pending;
    this.#pending = null;
    this.#request += 1;
    pending?.reject(new Error('stopped'));
    await chrome.runtime
      .sendMessage({ target: 'offscreen', type: 'stop' })
      .catch(() => undefined);
    if (chrome.offscreen) {
      await chrome.offscreen.closeDocument().catch(() => undefined);
    }
  }

  async #ensure(): Promise<void> {
    if (!chrome.offscreen) {
      throw new Error('Offscreen playback is unavailable.');
    }
    if (
      typeof chrome.offscreen.hasDocument === 'function' &&
      (await chrome.offscreen.hasDocument())
    ) {
      return;
    }
    if (this.#creating) {
      await this.#creating;
      return;
    }
    this.#creating = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['AUDIO_PLAYBACK'],
        justification:
          'Play the selected internet radio station after the toolbar popup closes.',
      })
      .then(() => undefined)
      .catch(async error => {
        if (
          typeof chrome.offscreen.hasDocument === 'function' &&
          (await chrome.offscreen.hasDocument())
        ) {
          return;
        }
        throw error;
      })
      .finally(() => {
        this.#creating = null;
      });
    await this.#creating;
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(task, task);
    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}
