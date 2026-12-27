// What sends the spans, files and scores that wait. Loaded with the first span of a program.
import { createHttp, hex, OdinError, retryAfter, type Http, type Timing } from '../http.js';
import { idle, SCORE_LATER, steady, type File, type Queue, type Reason, type ScoreItem, type SpanItem } from './queue.js';
import { fit, json, type Plain } from './record.js';

const EVERY = 2000;
const BATCH = 50;
/** Bytes of one request: the server takes 4 MiB. */
const MOST_BODY = 4_000_000;
/** Characters of a side of a record that alone is too long: JSON writes one with at most six bytes. */
const SHORTER_SIDE = 300_000;
const MOST_FILES = 100;
/** Before each of two more tries. */
const WAITS = [500, 1000];
const LONGEST_TRY = 10_000;
const LONGEST_UPLOAD = 60_000;
const FIRST_REST = 2000;
const LONGEST_REST = 60_000;
/** So often one item that the server refuses is taken out of a batch. */
const MOST_REFUSED = 5;
/** A browser takes 64 KiB for all requests of a page that may outlive it. */
const MOST_KEPT = 60_000;

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text).length;

const senders = new Set<Sender>();
// Bytes of the requests with keepalive that are on their way, of all clients: the browser counts them together.
let kept = 0;

interface Platform {
  process?: { on?(event: 'beforeExit', listener: () => void): void };
  document?: { visibilityState?: string; addEventListener?(event: string, listener: () => void): void };
  window?: unknown;
  addEventListener?(event: string, listener: () => void): void;
}
const platform = globalThis as unknown as Platform;
if (platform.window !== undefined) {
  const leave = () => senders.forEach((sender) => sender.leave());
  platform.document?.addEventListener?.('visibilitychange', () => {
    if (platform.document?.visibilityState === 'hidden') leave();
  });
  platform.addEventListener?.('pagehide', leave);
} else platform.process?.on?.('beforeExit', () => senders.forEach((sender) => sender.exit()));

/** What was heard of a request. A status of 0: nothing. */
interface Heard {
  status: number;
  after?: number | undefined;
}
interface Asked {
  status: number;
  answer?: unknown;
  /** Set when it failed. */
  reason?: Reason;
  /** The place of the one item for which the server refused all. */
  index?: number | undefined;
}

const why = (status: number): Reason => {
  if (status === 401 || status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return status === 0 ? 'unreachable' : 'refused';
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export class Sender {
  readonly #queue: Queue;
  readonly #time: Timing;
  readonly #stop = new AbortController();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #wakeAt = 0;
  #busy = false;
  /** Nothing at all is sent before. */
  #notBefore = 0;
  /** After a failure, unless somebody waits for a flush. */
  #restUntil = 0;
  #rest = FIRST_REST;

  constructor(queue: Queue) {
    this.#queue = queue;
    this.#time = { fetch: (url, init) => fetch(url, init), sleep: () => Promise.resolve(), random: Math.random, now: Date.now, ...queue.settings.timing };
    senders.add(this);
  }

  /** Ends every request and every wait. */
  stop(): void {
    clearTimeout(this.#timer);
    senders.delete(this);
    this.#stop.abort();
  }

  /** A new item. Looks at all that waits only when that can change what is done next. */
  added(): void {
    const { spans, scores } = this.#queue;
    const now = steady();
    const few = spans.size < BATCH && scores.size < BATCH;
    const held = Math.max(this.#notBefore, this.#restUntil) > now;
    if (this.#timer !== undefined && this.#wakeAt <= now + EVERY && (few || held)) return;
    if (this.#timer !== undefined && held && this.#queue.flushes.size === 0) return;
    this.wake();
  }

  wake(): void {
    if (this.#busy || this.#stop.signal.aborted) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const { spans, scores, flushes } = this.#queue;
    if (spans.size + scores.size === 0) return;
    this.#tellFlushes();
    const now = steady();
    const hurry = flushes.size > 0;
    const earliest = this.#earliest();
    let next = Infinity;
    for (const items of [spans, scores] as const) {
      const ready: (SpanItem | ScoreItem)[] = [];
      for (const item of items) {
        if (item.out) continue;
        const due = Math.max(
          this.#notBefore,
          hurry ? 0 : this.#restUntil,
          hurry || items.size >= BATCH ? 0 : item.added + EVERY,
          'notBefore' in item ? this.#due(item, earliest) : 0,
        );
        next = Math.min(next, due);
        // One request speaks for one user.
        if (due <= now && (ready.length === 0 || ready[0]!.user === item.user)) ready.push(item);
        if (ready.length === BATCH) break;
      }
      if (ready.length === 0) continue;
      this.#busy = true;
      for (const item of ready) item.out = true;
      const sent = items === spans ? this.#sendSpans(ready as SpanItem[]) : this.#sendScores(ready as ScoreItem[]);
      void sent
        .catch(() => this.#lose(ready, 'failed'))
        .finally(() => {
          this.#busy = false;
          this.wake();
        });
      return;
    }
    // Infinity: all that waits is in a request, and its end wakes this again.
    if (next === Infinity) return;
    this.#wakeAt = next;
    this.#timer = idle(() => this.wake(), next - now);
  }

  /** A flush that must end before anything may be sent is answered at once. */
  #tellFlushes(): void {
    for (const flush of [...this.#queue.flushes]) if (this.#notBefore > flush.end) flush.done(false);
  }

  /** The first span that waits, of each trace. */
  #earliest(): Map<string, number> {
    const found = new Map<string, number>();
    if (this.#queue.scores.size === 0) return found;
    for (const span of this.#queue.spans) if (!found.has(span.body.trace)) found.set(span.body.trace, span.number);
    return found;
  }

  /** A score waits for the spans of its trace that were given before it. */
  #due(score: ScoreItem, earliest: Map<string, number>): number {
    return (earliest.get(score.body.trace) ?? Infinity) < score.number ? Infinity : score.notBefore;
  }

  #lose(items: readonly (SpanItem | ScoreItem)[], reason: Reason): void {
    const { spans, scores } = this.#queue;
    // What a discard has counted is not here any more.
    this.#queue.lose('spansDropped', items.filter((item) => spans.has(item as SpanItem)).length, reason);
    this.#queue.lose('scoresDropped', items.filter((item) => scores.has(item as ScoreItem)).length, reason);
    this.#queue.remove(items);
  }

  #backOff(): void {
    this.#restUntil = steady() + this.#rest;
    this.#rest = Math.min(this.#rest * 2, LONGEST_REST);
  }

  #http(user: string | undefined, heard: Heard, keepalive = false): Http {
    const { settings } = this.#queue;
    const fetch: Timing['fetch'] = (url, init) => this.#fetch(url, keepalive ? { ...init, keepalive } : init, heard);
    return createHttp({ ...settings, user, once: true, timing: { ...settings.timing, fetch } });
  }

  async #fetch(url: URL, init: RequestInit, heard: Heard): Promise<Response> {
    heard.status = 0;
    const response = await this.#time.fetch(url, init);
    heard.status = response.status;
    heard.after = retryAfter(response.headers.get('retry-after'), this.#time.now());
    // Whatever the status is, and whoever says it.
    if (heard.after !== undefined) this.#notBefore = Math.max(this.#notBefore, steady() + heard.after);
    return response;
  }

  /** Ends with the time or with `stop`, and holds no process. */
  #sleep(ms: number): Promise<void> {
    const { signal } = this.#stop;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = idle(done, ms);
      if (signal.aborted) done();
      else signal.addEventListener('abort', done);
    });
  }

  /** One request, with an end also where the platform does not heed the signal. */
  async #once(longest: number, call: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> {
    const end = new AbortController();
    const abort = () => end.abort();
    const timer = idle(abort, longest);
    this.#stop.signal.addEventListener('abort', abort);
    const ended = new Promise<never>((_, reject) => {
      end.signal.addEventListener('abort', () => reject(new Error('the request was ended')));
    });
    try {
      return await Promise.race([call(end.signal), ended]);
    } finally {
      clearTimeout(timer);
      this.#stop.signal.removeEventListener('abort', abort);
    }
  }

  /** A request with at most two more tries. The ids are the same each time, so nothing is there twice. */
  async #ask(longest: number, call: (signal: AbortSignal, heard: Heard) => Promise<unknown>): Promise<Asked> {
    for (let tried = 0; ; tried++) {
      while (this.#notBefore > steady() && !this.#stop.signal.aborted) {
        this.#tellFlushes();
        await this.#sleep(this.#notBefore - steady());
      }
      if (this.#stop.signal.aborted) return { status: 0, reason: 'closed' };
      const heard: Heard = { status: 0 };
      let index: unknown;
      try {
        const answer = await this.#once(longest, (signal) => call(signal, heard));
        return { status: heard.status, answer };
      } catch (error) {
        const { status } = heard;
        // The server took it, and only its answer could not be read.
        if (error instanceof OdinError && status >= 200 && status < 300) return { status };
        if (error instanceof OdinError && status === 400) index = error.details['index'];
      }
      if (this.#stop.signal.aborted) return { status: 0, reason: 'closed' };
      const reason = why(heard.status);
      const backoff = WAITS[tried];
      if (backoff === undefined || reason === 'forbidden' || reason === 'refused') {
        return { status: heard.status, reason, index: typeof index === 'number' ? index : undefined };
      }
      if (heard.after === undefined) await this.#sleep(backoff * (1 + 0.25 * this.#time.random()));
    }
  }

  #post(path: string, user: string | undefined, body: string): Promise<Asked> {
    const headers = { 'content-type': 'application/json', 'idempotency-key': hex() };
    const size = bytesOf(body);
    // In a page it outlives the page, if there is room. The page can have used the room up itself, and then the browser
    // refuses it: so only the first try.
    let outlives = platform.window !== undefined;
    return this.#ask(LONGEST_TRY, async (signal, heard) => {
      const keepalive = outlives && size <= MOST_KEPT - kept;
      outlives = false;
      if (keepalive) kept += size;
      try {
        return await this.#http(user, heard, keepalive).request({ method: 'POST', path, headers, body, answer: 'json' }, { signal });
      } finally {
        if (keepalive) kept -= size;
      }
    });
  }

  /** Sends the records, without those that the server refuses. Gives the items that were taken, and how. */
  async #deliver<T extends SpanItem | ScoreItem>(what: 'spans' | 'scores', items: T[], texts: string[]): Promise<[T[], Asked]> {
    for (let refused = 0; ; refused++) {
      const asked = await this.#post(`/saga/v1/${what}`, items[0]!.user, `{"${what}":[${texts.join()}]}`);
      if (asked.reason === undefined) return [items, asked];
      const { index } = asked;
      if (index !== undefined && items[index] && refused < MOST_REFUSED) {
        texts.splice(index, 1);
        this.#lose(items.splice(index, 1), 'refused');
        if (items.length > 0) continue;
      } else {
        this.#lose(items, asked.reason);
        this.#backOff();
      }
      return [[], asked];
    }
  }

  async #sendSpans(batch: SpanItem[]): Promise<void> {
    const items: SpanItem[] = [];
    const texts: string[] = [];
    let [size, files] = [100, 0];
    for (const item of batch) {
      if (files + item.files.length > MOST_FILES) break;
      files += item.files.length;
      await this.#upload(item);
      if (this.#stop.signal.aborted) return;
      const text = record(item);
      size += bytesOf(text) + 1;
      if (items.length > 0 && size > MOST_BODY) break;
      items.push(item);
      texts.push(text);
    }
    for (const item of batch.slice(items.length)) item.out = false;
    const [taken] = await this.#deliver('spans', items, texts);
    if (taken.length > 0) this.#accepted(taken);
  }

  #accepted(items: readonly SpanItem[]): void {
    this.#rest = FIRST_REST;
    this.#restUntil = 0;
    this.#queue.count('spansAccepted', items.length);
    const traces = new Set(items.map((item) => item.body.trace));
    const later = steady() + SCORE_LATER;
    for (const score of this.#queue.scores) {
      if (this.#queue.ofUser(score.user) && traces.has(score.body.trace)) score.notBefore = Math.max(score.notBefore, later);
    }
    this.#queue.remove(items);
  }

  async #sendScores(batch: ScoreItem[]): Promise<void> {
    const [taken, { status }] = await this.#deliver('scores', batch, batch.map((item) => json({ ...item.body })));
    if (taken.length === 0) return;
    this.#rest = FIRST_REST;
    this.#restUntil = 0;
    this.#queue.count(status === 201 ? 'scoresStored' : 'scoresAccepted', taken.length);
    this.#queue.remove(taken);
  }

  /** Puts the files of a span in the store. One that does not get there is left out and counted. */
  async #upload(item: SpanItem): Promise<void> {
    const media: string[] = [];
    const { files } = item;
    item.files = [];
    for (const [i, file] of files.entries()) {
      const [reference, reason] = await this.#file(item.user, file).catch((): [undefined, Reason] => [undefined, 'failed']);
      if (reason === 'closed') return;
      if (reference !== undefined) media.push(reference);
      else {
        const away = reason === 'unreachable' || reason === 'unavailable';
        this.#queue.lose('filesDropped', away ? files.length - i : 1, reason ?? 'refused');
        if (away) break;
      }
    }
    if (media.length > 0) item.body.media = media;
  }

  async #file(user: string | undefined, [data, type]: File): Promise<[string] | [undefined, Reason]> {
    // Not there on a page without TLS.
    if (!crypto.subtle) return [undefined, 'failed'];
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    const sha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const asked = await this.#post('/saga/v1/media', user, json({ sha256, type, bytes: data.length }));
    if (asked.reason !== undefined) return [undefined, asked.reason];
    const { answer } = asked;
    const reference = `odin-media://${sha256}/${type}`;
    if (!isObject(answer) || answer['reference'] !== reference) return [undefined, 'refused'];
    if (answer['upload'] === null) return [reference];
    const to = this.#target(answer['upload'], { 'content-type': type, 'x-amz-checksum-sha256': btoa(String.fromCharCode(...hash)) });
    if (!to) return [undefined, 'refused'];
    // The address is signed. Nothing of the client goes with it: no key, no user, no cookie.
    const init: RequestInit = { method: 'PUT', headers: to.headers, body: data, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer' };
    const put = await this.#ask(LONGEST_UPLOAD, async (signal, heard) => {
      const response = await this.#fetch(to.url, { ...init, signal }, heard);
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error('not stored');
    });
    return put.reason === undefined ? [reference] : [undefined, put.reason];
  }

  /** Where a file goes, if the server asks for exactly what this file is, and does not lead away from TLS. */
  #target(upload: unknown, headers: Record<string, string>): { url: URL; headers: Record<string, string> } | undefined {
    if (!isObject(upload) || upload['method'] !== 'PUT' || typeof upload['url'] !== 'string' || !isObject(upload['headers'])) return undefined;
    const asked = Object.entries(upload['headers']);
    if (asked.length !== 2 || !asked.every(([name, value]) => Object.hasOwn(headers, name.toLowerCase()) && headers[name.toLowerCase()] === value)) return undefined;
    if (!URL.canParse(upload['url'])) return undefined;
    const url = new URL(upload['url']);
    const safe = url.protocol === 'https:' || (url.protocol === 'http:' && this.#queue.settings.base.protocol === 'http:');
    return safe && !url.username && !url.password ? { url, headers } : undefined;
  }

  /**
   * The page is hidden, which may be its end: what fits goes out in requests that outlive it. The rest waits, and goes
   * the ordinary way if the page lives on. `sendBeacon` is no help: it cannot carry the credential.
   */
  leave(): void {
    if (this.#notBefore > steady() || this.#stop.signal.aborted) return;
    const groups = new Map<string | undefined, { items: SpanItem[]; texts: string[]; size: number }>();
    let room = MOST_KEPT - kept;
    for (const item of this.#queue.spans) {
      if (item.out || item.files.length > 0) continue;
      const text = record(item);
      const group = groups.get(item.user) ?? { items: [], texts: [], size: 0 };
      const size = bytesOf(text) + (group.items.length === 0 ? 20 : 1);
      if (size > room || group.items.length === BATCH) continue;
      room -= size;
      group.items.push(item);
      group.texts.push(text);
      group.size += size;
      groups.set(item.user, group);
    }
    for (const [user, { items, texts, size }] of groups) {
      for (const item of items) item.out = true;
      kept += size;
      const heard: Heard = { status: 0 };
      const headers = { 'content-type': 'application/json' };
      const body = `{"spans":[${texts.join()}]}`;
      void this.#once(LONGEST_TRY, (signal) =>
        this.#http(user, heard, true).request({ method: 'POST', path: '/saga/v1/spans', headers, body, answer: 'empty' }, { signal }),
      )
        .then(
          () => this.#accepted(items),
          // The page is still here, and so are they.
          () => items.forEach((item) => (item.out = false)),
        )
        .finally(() => {
          kept -= size;
          this.wake();
        });
    }
  }

  /** Nothing holds the process any more: what waits is sent, or given up after five seconds. */
  exit(): void {
    this.#queue.leave();
  }
}

/** The JSON of a span, short enough for a request. */
function record({ body }: SpanItem): string {
  const text = json(body as unknown as Plain);
  if (bytesOf(text) < MOST_BODY - 200) return text;
  const { input, output } = body;
  const shorter = (side: string | undefined) => side && fit(side, SHORTER_SIDE, { key: undefined });
  return json({ ...body, input: shorter(input), output: shorter(output) } as unknown as Plain);
}
