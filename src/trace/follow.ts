// What a block gives back can go on after its function has returned: the promise of a vendor's library, a query that runs
// when it is awaited, a stream. The program gets that very object, and the block stays open until its work ends.
//
// To call `then` here would run a query twice, or use up the body of an answer. So the object gets a hidden `then` that
// calls the real one when the program does, inside the block, and notes how it ends. A stream gets the same for its steps.
import { present, within } from './context.js';
import { idle, steady } from './queue.js';
import { isProxy, type Writer } from './record.js';

/** So long nobody may come for the work of a block before the block ends as unfinished. */
const LONGEST_SILENCE = 60_000;

/** The ways of a vendor's promise besides `then`. A way that is not here is not seen, and its call can miss the trace. */
const WAYS = ['catch', 'finally', 'asResponse', 'withResponse'];

/** Runs a part of the tracing. What it throws is nobody's but ours. */
export function quietly(part: () => void): void {
  try {
    part();
  } catch {
    // The block goes without this part.
  }
}

// Also where a library has put a class of its own in the place of Promise.
const PROMISES = [Promise.prototype, Object.getPrototypeOf((async () => {})()) as Promise<unknown>];

/** Whether it is a promise and nothing more, so that an equal one can stand in its place. */
export function isPromise(value: unknown): value is Promise<unknown> {
  try {
    return (
      typeof value === 'object' && value !== null && !isProxy(value) &&
      PROMISES.includes(Object.getPrototypeOf(value) as Promise<unknown>) && Object.getOwnPropertyNames(value).length === 0
    );
  } catch {
    return false;
  }
}

/** The block, as far as this file needs it. */
interface Open {
  readonly facts: boolean;
  narrow(): void;
  inside<T>(fn: () => T): T;
  output: unknown;
  put(side: 'output', text: string): void;
  end(failed: boolean, error?: unknown, unfinished?: number): void;
  /** Sends what waits, because the program ends. */
  leave(): void;
}

/** The watches whose turn it is not: the program has to come. */
const waiting = new Set<Watch>();
let listens = false;

/** One block that has returned and whose work goes on. */
class Watch {
  readonly #block: Open;
  /** Set when the output is wanted. */
  readonly #writer: Writer | undefined;
  /** Where this one is entered. The object itself is not held here: the program may let go of it. */
  readonly #places: Set<Watch>[] = [];
  #items = '';
  /** Questions of the program that have no answer yet. */
  #asked = 0;
  #over = false;
  #last = NaN;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(block: Open, writer: Writer | undefined) {
    this.#block = block;
    this.#writer = writer;
    this.#rest();
  }

  enter(place: Set<Watch>): void {
    place.add(this);
    this.#places.push(place);
  }

  inside<T>(fn: () => T): T {
    return this.#block.inside(fn);
  }

  /** The program has come. However long the answer takes, it is waited for. */
  asked(): void {
    if (this.#over) return;
    this.#asked++;
    waiting.delete(this);
    clearTimeout(this.#timer);
    // Used inside a block of facts: nothing later takes that back.
    if (present()?.facts) this.#block.narrow();
    this.#last = steady();
  }

  /** It is the program's turn again. */
  answered(): void {
    if (!this.#over && --this.#asked === 0) this.#rest();
  }

  #rest(): void {
    this.#last = steady();
    clearTimeout(this.#timer);
    this.#timer = idle(() => this.giveUp(), LONGEST_SILENCE);
    waiting.add(this);
    if (listens) return;
    listens = true;
    const { process, window } = globalThis as { process?: { on?(event: 'beforeExit', listener: () => void): void }; window?: unknown };
    if (window === undefined) process?.on?.('beforeExit', () => waiting.forEach((one) => one.giveUp(true)));
  }

  /** A step of a stream. */
  step({ done, value }: IteratorResult<unknown>): void {
    const writer = this.#writer;
    if (done) {
      if (writer) this.#block.put('output', `[${this.#items}]`);
      return this.#end(false);
    }
    quietly(() => {
      if (writer && !writer.full() && !this.#block.facts) this.#items += `${this.#items && ','}${writer.write(value)}`;
    });
    this.answered();
  }

  /** The end of what is not read in steps. */
  done(): void {
    this.#end(false);
  }

  /** The value of the promise. Of a stream, only the beginning. */
  settled(value: unknown): void {
    if (isStream(value)) {
      if (enter(value, this)) this.answered();
      else this.giveUp();
      return;
    }
    quietly(() => {
      if (this.#writer) this.#block.output = value;
    });
    this.#end(false);
  }

  failed(error: unknown): void {
    this.#end(true, error);
  }

  /** Nobody has come, or the end cannot be seen. The time of the block is that of the last sign. */
  giveUp(leaving = false): void {
    this.#end(false, undefined, this.#last);
    if (leaving) this.#block.leave();
  }

  #end(failed: boolean, error?: unknown, unfinished?: number): void {
    this.#over = true;
    waiting.delete(this);
    clearTimeout(this.#timer);
    for (const place of this.#places) place.delete(this);
    this.#places.length = 0;
    this.#items = '';
    this.#block.end(failed, error, unfinished);
  }
}

/** A function of the object or of its classes, read without a call of a getter. */
function method(object: object, name: PropertyKey): Function | undefined {
  for (let at: object | null = object; at && !isProxy(at); at = Object.getPrototypeOf(at) as object | null) {
    const field = Object.getOwnPropertyDescriptor(at, name);
    if (field) return typeof field.value === 'function' ? field.value : undefined;
  }
  return undefined;
}

const isStream = (value: unknown): value is object => {
  try {
    return typeof value === 'object' && value !== null && !isProxy(value) && [Symbol.asyncIterator, 'getReader'].some((name) => method(value, name));
  } catch {
    return false;
  }
};

/** The blocks that wait for an object, the innermost first. So an object is changed once, however many give it back. */
const watched = new WeakMap<object, Set<Watch>>();

type Real = (this: unknown, ...args: unknown[]) => unknown;
/** Makes the hidden function. `here`: the blocks that wait now, at least one. */
type Make = (real: Real, here: Watch[], self: unknown, args: unknown[]) => unknown;

/** Puts a function before one of the object's. It says whether it could. */
function hide(object: object, name: PropertyKey, all: Set<Watch>, make: Make): boolean {
  const real = method(object, name) as Real | undefined;
  if (!real) return false;
  const hidden = function (this: unknown, ...args: unknown[]) {
    const here = [...all];
    if (here.length === 0) return Reflect.apply(real, this, args);
    for (const one of here) quietly(() => one.asked());
    try {
      return make(real, here, this, args);
    } catch (error) {
      // It is that of the real function.
      tell(here, (one) => one.failed(error));
      throw error;
    }
  };
  // Seen by nothing that lists the fields, unless the field was seen before.
  const enumerable = Object.getOwnPropertyDescriptor(object, name)?.enumerable ?? false;
  return Reflect.defineProperty(object, name, { value: hidden, configurable: true, writable: true, enumerable });
}

const tell = (here: Watch[], what: (one: Watch) => void) => here.forEach((one) => quietly(() => what(one)));

/** Passes a result on, and notes it. */
function noted(result: unknown, here: Watch[], good: (one: Watch, value: unknown) => void): unknown {
  if (!isPromise(result)) {
    // Its end cannot be seen.
    tell(here, (one) => one.answered());
    return result;
  }
  return result.then(
    (value) => {
      tell(here, (one) => good(one, value));
      return value;
    },
    (error: unknown) => {
      tell(here, (one) => one.failed(error));
      throw error;
    },
  );
}

/** A function of the program that gets the result: first it is noted, then the function runs where the program asked. */
function told(fn: unknown, otherwise: (value: unknown) => unknown, here: Watch[], what: (one: Watch, value: unknown) => void) {
  const around = present();
  return (value: unknown) => {
    tell(here, (one) => what(one, value));
    return within(around, () => (typeof fn === 'function' ? (fn as Real)(value) : otherwise(value)));
  };
}
const pass = (value: unknown) => value;
const fail = (error: unknown): never => {
  throw error;
};
const settled = (one: Watch, value: unknown) => one.settled(value);
const failed = (one: Watch, error: unknown) => one.failed(error);

const then: Make = (real, here, self, [good, bad]) => {
  const both = [told(good, pass, here, settled), told(bad, fail, here, failed)];
  return here[0]!.inside(() => Reflect.apply(real, self, both));
};

const way = (name: string): Make => (real, here, self, args) => {
  if (name === 'catch') args = [told(args[0], fail, here, failed)];
  if (name === 'finally' && typeof args[0] === 'function') args = [told(args[0], pass, [], pass)];
  return noted(here[0]!.inside(() => Reflect.apply(real, self, args)), here, settled);
};

const step: Make = (real, here, self, args) =>
  noted(here[0]!.inside(() => Reflect.apply(real, self, args)), here, (one, result) => one.step(result as IteratorResult<unknown>));

const iterate: Make = (real, here, self, args) => {
  const steps = here[0]!.inside(() => Reflect.apply(real, self, args));
  tell(here, (one) => (enter(steps, one) ? one.answered() : one.giveUp()));
  return steps;
};

const getReader: Make = (real, here, self, args) => {
  const reader = here[0]!.inside(() => Reflect.apply(real, self, args)) as ReadableStreamDefaultReader;
  quietly(() => {
    void reader.closed.then(
      () => tell(here, (one) => one.done()),
      // A reader that is let go fails too, and then the stream is free.
      (error: unknown) => tell(here, (one) => ((self as ReadableStream).locked ? one.failed(error) : one.answered())),
    );
  });
  return reader;
};

/** Lets a block wait for an object. False: the object takes no hidden function, or has none that says how it ends. */
function enter(object: unknown, watch: Watch): boolean {
  let taken = false;
  quietly(() => {
    if ((typeof object !== 'object' && typeof object !== 'function') || object === null || isProxy(object)) return;
    let all = watched.get(object);
    if (!all) {
      if (!Object.isExtensible(object)) return;
      const place = (all = new Set<Watch>());
      if (method(object, 'then')) {
        if (!hide(object, 'then', all, then)) return;
        for (const name of WAYS) quietly(() => void hide(object, name, place, way(name)));
      } else if (method(object, 'next')) {
        if (!hide(object, 'next', all, step)) return;
        for (const name of ['return', 'throw']) quietly(() => void hide(object, name, place, step));
      } else {
        const iterated = hide(object, Symbol.asyncIterator, all, iterate);
        if (!hide(object, 'getReader', all, getReader) && !iterated) return;
      }
      watched.set(object, all);
    }
    watch.enter(all);
    taken = true;
  });
  return taken;
}

/** Ends the block with what its function has given back: at once, or when that has ended. */
export function follow(block: Open, result: unknown, writer: Writer | undefined): void {
  let goesOn = false;
  try {
    // Only the program may touch a proxy, so what is behind it is not known.
    if (isProxy(result)) return block.end(false, undefined, steady());
    goesOn = ((typeof result === 'object' && result !== null) || typeof result === 'function') && (method(result, 'then') !== undefined || isStream(result));
  } catch {
    // Then it is a value.
  }
  if (!goesOn) {
    quietly(() => {
      if (writer) block.output = result;
    });
    return block.end(false);
  }
  let watch: Watch | undefined;
  quietly(() => (watch = new Watch(block, writer)));
  if (!watch) return block.end(false);
  const one = watch;
  if (bare(result as object)) {
    // `await` does not ask such a promise for its `then`, so a hidden one would not be called. The real one starts nothing.
    quietly(() => {
      one.asked();
      void Promise.prototype.then.call(result, (value) => quietly(() => one.settled(value)), (error) => quietly(() => one.failed(error)));
    });
  } else if (!enter(result, one)) one.giveUp();
}

/** Whether it is a promise of the platform that only has fields of its own. */
const bare = (value: object) => {
  try {
    return PROMISES.some((real) => method(value, 'constructor') === real.constructor && method(value, 'then') === real.then);
  } catch {
    return false;
  }
};
