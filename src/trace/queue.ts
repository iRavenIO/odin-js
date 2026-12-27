// What waits to be sent, with its bounds. Small, because it is a part of every program; what sends is in send.ts and is
// loaded with the first span.
import type { HttpSettings } from '../http.js';
import type { FileType } from './record.js';
import type { Sender } from './send.js';

export type Reason =
  | 'closed'
  | 'queue_full'
  | 'failed'
  | 'refused'
  | 'unreachable'
  | 'forbidden'
  | 'rate_limited'
  | 'unavailable';

/** What became of the traces and scores of a client, and why some were dropped. */
export interface Stats {
  spansWaiting: number;
  spansAccepted: number;
  spansDropped: number;
  /** Spans that went without their content, because too much content was waiting. */
  contentsDropped: number;
  filesDropped: number;
  scoresWaiting: number;
  /** Kept by the server. */
  scoresStored: number;
  /** Taken by the server, which keeps a user's score only on a stored trace. */
  scoresAccepted: number;
  scoresDropped: number;
  reasons: Partial<Record<Reason, number>>;
}
type Count = Exclude<keyof Stats, 'reasons' | 'spansWaiting' | 'scoresWaiting'>;

export interface SpanBody {
  trace: string;
  span: string;
  parent?: string | undefined;
  name: string;
  kind: string;
  at: string;
  ms: number;
  status: 'ok' | 'error';
  session?: string | undefined;
  tags?: Record<string, string> | undefined;
  meta?: Record<string, string> | undefined;
  input?: string | undefined;
  output?: string | undefined;
  media?: string[] | undefined;
}
export interface ScoreBody {
  trace: string;
  span?: string | undefined;
  name?: string | undefined;
  config?: string | undefined;
  value: string | number | boolean;
  comment?: string | undefined;
}
export type File = readonly [data: Uint8Array<ArrayBuffer>, type: FileType];

interface Waiting {
  /** Whom the client that made it acts for. */
  readonly user: string | undefined;
  /** By the steady clock. */
  readonly added: number;
  readonly number: number;
  /** In a request now. */
  out: boolean;
}
export interface SpanItem extends Waiting {
  readonly body: SpanBody;
  files: readonly File[];
  readonly bytes: number;
}
export interface ScoreItem extends Waiting {
  readonly body: ScoreBody;
  readonly bytes: number;
  /** Not sent before, by the steady clock. */
  notBefore: number;
}

export interface Flush {
  /** What was added up to this number is waited for. */
  readonly upTo: number;
  readonly end: number;
  done(all: boolean): void;
}

const MOST_WAITING = 2000;
/** The content and the files that wait, a character counted as two bytes. */
export const MOST_BYTES = 64 << 20;
const FLUSH = 10_000;
const LONGEST_FLUSH = 600_000;
const CLOSE = 5000;
const LOG_EVERY = 60_000;
const LOAD_AGAIN = 60_000;
/** A user's score is kept only on a stored trace, so it goes out this much later. */
export const SCORE_LATER = 3000;

export const steady = () => performance.now();

/** A timer that does not keep a process of Node alive. */
export function idle(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  // A longer one than a timer can hold wakes early, and its work then waits again.
  const timer: unknown = setTimeout(fn, Math.min(Math.max(0, Math.ceil(ms)), 0x7fffffff));
  if (typeof timer === 'object') (timer as { unref?(): void }).unref?.();
  return timer as ReturnType<typeof setTimeout>;
}

// The module that sends, once it is here.
let loaded: typeof import('./send.js') | undefined;

export class Queue {
  readonly settings: HttpSettings;
  readonly spans = new Set<SpanItem>();
  readonly scores = new Set<ScoreItem>();
  readonly flushes = new Set<Flush>();
  #bytes = 0;
  #number = 0;
  #closed: Promise<void> | undefined;
  #sender: Sender | undefined;
  #loading: Promise<void> | undefined;
  #loadAfter = 0;
  #leaving = false;
  readonly #counts: Record<Count, number> = {
    spansAccepted: 0,
    spansDropped: 0,
    contentsDropped: 0,
    filesDropped: 0,
    scoresStored: 0,
    scoresAccepted: 0,
    scoresDropped: 0,
  };
  readonly #reasons: Partial<Record<Reason, number>> = {};
  #untold: Partial<Record<Reason, number>> = {};
  #toldAt = -Infinity;

  constructor(settings: HttpSettings) {
    this.settings = settings;
  }

  stats(): Stats {
    return { spansWaiting: this.spans.size, scoresWaiting: this.scores.size, ...this.#counts, reasons: { ...this.#reasons } };
  }

  count(what: Count, n: number): void {
    this.#counts[what] += n;
  }

  /** Counts what is lost, and says so in the log at most once a minute: numbers and reasons, nothing else. */
  lose(what: Count, n: number, reason: Reason): void {
    if (n === 0) return;
    this.#counts[what] += n;
    this.#reasons[reason] = (this.#reasons[reason] ?? 0) + n;
    this.#untold[reason] = (this.#untold[reason] ?? 0) + n;
    const now = steady();
    if (now - this.#toldAt < LOG_EVERY) return;
    this.#toldAt = now;
    const told = Object.entries(this.#untold).map(([name, count]) => `${name} ${count}`);
    const hint = this.#untold.forbidden ? ' Traces need the scope saga.ingest.' : '';
    this.#untold = {};
    try {
      console.warn(`odin: spans, contents, files or scores were not sent: ${told.join(', ')}.${hint}`);
    } catch {
      // The console is the program's.
    }
  }

  addSpan(user: string | undefined, body: SpanBody, files: readonly File[]): void {
    if (this.#closed) return this.lose('spansDropped', 1, 'closed');
    if (this.#full()) return this.lose('spansDropped', 1, 'queue_full');
    let bytes = 2 * ((body.input?.length ?? 0) + (body.output?.length ?? 0)) + files.reduce((sum, [data]) => sum + data.length, 0);
    if (this.#bytes + bytes > MOST_BYTES) {
      // The span is worth more than its content.
      if (body.input !== undefined || body.output !== undefined) this.lose('contentsDropped', 1, 'queue_full');
      this.lose('filesDropped', files.length, 'queue_full');
      body = { ...body, input: undefined, output: undefined };
      files = [];
      bytes = 0;
    }
    this.#bytes += bytes;
    this.spans.add({ user, body, files, bytes, added: steady(), number: ++this.#number, out: false });
    this.#wake();
  }

  addScore(user: string | undefined, body: ScoreBody): void {
    if (this.#closed) return this.lose('scoresDropped', 1, 'closed');
    if (this.#full()) return this.lose('scoresDropped', 1, 'queue_full');
    const added = steady();
    const notBefore = this.ofUser(user) ? added + SCORE_LATER : 0;
    // At most 2000 of at most 2000 characters: they need no part of the bytes.
    this.scores.add({ user, body, bytes: 0, added, notBefore, number: ++this.#number, out: false });
    this.#wake();
  }

  ofUser(user: string | undefined): boolean {
    return user !== undefined || this.settings.session !== undefined;
  }

  /** The new one goes, not one that waits: a trace that was given whole stays whole. */
  #full(): boolean {
    return this.spans.size + this.scores.size >= MOST_WAITING;
  }

  /** Takes items out, sent or lost, and tells who waits for them. */
  remove(items: Iterable<SpanItem | ScoreItem>): void {
    for (const item of items) {
      if (this.spans.delete(item as SpanItem) || this.scores.delete(item as ScoreItem)) this.#bytes -= item.bytes;
    }
    this.settle();
  }

  settle(): void {
    if (this.flushes.size === 0) return;
    let first = Infinity;
    for (const item of [...this.spans, ...this.scores]) first = Math.min(first, item.number);
    for (const flush of [...this.flushes]) if (first > flush.upTo) flush.done(true);
  }

  #wake(flush = false): void {
    if (this.#sender) return flush ? this.#sender.wake() : this.#sender.added();
    if (loaded) {
      this.#sender = new loaded.Sender(this);
      return this.#sender.wake();
    }
    if (this.#loading) return;
    if (steady() < this.#loadAfter) return this.#drop('failed');
    this.#loading = import('./send.js').then(
      (module) => {
        loaded = module;
        this.#loading = undefined;
        if (this.spans.size + this.scores.size > 0) this.#wake();
      },
      () => {
        // A piece of the program that a page cannot load: the program itself goes on.
        this.#loading = undefined;
        this.#loadAfter = steady() + LOAD_AGAIN;
        this.#drop('failed');
      },
    );
  }

  #drop(reason: Reason): void {
    const [spans, scores] = [[...this.spans], [...this.scores]];
    this.lose('spansDropped', spans.length, reason);
    this.lose('scoresDropped', scores.length, reason);
    this.remove([...spans, ...scores]);
  }

  flush(ms: unknown = FLUSH): Promise<boolean> {
    const most = typeof ms === 'number' && ms >= 0 ? Math.min(ms, LONGEST_FLUSH) : FLUSH;
    return new Promise((resolve) => {
      if (this.spans.size + this.scores.size === 0) return resolve(true);
      // The one timer that may hold a process: somebody waits for it.
      const timer = setTimeout(() => flush.done(false), most);
      const flush: Flush = {
        upTo: this.#number,
        end: steady() + most,
        done: (all) => {
          clearTimeout(timer);
          this.flushes.delete(flush);
          resolve(all);
        },
      };
      this.flushes.add(flush);
      this.#wake(true);
    });
  }

  /** Nothing holds the process any more: what waits is sent, or given up after five seconds. */
  leave(): void {
    if (this.#leaving || this.spans.size + this.scores.size === 0) return;
    this.#leaving = true;
    void this.flush(CLOSE).then((all) => {
      this.#leaving = false;
      if (!all) this.discard();
    });
  }

  /** Gives up what waits and every request that is on its way. */
  discard(): void {
    this.#sender?.stop();
    this.#sender = undefined;
    this.#drop('closed');
  }

  close(): Promise<void> {
    if (!this.#closed) {
      const flushed = this.flush(CLOSE);
      this.#closed = flushed.then(() => this.discard());
    }
    return this.#closed;
  }
}
