// The blocks of a trace. The program they stand in is somebody else's: whatever goes wrong here, the function runs once,
// and what it returns or throws is passed on.
import { joining, parentOf, present, within, type Capture, type Frame, type Place } from './context.js';
import { follow, isPromise, quietly } from './follow.js';
import { MOST_BYTES, steady, type File, type Queue, type ScoreBody } from './queue.js';
import {
  content,
  FILE_TYPES,
  fit,
  isProxy,
  kindOfError,
  KINDS,
  label,
  LONGEST_NAME,
  pairs,
  Writer,
  type Clean,
  type FileType,
  type Kind,
} from './record.js';

export type { Capture } from './context.js';
export type { Stats } from './queue.js';
export type { FileType, Kind } from './record.js';

/** Names of `a-z0-9_`, at most 32 long, with short values. At most 16; what does not fit is left out. */
export type Pairs = Readonly<Record<string, string | number | boolean>>;

export interface SpanOptions {
  /** Default: `step`. */
  kind?: Kind | undefined;
  tags?: Pairs | undefined;
  meta?: Pairs | undefined;
  /** What went in. It is written down at once, and only if `capture` is not `facts`. */
  input?: unknown;
}

export interface TraceOptions extends SpanOptions {
  /** The conversation that the trace belongs to, at most 256 characters. */
  session?: string | undefined;
  /**
   * `facts`: no input, output, file or comment of this block is sent, nor of what is made from it with `t.span`.
   *
   * On Node, Deno and Bun it also holds for everything that runs inside the block: other traces, other clients and
   * the headers of model calls. It does not hold for a generator that is made inside and read after the block (unless
   * it is made by `odin.traced`), for a callback that something outside calls, or for a worker or another process.
   *
   * In a browser nothing follows asynchronous work, so there it holds for `t` alone: give `t.headers()` to a model
   * call. The option `capture: 'facts'` of the client is the sure way everywhere.
   */
  capture?: Capture | undefined;
}

export interface TracedOptions extends SpanOptions {
  /** Default: the name of the function. */
  name?: string | undefined;
  /** Write the arguments down. Default: false. */
  input?: boolean | undefined;
  /** Write the result down, or what a generator yields. Default: false. */
  output?: boolean | undefined;
}

export type ScoreName = string | { readonly config: string };
export type ScoreValue = number | string | boolean;

/** A block of a trace. After its end only `span`, `score` and `headers` do anything. */
export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  /** What went in, as it will be sent: a text as it is, anything else as JSON. Nothing in a block of facts. */
  get input(): string | undefined;
  set input(value: unknown);
  /** What came out, in the same way. */
  get output(): string | undefined;
  set output(value: unknown);
  /** Runs the function as a block below this one, and gives back what it returns. */
  span<T>(name: string, fn: (span: Span) => T): T;
  span<T>(name: string, options: SpanOptions, fn: (span: Span) => T): T;
  /** Scores this block, or the whole trace on its first block. It is sent after the block has ended. */
  score(name: ScoreName, value: ScoreValue, options?: { comment?: string | undefined }): void;
  /** Adds a file. It is copied, and sent only if `capture` is not `facts`. At most 16, and 64 MiB together. */
  attach(data: Uint8Array | ArrayBuffer, type: FileType): void;
  /** The headers that join one model call to this block. Needed only where nothing follows the work: in a browser. */
  headers(): Record<string, string>;
}

const MOST_FILES = 16;
const MOST_SCORES = 100;
const LONGEST_MS = 86_400_000;
const LONGEST_COMMENT = 2000;

function id(prefix: string): string {
  let bytes = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  quietly(() => (bytes = [...crypto.getRandomValues(new Uint8Array(16))]));
  return prefix + bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** An option, unless reading it throws. */
function option<T extends object, K extends keyof T>(options: T | undefined, name: K): T[K] | undefined {
  try {
    return (options as T | undefined | null)?.[name];
  } catch {
    return undefined;
  }
}

/** When it cannot be known what a block may keep, it keeps no content. */
function asksForFacts(options: TraceOptions | undefined): boolean {
  try {
    const capture: unknown = (options as TraceOptions | undefined | null)?.capture;
    return capture !== undefined && capture !== 'content';
  } catch {
    return true;
  }
}

export function scoreBody(
  trace: string, span: string | undefined, name: unknown, value: unknown, comment: unknown, clean: Clean,
): ScoreBody | undefined {
  const of = typeof name === 'object' && name !== null ? { config: (name as { config: unknown }).config } : { name };
  const text = fit(String(Object.values(of)[0] ?? ''), LONGEST_NAME, clean);
  const known = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value !== '');
  if (!trace || typeof Object.values(of)[0] !== 'string' || !text || !known) return undefined;
  return {
    trace,
    span,
    ...('config' in of ? { config: text } : { name: text.slice(0, 60) }),
    value: typeof value === 'string' ? fit(value, LONGEST_COMMENT, clean) : (value as number | boolean),
    comment: typeof comment === 'string' && comment ? fit(comment, LONGEST_COMMENT, clean) : undefined,
  };
}

/** What the blocks of one client share. */
export interface Tracer {
  readonly place: Place;
  readonly queue: Queue;
  readonly clean: Clean;
}

class Block implements Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly #tracer: Tracer;
  readonly #frame: Frame;
  readonly #parent: string | undefined;
  #name = 'unnamed';
  #kind: Kind = 'step';
  #tags: Record<string, string> = {};
  #meta: Record<string, string> = {};
  #input: string | undefined;
  #output: string | undefined;
  #files: File[] = [];
  #scores: ScoreBody[] = [];
  #at = NaN;
  #begun = NaN;

  constructor(tracer: Tracer, parent: Frame | undefined, name: unknown, options: TraceOptions | undefined) {
    this.#tracer = tracer;
    const { place, clean } = tracer;
    this.traceId = parent?.trace ?? id('trc_');
    this.spanId = id('spn_');
    this.#parent = parent?.span;
    // Only ever lowered: nothing that begins inside a block of facts sends content, whatever it asks for.
    const facts = place.facts || parent?.facts === true || present()?.facts === true || asksForFacts(options);
    let session = parent?.session;
    if (!parent) quietly(() => (session = label(option(options, 'session'), 256, clean) || undefined));
    // Work of the program itself inside a user's trace belongs to that user's trace.
    this.#frame = { base: place.base, key: place.key, user: parent ? parent.user : place.user, trace: this.traceId, span: this.spanId, session, facts, ended: false, above: parent };
    quietly(() => (this.#name = label(name, LONGEST_NAME, clean) || 'unnamed'));
    quietly(() => {
      const kind = option(options, 'kind');
      if (kind !== undefined) this.#kind = KINDS.includes(kind) ? kind : 'custom';
    });
    quietly(() => (this.#tags = pairs(option(options, 'tags'), clean)));
    quietly(() => (this.#meta = pairs(option(options, 'meta'), clean)));
    this.input = option(options, 'input');
    this.start();
  }

  /** The time of a generator begins with its first step. */
  start(): void {
    quietly(() => {
      this.#begun = steady();
      this.#at = Date.now();
    });
  }

  get facts(): boolean {
    return this.#frame.facts;
  }

  /** From now on a block of facts, which forgets the content that it was given. */
  narrow(): void {
    this.#frame.facts = true;
    this.#input = this.#output = undefined;
    this.#files = [];
    this.#scores = this.#scores.map(({ comment: _, ...score }) => score);
  }

  get input(): string | undefined {
    return this.#input;
  }
  set input(value: unknown) {
    if (!this.facts && !this.#frame.ended) this.#input = content(value, this.#tracer.clean);
  }
  get output(): string | undefined {
    return this.#output;
  }
  set output(value: unknown) {
    if (!this.facts && !this.#frame.ended) this.#output = content(value, this.#tracer.clean);
  }

  /** A text that is JSON already. */
  put(side: 'input' | 'output', text: string): void {
    if (this.facts) return;
    if (side === 'input') this.#input = text;
    else this.#output = text;
  }

  span<T>(name: string, options: SpanOptions | ((span: Span) => T), fn?: (span: Span) => T): T {
    return runBlock(this.#tracer, this.#frame, name, options, fn);
  }

  score(name: ScoreName, value: ScoreValue, options?: { comment?: string | undefined }): void {
    const { queue, clean } = this.#tracer;
    let body: ScoreBody | undefined;
    quietly(() => {
      const comment = this.facts || present()?.facts ? undefined : option(options, 'comment');
      body = scoreBody(this.traceId, this.#parent === undefined ? undefined : this.spanId, name, value, comment, clean);
    });
    quietly(() => {
      if (!body || this.#scores.length >= MOST_SCORES) queue.lose('scoresDropped', 1, body ? 'queue_full' : 'refused');
      // The trace comes first: a score of a trace that the server does not know could be refused.
      else if (this.#frame.ended) queue.addScore(this.#frame.user, body);
      else this.#scores.push(body);
    });
  }

  attach(data: Uint8Array | ArrayBuffer, type: FileType): void {
    if (this.facts || this.#frame.ended) return;
    let taken = false;
    quietly(() => {
      if (this.#files.length >= MOST_FILES || !FILE_TYPES.includes(type)) return;
      if (isProxy(data) || !(data instanceof ArrayBuffer || data instanceof Uint8Array) || data.byteLength === 0) return;
      // Before the copy: more than that could never wait to be sent.
      if (this.#files.reduce((sum, [file]) => sum + file.length, data.byteLength) > MOST_BYTES) return;
      this.#files.push([new Uint8Array(data), type]);
      taken = true;
    });
    if (!taken) quietly(() => this.#tracer.queue.lose('filesDropped', 1, 'refused'));
  }

  headers(): Record<string, string> {
    return { ...joining(this.#frame), ...(this.facts ? { 'odin-trace': 'facts' } : {}) };
  }

  inside<T>(fn: () => T): T {
    return within(this.#frame, fn);
  }

  /** Sends what waits, because the program ends. */
  leave(): void {
    this.#tracer.queue.leave();
  }

  /**
   * Ends the block. Of a failure only the kind of the error is kept: its message can hold anything. `unfinished`: when
   * something was last seen of it, by the steady clock, if its end was not.
   */
  end(failed: boolean, error?: unknown, unfinished?: number): void {
    if (this.#frame.ended) return;
    this.#frame.ended = true;
    const { queue, clean } = this.#tracer;
    const { user, session, facts } = this.#frame;
    let sent = false;
    quietly(() => {
      const ms = Math.min(Math.max(0, Math.round((unfinished ?? steady()) - this.#begun)), LONGEST_MS);
      const at = new Date(this.#at).toISOString();
      if (Number.isNaN(ms)) return;
      let meta = this.#meta;
      const how = failed ? ['error', fit(kindOfError(error), LONGEST_NAME, clean)] : unfinished !== undefined ? ['unfinished', 'true'] : undefined;
      if (how) meta = Object.fromEntries([how, ...Object.entries(meta).filter(([name]) => name !== how[0]).slice(0, 15)]) as Record<string, string>;
      const some = (of: Record<string, string>) => (Object.keys(of).length > 0 ? of : undefined);
      queue.addSpan(
        user,
        {
          trace: this.traceId, span: this.spanId, parent: this.#parent, name: this.#name, kind: this.#kind, at, ms,
          status: failed ? 'error' : 'ok', session, tags: some(this.#tags), meta: some(meta),
          ...(facts ? {} : { input: this.#input, output: this.#output }),
        },
        facts ? [] : this.#files,
      );
      sent = true;
    });
    if (!sent) quietly(() => queue.lose('spansDropped', 1, 'failed'));
    for (const score of this.#scores) quietly(() => queue.addScore(user, score));
    this.#input = this.#output = undefined;
    this.#files = [];
    this.#scores = [];
  }
}

/** Runs `fn` as a block, which ends when the work of what it gives back has ended. The writer is for the output. */
function drive<T>(block: Block, fn: () => T, writer?: Writer): T {
  let result: T;
  try {
    result = block.inside(fn);
  } catch (error) {
    block.end(true, error);
    throw error;
  }
  if (!isPromise(result)) {
    follow(block, result, writer);
    return result;
  }
  // An equal promise, not the same: one whose end is watched counts as handled, and then nobody would be told of a
  // failure that the program forgets.
  return result.then(
    (value) => {
      follow(block, value, writer);
      return value;
    },
    (error: unknown) => {
      block.end(true, error);
      throw error;
    },
  ) as T;
}

function runBlock<T>(
  tracer: Tracer, parent: Frame | undefined, name: string, options: TraceOptions | ((span: Span) => T), fn?: (span: Span) => T,
): T {
  const run = fn ?? (options as (span: Span) => T);
  // The one thing that is told: the caller's own mistake, before anything has run.
  if (typeof run !== 'function') throw new TypeError('a block needs a function');
  const block = new Block(tracer, parent, name, fn ? (options as TraceOptions) : undefined);
  return drive(block, () => run(block));
}

export const runTrace = <T>(tracer: Tracer, name: string, options: TraceOptions | ((span: Span) => T), fn?: (span: Span) => T): T =>
  runBlock(tracer, undefined, name, options, fn);

export const runSpan = <T>(tracer: Tracer, name: string, options: SpanOptions | ((span: Span) => T), fn?: (span: Span) => T): T =>
  runBlock(tracer, parentOf(tracer.place), name, options, fn);

type Any = (...args: never[]) => unknown;
type Steps = Iterator<unknown> | AsyncIterator<unknown>;

const above = (fn: object) => Object.getPrototypeOf(fn) as unknown;
const ASYNC = above(async () => {});
const GENERATOR = above(function* () {});
const ASYNC_GENERATOR = above(async function* () {});

/** Only a class, one of the platform too, has a `prototype` that cannot be replaced. */
function isClass(fn: Function): boolean {
  return !isProxy(fn) && Object.getOwnPropertyDescriptor(fn, 'prototype')?.writable === false;
}

// Not a name that an argument list has.
const CALL: unique symbol = Symbol('call');
type Called<T> = unknown[] & { [CALL]?: T };

/**
 * A function that does the same as `fn` and records each call as a block. It has the name, the length, the kind
 * (async, generator) and the properties of `fn`, and passes `this` on.
 */
export function wrap<F extends Any>(tracer: Tracer, fn: F, options: TracedOptions | undefined): F {
  if (typeof fn !== 'function') throw new TypeError('traced needs a function');
  // A function in the place of a class has none of its private fields, so `this.#field` of a static method would throw.
  if (isClass(fn)) throw new TypeError('traced takes a function, not a class: wrap its methods, or the function that makes it');
  const wantsInput = option(options, 'input') === true;
  const wantsOutput = option(options, 'output') === true;
  const output = () => (wantsOutput ? new Writer(tracer.clean) : undefined);
  const settings: SpanOptions = { kind: option(options, 'kind'), tags: option(options, 'tags'), meta: option(options, 'meta') };
  let name: unknown = option(options, 'name');
  quietly(() => (name ??= fn.name));

  const begin = (args: readonly unknown[]) => {
    const block = new Block(tracer, parentOf(tracer.place), name || 'function', settings);
    if (wantsInput) block.input = args;
    return block;
  };
  const call = (self: unknown, args: readonly unknown[], made?: Function) =>
    drive(begin(args), () => (made ? Reflect.construct(fn, args, made) : Reflect.apply(fn, self, args as never[])) as unknown, output());

  /** At the call of a generator: its arguments are bound, so that a wrong one is told now, and its block is made. */
  const open = (self: unknown, args: ArrayLike<unknown>) => {
    const list = Array.from(args);
    const steps = Reflect.apply(fn, self, list as never[]) as Steps;
    return stepping(begin(list), steps, output());
  };

  let wrapped: Function;
  switch (above(fn)) {
    case ASYNC:
      wrapped = { async f(this: unknown, ...args: unknown[]) { return call(this, args); } }.f;
      break;
    case GENERATOR:
      // The default value is worked out at the call, and the body only at the first step.
      wrapped = function* (this: unknown, ...{ [CALL]: steps = open(this, arguments) }: Called<ReturnType<typeof open>>) {
        return yield* steps as Iterable<unknown>;
      };
      break;
    case ASYNC_GENERATOR:
      wrapped = async function* (this: unknown, ...{ [CALL]: steps = open(this, arguments) }: Called<ReturnType<typeof open>>) {
        return yield* steps as AsyncIterable<unknown>;
      };
      break;
    default: {
      const itself: Function = Object.hasOwn(fn, 'prototype')
        ? function (this: unknown, ...args: unknown[]) {
            return call(this, args, new.target && (new.target === itself ? fn : new.target));
          }
        : { f(this: unknown, ...args: unknown[]) { return call(this, args); } }.f;
      wrapped = itself;
    }
  }
  quietly(() => {
    if (above(wrapped) !== above(fn)) Object.setPrototypeOf(wrapped, above(fn) as object);
    for (const [key, field] of Object.entries(Object.getOwnPropertyDescriptors(fn))) {
      if (key === 'prototype') (wrapped as { prototype: unknown }).prototype = field.value;
      else if (key !== 'arguments' && key !== 'caller') Object.defineProperty(wrapped, key, field);
    }
    for (const key of Object.getOwnPropertySymbols(fn)) Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(fn, key)!);
  });
  return wrapped as F;
}

/** The steps of a generator, each taken inside its block. It passes `next`, `throw` and `return` on with their values. */
function stepping(block: Block, steps: Steps, writer: Writer | undefined): Iterable<unknown> & AsyncIterable<unknown> {
  let begun = false;
  let output = '';
  const seen = (result: IteratorResult<unknown>) => {
    quietly(() => {
      if (!result.done && writer && !block.facts && !writer.full()) output += `${output && ','}${writer.write(result.value)}`;
    });
    if (result.done) {
      if (writer) block.put('output', `[${output}]`);
      block.end(false);
    }
    return result;
  };
  const failed = (error: unknown): never => {
    block.end(true, error);
    throw error;
  };
  const step = (way: 'next' | 'throw' | 'return') => (value?: unknown) => {
    if (!begun) block.start();
    begun = true;
    // A step inside a block of facts: no later one takes that back.
    if (present()?.facts) {
      block.narrow();
      output = '';
    }
    let result: IteratorResult<unknown> | Promise<IteratorResult<unknown>>;
    try {
      result = block.inside(() => steps[way]!(value as never));
    } catch (error) {
      return failed(error);
    }
    return isPromise(result) ? result.then((one) => seen(one as IteratorResult<unknown>), failed) : seen(result as IteratorResult<unknown>);
  };
  const same = { next: step('next'), throw: step('throw'), return: step('return') };
  return {
    [Symbol.iterator]: () => same as Iterator<unknown>,
    [Symbol.asyncIterator]: () => same as unknown as AsyncIterator<unknown>,
  };
}
