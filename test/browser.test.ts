// Traces where no context follows the work: a browser. The real browser is in e2e/trace.spec.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as Client from '../src/client.js';
import { BASE, fake, gate, json, KEY, type Fake } from './saga.js';

const SECRET = 'the-content-of-the-user';
let module: typeof Client;
let page: { window: EventTarget; document: EventTarget & { visibilityState: string } };

beforeEach(async () => {
  page = { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) };
  vi.stubGlobal('window', page.window);
  vi.stubGlobal('document', page.document);
  vi.stubGlobal('addEventListener', page.window.addEventListener.bind(page.window));
  vi.resetModules();
  module = await import('../src/client.js');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const client = (saga: Fake, options: Client.OdinOptions = {}) =>
  new module.Odin({
    baseUrl: BASE, key: KEY, dangerouslyAllowBrowserKey: true, ...options,
    [module.internal]: { timing: { fetch: saga.fetch, random: () => 0 } },
  });
const hide = () => {
  page.document.visibilityState = 'hidden';
  page.document.dispatchEvent(new Event('visibilitychange'));
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

it('only t knows where it is: t.span nests, odin.span begins a trace of its own', async () => {
  const saga = fake();
  const odin = client(saga);
  await odin.trace('root', async (t) => {
    odin.span('sync', () => {});
    await Promise.all(['a', 'b'].map((name) => t.span(name, async (s) => {
      await settle();
      s.span(`${name}1`, () => {});
    })));
    const { fetch, baseURL } = odin.huginn.openai();
    await fetch(`${baseURL}/responses`, { method: 'POST' });
    expect(saga.calls.at(-1)!.headers.has('odin-trace-id')).toBe(false);
    await fetch(`${baseURL}/responses`, { method: 'POST', headers: t.headers() });
    expect(saga.calls.at(-1)!.headers.get('odin-parent-id')).toBe(t.spanId);
  });
  await odin.flush();
  const spans = saga.spans();
  const parentOf = (name: string) => spans.find((s) => s.span === spans.find((x) => x.name === name)!.parent)?.name;
  expect(['a', 'b', 'a1', 'b1', 'sync', 'root'].map(parentOf)).toEqual(['root', 'root', 'a', 'b', undefined, undefined]);
});

it('a block of facts holds for t and what is made from it, and the client setting for everything', async () => {
  const saga = fake();
  const give = async (odin: Client.Odin) => {
    await odin.trace('root', { capture: 'facts', input: SECRET }, async (t) => {
      t.output = SECRET;
      expect(t.headers()['odin-trace']).toBe('facts');
      await t.span('inner', { input: SECRET }, async (s) => {
        await settle();
        s.span('deep', { input: SECRET }, () => {});
        s.score('x', 1, { comment: SECRET });
      });
    });
    await odin.flush();
  };
  await give(client(saga));
  const facts = client(saga, { capture: 'facts' });
  await give(facts);
  facts.trace('root', { capture: 'content', input: SECRET }, () => facts.span('b', { input: SECRET }, () => {}));
  await facts.huginn.openai().fetch(`${BASE}/huginn/v1/responses`, { method: 'POST' });
  expect(saga.calls.at(-1)!.headers.get('odin-trace')).toBe('facts');
  await facts.flush();
  expect(saga.spans()).toHaveLength(8);
  expect(saga.calls.map((call) => call.body).join()).not.toContain(SECRET);
});

it('the vendor options say that a browser is meant; no key stands in them', () => {
  const { huginn } = client(fake());
  for (const options of [huginn.openai(), huginn.anthropic()]) {
    expect(options.dangerouslyAllowBrowser).toBe(true);
    expect(JSON.stringify(options)).not.toContain(KEY);
  }
});

it('what waits leaves with keepalive when the page is hidden, within the 64 KiB of a browser', async () => {
  const saga = fake();
  const odin = client(saga);
  odin.trace('warm', () => {});
  await odin.flush();
  saga.calls.length = 0;
  for (let i = 0; i < 10; i++) odin.trace(`s${i}`, { input: 'x'.repeat(10_000) }, () => {});
  odin.trace('big', { input: 'x'.repeat(100_000) }, () => {});
  odin.trace('small', () => {});
  hide();
  await settle();
  const kept = saga.calls.filter((call) => call.init.keepalive);
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.reduce((sum, call) => sum + call.body.length, 0)).toBeLessThanOrEqual(60_000);
  expect(kept[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  // The page may live on: the rest goes the ordinary way, and nothing goes twice.
  page.window.dispatchEvent(new Event('pagehide'));
  await odin.flush();
  expect(saga.spans().map((s) => s.name).sort()).toEqual(['big', ...Array.from({ length: 10 }, (_, i) => `s${i}`), 'small'].sort());
  expect(odin.stats()).toMatchObject({ spansWaiting: 0, spansDropped: 0 });
});

it('keepalive requests that are on their way count for the limit', async () => {
  const door = gate();
  const saga = fake(() => door.promise.then(() => undefined));
  const odin = client(saga);
  odin.trace('warm', () => {});
  door.open();
  await odin.flush();
  const second = gate();
  const slow = fake(() => second.promise.then(() => undefined));
  const one = client(slow);
  const two = client(slow);
  for (const client of [one, two]) for (let i = 0; i < 5; i++) client.trace('t', { input: 'x'.repeat(10_000) }, () => {});
  hide();
  page.window.dispatchEvent(new Event('pagehide'));
  await settle();
  const kept = slow.calls.filter((call) => call.init.keepalive);
  expect(kept.reduce((sum, call) => sum + call.body.length, 0)).toBeLessThanOrEqual(60_000);
  second.open();
  await Promise.all([one.flush(), two.flush()]);
  expect(slow.spans()).toHaveLength(10);
});

it('an ordinary request outlives the page too, if it is small enough and the first try', async () => {
  const saga = fake((call) => (call.init.keepalive && call.body.includes('refused') ? Promise.reject(new TypeError('no room')) : undefined));
  const odin = client(saga);
  const send = async (name: string, size: number) => {
    odin.trace(name, { input: 'x'.repeat(size) }, () => {});
    await odin.flush();
    return saga.calls.map((call) => call.init.keepalive === true);
  };
  expect(await send('small', 100)).toEqual([true]);
  saga.calls.length = 0;
  expect(await send('big', 70_000)).toEqual([false]);
  saga.calls.length = 0;
  // A browser refuses it when the page itself has used the room up: the next try is an ordinary one.
  expect(await send('refused', 100)).toEqual([true, false]);
  expect(odin.stats()).toMatchObject({ spansAccepted: 3, spansDropped: 0 });
});

it('ordinary requests on their way and those of a hidden page share the room', async () => {
  const saga = fake();
  const odin = client(saga);
  odin.trace('warm', () => {});
  await odin.flush();
  const door = gate();
  const slow = fake(() => door.promise.then(() => undefined));
  const one = client(slow);
  one.trace('first', { input: 'x'.repeat(40_000) }, () => {});
  const flushed = one.flush();
  await vi.waitFor(() => expect(slow.calls).toHaveLength(1));
  for (let i = 0; i < 5; i++) one.trace('t', { input: 'x'.repeat(10_000) }, () => {});
  hide();
  await settle();
  const kept = slow.calls.filter((call) => call.init.keepalive);
  expect(kept.length).toBe(2);
  expect(kept.reduce((sum, call) => sum + call.body.length, 0)).toBeLessThanOrEqual(60_000);
  door.open();
  await flushed;
  await one.flush();
  expect(slow.spans()).toHaveLength(6);
});

it('a returned model call: the same object, its time, and t.headers() to join it', async () => {
  const saga = fake();
  const odin = client(saga);
  const { fetch, baseURL } = odin.huginn.openai();
  const create = (headers?: Record<string, string>) => {
    const sent = (async () => {
      for (let i = 0; i < 5; i++) await null;
      return fetch(`${baseURL}/chat/completions`, { method: 'POST', body: '{}', ...(headers ? { headers } : {}) });
    })();
    return { then: sent.then.bind(sent) };
  };
  const door = gate();
  const waits = { then: (ok: (value: string) => unknown) => door.promise.then(() => ok('done')) };
  expect(odin.trace('same', () => waits)).toBe(waits);
  void waits.then(() => {});
  await settle();
  expect(odin.stats().spansWaiting).toBe(0);
  door.open();
  await settle();
  expect(odin.stats().spansWaiting).toBe(1);
  // Nothing in a page tells which block a later call belongs to, and the library does not guess.
  await odin.trace('plain', () => create());
  expect(saga.calls.at(-1)!.headers.has('odin-trace-id')).toBe(false);
  let id = '';
  await odin.trace('handle', (t) => ((id = t.spanId), create(t.headers())));
  expect(saga.calls.at(-1)!.headers.get('odin-parent-id')).toBe(id);
});

it('a hidden page sends nothing before a Retry-After ends', async () => {
  const saga = fake(() => json(503, {}, { 'retry-after': '99' }));
  const odin = client(saga);
  odin.trace('a', () => {});
  await odin.flush();
  expect(saga.calls).toHaveLength(1);
  odin.trace('b', () => {});
  hide();
  page.window.dispatchEvent(new Event('pagehide'));
  await settle();
  expect(saga.calls).toHaveLength(1);
  void odin.close();
});
