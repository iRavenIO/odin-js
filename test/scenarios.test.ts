// The runner of the scenarios in scenarios/, which the libraries for JavaScript and Python share.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Odin } from '../src/client.js';
import { OdinError } from '../src/error.js';
import * as huginn from '../src/raw/huginn.js';
import { wrong, type Answer } from './answers.js';

const KEY = 'odin_test_0123456789abcdef';
const folder = fileURLToPath(new URL('../scenarios/', import.meta.url));
type Step = { as: string; do: string; with?: any; save?: string; expect?: any; expect_error?: string };
type World = { base: string; odin: Odin };

const ran = async (world: World, run: () => Promise<unknown>) => {
  await run();
  await world.odin.flush();
  return {};
};
const seen = async (world: World) => (await fetch(`${world.base}/_seen`)).json() as Promise<{ spans: any[]; calls: any[]; answers: Answer[] }>;
const model = (odin: Odin) =>
  huginn.createChatCompletion(odin.http, { body: { model: 'chat', messages: [{ role: 'user', content: 'x' }] } } as never);

/** A model call as a vendor's library sends it, some steps after it was asked. */
async function send(odin: Odin, messages: unknown) {
  const { fetch: call, baseURL } = odin.huginn.openai();
  await new Promise((done) => setTimeout(done, 1));
  await call(`${baseURL}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'chat', messages }),
  });
}
/** Which version a call should name, by what it says. */
const VERSION: Record<string, string> = { 'Hello you': 'answer@3', 'Goodbye you': 'farewell@5' };

/** A user signs in as in a browser: the library sends the tab to Heimdall, and takes the callback it is sent to. */
async function signedIn(base: string): Promise<Odin> {
  const held = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  };
  let sentTo = '';
  const client = (address: string) => {
    const location = Object.assign(new URL(address), { assign: (url: string) => void (sentTo = url) });
    vi.stubGlobal('window', { location, sessionStorage, history: { state: null, replaceState() {} }, addEventListener() {} });
    try {
      return new Odin({ baseUrl: base, clientId: 'app_scenarios' });
    } finally {
      vi.unstubAllGlobals();
    }
  };
  await client('http://app.localhost/').auth.signIn();
  const heimdall = await fetch(sentTo, { redirect: 'manual' });
  const odin = client(heimdall.headers.get('location')!);
  await odin.auth.ready();
  return odin;
}

const DO: Record<string, (world: World, given: any) => Promise<unknown>> = {
  'space.info': ({ odin }) => odin.space().info(),
  'space.files.write': ({ odin }, { path, text, base }) => odin.space().files.write(path, text, { base }),
  'space.files.update': ({ odin }, { path, append }) => odin.space().files.update(path, (old) => old + append),
  'space.files.read': async ({ odin }, { path }) => ({ text: (await odin.space().files.read(path)).text }),
  'space.table.create': ({ odin }, { path, statements }) => odin.space().table(path).create(statements),
  'space.table.exec': ({ odin }, { path, base, sql, params }) => odin.space().table(path).exec(base, [{ sql, params }]),
  'space.table.query': ({ odin }, { path, sql }) => odin.space().table(path).query(sql),
  'space.collection.create': ({ odin }, { path, dimension }) => odin.space().collection(path).create({ dimension }),
  'space.collection.upsert': ({ odin }, { path, items }) => odin.space().collection(path).upsert(items),
  'space.collection.query': async ({ odin }, { path, vector, k }) => ({
    ids: (await odin.space().collection(path).query({ vector, k })).map((item) => item.id),
  }),
  'space.memory.remember': async ({ odin }, { text }) => (await odin.space().memory.remember(text)).id,
  'space.memory.recall': async ({ odin }, { q }) => ({ texts: (await odin.space().memory.recall(q)).map((item) => item.text) }),
  'space.memory.forget': ({ odin }, { id }) => odin.space().memory.forget(id),
  'prompt.render': async ({ odin }, { name, values }) => ({ messages: (await odin.prompts.get(name)).render(values) }),
  'server.other_writes_first': async ({ base }, given) => {
    await fetch(`${base}/_other_writes_first`, { method: 'POST', body: JSON.stringify(given) });
    return {};
  },
  'prompt.call': (world, { name, values }) =>
    ran(world, () =>
      world.odin.trace('work', async () => send(world.odin, (await world.odin.prompts.get(name)).render(values))),
    ),
  // Both are filled in before the first is sent; the first is sent again, as a vendor's library does after a failure.
  'prompt.two_calls': (world, { names, values }) =>
    ran(world, () =>
      world.odin.trace('work', async () => {
        const prompts = await Promise.all((names as string[]).map((name) => world.odin.prompts.get(name)));
        const [first, second] = prompts.map((prompt) => prompt.render(values));
        await Promise.all([send(world.odin, first), send(world.odin, second)]);
        await send(world.odin, first);
      }),
    ),
  'server.prompts_named': async (world) => {
    const { calls } = await seen(world);
    return {
      calls: calls.length,
      named: calls.map((call) => call['odin-prompt'] ?? ''),
      wrong: calls.filter((call) => call['odin-prompt'] && call['odin-prompt'] !== VERSION[call.said[0]]),
    };
  },
  'trace.nested': (world) =>
    ran(world, () =>
      world.odin.trace('root', (t) =>
        Promise.all(
          ['a', 'b'].map((name) => t.span(name, (s) => new Promise((done) => setTimeout(done, 10)).then(() => s.span(`${name}1`, () => 1)))),
        ),
      ),
    ),
  'trace.model_call': (world) => ran(world, () => world.odin.trace('root', (t) => t.span('model', () => model(world.odin)))),
  'trace.loop': async ({ odin }, { count }) => {
    const begun = Date.now();
    for (let i = 0; i < count; i++) await odin.trace('slow-saga', async () => i);
    await odin.space().info();
    return { took_ms: Date.now() - begun };
  },
  'server.tree': async (world) => {
    const { spans } = await seen(world);
    const names = new Map(spans.map((span) => [span.span_id ?? span.span ?? span.id, span.name]));
    return { tree: spans.map((span) => `${names.get(span.parent_id ?? span.parent) ?? ''}>${span.name}`).sort() };
  },
  'server.model_call': async (world) => {
    const { spans, calls } = await seen(world);
    const id = calls.at(-1)?.['odin-parent-id'];
    return { joined_to: spans.find((span) => (span.span_id ?? span.span ?? span.id) === id)?.name };
  },
};

async function run(name: string, broken: boolean) {
  const { steps } = JSON.parse(readFileSync(`${folder}${name}.yaml`, 'utf8')) as { steps: Step[] };
  const fake = spawn('python3', ['-I', `${folder}fake.py`, ...(broken ? ['--break', name] : [])], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const clients = new Map<string, Odin>();
  try {
    const port = await new Promise<string>((done) => createInterface(fake.stdout).once('line', done));
    const base = `http://127.0.0.1:${port}`;
    const saved: Record<string, unknown> = {};
    for (const step of steps) {
      const todo = DO[step.do];
      if (!todo) throw new Error(`this runner does not know "${step.do}"`);
      const odin =
        clients.get(step.as) ?? (step.as === 'signed_in_user' ? await signedIn(base) : new Odin({ baseUrl: base, key: KEY }));
      clients.set(step.as, odin);
      const given = Object.fromEntries(
        Object.entries(step.with ?? {}).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('$') ? saved[v.slice(1)] : v]),
      );
      let answer: any;
      try {
        answer = await todo({ base, odin }, given);
      } catch (error) {
        const code = error instanceof OdinError ? error.code : /no value for/.test(String(error)) ? 'missing_variable' : '';
        if (code !== step.expect_error) throw error;
        continue;
      }
      expect(step.expect_error, `${step.do} did not fail`).toBeUndefined();
      if (step.save) saved[step.save] = answer;
      const { under_ms: under, ...wanted } = step.expect ?? {};
      if (under !== undefined) expect(answer.took_ms).toBeLessThan(under);
      if (step.expect) expect(answer).toMatchObject(wanted);
    }
    // What the fake answered is what the descriptions say, or the scenario proves nothing about a real server.
    if (!broken) expect(wrong((await seen({ base } as World)).answers)).toEqual([]);
  } finally {
    fake.kill();
  }
}

const scenarios = readdirSync(folder).filter((file) => file.endsWith('.yaml')).map((file) => file.slice(0, -5));

describe('the shared scenarios', () => {
  it.each(scenarios)('%s', (name) => run(name, false), 20_000);
  it.each(scenarios)('%s is red when the server does it wrong', async (name) => {
    await expect(run(name, true)).rejects.toThrow();
  }, 20_000);
});
