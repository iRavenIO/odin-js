// Blocks whose function gives back something that goes on: a promise of a vendor's library, a query, a stream.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Odin } from '../src/client.js';
import type { Span } from '../src/trace/trace.js';
import { client, fake, gate, json, type Fake } from './saga.js';

const SECRET = 'the-content-of-the-user';
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeAll(async () => {
  // The code that sends is loaded at the first use; under a clock that stands still that would not end.
  await import('../src/trace/send.js');
  const odin = client(fake());
  odin.trace('warm', () => {});
  await odin.flush();
});
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** As the promise of openai and of anthropic: the request goes out some microtasks later, the body is read by `then`. */
class ApiPromise<T> extends Promise<T> {
  parses = 0;
  #parsed: Promise<T> | undefined;
  readonly #response: Promise<Response>;
  constructor(response: Promise<Response>) {
    super((resolve) => resolve(null as T));
    this.#response = response;
  }
  static override get [Symbol.species]() {
    return Promise;
  }
  parse(): Promise<T> {
    this.parses++;
    return (this.#parsed ??= this.#response.then(async (response) => {
      if (!response.ok) throw new RangeError(`status ${response.status}`);
      return (await response.json()) as T;
    }));
  }
  asResponse() {
    return this.#response;
  }
  async withResponse() {
    const [data, response] = await Promise.all([this.parse(), this.asResponse()]);
    return { data, response };
  }
  override then<A = T, B = never>(ok?: ((value: T) => A | PromiseLike<A>) | null, bad?: ((error: unknown) => B | PromiseLike<B>) | null) {
    return this.parse().then(ok, bad);
  }
  override catch<B = never>(bad?: ((error: unknown) => B | PromiseLike<B>) | null) {
    return this.parse().catch(bad);
  }
  override finally(done?: (() => void) | null) {
    return this.parse().finally(done);
  }
}

/** A request that goes out only when somebody waits for it, and again each time somebody does, as a query builder's. */
class Query {
  runs = 0;
  constructor(readonly run: () => Promise<unknown>) {}
  then(ok?: (value: unknown) => unknown, bad?: (error: unknown) => unknown) {
    this.runs++;
    return this.run().then(ok, bad);
  }
}

/** As the stream of openai: no promise, and each reader is a generator. */
class Stream {
  closed = 0;
  constructor(readonly items: () => AsyncGenerator<unknown>) {}
  async *[Symbol.asyncIterator]() {
    try {
      yield* this.items();
    } finally {
      this.closed++;
    }
  }
}

function vendor(odin: Odin) {
  const { fetch, baseURL } = odin.huginn.openai();
  const send = (body = '{}') => fetch(`${baseURL}/chat/completions`, { method: 'POST', body });
  const late = async () => {
    for (let i = 0; i < 5; i++) await null;
    return send();
  };
  return {
    send,
    create: () => new ApiPromise<{ id: string }>(late()),
    query: () => new Query(async () => (await late()).json()),
  };
}
const answering = () => fake((call) => (call.path.startsWith('/huginn/') ? json(200, { id: 'x' }) : undefined));
const calls = (saga: Fake) =>
  saga.to('/huginn/v1/chat/completions').map((call) => [call.headers.get('odin-trace-id'), call.headers.get('odin-parent-id'), call.headers.get('odin-trace')]);
const named = (saga: Fake) => Object.fromEntries(saga.spans().map((span) => [span.name, span]));

describe('ReturnedWork_StaysInItsBlock', () => {
  it.each(['create', 'query'] as const)('a model call returned from a plain function: %s', async (kind) => {
    const saga = answering();
    const odin = client(saga);
    const make = vendor(odin)[kind] as () => PromiseLike<unknown>;
    expect(await odin.trace('trace', make)).toEqual({ id: 'x' });
    expect(await odin.traced(make, { name: 'traced' })()).toEqual({ id: 'x' });
    expect(await odin.trace('outer', async () => odin.span('model', make))).toEqual({ id: 'x' });
    // The trace is that of the block, also when a second one stands around it and gives the same object back.
    expect(await odin.trace('around', () => odin.span('inside', make))).toEqual({ id: 'x' });
    await odin.flush();
    const by = named(saga);
    const of = (name: string) => [by[name]!.trace, by[name]!.span, null];
    expect(calls(saga)).toEqual(['trace', 'traced', 'model', 'inside'].map(of));
    expect([by['model']!.parent, by['inside']!.parent]).toEqual([by['outer']!.span, by['around']!.span]);
    expect(saga.spans()).toHaveLength(6);
    for (const span of saga.spans()) expect(span).toMatchObject({ status: 'ok' });
  });

  it('gives back the very same object, and starts nothing by itself', async () => {
    const odin = client(answering());
    const { create, query } = vendor(odin);
    class Special extends Promise<number> {}
    const more = Object.assign(Promise.resolve(1), { cancel() {} });
    for (const object of [create(), query(), Special.resolve(1), more, new Stream(async function* () {}), {}, [1], 'text', undefined]) {
      expect(Object.is(odin.trace('t', () => object), object)).toBe(true);
      expect(Object.is(odin.trace('t', () => odin.span('t', () => object)), object)).toBe(true);
    }
    const [one, two] = [create(), query()];
    odin.trace('t', () => one);
    odin.trace('t', () => two);
    await turn();
    expect([one.parses, two.runs]).toEqual([0, 0]);
    expect(Object.keys(one)).toEqual(Object.keys(create()));
    // A query runs as often as the program waits for it.
    expect(await two).toEqual({ id: 'x' });
    expect(two.runs).toBe(1);
  });

  it('every way of a vendor promise works and ends the block; a body is left to the program', async () => {
    const saga = answering();
    const odin = client(saga);
    const { create } = vendor(odin);
    const response = await odin.trace('asResponse', create).asResponse();
    expect(await response.json()).toEqual({ id: 'x' });
    expect((await odin.trace('withResponse', create).withResponse()).data).toEqual({ id: 'x' });
    expect(await odin.trace('catch', create).catch(() => 'caught')).toEqual({ id: 'x' });
    let cleaned = 0;
    expect(await odin.trace('finally', create).finally(() => void cleaned++)).toEqual({ id: 'x' });
    expect(await odin.trace('then', create).then((value) => value.id)).toBe('x');
    expect(cleaned).toBe(1);
    await odin.flush();
    const by = named(saga);
    expect(Object.keys(by).sort()).toEqual(['asResponse', 'catch', 'finally', 'then', 'withResponse']);
    expect(calls(saga).map(([, parent]) => parent)).toEqual(['asResponse', 'withResponse', 'catch', 'finally', 'then'].map((name) => by[name]!.span));
    for (const span of saga.spans()) expect(span.meta).toBeUndefined();
  });

  it('the span lasts until the work ends, with its result or its failure', async () => {
    vi.useFakeTimers();
    const door = gate();
    const saga = fake(async (call) => {
      if (!call.path.startsWith('/huginn/')) return undefined;
      await door.promise;
      return json(saga.calls.length > 1 ? 500 : 200, { id: 'x' });
    });
    const odin = client(saga);
    const { create } = vendor(odin);
    const traced = odin.traced(create, { name: 'good', output: true })();
    const good = traced.then((value) => value.id);
    await tick(1234);
    expect(odin.stats().spansWaiting).toBe(0);
    door.open();
    expect(await good).toBe('x');
    let caught: unknown;
    await odin.span('bad', create).then(undefined, (error: unknown) => (caught = error));
    expect(caught).toBeInstanceOf(RangeError);
    expect(await odin.span('handled', create).catch(() => 'instead')).toBe('instead');
    const flushed = odin.flush();
    await tick(0);
    await flushed;
    const by = named(saga);
    expect(by['good']).toMatchObject({ ms: 1234, status: 'ok', output: '{"id":"x"}' });
    for (const name of ['bad', 'handled']) expect(by[name]).toMatchObject({ status: 'error', meta: { error: 'RangeError' } });
  });

  it('what the program does with the result is not inside the block', async () => {
    const saga = answering();
    const odin = client(saga);
    const { create, query } = vendor(odin);
    await odin.trace('root', async () => {
      await odin.span('a', create).then(() => odin.span('after-a', () => {}));
      await odin.span('b', query).then(() => odin.span('after-b', () => {}));
      await odin.span('c', create).finally(() => odin.span('after-c', () => {}));
      await odin.span('d', create);
      odin.span('after-d', () => {});
    });
    await odin.flush();
    const by = named(saga);
    for (const name of ['a', 'b', 'c', 'd']) expect([name, by[`after-${name}`]!.parent]).toEqual([name, by['root']!.span]);
  });

  it('makes no unhandled rejection, and hides none of the program', async () => {
    const odin = client(fake(() => json(500, {})));
    const { create } = vendor(odin);
    const told: unknown[] = [];
    const others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', (error) => void told.push(error));
    const error = new Error('mine');
    class Special extends Promise<number> {}
    const settle = async () => {
      for (let i = 0; i < 5; i++) await turn();
    };
    try {
      await odin.trace('t', create).then(undefined, () => {});
      await odin.trace('t', create).catch(() => {});
      await odin.trace('t', () => Special.reject(error)).catch(() => {});
      await odin.trace('t', () => new Stream(async function* () { throw error; }))[Symbol.asyncIterator]().next().catch(() => {});
      await settle();
      expect(told).toEqual([]);
      void odin.trace('t', () => Special.reject(error));
      await settle();
      expect(told).toEqual([error]);
      void odin.trace('t', create).then(() => {});
      await settle();
      expect(told).toEqual([error, expect.any(RangeError)]);
    } finally {
      process.removeAllListeners('unhandledRejection');
      others.forEach((other) => process.on('unhandledRejection', other));
    }
  });

  it('a plain promise comes back as an equal one, any other as itself', async () => {
    const odin = client(fake());
    const plain = Promise.resolve(1);
    const given = odin.trace('t', () => plain);
    // To see its end it must be handled, and then nobody would be told of a failure that the program does not handle.
    expect([given === plain, Object.getPrototypeOf(given) === Promise.prototype, await given]).toEqual([false, true, 1]);
  });

  it('what is put on the object cannot be seen, and its own methods keep their this', async () => {
    const odin = client(answering());
    class Holder {
      #secret = 7;
      name = 'x';
      list = [1];
      then(ok: (value: number) => unknown) {
        ok(this.#secret);
      }
      asResponse() {
        return this.#secret;
      }
    }
    const object = new Holder();
    const own = { a: 1, then(ok: (value: unknown) => unknown) { ok(this === own); } };
    const look = (of: object) => {
      const seen: string[] = [];
      for (const name in of) seen.push(name);
      return [JSON.stringify(of), Object.keys(of), seen, Object.prototype.toString.call(of), JSON.stringify({ ...of })];
    };
    const before = [look(object), look(own)];
    expect(odin.trace('t', () => object)).toBe(object);
    expect(odin.trace('t', () => own)).toBe(own);
    expect([look(object), look(own)]).toEqual(before);
    expect(object).toBeInstanceOf(Holder);
    expect([object.asResponse(), await object, await own]).toEqual([7, 7, true]);
  });

  it('an object that takes nothing is given back untouched, and its block ends at once as unfinished', async () => {
    const saga = answering();
    const odin = client(saga);
    const touched: string[] = [];
    const refuse = (what: string) => () => (touched.push(what), false);
    const then = (ok: (value: number) => unknown) => ok(1);
    const objects: object[] = [
      Object.freeze({ then }),
      Object.seal(Object.create({ then }) as object),
      Object.preventExtensions(Object.create({ then }) as object),
      Object.preventExtensions({ then }),
      Object.defineProperty({}, 'then', { value: then }),
      Object.freeze(new Stream(async function* () {})),
      new Proxy({ then }, { defineProperty: refuse('defineProperty'), getPrototypeOf: () => (touched.push('getPrototypeOf'), null) }),
    ];
    for (const object of objects) {
      const before = Object.isFrozen(object);
      expect(odin.trace('t', () => object) === object).toBe(true);
      expect(Object.isFrozen(object)).toBe(before);
    }
    expect(touched).toEqual([]);
    expect(odin.stats().spansWaiting).toBe(objects.length);
    for (const object of objects.filter((one) => 'then' in one)) expect(await object).toBe(1);
    await odin.flush();
    expect(saga.spans().map((span) => [span.status, span.meta])).toEqual(objects.map(() => ['ok', { unfinished: 'true' }]));
  });

  it('used twice, or in two ways, it has one end', async () => {
    const saga = answering();
    const odin = client(saga);
    const { create, query } = vendor(odin);
    const one = odin.trace('twice', create);
    const uses = (async () => [await one, await one, await one.catch(() => 'no')])();
    await expect(uses).resolves.toEqual([{ id: 'x' }, { id: 'x' }, { id: 'x' }]);
    const two = odin.trace('both', create);
    const [value, response] = await Promise.all([two.then((v) => v), two.asResponse()]);
    expect([value, response.status]).toEqual([{ id: 'x' }, 200]);
    const three = odin.trace('query', query);
    await three;
    await three;
    await odin.flush();
    expect(saga.spans().map((span) => span.name).sort()).toEqual(['both', 'query', 'twice']);
    expect(odin.stats()).toMatchObject({ spansAccepted: 3, spansDropped: 0 });
  });

  it('an error inside the tracing changes nothing of what then gets', async () => {
    const boom = () => {
      throw new Error('boom');
    };
    const odin = client(answering());
    // Without the stand-in for the server, which reads the clock itself.
    const create = () => new ApiPromise<unknown>(Promise.resolve(json(200, { id: 'x' })));
    const query = () => new Query(async () => ({ id: 'x' }));
    const objects = [create, create, query].map((make) => odin.traced(make as () => ApiPromise<unknown>, { output: true })());
    const stream = odin.traced(() => new Stream(async function* () { yield 1; }), { output: true })();
    const begun = odin.trace('begun', () => (async function* () { yield 1; yield 2; })());
    await begun.next();
    const clock = vi.spyOn(performance, 'now').mockImplementation(boom);
    const date = vi.spyOn(Object, 'getOwnPropertyDescriptor').mockImplementation(boom);
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(boom as never);
    const got: unknown[] = [];
    try {
      got.push(await objects[0], (await objects[1]!.withResponse()).data, await objects[2]!.then((value) => value));
      for await (const item of stream) got.push(item);
      got.push(await odin.trace('t', query));
      got.push(await begun.next().then(({ value }) => value, (error: unknown) => error));
    } finally {
      for (const spy of [clock, date, timer]) spy.mockRestore();
    }
    expect(got).toEqual([{ id: 'x' }, { id: 'x' }, { id: 'x' }, 1, { id: 'x' }, 2]);
  });

  it('one object that is given back by many blocks is not changed again each time', async () => {
    const saga = fake();
    const odin = client(saga);
    let stack = '';
    const kept = {
      then(ok: (value: number) => void) {
        stack = new Error().stack!;
        ok(1);
      },
    };
    Error.stackTraceLimit = 200;
    try {
      for (let i = 0; i < 100; i++) odin.span(`s${i}`, () => kept);
      expect(await kept).toBe(1);
    } finally {
      Error.stackTraceLimit = 10;
    }
    expect(stack.split('\n').length).toBeLessThan(30);
    await odin.flush();
    expect(saga.spans()).toHaveLength(100);
  });
});

describe('ReturnedStream_KeepsItsBlockOpen', () => {
  const three = async function* () { yield 1; await null; yield 2; yield 3; };
  const read = async (stream: AsyncIterable<unknown>) => {
    const got: unknown[] = [];
    for await (const item of stream) got.push(item);
    return got;
  };

  it.each([
    ['a stream', () => new Stream(three)],
    ['a promise of a stream', () => Promise.resolve(new Stream(three))],
    ['a vendor promise of a stream', () => new Query(async () => new Stream(three))],
    ['an async generator', () => three()],
  ])('until it is read to its end: %s', async (_, make) => {
    const saga = answering();
    const odin = client(saga);
    const stream = (await odin.traced(make as () => unknown, { name: 'model', output: true })()) as AsyncIterable<unknown>;
    await turn();
    expect(odin.stats().spansWaiting).toBe(0);
    expect(await read(stream)).toEqual([1, 2, 3]);
    expect(odin.stats().spansWaiting).toBe(1);
    await odin.flush();
    expect(saga.spans()).toMatchObject([{ name: 'model', status: 'ok', output: '[1,2,3]' }]);
    expect(saga.spans()[0]!.meta).toBeUndefined();
  });

  it('until it is left or fails, and each step runs inside the block', async () => {
    const saga = answering();
    const odin = client(saga);
    const { send } = vendor(odin);
    const model = async function* () {
      await send();
      yield 1;
      throw new RangeError(SECRET);
    };
    const left = odin.trace('left', () => new Stream(model));
    for await (const _ of left) {
      odin.span('between', () => {});
      break;
    }
    expect(left.closed).toBe(1);
    await expect(read(odin.trace('failed', () => new Stream(model)))).rejects.toThrow(RangeError);
    await odin.flush();
    const by = named(saga);
    expect(calls(saga).map(([, parent]) => parent)).toEqual([by['left']!.span, by['failed']!.span]);
    expect(by['left']!.status).toBe('ok');
    expect(by['failed']).toMatchObject({ status: 'error', meta: { error: 'RangeError' } });
    expect(by['between']!.parent).toBeUndefined();
  });

  it('a stream of the platform: by for await, and by a reader', async () => {
    const saga = fake();
    const odin = client(saga);
    const body = () => new Blob(['abc']).stream();
    expect((await read(odin.trace('iterated', body) as unknown as AsyncIterable<unknown>)).length).toBe(1);
    const stream = odin.trace('reader', body);
    const reader = stream.getReader();
    await reader.read();
    reader.releaseLock();
    await turn();
    expect(odin.stats().spansWaiting).toBe(1);
    const again = stream.getReader();
    while (!(await again.read()).done);
    await turn();
    await odin.flush();
    expect(saga.spans().map((span) => [span.name, span.status, span.meta])).toEqual([['iterated', 'ok', undefined], ['reader', 'ok', undefined]]);
  });

  it('nobody comes for it: after a minute the span ends as unfinished, and nothing is left', async () => {
    vi.useFakeTimers();
    const saga = answering();
    const odin = client(saga);
    const { create } = vendor(odin);
    odin.trace('promise', { meta: { v: '1' } }, create);
    odin.trace('stream', () => new Stream(three));
    const begun = odin.trace('begun', () => three());
    await tick(1000);
    await begun.next();
    await tick(58_999);
    expect(odin.stats().spansAccepted).toBe(0);
    await tick(2000 + 1);
    expect(saga.spans().map((span) => span.name).sort()).toEqual(['promise', 'stream']);
    await tick(3000);
    const by = named(saga);
    for (const name of ['promise', 'stream']) expect(by[name]).toMatchObject({ status: 'ok', ms: 0, meta: { unfinished: 'true' } });
    expect(by['promise']!.meta).toEqual({ v: '1', unfinished: 'true' });
    // Its time is that of the last step.
    expect(by['begun']).toMatchObject({ ms: 1000, meta: { unfinished: 'true' } });
    expect(vi.getTimerCount()).toBe(0);
    // The program may still come, and what it does then is no part of the block.
    expect(await begun.next()).toEqual({ value: 2, done: false });
    expect(saga.spans()).toHaveLength(3);
  });

  it('after that minute neither the object nor what it holds is kept', async () => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    const odin = client(fake());
    const refs = (() => {
      const made = [new Query(async () => 1), new Stream(three), three()];
      const inner = made.map(() => ({ large: 1 }));
      made.forEach((object, i) => odin.trace('t', () => Object.assign(object, { inner: inner[i] })));
      return [...made, ...inner].map((object) => new WeakRef<object>(object));
    })();
    await vi.advanceTimersByTimeAsync(61_000);
    await turn();
    await odin.flush();
    expect(odin.stats().spansAccepted).toBe(3);
    await turn();
    collect();
    expect(refs.map((ref) => ref.deref())).toEqual(refs.map(() => undefined));
  });

  it('a step or an answer that takes long is waited for', async () => {
    vi.useFakeTimers();
    const door = gate();
    const saga = fake();
    const odin = client(saga);
    const query = odin.trace('query', () => new Query(() => door.promise)).then(() => 'done');
    const stream = read(odin.trace('stream', () => new Stream(async function* () { await door.promise; yield 1; })));
    await tick(600_000);
    expect(saga.spans()).toEqual([]);
    door.open();
    expect([await query, await stream]).toEqual(['done', [1]]);
    await tick(2000);
    expect(saga.spans()).toMatchObject([{ ms: 600_000 }, { ms: 600_000 }]);
    for (const span of saga.spans()) expect(span.meta).toBeUndefined();
  });
});

describe('CaptureFacts_SendsNoContent on what a block gives back', () => {
  const words = async function* () { yield SECRET; yield SECRET; };
  const traced = (odin: Odin, make: () => unknown) => odin.traced(make, { input: true, output: true });
  const use = async (value: unknown) => {
    const got = await value;
    if (typeof got === 'object' && got !== null && Symbol.asyncIterator in got) for await (const _ of got as AsyncIterable<unknown>);
  };
  const ways: [string, () => unknown][] = [
    ['a promise', () => Promise.resolve(SECRET)],
    ['a thenable', () => new Query(async () => SECRET)],
    ['a stream', () => new Stream(words)],
    ['a thenable of a stream', () => new Query(async () => new Stream(words))],
    ['an async generator', () => words()],
  ];

  it.each(ways)('%s: made inside, used outside; and made outside, used inside', async (kind, make) => {
    const saga = fake();
    const odin = client(saga);
    const text = () => saga.calls.map((call) => call.body).join();
    await use(odin.trace('facts', { capture: 'facts' }, () => traced(odin, make)()));
    // The work of a plain promise is done outside, whoever waits for it: only what the use itself starts is lowered.
    if (kind !== 'a promise') {
      const outside = traced(odin, make)();
      await odin.trace('facts', { capture: 'facts' }, () => use(outside));
    }
    await odin.flush();
    expect(saga.spans().length).toBe(kind === 'a promise' ? 2 : 4);
    expect(text()).not.toContain(SECRET);
    await use(traced(odin, make)());
    await odin.flush();
    expect(text()).toContain(SECRET);
  });

  it('a model call made late says facts', async () => {
    const saga = answering();
    const odin = client(saga);
    const { create, query, send } = vendor(odin);
    await odin.trace('facts', { capture: 'facts' }, create);
    await odin.trace('facts', { capture: 'facts' }, query);
    await use(odin.trace('facts', { capture: 'facts' }, () => new Stream(async function* () { await send(); })));
    const outside = odin.trace('content', query);
    await odin.trace('facts', { capture: 'facts' }, async () => void (await outside));
    expect(calls(saga).map(([, , level]) => level)).toEqual(['facts', 'facts', 'facts', 'facts']);
  });
});

describe('what is given', () => {
  it('attach looks at the size before it copies, and a block holds at most 64 MiB', async () => {
    const saga = fake();
    const odin = client(saga);
    const copied: number[] = [];
    const Real = Uint8Array;
    const big = new ArrayBuffer((64 << 20) + 1);
    const half = new Real(33 << 20);
    let kept!: Span;
    vi.stubGlobal('Uint8Array', new Proxy(Real, {
      construct(target, args: [unknown]) {
        if (args[0] instanceof ArrayBuffer || args[0] instanceof Real) copied.push((args[0] as ArrayBuffer).byteLength);
        return Reflect.construct(target, args) as object;
      },
    }));
    try {
      odin.trace('t', (t) => {
        kept = t;
        t.attach(big, 'image/png');
        t.attach(new Real(big), 'image/png');
        expect(copied).toEqual([]);
        t.attach(half, 'image/png');
        t.attach(half, 'image/png');
        expect(copied).toEqual([half.length]);
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(kept).toBeDefined();
    expect(odin.stats()).toMatchObject({ filesDropped: 3, reasons: { refused: 3 } });
    odin.close();
  });

  it('a class is refused when it is given, and a constructor function is not', () => {
    const odin = client(fake());
    class Thing {
      static #count = 0;
      static make() {
        this.#count++;
        return new this();
      }
    }
    expect(Thing.make()).toBeInstanceOf(Thing);
    for (const made of [Thing, class extends Thing {}, class {}, Date]) {
      expect(() => odin.traced(made as never)).toThrow('traced takes a function, not a class');
    }
    function Old(this: { a: number }, a: number) {
      this.a = a;
    }
    const Made = odin.traced(Old) as unknown as new (a: number) => { a: number };
    expect(new Made(3)).toBeInstanceOf(Old);
    expect(new Made(3).a).toBe(3);
  });

  it('hides a secret that is written as a pair of name and value', async () => {
    const saga = fake();
    const odin = client(saga);
    const form = new FormData();
    form.set('password', SECRET);
    const headers = new Headers({ authorization: SECRET });
    const list = (of: unknown) => [...(of as Iterable<[string, string]>)];
    const input = {
      headers: [{ name: 'authorization', value: `Bearer ${SECRET}` }, { name: 'accept', value: 'text' }],
      env: [{ key: 'DB_PASSWORD', value: SECRET }, { Name: 'API_KEY', Value: SECRET }, { value: SECRET, name: 'token' }],
      many: { header: 'cookie', values: [SECRET] },
      map: new Map([['name', 'x-api-key'], ['value', SECRET]]),
      entries: [...Object.entries({ password: SECRET }), ...list(headers), ...new URLSearchParams({ token: SECRET })],
      whole: [headers, new URLSearchParams({ token: SECRET }), form],
      parts: list(form),
      count: { name: 'max_tokens', value: 5 },
    };
    odin.trace('t', { input }, () => {});
    await odin.flush();
    const text = saga.spans()[0]!.input!;
    expect(text).not.toContain(SECRET);
    const got = JSON.parse(text) as Record<string, unknown[]>;
    expect(got['headers']).toEqual([{ name: 'authorization', value: '[hidden]' }, { name: 'accept', value: 'text' }]);
    expect(got['whole']).toEqual(['[Headers]', '[URLSearchParams]', '[FormData]']);
    expect(got['count']).toEqual({ name: 'max_tokens', value: 5 });
  });

  it('hides tags and meta whose name is that of a secret', async () => {
    const saga = fake();
    const odin = client(saga);
    const named = { api_key: SECRET, password: SECRET, feature: 'chat', max_tokens: 5 };
    odin.trace('t', { tags: named, meta: named }, () => {});
    await odin.flush();
    const hidden = { api_key: '[hidden]', password: '[hidden]', feature: 'chat', max_tokens: '5' };
    expect(saga.spans()[0]).toMatchObject({ tags: hidden, meta: hidden });
  });
});
