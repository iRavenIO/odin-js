import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Odin } from '../src/client.js';
import { createChatCompletion } from '../src/raw/huginn.js';
import { listTraces } from '../src/raw/saga.js';
import type { Span } from '../src/trace/trace.js';
import { descriptions, operations } from './descriptions.js';
import { BASE, client, fake, gate, json, KEY, type Answer } from './saga.js';

const SECRET = 'the-content-of-the-user';
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const turn = setImmediate;
const realTurn = () => new Promise<void>((resolve) => turn(resolve));
const CHAT = { model: 'chat', messages: [{ role: 'user', content: 'hi' }] } as never;
let warned: unknown[][] = [];

beforeAll(async () => {
  // The code that sends is loaded at the first use; under a clock that stands still that would not end.
  await import('../src/trace/send.js').catch(() => {});
  try {
    const odin = client(fake());
    odin.trace('warm', () => {});
    await odin.flush();
  } catch {
    // Each test then says for itself what is wrong.
  }
});
beforeEach(() => {
  warned = [];
  vi.spyOn(console, 'warn').mockImplementation((...words: unknown[]) => void warned.push(words));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a block', () => {
  it('Span_RecordsTimeResultFailure', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-24T10:00:00Z') });
    const saga = fake();
    const odin = client(saga);
    const out = await odin.trace('answer', { kind: 'agent', session: 'c-1', tags: { feature: 'chat', n: 2, on: true }, meta: { v: '1' }, input: 'q' }, async (t) => {
      await tick(1500);
      const sync = t.span('add', { kind: 'tool' }, () => 1 + 1);
      expect(sync).toBe(2);
      t.output = { a: [sync] };
      return 'the result';
    });
    expect(out).toBe('the result');
    const error = new RangeError(SECRET);
    await expect(odin.trace('bad', async () => Promise.reject(error))).rejects.toBe(error);
    expect(() => odin.trace('worse', () => { throw error; })).toThrow(error);
    await odin.flush();

    const [add, answer, bad, worse] = saga.spans();
    expect(answer).toEqual({
      trace: expect.stringMatching(/^trc_[0-9a-f]{32}$/),
      span: expect.stringMatching(/^spn_[0-9a-f]{32}$/),
      name: 'answer',
      kind: 'agent',
      at: '2026-12-24T10:00:00.000Z',
      ms: 1500,
      status: 'ok',
      session: 'c-1',
      tags: { feature: 'chat', n: '2', on: 'true' },
      meta: { v: '1' },
      input: 'q',
      output: '{"a":[2]}',
    });
    expect(add).toMatchObject({ name: 'add', kind: 'tool', parent: answer!.span, trace: answer!.trace, session: 'c-1', ms: 0 });
    expect(add!.at).toBe('2026-12-24T10:00:01.500Z');
    for (const span of [bad, worse]) expect(span).toMatchObject({ status: 'error', meta: { error: 'RangeError' } });
    expect(saga.calls.map((call) => call.body).join()).not.toContain(SECRET);
    expect(saga.to('/saga/v1/spans')[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('Nested_And_Parallel_RightParents', async () => {
    const saga = fake();
    const odin = client(saga);
    await odin.trace('root', async () => {
      await Promise.all(
        ['a', 'b', 'c'].map((name) =>
          odin.span(name, async () => {
            await new Promise((resolve) => setImmediate(resolve));
            await odin.span(`${name}1`, async () => {
              await null;
              odin.span(`${name}2`, () => {});
            });
          }),
        ),
      );
      odin.span('last', () => {});
    });
    odin.span('alone', () => {});
    await odin.flush();
    const spans = saga.spans();
    const parentOf = (name: string) => {
      const parent = spans.find((s) => s.name === name)!.parent;
      return spans.find((s) => s.span === parent)?.name;
    };
    for (const name of ['a', 'b', 'c']) {
      expect([parentOf(name), parentOf(`${name}1`), parentOf(`${name}2`)]).toEqual(['root', name, `${name}1`]);
    }
    expect([parentOf('last'), parentOf('alone'), parentOf('root')]).toEqual(['root', undefined, undefined]);
    expect(new Set(spans.map((s) => s.trace)).size).toBe(2);
    expect(new Set(spans.map((s) => s.span)).size).toBe(spans.length);
  });

  it('work that goes on after the block has ended begins a trace of its own; t.span still joins', async () => {
    const saga = fake();
    const odin = client(saga);
    const later = gate();
    let rest: Promise<unknown> | undefined;
    await odin.trace('root', (t) => {
      rest = later.promise.then(() => {
        odin.span('after', () => {});
        t.span('joined', () => {});
      });
    });
    later.open();
    await rest;
    await odin.flush();
    const by = Object.fromEntries(saga.spans().map((s) => [s.name, s]));
    expect(by['after']!.parent).toBeUndefined();
    expect(by['after']!.trace).not.toBe(by['root']!.trace);
    expect(by['joined']).toMatchObject({ parent: by['root']!.span, trace: by['root']!.trace });
  });

  it('belongs to the user of the client; another user or installation begins a trace of its own', async () => {
    const saga = fake();
    const odin = client(saga);
    const ada = odin.forUser('usr_ada');
    const eve = odin.forUser('usr_eve');
    const elsewhere = client(saga, { baseUrl: 'https://other.example.com' });
    await ada.trace('root', async () => {
      odin.span('server', () => {});
      ada.span('ada', () => {});
      eve.span('eve', () => {});
      elsewhere.span('elsewhere', () => {});
    });
    await Promise.all([odin, elsewhere].map((o) => o.flush()));
    const by = Object.fromEntries(saga.spans().map((s) => [s.name, s]));
    const root = by['root']!.span;
    expect(['server', 'ada', 'eve', 'elsewhere'].map((name) => by[name]!.parent === root)).toEqual([true, true, false, false]);
    const users = saga.to('/saga/v1/spans').flatMap((call) =>
      (JSON.parse(call.body) as { spans: { name: string }[] }).spans.map((s) => [s.name, call.headers.get('odin-user'), new URL(call.url).host]),
    );
    expect(Object.fromEntries(users.map(([name, user, host]) => [name, [user, host]]))).toEqual({
      root: ['usr_ada', 'odin.example.com'],
      server: ['usr_ada', 'odin.example.com'],
      ada: ['usr_ada', 'odin.example.com'],
      eve: ['usr_eve', 'odin.example.com'],
      elsewhere: [null, 'other.example.com'],
    });
  });

  it('a client with another key begins a trace of its own, and its model call is not joined', async () => {
    const saga = fake();
    const odin = client(saga);
    const other = client(saga, { key: 'another' });
    await odin.trace('root', async () => {
      other.span('other', () => {});
      await createChatCompletion(other.http, { body: CHAT });
    });
    expect(saga.calls.at(-1)!.headers.has('odin-trace-id')).toBe(false);
    await Promise.all([odin.flush(), other.flush()]);
    expect(saga.spans().map((s) => [s.name, s.parent])).toEqual(expect.arrayContaining([['other', undefined], ['root', undefined]]));
  });

  it('makes a value that the server would refuse fit, or leaves it out', async () => {
    const saga = fake();
    const odin = client(saga);
    const tags = { ok: 'x'.repeat(300), 'Not-ok': 'a', no: { a: 1 } as never, ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t${i}`, i])) };
    odin.trace('n'.repeat(500), { tags, kind: 'nonsense' as never, session: 's'.repeat(500) }, () => {});
    odin.trace(undefined as never, { tags: 'text' as never, meta: null as never }, () => {});
    await odin.flush();
    const [one, two] = saga.spans();
    expect(one!.name).toHaveLength(200);
    expect(one!.session).toHaveLength(256);
    expect(one!.kind).toBe('custom');
    expect(one!.tags!['ok']).toHaveLength(256);
    expect(Object.keys(one!.tags!)).toHaveLength(16);
    expect(Object.keys(one!.tags!).every((name) => /^[a-z0-9_]{1,32}$/.test(name))).toBe(true);
    expect(two).toMatchObject({ name: 'unnamed', kind: 'step' });
  });

  it('a score goes out after its span; what is no score is counted and does not throw', async () => {
    const saga = fake();
    const odin = client(saga);
    await odin.trace('root', (t) => {
      t.score('helpful', 1);
      t.span('inner', (s) => s.score({ config: 'tone' }, 'good', { comment: 'because' }));
      for (const wrong of [NaN, Infinity, undefined, {}, null]) t.score('bad', wrong as never);
      t.score('', 1);
    });
    await odin.flush();
    const [inner, root] = saga.spans();
    expect(saga.scores()).toEqual([
      { trace: root!.trace, span: inner!.span, config: 'tone', value: 'good', comment: 'because' },
      { trace: root!.trace, name: 'helpful', value: 1 },
    ]);
    expect(saga.calls.map((call) => call.path)).toEqual(['/saga/v1/spans', '/saga/v1/scores']);
    expect(odin.stats()).toMatchObject({ scoresStored: 2, scoresDropped: 6 });
  });

  it("a user's score waits until its trace can be stored", async () => {
    vi.useFakeTimers();
    const saga = fake();
    const odin = client(saga);
    odin.forUser('usr_1').trace('root', (t) => t.score('helpful', true));
    await tick(2000);
    expect(saga.to('/saga/v1/spans')).toHaveLength(1);
    await tick(2900);
    expect(saga.scores()).toEqual([]);
    await tick(200);
    expect(saga.scores()).toMatchObject([{ name: 'helpful', value: true }]);
    expect(odin.stats()).toMatchObject({ scoresAccepted: 1, scoresStored: 0 });
  });
});

describe('a library in the program of somebody else', () => {
  it('gives back what the function returned, and calls it once', async () => {
    const odin = client(fake());
    let runs = 0;
    class Lazy {
      then(done: (value: number) => void) {
        runs++;
        done(1);
      }
    }
    const lazy = new Lazy();
    const given = odin.trace('t', () => ({ lazy: odin.span('t', () => lazy) }));
    // A query that runs when it is awaited must not be run by the tracing.
    expect([given.lazy === lazy, runs]).toEqual([true, 0]);
    class Special extends Promise<number> {
      extra = 1;
    }
    const special = Special.resolve(1) as Special;
    expect(odin.trace('t', () => special)).toBe(special);
    const withMore = Object.assign(Promise.resolve(1), { cancel() {} });
    expect(odin.trace('t', () => withMore)).toBe(withMore);
    const object = {};
    expect(odin.trace('t', () => object)).toBe(object);
    expect(await odin.trace('t', async () => object)).toBe(object);
  });

  it('a rejection that nobody handles is still told', async () => {
    const odin = client(fake());
    const told: unknown[] = [];
    const listen = (error: unknown) => void told.push(error);
    const others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', listen);
    try {
      const error = new Error('mine');
      void odin.trace('t', () => Promise.reject(error));
      await vi.waitFor(() => expect(told).toEqual([error]));
      odin.trace('t', () => Promise.reject(error)).catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      await odin.flush();
      expect(told).toEqual([error]);
    } finally {
      process.removeAllListeners('unhandledRejection');
      others.forEach((other) => process.on('unhandledRejection', other));
    }
  });

  it('an error inside the tracing changes nothing for the program', async () => {
    const saga = fake();
    const odin = client(saga);
    const boom = () => {
      throw new Error('boom');
    };
    const hostile = new Proxy({}, { get: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom, has: boom });
    const thrower = { get secretly() { return boom(); } };
    const tried = (fn: () => string) => {
      try {
        return fn();
      } catch {
        return 'the program got an error of the tracing';
      }
    };
    vi.spyOn(console, 'warn').mockImplementation(boom);
    expect(tried(() => odin.trace('t', (t) => (t.score('', 1), 'fine')))).toBe('fine');
    expect(console.warn).toHaveBeenCalled();
    for (const bad of [hostile, thrower, { tags: hostile },{ meta: thrower }, { input: hostile }, { kind: hostile }, null, 7]) {
      expect(tried(() => odin.trace('t', bad as never, () => 'fine'))).toBe('fine');
      expect(tried(() => odin.traced(() => 'fine', bad as never)())).toBe('fine');
    }
    const useAll = () =>
      odin.trace('t', (t) => {
        t.input = hostile;
        t.output = thrower;
        t.score(hostile as never, hostile as never, hostile as never);
        t.attach(hostile as never, hostile as never);
        return t.span(hostile as never, () => 'fine');
      });
    expect(tried(useAll)).toBe('fine');
    const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(boom);
    expect(tried(() => odin.trace('t', () => 'fine'))).toBe('fine');
    random.mockRestore();
    const clock = vi.spyOn(performance, 'now').mockImplementation(boom);
    expect(tried(() => odin.trace('t', () => 'fine'))).toBe('fine');
    expect(tried(useAll)).toBe('fine');
    clock.mockRestore();
    // What the program throws is thrown as it is, whatever it is.
    for (const thrown of [undefined, null, 'text', hostile]) {
      let caught: unknown = 'nothing';
      try {
        odin.trace('t', () => { throw thrown; });
      } catch (error) {
        caught = error;
      }
      expect(Object.is(caught, thrown)).toBe(true);
    }
    expect(await odin.flush()).toBe(true);
  });

  it('traced keeps name, length, this, kind, properties and construction', async () => {
    const odin = client(fake());
    const kinds = {
      plain: function plain(this: unknown, a: number, b: number) { return [this, a, b]; },
      async: async function later(this: unknown, a: number) { return [this, a]; },
      generator: function* steps(this: unknown, a: number) { yield this; return a; },
      asyncGenerator: async function* stream(this: unknown, a: number) { yield this; yield a; },
    };
    for (const fn of Object.values(kinds) as ((...args: unknown[]) => unknown)[]) {
      Object.assign(fn, { label: 'x' });
      const wrapped = odin.traced(odin.traced(fn), { input: true, output: true });
      expect([wrapped.name, wrapped.length]).toEqual([fn.name, fn.length]);
      expect(Object.getPrototypeOf(wrapped)).toBe(Object.getPrototypeOf(fn));
      expect(Object.prototype.toString.call(wrapped)).toBe(Object.prototype.toString.call(fn));
      expect((wrapped as unknown as { label: string }).label).toBe('x');
    }
    const self = {};
    expect(odin.traced(kinds.plain).call(self, 1, 2)).toEqual([self, 1, 2]);
    expect(await odin.traced(kinds.async).call(self, 1)).toEqual([self, 1]);
    const steps = odin.traced(kinds.generator).call(self, 5);
    expect([steps.next(), steps.next(), steps.next()]).toEqual([
      { value: self, done: false },
      { value: 5, done: true },
      { value: undefined, done: true },
    ]);
    expect(steps).toBeInstanceOf(kinds.generator);
    const got: unknown[] = [];
    for await (const item of odin.traced(kinds.asyncGenerator).call(self, 6)) got.push(item);
    expect(got).toEqual([self, 6]);
  });

  it('a traced generator passes next, throw and return on, and runs nothing before its first step', async () => {
    const saga = fake();
    const odin = client(saga);
    const log: unknown[] = [];
    const talk = odin.traced(function* talk({ a }: { a: number }): Generator<number, string, string> {
      log.push('begun');
      try {
        try {
          log.push(yield a);
        } catch (error) {
          log.push(error);
          odin.span('inside', () => {});
          yield 2;
        }
        return 'end';
      } finally {
        log.push('closed');
        yield 3;
      }
    }, { output: true });
    // As the function itself: a wrong argument is told at the call.
    expect(() => talk(undefined as never)).toThrow(TypeError);
    const talking = talk({ a: 1 });
    expect(log).toEqual([]);
    expect(talking.next('ignored')).toEqual({ value: 1, done: false });
    expect(talking.throw('thrown')).toEqual({ value: 2, done: false });
    expect(talking.return('left')).toEqual({ value: 3, done: false });
    expect(talking.next()).toEqual({ value: 'left', done: true });
    expect(log).toEqual(['begun', 'thrown', 'closed']);
    await odin.flush();
    const [inside, span] = saga.spans();
    expect(span).toMatchObject({ name: 'talk', status: 'ok', output: '[1,2,3]' });
    expect(inside!.parent).toBe(span!.span);

    const failing = odin.traced(async function* failing() {
      yield 1;
      throw new RangeError('x');
    });
    await expect((async () => { for await (const _ of failing()); })()).rejects.toThrow(RangeError);
    // The code between two steps is not inside the generator's block.
    for (const _ of talk({ a: 1 }) as Iterable<number>) { odin.span('between', () => {}); break; }
    await odin.flush();
    const by = Object.fromEntries(saga.spans().map((s) => [s.name, s]));
    expect(by['failing']).toMatchObject({ status: 'error', meta: { error: 'RangeError' } });
    expect(by['between']!.parent).toBeUndefined();
  });

  it('SagaStopped_ProgramNotSlower', async () => {
    vi.useFakeTimers();
    const hang: Answer = () => new Promise(() => {});
    const down: Answer = () => Promise.reject(new TypeError('fetch failed'));
    const refuse: Answer = () => json(503, {}, { 'retry-after': '9' });
    const work = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
    const run = async (step: () => Promise<void>) => {
      const begun = performance.now();
      const loop = (async () => {
        for (let i = 0; i < 300; i++) await step();
        return performance.now() - begun;
      })();
      await tick(10_000);
      return loop;
    };
    const plain = await run(work);
    expect(plain).toBe(3000);
    for (const answer of [hang, down, refuse]) {
      const odin = client(fake(answer));
      // The clock is the test's: what the program waits for is counted, not how fast the machine is.
      expect(await run(() => odin.trace('t', { input: 'x' }, work))).toBe(plain);
    }
  });
});

describe('what is recorded', () => {
  const recorded = async (value: unknown) => {
    const saga = fake();
    const odin = client(saga);
    odin.trace('t', (t) => void (t.input = value));
    await odin.flush();
    return saga.spans()[0]!.input;
  };

  it('is read when it is given, and a text stays a text', async () => {
    const saga = fake();
    const odin = client(saga);
    const messages = [{ role: 'user' }];
    odin.trace('t', (t) => {
      t.input = messages;
      messages.push({ role: 'changed' });
      expect(t.input).toBe('[{"role":"user"}]');
    });
    await odin.flush();
    expect(saga.spans()[0]!.input).toBe('[{"role":"user"}]');
    expect(await recorded('plain "text"')).toBe('plain "text"');
  });

  it('calls no getter, no toJSON and no proxy, and ends in a circle', async () => {
    const called: string[] = [];
    const note = (what: string) => () => (called.push(what), what);
    const round: Record<string, unknown> = { a: 1 };
    round['self'] = round;
    const shared = { x: 1 };
    const value = {
      get lazy() { return note('getter')(); },
      toJSON: note('toJSON'),
      proxy: new Proxy({ a: 1 }, { get: note('get'), ownKeys: () => (called.push('ownKeys'), []) }),
      round,
      twice: [shared, shared],
    };
    expect(JSON.parse((await recorded(value))!)).toEqual({
      lazy: '[getter]',
      toJSON: '[function]',
      proxy: '[Proxy]',
      round: { a: 1, self: '[circle]' },
      twice: [{ x: 1 }, { x: 1 }],
    });
    expect(called).toEqual([]);
    vi.stubGlobal('String', String);
    const polluted = String.prototype as unknown as { toJSON?: unknown };
    polluted.toJSON = note('polluted');
    try {
      expect(await recorded(['a'])).toBe('["a"]');
    } finally {
      delete polluted.toJSON;
    }
    expect(called).toEqual([]);
  });

  it('writes what JSON does not have as its kind', async () => {
    class Order {
      id = 7;
      #hidden = 'no';
      peek() { return this.#hidden; }
    }
    class Empty {}
    const value = {
      nan: NaN, big: 12n, huge: 1n << 20_000n, none: undefined, nil: null, when: new Date(0), never: new Date(NaN),
      map: new Map<unknown, unknown>([['a', 1], [2, 'b'], [{}, 'c']]), set: new Set([1]), bytes: new Uint8Array(5), order: new Order(),
      empty: new Empty(), url: new URL('https://u:p@h/'), error: new TypeError(SECRET), symbol: Symbol('s'), promise: Promise.resolve(1),
      holes: [1, , 3], bare: Object.assign(Object.create(null), { a: 1 }), ['__proto__x']: 1,
    };
    expect(JSON.parse((await recorded(value))!)).toEqual({
      nan: 'NaN', big: '12', huge: '[int]', nil: null, when: '1970-01-01T00:00:00.000Z', never: '[Date]',
      // A key that cannot be read could be the name of a secret.
      map: { a: 1, 2: 'b', '[Object]': '[hidden]' }, set: [1], bytes: '[Uint8Array]', order: { id: 7 },
      empty: '[Empty]', url: '[URL]', error: '[TypeError]', symbol: '[symbol]', promise: '[Promise]',
      holes: [1, null, 3], bare: { a: 1 }, ['__proto__x']: 1,
    });
  });

  it('has a bound on size, number and depth while it reads', async () => {
    let read = 0;
    const counting = Object.defineProperty(Array.from({ length: 200_000 }, () => 0), 'length', { writable: true });
    expect((await recorded(counting))!.length).toBeLessThan(50_000);
    const text = (await recorded(Array.from({ length: 100 }, () => 'x'.repeat(100_000))))!;
    expect(text.length).toBeLessThanOrEqual(1 << 20);
    expect(() => JSON.parse(text)).not.toThrow();
    const deep: unknown[] = [];
    let at = deep;
    for (let i = 0; i < 100_000; i++) at.push((at = []));
    const shallow = (await recorded(deep))!;
    expect(shallow).toBe(`${'['.repeat(50)}"[more]"${']'.repeat(50)}`);
    function* endless() { for (;;) yield read++; }
    const map = new Map([['a', endless()]]);
    expect(await recorded(map)).toBe('{"a":"[Generator]"}');
    expect(read).toBe(0);
    const sparse: number[] = [];
    sparse.length = 4_000_000_000;
    expect((await recorded(sparse))!.length).toBeLessThan(200_000);
    expect((await recorded('\u00e9'.repeat(2_000_000)))!.length).toBeLessThanOrEqual(1 << 20);
  });

  it('hides secrets by their names, in objects, Maps and instances', async () => {
    class Login {
      user = 'ada';
      password = SECRET;
    }
    const names = ['apiKey', 'api_key', 'x-api-key', 'accessToken', 'Authorization', 'cookie', 'PIN', 'clientSecret', 'userPassword', 'jwt', 'otp'];
    const object = Object.fromEntries(names.map((name) => [name, SECRET]));
    const value = { object, map: new Map(Object.entries(object)), login: new Login(), list: [{ token: { deep: SECRET } }] };
    const text = (await recorded(value))!;
    expect(text).not.toContain(SECRET);
    const got = JSON.parse(text) as typeof value;
    expect(Object.values(got.object)).toEqual(names.map(() => '[hidden]'));
    expect(got.login).toEqual({ user: 'ada', password: '[hidden]' });
    expect(JSON.parse((await recorded({ max_tokens: 5, tokens: 'x', monkey: 'm', author: 'a', pinned: 1 }))!)).toEqual({
      max_tokens: 5, tokens: '[hidden]', monkey: 'm', author: 'a', pinned: 1,
    });
    expect(await recorded({ ['k'.repeat(300)]: SECRET })).not.toContain(SECRET);
    // Headers as Node and fetch write them in a list.
    expect(await recorded({ rawHeaders: ['Host', 'a', 'Authorization', SECRET, 'Accept', 'b'], entries: [['x-api-key', SECRET], ['a', 'b']] })).toBe(
      '{"rawHeaders":["Host","a","Authorization","[hidden]","Accept","b"],"entries":[["x-api-key","[hidden]"],["a","b"]]}',
    );
  });

  // The cases of odin-python (`test_a_secret_beside_its_name_is_hidden`) and of odin-swift (`RecordTests.swift`), so that
  // the libraries hide the same things. Bytes are a `Uint8Array` or a `Buffer` here, and a tuple is a list.
  const S = 'sEcReT';
  const H = '[hidden]';
  const bytes = (text: string) => new TextEncoder().encode(text);
  const long = 'k'.repeat(300);
  it.each<[string, unknown, unknown]>([
    ['a pair', { name: 'authorization', value: S }, { name: 'authorization', value: H }],
    ['the value first', { value: S, name: 'DB_PASSWORD' }, { value: H, name: 'DB_PASSWORD' }],
    ['Key and Value', { Key: 'x-api-key', Value: S }, { Key: H, Value: H }],
    ['key and value', { key: 'session-token', value: S }, { key: H, value: H }],
    ['header and values', { header: 'Cookie', values: [S] }, { header: 'Cookie', values: H }],
    ['a long name', { name: long, value: S }, { name: long, value: H }],
    ['no secret', { name: 'city', value: 'Oslo' }, { name: 'city', value: 'Oslo' }],
    ['a count', { name: 'max_tokens', value: 5 }, { name: 'max_tokens', value: 5 }],
    ['a count that is a text', { name: 'max_tokens', value: S }, { name: 'max_tokens', value: H }],
    ['a name that is a number', { name: 5, value: 'Oslo' }, { name: 5, value: 'Oslo' }],
    ['a pair as a list', ['Authorization', S], ['Authorization', H]],
    ['pairs as lists', [['Accept', 'json'], ['X-Api-Key', S]], [['Accept', 'json'], ['X-Api-Key', H]]],
    ['a list as the value', [['cookie', [S, S]], ['a', 'b']], [['cookie', H], ['a', 'b']]],
    ['names and values in turn', ['Host', 'h', 'Authorization', S, 'Accept', 'b'], ['Host', 'h', 'Authorization', H, 'Accept', 'b']],
    ['what was hidden is no name', ['token', 'password', 'b'], ['token', H, 'b']],
    ['a sentence is no name', ['give me the key', 'Oslo'], ['give me the key', 'Oslo']],
    ['Header and Value', { Header: 'Authorization', Value: S }, { Header: 'Authorization', Value: H }],
    ['NAME and VALUES', { NAME: 'Cookie', VALUES: [S] }, { NAME: 'Cookie', VALUES: H }],
    ['a key of bytes', new Map([[bytes('password'), S]]), { '[Uint8Array]': H }],
    ['a key that is a Buffer', new Map([[Buffer.from('password'), S]]), { '[Buffer]': H }],
    ['a key that is a view', new Map([[new DataView(bytes('password').buffer), S]]), { '[DataView]': H }],
    ['a key that is an ArrayBuffer', new Map([[bytes('password').buffer, S]]), { '[ArrayBuffer]': H }],
    ['a pair of bytes', new Map([[Buffer.from('name'), 'authorization'], [bytes('value'), S]]), { '[Buffer]': 'authorization', '[Uint8Array]': H }],
    ['the name in bytes', { name: bytes('authorization'), value: S }, { name: '[Uint8Array]', value: H }],
    ['bytes in a list', [Buffer.from('Authorization'), S], ['[Buffer]', H]],
    ['a Set', new Set(['Authorization', S]), ['Authorization', H]],
    ['env', { env: [{ name: 'HOME', value: '/' }, { name: 'API_KEY', value: S }] }, { env: [{ name: 'HOME', value: '/' }, { name: 'API_KEY', value: H }] }],
    ['a key that is an object', new Map([[{ password: 1 }, S]]), { '[Object]': H }],
    ['a key that is a symbol', new Map([[Symbol('password'), S]]), { '[symbol]': H }],
    ['a key that is a text object', new Map([[new String('password'), S]]), { password: H }],
    ['a pair of text objects', new Map([[new String('name'), new String('token')], [new String('value'), S]]), { name: 'token', value: H }],
    ['text objects in a list', [new String('token'), S, new String('--password=sEcReT')], ['token', H, '--password=[hidden]']],
    ['a Map', new Map([['Header', 'Authorization'], ['Value', S]]), { Header: 'Authorization', Value: H }],
    ['a name behind a getter', { get name() { return 'x'; }, value: S }, { name: '[getter]', value: H }],
    // The name and the value in one text, and what is none.
    ['its own value and not the next', ['--password=sEcReT', 'Oslo'], ['--password=[hidden]', 'Oslo']],
    ['the option of an option', ['--header=Authorization:', S, 'b'], ['--header=Authorization:', H, 'b']],
    ['many spaces', [`Authorization:${' '.repeat(2000)}${S}`, 'b'], [`Authorization:${' '.repeat(2000)}${H}`, 'b']],
    ['a text alone', { text: '--password=x' }, { text: '--password=x' }],
  ])('a secret beside its name is hidden: %s', async (_, value, seen) => {
    expect(JSON.parse((await recorded(value))!)).toEqual(seen);
  });

  it('knows the parts of a pair and a name in every writing', async () => {
    const halves = [
      ['name', 'value'], ['NAME', 'VALUE'], ['Key', 'VALUES'], ['KEY', 'value'], ['HEADER', 'Value'], ['k', 'v'], ['K', 'V'],
      [' name ', 'value\t'], ['-name', '_value'], ['na-me', 'va_lue'],
    ] as const;
    const names = ['API_KEY', 'Authorization', ' password ', 'pass-word', 'PASS_WORD', 'to-ken', 'ToKen', 'p_i_n', 'db_ToKen', 'ToKen_db', 'to\u212aen'];
    const shown: string[] = [];
    for (const [name, value] of halves) {
      for (const secret of names) {
        for (const pair of [{ [name]: secret, [value]: S }, new Map([[name, secret], [value, S]])]) {
          const got = JSON.parse((await recorded(pair))!) as Record<string, unknown>;
          if (got[value] !== H) shown.push(`${name} ${value} ${secret}`);
        }
      }
      expect(JSON.parse((await recorded({ [name]: 'city', [value]: 'Oslo' }))!)).toMatchObject({ [value]: 'Oslo' });
    }
    expect(shown).toEqual([]);
    for (const name of names) expect(JSON.parse((await recorded({ [name]: S }))!)).toEqual({ [name]: H });
    const others = ['author', 'keyboard', 'monkey', 'spinner', 'authority', 'name', 'input_text', 'compass', 'option', '', '\u00e9'];
    for (const name of others) expect(JSON.parse((await recorded({ [name]: 'x' }))!)).toEqual({ [name]: 'x' });
  });

  it('a name in a list hides what stands beside it', async () => {
    const got = async (list: string[]) => JSON.parse((await recorded(list))!) as string[];
    const names = [
      'Authorization:', 'Authorization: ', '--password=', ' password', 'password ', '-p-i-n', 'API_KEY =', '\tcookie:\n', '--PASSWORD', 'Cookie : ',
      '--api-key=', 'x-installation-of-the-customer-access-token', `key-${'x'.repeat(60)}`,
    ];
    for (const name of names) expect(await got(['a', name, S, 'b'])).toEqual(['a', name, H, 'b']);
    const joined = [
      ['--password=', S], ['Authorization: ', `Bearer ${S}`], ['API_KEY=', 'a=b:c'], [' cookie : ', 'a=b; c=d'], ['--header=Authorization: ', S],
      ['-HAuthorization:', S],
    ] as const;
    for (const [name, value] of joined) expect(await got(['-e', name + value, 'b'])).toEqual(['-e', name + H, 'b']);
    const others = ['city=Oslo', 'Accept: json', 'The key: it is under the mat', 'https://example.com/a?b=c', 'max: 5', '=', ':', '= x'];
    for (const text of others) expect(await got([text, 'b'])).toEqual([text, 'b']);
  });

  it('a pair in tags and meta is hidden too', async () => {
    const saga = fake();
    const odin = client(saga);
    odin.trace('t', { tags: { k: 'api_key', v: S }, meta: { name: 'authorization', value: S, city: 'Oslo' } }, () => undefined);
    await odin.flush();
    expect(saga.spans()[0]).toMatchObject({ tags: { k: 'api_key', v: H }, meta: { name: 'authorization', value: H, city: 'Oslo' } });
  });

  it('an object that is not read whole hides its value, and what is left out counts as work', async () => {
    const many = [['value', S], ...Array.from({ length: 20_005 }, (_, i) => [`a${i}`, 1]), ['name', 'authorization']] as [string, unknown][];
    for (const value of [Object.fromEntries(many), new Map(many)]) expect((await recorded(value))!.includes(S)).toBe(false);
    const hidden = (await recorded(Array.from({ length: 100_000 }, (_, i) => (i % 2 ? S : 'token'))))!;
    expect(hidden.includes(S)).toBe(false);
    expect(hidden.split('hidden').length).toBeLessThanOrEqual(10_001);
    const none = new Map(Array.from({ length: 1000 }, (_, i) => [i, undefined]));
    const text = (await recorded([...Array.from({ length: 100 }, () => none), 'the last']))!;
    expect(text).toContain('[more]');
    expect(text).not.toContain('the last');
  });

  it("the client's own key is always taken out", async () => {
    const saga = fake();
    const odin = client(saga);
    odin.trace(KEY, { input: `Bearer ${KEY}`, tags: { a: KEY }, session: KEY }, (t) => t.score('a', KEY, { comment: KEY }));
    await odin.flush();
    expect(saga.spans()[0]!.input).toBe('Bearer [credential]');
    expect(saga.calls.map((call) => call.body).join()).not.toContain(KEY);
  });

  it('traced records arguments and result only when asked', async () => {
    const saga = fake();
    const odin = client(saga);
    const add = (a: number, b: { token: string }) => ({ sum: a, b });
    odin.traced(add)(1, { token: SECRET });
    odin.traced(add, { name: 'sum', kind: 'tool', input: true, output: true, tags: { x: 1 } })(1, { token: SECRET });
    await odin.flush();
    const [quiet, loud] = saga.spans();
    expect(quiet).toMatchObject({ name: 'add', kind: 'step' });
    expect([quiet!.input, quiet!.output]).toEqual([undefined, undefined]);
    expect(loud).toMatchObject({
      name: 'sum', kind: 'tool', tags: { x: '1' }, input: '[1,{"token":"[hidden]"}]', output: '{"sum":1,"b":{"token":"[hidden]"}}',
    });
  });
});

describe('CaptureFacts_SendsNoContent', () => {
  /** Everything that a program can give a block. */
  const give = (odin: Odin, capture?: 'facts' | 'content') =>
    odin.trace('t', { capture, input: SECRET }, async (t) => {
      t.output = SECRET;
      t.attach(new TextEncoder().encode(SECRET), 'image/png');
      t.score('s', 1, { comment: SECRET });
      await t.span('inner', { input: SECRET }, async (s) => void (s.output = SECRET));
      await odin.trace('wider', { capture: 'content', input: SECRET }, async (w) => void (w.output = SECRET));
      odin.traced((x: string) => x, { input: true, output: true })(SECRET);
    });
  const sent = (saga: ReturnType<typeof fake>) => saga.calls.map((call) => call.body).join('\n');

  it('for the block and all that runs inside, whatever it asks for', async () => {
    const saga = fake();
    const odin = client(saga);
    const other = client(saga, { baseUrl: 'https://other.example.com' });
    await odin.trace('root', { capture: 'facts' }, async () => {
      await give(odin);
      await give(other, 'content');
      await give(odin.forUser('usr_1'));
    });
    await Promise.all([odin.flush(), other.flush()]);
    expect(saga.spans().length).toBeGreaterThan(12);
    expect(sent(saga)).not.toContain(SECRET);
    expect(saga.to('/saga/v1/media')).toEqual([]);
    // Outside, the same gives content: the test would see it.
    await give(odin);
    await odin.flush();
    expect(sent(saga)).toContain(SECRET);
  });

  it('for the whole client, in every context, and nothing takes it back', async () => {
    const saga = fake();
    const odin = client(saga, { capture: 'facts' });
    await give(odin, 'content');
    await give(odin.forUser('usr_1'), 'content');
    let kept!: Span;
    odin.trace('t', (t) => void (kept = t));
    // From a context that has no block at all.
    await new Promise<void>((resolve) => setImmediate(() => resolve(void (kept.input = SECRET))));
    kept.span('late', { input: SECRET }, () => {});
    kept.score('late', 1, { comment: SECRET });
    await odin.flush();
    expect(saga.spans().length).toBeGreaterThan(8);
    expect(sent(saga)).not.toContain(SECRET);
    for (const call of [createChatCompletion(odin.http, { body: CHAT }), odin.huginn.openai().fetch(`${BASE}/huginn/v1/embeddings`, { method: 'POST' })]) await call;
    expect(saga.calls.slice(-2).map((call) => call.headers.get('odin-trace'))).toEqual(['facts', 'facts']);
  });

  it('a level that is misspelt never means content', async () => {
    const saga = fake();
    expect(() => client(saga, { capture: 'fact' as never })).toThrow(TypeError);
    const odin = client(saga);
    odin.trace('t', { capture: 'fact' as never, input: SECRET }, () => {});
    await odin.flush();
    expect(saga.spans()).toHaveLength(1);
    expect(sent(saga)).not.toContain(SECRET);
  });

  it('a traced generator notes the level at its call and at each step', async () => {
    const saga = fake();
    const odin = client(saga);
    const words = odin.traced(async function* words() { yield SECRET; yield SECRET; }, { output: true });
    // Made inside, read outside: the case that a plain generator loses.
    const made = odin.trace('facts', { capture: 'facts' }, () => words());
    for await (const _ of made);
    const outside = words();
    await outside.next();
    await odin.trace('facts', { capture: 'facts' }, () => outside.next());
    await outside.next();
    await odin.flush();
    expect(saga.spans().filter((s) => s.name === 'words')).toHaveLength(2);
    expect(sent(saga)).not.toContain(SECRET);
  });

  it('a block that was open before keeps what is given to it', async () => {
    const saga = fake();
    const odin = client(saga);
    odin.trace('outer', (t) => {
      odin.trace('inner', { capture: 'facts', input: SECRET }, () => {});
      t.output = 'mine';
    });
    await odin.flush();
    expect(saga.spans().map((s) => [s.name, s.input, s.output])).toEqual([['inner', undefined, undefined], ['outer', undefined, 'mine']]);
  });
});

describe('ModelCall_CarriesTraceHeaders', () => {
  const NAMES = ['odin-trace-id', 'odin-parent-id', 'odin-session-id', 'odin-trace', 'odin-user', 'authorization'];
  const of = (headers: Headers) => NAMES.map((name) => headers.get(name));

  it('through raw and through both vendor options, at the time of each request', async () => {
    const saga = fake();
    const odin = client(saga);
    const openai = odin.huginn.openai();
    const anthropic = odin.huginn.anthropic();
    expect(openai.baseURL).toBe(`${BASE}/huginn/v1`);
    expect(anthropic.baseURL).toBe(`${BASE}/huginn`);
    const calls: (() => Promise<unknown>)[] = [
      () => createChatCompletion(odin.http, { body: CHAT }),
      () => openai.fetch(`${openai.baseURL}/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer placeholder' }, body: '{}' }),
      () => anthropic.fetch(new URL(`${anthropic.baseURL}/v1/messages`), { method: 'POST', headers: { 'x-api-key': 'placeholder' }, body: '{}' }),
      () => anthropic.fetch(new Request(`${anthropic.baseURL}/v1/messages`, { method: 'POST', body: '{}' })),
    ];
    for (const call of calls) {
      await call();
      expect(of(saga.calls.at(-1)!.headers)).toEqual([null, null, null, null, null, `Bearer ${KEY}`]);
      await odin.trace('root', { session: 'c-1' }, (t) =>
        t.span('model', async (s) => {
          await call();
          const last = saga.calls.at(-1)!;
          expect(of(last.headers)).toEqual([t.traceId, s.spanId, 'c-1', null, null, `Bearer ${KEY}`]);
          expect(last.headers.has('x-api-key')).toBe(false);
          expect(last.body).not.toBe('');
        }),
      );
      await odin.trace('root', { capture: 'facts' }, call);
      expect(saga.calls.at(-1)!.headers.get('odin-trace')).toBe('facts');
    }
    // Only a model call has them.
    await odin.trace('root', { capture: 'facts' }, () => listTraces(odin.http, {}));
    expect(of(saga.calls.at(-1)!.headers).slice(0, 4)).toEqual([null, null, null, null]);
  });

  it("the caller's own headers win, but what is kept is only lowered", async () => {
    const saga = fake();
    const odin = client(saga);
    const { fetch, baseURL } = odin.huginn.openai();
    const send = async (headers: Record<string, string>) => {
      await fetch(`${baseURL}/responses`, { method: 'POST', headers });
      return saga.calls.at(-1)!.headers;
    };
    await odin.trace('root', { capture: 'facts' }, async () => {
      expect((await send({ 'odin-trace': 'off' })).get('odin-trace')).toBe('off');
      expect((await send({ 'Odin-Trace': 'content' })).get('odin-trace')).toBe('facts');
      const own = await send({ 'odin-trace-id': 'mine' });
      expect([own.get('odin-trace-id'), own.get('odin-parent-id')]).toEqual(['mine', null]);
      const eve = client(saga).forUser('usr_eve').huginn.openai();
      await eve.fetch(`${baseURL}/responses`, { method: 'POST' });
      expect(of(saga.calls.at(-1)!.headers)).toEqual([null, null, null, 'facts', 'usr_eve', `Bearer ${KEY}`]);
    });
    await odin.trace('root', { session: 'a session with spaces' }, async () => expect((await send({})).has('odin-session-id')).toBe(false));
  });

  it('t.headers() gives them for one call, with and without a context', async () => {
    const odin = client(fake());
    odin.trace('root', { session: 'c-1' }, (t) => {
      expect(t.headers()).toEqual({ 'odin-trace-id': t.traceId, 'odin-parent-id': t.spanId, 'odin-session-id': 'c-1' });
    });
    odin.trace('root', { capture: 'facts' }, (t) => expect(t.headers()['odin-trace']).toBe('facts'));
  });

  it('the key goes to the models of this installation alone, and stands in no option', async () => {
    const saga = fake(() => new Response(null, { status: 307, headers: { location: 'https://evil.example/' } }));
    const odin = client(saga);
    for (const options of [odin.huginn.openai(), odin.huginn.anthropic()]) {
      expect(inspect(options, { depth: 5, showHidden: true })).not.toContain(KEY);
      for (const url of ['https://evil.example/huginn/v1/x', `${BASE}/odin/v1/x`, `${BASE}/huginn/../odin/v1/x`, `${BASE}.evil.example/huginn/v1/x`, `${BASE}/huginnx`]) {
        await expect(options.fetch(url), url).rejects.toThrow('not an address of the models of the installation');
      }
      const answer = await options.fetch(`${BASE}/huginn/v1/models`);
      expect([answer.status, saga.calls.at(-1)!.init.redirect]).toEqual([307, 'manual']);
    }
    expect(saga.calls).toHaveLength(2);
    expect(() => client(saga, { key: undefined, clientId: 'cli_a' }).huginn.openai()).toThrow('needs a key');
  });

  it('headers() makes tags and the like for one call, and refuses what the gateway refuses', () => {
    const { huginn } = client(fake());
    expect(huginn.headers({ tags: { feature: 'summarize' }, noCache: true, trace: 'off' })).toEqual({
      'odin-tag-feature': 'summarize', 'odin-cache': 'no-store', 'odin-trace': 'off',
    });
    expect(huginn.headers()).toEqual({});
    for (const tags of [{ 'Not-ok': 'a' }, { a: 'x'.repeat(65) }, { a: 'a\nb' }, Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`t${i}`, 'a']))]) {
      expect(() => huginn.headers({ tags })).toThrow(TypeError);
    }
  });

  it('knows every route that takes the headers', async () => {
    const saga = fake();
    const odin = client(saga);
    const { huginn } = await descriptions();
    for (const { line, method, parameters } of operations(huginn!)) {
      const path = line.split(' ')[1]!.replace(/\{\w+\}/g, 'a');
      await odin.trace('t', () => odin.http.request({ method, path, answer: 'empty' }));
      const wanted = parameters.some((p) => p.name.toLowerCase() === 'odin-trace-id');
      expect([line, saga.calls.filter((c) => c.path === path).at(-1)!.headers.has('odin-trace-id')]).toEqual([line, wanted]);
    }
  });
});

describe('how it is sent', () => {
  const many = (odin: Odin, n: number, name = 'x') => {
    for (let i = 0; i < n; i++) odin.span(`${name}${i}`, () => {});
  };

  it('Batch_Every2sOr50', async () => {
    vi.useFakeTimers();
    const saga = fake();
    const odin = client(saga);
    many(odin, 3);
    await tick(1999);
    expect(saga.calls).toEqual([]);
    await tick(1);
    expect(saga.spans()).toHaveLength(3);
    many(odin, 120);
    await tick(0);
    expect(saga.to('/saga/v1/spans').map((c) => (JSON.parse(c.body) as { spans: unknown[] }).spans.length)).toEqual([3, 50, 50]);
    await tick(2000);
    expect(saga.spans()).toHaveLength(123);
    expect(odin.stats()).toMatchObject({ spansWaiting: 0, spansAccepted: 123, spansDropped: 0 });
    // Nothing waits, so no timer is left.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('Queue_Bounded_DropsAndCounts', async () => {
    vi.useFakeTimers();
    let answer: Answer = () => new Promise(() => {});
    const saga = fake((call) => answer(call));
    const odin = client(saga);
    many(odin, 2100);
    expect(odin.stats()).toMatchObject({ spansWaiting: 2000, spansDropped: 100, reasons: { queue_full: 100 } });
    // The newest go, not the ones that wait.
    answer = () => undefined;
    await tick(60_000);
    expect(saga.spans().some((s) => s.name === 'x1999')).toBe(true);
    expect(saga.spans().some((s) => s.name === 'x2000')).toBe(false);

    const second = client(fake(() => new Promise(() => {})));
    for (let i = 0; i < 80; i++) second.span('big', { input: 'x'.repeat(1 << 20) }, () => {});
    const { spansWaiting, contentsDropped, spansDropped } = second.stats();
    // 64 MiB, with two bytes for a character: the spans stay and the content goes.
    expect({ spansWaiting, contentsDropped, spansDropped }).toEqual({ spansWaiting: 80, contentsDropped: 48, spansDropped: 0 });
  });

  it('one request has at most 4 MB', async () => {
    const saga = fake();
    const odin = client(saga);
    for (let i = 0; i < 12; i++) odin.span('big', { input: '"\u00e9'.repeat(400_000) }, () => {});
    expect(await odin.flush()).toBe(true);
    expect(saga.spans()).toHaveLength(12);
    for (const call of saga.calls) expect(Buffer.byteLength(call.body)).toBeLessThanOrEqual(4_000_000);
  });

  it('Flush_Waits', async () => {
    vi.useFakeTimers();
    const door = gate<Response>();
    const saga = fake(() => door.promise);
    const odin = client(saga);
    await expect(odin.flush()).resolves.toBe(true);
    many(odin, 1);
    let done: boolean | undefined;
    void odin.flush(5000).then((value) => (done = value));
    await tick(4999);
    expect(saga.calls).toHaveLength(1);
    expect(done).toBeUndefined();
    await tick(1);
    expect(done).toBe(false);
    void odin.flush(5000).then((value) => (done = value));
    door.open(json(202, { accepted: 1 }));
    await tick(0);
    expect(done).toBe(true);
    // Whatever it is given.
    for (const odd of [NaN, -1, Infinity, 'soon', null, {}]) {
      const flushed = odin.flush(odd as never);
      await tick(1);
      await expect(flushed).resolves.toBe(true);
    }
  });

  it('two more tries, then the batch is dropped and the next one waits', async () => {
    vi.useFakeTimers();
    let answer: Answer = () => json(503, {});
    const saga = fake((call) => answer(call));
    const odin = client(saga);
    many(odin, 1, 'first');
    await tick(2000);
    const begun = saga.calls[0]!.at;
    many(odin, 1, 'second');
    await tick(1500);
    expect(saga.calls.map((c) => c.at - begun)).toEqual([0, 500, 1500]);
    expect(new Set(saga.calls.map((c) => c.body)).size).toBe(1);
    expect(odin.stats()).toMatchObject({ spansDropped: 1, reasons: { unavailable: 1 }, spansWaiting: 1 });
    answer = () => undefined;
    await tick(1999);
    expect(saga.calls).toHaveLength(3);
    await tick(1);
    expect(saga.spans().at(-1)!.name).toBe('second0');
    expect(odin.stats().spansAccepted).toBe(1);
  });

  it.each([200, 202, 400, 401, 403, 404, 429, 500, 502, 503])('nothing is sent before a Retry-After ends: %i', async (status) => {
    vi.useFakeTimers();
    let first = true;
    const saga = fake(() => {
      if (!first) return undefined;
      first = false;
      return json(status, { accepted: 1 }, { 'retry-after': '40' });
    });
    const odin = client(saga);
    many(odin, 1);
    odin.trace('t', (t) => t.score('s', 1));
    await tick(2000);
    expect(saga.calls).toHaveLength(1);
    const begun = saga.calls[0]!.at;
    many(odin, 120);
    void odin.flush(1000);
    odin.span('file', (s) => s.attach(new Uint8Array(3), 'image/png'));
    await tick(39_999);
    expect(saga.calls).toHaveLength(1);
    await tick(1);
    expect(saga.calls[1]!.at - begun).toBe(40_000);
    // The checksum of the file is made outside the clock of the test.
    for (let i = 0; i < 1000 && odin.stats().spansWaiting > 0; i++) {
      await realTurn();
      await tick(1000);
    }
    expect(odin.stats().spansWaiting).toBe(0);
  });

  it('a short Retry-After stands in place of the wait', async () => {
    vi.useFakeTimers();
    let n = 0;
    const saga = fake(() => (n++ ? undefined : json(429, {}, { 'retry-after': '7' })));
    const odin = client(saga);
    many(odin, 1);
    await tick(2000 + 6999);
    expect(saga.calls).toHaveLength(1);
    await tick(1);
    expect(odin.stats()).toMatchObject({ spansAccepted: 1, spansDropped: 0 });
  });

  it('a 403 drops and counts, and does not try the same again', async () => {
    vi.useFakeTimers();
    const saga = fake(() => json(403, { error: { code: 'forbidden', message: SECRET } }));
    const odin = client(saga);
    many(odin, 2);
    await tick(2000);
    expect(odin.stats()).toMatchObject({ spansDropped: 2, spansWaiting: 0, reasons: { forbidden: 2 } });
    await tick(600_000);
    expect(saga.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    // A program that goes on is not answered with a request for every batch.
    for (let i = 0; i < 300; i++) {
      many(odin, 10);
      await tick(1000);
    }
    expect(saga.calls.length).toBeLessThan(15);
    expect(warned.length).toBeLessThanOrEqual(6);
    expect(String(warned[0])).toContain('forbidden');
    expect(String(warned[0])).toContain('saga.ingest');
  });

  it('one span that the server refuses does not cost the others', async () => {
    const saga = fake((call) => {
      const index = (JSON.parse(call.body) as { spans: { name: string }[] }).spans.findIndex((s) => s.name === 'x2');
      return index < 0 ? undefined : json(400, { error: { code: 'span_invalid', details: { index, field: 'name', rule: 'x' } } });
    });
    const odin = client(saga);
    many(odin, 5);
    await odin.flush();
    expect(odin.stats()).toMatchObject({ spansAccepted: 4, spansDropped: 1, reasons: { refused: 1 } });
  });

  it('a request without an answer ends after 10 seconds, on a platform that does not heed the signal too', async () => {
    vi.useFakeTimers();
    const saga = fake(() => new Promise(() => {}));
    const odin = client(saga);
    many(odin, 1);
    await tick(2000);
    const begun = saga.calls[0]!.at;
    await tick(40_000);
    expect(saga.calls.map((call) => call.at - begun)).toEqual([0, 10_500, 21_500]);
    expect(saga.calls.every((call) => call.init.signal!.aborted)).toBe(true);
    expect(odin.stats()).toMatchObject({ spansWaiting: 0, spansDropped: 1, reasons: { unreachable: 1 } });
  });

  it('close and flush have an end and never throw', async () => {
    vi.useFakeTimers();
    // Not even when the console of the program throws.
    vi.spyOn(console, 'warn').mockImplementation(() => {
      throw new Error('no console');
    });
    for (const answer of [() => new Promise<never>(() => {}), () => Promise.reject(new TypeError('x')), () => json(503, {}, { 'retry-after': '99' })] as Answer[]) {
      const saga = fake(answer);
      const odin = client(saga);
      many(odin, 120);
      let closed = false;
      void odin.close().then(() => (closed = true));
      await tick(5000);
      expect(closed).toBe(true);
      expect(odin.stats()).toMatchObject({ spansWaiting: 0, spansDropped: 120 });
      const calls = saga.calls.length;
      // The program goes on, and so do its functions.
      expect(odin.trace('t', () => 'fine')).toBe('fine');
      await expect(odin.close()).resolves.toBeUndefined();
      await tick(120_000);
      expect(saga.calls).toHaveLength(calls);
      expect(odin.stats().reasons['closed']).toBeGreaterThan(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("close sends what waits, a user's score too", async () => {
    vi.useFakeTimers();
    const saga = fake();
    const odin = client(saga);
    odin.forUser('usr_1').trace('t', (t) => t.score('s', 1));
    const closing = odin.close();
    await tick(4000);
    await closing;
    expect([saga.spans().length, saga.scores().length]).toEqual([1, 1]);
  });

  it('NoContentInLogs', async () => {
    const written: unknown[][] = [];
    for (const name of ['log', 'info', 'debug', 'error', 'warn'] as const) {
      vi.spyOn(console, name).mockImplementation((...words: unknown[]) => {
        written.push(words);
        throw new Error('a console of the program that throws');
      });
    }
    const saga = fake((call) => (call.path === '/saga/v1/spans' ? json(400, { error: { code: SECRET, message: SECRET } }) : json(500, SECRET)));
    const odin = client(saga);
    await odin.trace(SECRET, { input: SECRET, tags: { a: SECRET }, session: SECRET }, (t) => {
      t.output = SECRET;
      t.score(SECRET, SECRET, { comment: SECRET });
      t.attach(new TextEncoder().encode(SECRET), 'image/png');
      expect(inspect([odin, t, odin.stats()], { depth: 8, showHidden: true })).not.toContain(SECRET);
      expect(inspect([odin, t], { depth: 8, showHidden: true })).not.toContain(KEY);
      expect(JSON.stringify([odin, t])).not.toContain(KEY);
    });
    await odin.flush();
    expect(written.length).toBeGreaterThan(0);
    expect(inspect(written, { depth: 8 })).not.toContain(SECRET);
    expect(inspect(written, { depth: 8 })).not.toContain(KEY);
  });

  it('a file is uploaded to the signed address with nothing of the client', async () => {
    const data = new TextEncoder().encode('a picture');
    const sha = createHash('sha256').update(data);
    const checksum = sha.copy().digest('base64');
    const hex = sha.digest('hex');
    const reference = `odin-media://${hex}/image/png`;
    const good = { reference, upload: { method: 'PUT', url: 'https://store.example/x?sig=1', headers: { 'content-type': 'image/png', 'x-amz-checksum-sha256': checksum } } };
    const run = async (answer: unknown, put = 200) => {
      const saga = fake((call) => (call.path === '/saga/v1/media' ? json(200, answer) : call.method === 'PUT' ? new Response('', { status: put }) : undefined));
      const odin = client(saga);
      const mine = data.slice();
      odin.trace('t', (t) => {
        t.attach(mine, 'image/png');
        mine.fill(0);
        t.attach(mine, 'text/html' as never);
      });
      await odin.flush();
      return { saga, put: saga.calls.find((call) => call.method === 'PUT'), media: saga.spans()[0]!.media, stats: odin.stats() };
    };
    const fine = await run(good);
    expect(JSON.parse(fine.saga.to('/saga/v1/media')[0]!.body)).toEqual({ sha256: hex, type: 'image/png', bytes: data.length });
    expect(fine.put!.url).toBe('https://store.example/x?sig=1');
    expect(Object.fromEntries(fine.put!.headers as unknown as Iterable<[string, string]>)).toEqual(good.upload.headers);
    expect(fine.put!.body).toBe('a picture');
    expect(fine.media).toEqual([reference]);
    expect(fine.stats).toMatchObject({ filesDropped: 1 });
    expect((await run({ reference, upload: null })).media).toEqual([reference]);
    for (const bad of [
      { ...good, reference: 'odin-media://other/image/png' },
      { ...good, upload: { ...good.upload, method: 'POST' } },
      { ...good, upload: { ...good.upload, headers: { ...good.upload.headers, authorization: 'x' } } },
      { ...good, upload: { ...good.upload, url: 'http://store.example/x' } },
      { ...good, upload: { ...good.upload, url: 'https://u:p@store.example/x' } },
      null,
    ]) {
      const { put, media, stats } = await run(bad);
      expect([put, media, stats.filesDropped]).toEqual([undefined, undefined, 2]);
    }
    expect((await run(good, 403)).media).toBeUndefined();
  });
});
