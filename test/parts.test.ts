import { mkdtempSync, openAsBlob, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, test, vi } from 'vitest';
import { internal, Odin } from '../src/client.js';

const KEY = 'odin_test_0123456789abcdef';
type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: string };
let stop: () => void = () => {};
afterEach(() => stop());

async function installation(answer: (seen: Seen, response: ServerResponse) => void, raw?: (request: IncomingMessage, response: ServerResponse) => boolean) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    if (raw?.(request, response)) return;
    const pieces: Buffer[] = [];
    request.on('data', (piece: Buffer) => pieces.push(piece));
    request.on('end', () => {
      const one = { method: request.method!, url: request.url!, headers: request.headers, body: Buffer.concat(pieces).toString() };
      seen.push(one);
      answer(one, response);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  stop = () => {
    server.closeAllConnections();
    server.close();
  };
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const json = (response: ServerResponse, body: unknown, status = 200) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};
const fail = (response: ServerResponse, status: number, code: string) => json(response, { error: { code, message: code } }, status);
const served = (version: number) => ({
  name: 'answer', kind: 'chat', version, label: 'production', config: {}, variables: ['who'],
  body: [{ role: 'user', content: 'Hello {{who}}' }],
});
const clock = () => {
  let now = 1_000;
  return { now: () => now, sleep: async () => {}, pass: (ms: number) => (now += ms) };
};

test('Prompt_Render_MissingVariableFails', async () => {
  const { base } = await installation((_, response) => json(response, served(1)));
  const prompt = await new Odin({ baseUrl: base, key: KEY }).prompts.get('answer');
  expect(() => prompt.render({})).toThrow('who');
  // Not a property that every object has, and no second round through a value that looks like a variable.
  expect(prompt.render({ who: '{{who}}' })).toEqual([{ role: 'user', content: 'Hello {{who}}' }]);
});

test('Prompt_Kept60s, and the last version stands in while Saga is away', async () => {
  let version = 1;
  let status = 200;
  const time = clock();
  const { base, seen } = await installation((_, response) =>
    status === 200 ? json(response, served(version)) : fail(response, status, status === 404 ? 'prompt_not_found' : 'store_unavailable'),
  );
  const odin = new Odin({ baseUrl: base, key: KEY, [internal]: { timing: time } });
  expect((await odin.prompts.get('answer')).version).toBe(1);
  version = 2;
  time.pass(59_000);
  expect((await odin.prompts.get('answer')).version).toBe(1);
  expect(seen.map((one) => one.url)).toEqual(['/saga/v1/prompts/answer?label=production']);
  time.pass(1_000);
  expect((await odin.prompts.get('answer')).version).toBe(2);
  status = 503;
  time.pass(60_000);
  const old = await odin.prompts.get('answer');
  expect([old.version, old.stale]).toEqual([2, true]);
  const asked = seen.length;
  await odin.prompts.get('answer');
  expect(seen.length).toBe(asked);
  status = 404;
  time.pass(60_000);
  await expect(odin.prompts.get('answer')).rejects.toMatchObject({ code: 'prompt_not_found' });
});

test('Prompt_HeaderOnNextCall', async () => {
  const { base, seen } = await installation((one, response) => json(response, one.method === 'GET' ? served(3) : {}));
  const odin = new Odin({ baseUrl: base, key: KEY });
  const prompt = await odin.prompts.get('answer');
  const { fetch: model, baseURL } = odin.huginn.openai();
  const call = (messages: unknown) => model(`${baseURL}/chat/completions`, { method: 'POST', body: JSON.stringify({ messages }) });
  let messages: unknown;
  await odin.trace('work', async (t) => {
    messages = prompt.render({ who: 'you' });
    await t.span('model', () => call(messages));
    await call([{ role: 'user', content: 'something else' }]);
  });
  await call(messages);
  await odin.close();
  const calls = seen.filter((one) => one.url.startsWith('/huginn/'));
  expect(calls.map((one) => one.headers['odin-prompt'])).toEqual(['answer@3', undefined, undefined]);
});

test('two prompts filled in one block: each call names its own, also when it is sent later or again', async () => {
  const bodies: Record<string, string> = { answer: 'Hello {{who}}', farewell: 'Goodbye {{who}}' };
  const { base, seen } = await installation((one, response) => {
    if (one.method !== 'GET') return json(response, {});
    const name = /prompts\/([a-z]+)/.exec(one.url)![1]!;
    json(response, { ...served(3), name, body: [{ role: 'user', content: bodies[name] }] });
  });
  const odin = new Odin({ baseUrl: base, key: KEY });
  const prompts = await Promise.all([odin.prompts.get('answer'), odin.prompts.get('farewell')]);
  const { fetch: model, baseURL } = odin.huginn.openai();
  // As a vendor's library does it: some steps after it was asked, and as a Request.
  const send = async (body: object, path = 'chat/completions') => {
    await new Promise((done) => setTimeout(done, 1));
    await model(new Request(`${baseURL}/${path}`, { method: 'POST', body: JSON.stringify(body) }));
  };
  await odin.trace('work', async () => {
    const [first, second] = prompts.map((prompt) => ({ messages: prompt.render({ who: 'you' }) }));
    await send({ input: 'Hello you' }, 'embeddings');
    await Promise.all([send(first!), send(second!)]);
    await send(first!);
    await send({ messages: [...(first!.messages as []), ...(second!.messages as [])] });
  });
  await odin.close();
  const calls = seen.filter((one) => one.url.startsWith('/huginn/'));
  const named = calls.map((one) => [one.url.split('/').pop(), one.body.match(/Hello|Goodbye/g)!.join(), one.headers['odin-prompt']]);
  expect(named.sort()).toEqual(
    [
      ['embeddings', 'Hello', undefined],
      ['completions', 'Hello', 'answer@3'],
      ['completions', 'Goodbye', 'farewell@3'],
      ['completions', 'Hello', 'answer@3'],
      ['completions', 'Hello,Goodbye', undefined],
    ].sort(),
  );
});

const file = (response: ServerResponse, text: string, version: number) => {
  response.writeHead(200, {
    'content-type': 'text/plain',
    'odin-version': String(version),
    'odin-file-id': 'fil_1',
    etag: `"${createHash('sha256').update(text).digest('hex')}"`,
  });
  response.end(text);
};

test('Update_RetriesOnConflict_FiveTimes', async () => {
  let writes = 0;
  const { base } = await installation((one, response) => {
    if (one.method === 'GET') return file(response, 'a', 1 + writes);
    writes++;
    fail(response, 409, 'version_conflict');
  });
  const space = new Odin({ baseUrl: base, key: KEY }).space();
  await expect(space.files.update('a.md', (old) => old + 'b')).rejects.toMatchObject({ code: 'version_conflict' });
  expect(writes).toBe(6);
});

/** One file, and writes that keep their Idempotency-Key, as Muninn does. */
function kept(start: string, answered: (response: ServerResponse, body: unknown) => void = json) {
  const state = { text: start, version: 1 };
  const first = new Map<string, unknown>();
  return {
    state,
    answer(one: Seen, response: ServerResponse) {
      if (one.method === 'GET') return file(response, state.text, state.version);
      const key = String(one.headers['idempotency-key']);
      if (first.has(key)) return json(response, first.get(key));
      if (Number(one.headers['odin-base']) !== state.version) return fail(response, 409, 'version_conflict');
      state.text = one.body;
      first.set(key, { commit: ++state.version });
      answered(response, first.get(key));
    },
  };
}

test('an update whose answer was lost is not written twice', async () => {
  let lost = false;
  const muninn = kept('a', (response, body) => (lost ? json(response, body) : ((lost = true), response.destroy())));
  const { base } = await installation(muninn.answer);
  const space = new Odin({ baseUrl: base, key: KEY, [internal]: { timing: clock() } }).space();
  await expect(space.files.update('a.md', (old) => old + 'b')).resolves.toEqual({ commit: 2 });
  expect(muninn.state).toEqual({ text: 'ab', version: 2 });
});

test('two clients that each add 1 to 1 end at 3', async () => {
  const muninn = kept('1');
  // The first two reads are answered together, so that both clients start from the same version.
  let held: (() => void)[] | undefined = [];
  const { base } = await installation((one, response) => {
    if (one.method !== 'GET' || !held) return muninn.answer(one, response);
    held.push(() => muninn.answer(one, response));
    if (held.length < 2) return;
    const both = held;
    held = undefined;
    both.forEach((answer) => answer());
  });
  const add = () => new Odin({ baseUrl: base, key: KEY }).space().files.update('n', (old) => String(Number(old) + 1));
  await Promise.all([add(), add()]);
  expect(muninn.state.text).toBe('3');
});

test('a redirect during a large upload is tried once and said to be one', async () => {
  let tries = 0;
  const { base } = await installation(
    () => {},
    (request, response) => {
      tries++;
      request.resume();
      request.on('end', () => {
        response.writeHead(302, { location: 'http://127.0.0.1:1/' });
        response.end();
      });
      return true;
    },
  );
  const space = new Odin({ baseUrl: base, key: KEY, [internal]: { timing: clock() } }).space();
  const large = new Blob([Buffer.alloc((8 << 20) + 1)]);
  await expect(space.files.write('a', large, { base: 0 })).rejects.toMatchObject({ name: 'OdinError', details: { reason: 'redirect' } });
  expect(tries).toBe(1);
});

test('a stream is not taken for a file, because the server needs the length', async () => {
  const { base, seen } = await installation((_, response) => json(response, { commit: 1 }));
  const space = new Odin({ baseUrl: base, key: KEY }).space();
  await expect(space.files.write('a', new Blob(['x']).stream() as never, { base: 0 })).rejects.toThrow('stream');
  expect(seen).toEqual([]);
});

test('LargeFile_Streamed', async () => {
  const piece = Buffer.alloc(1 << 20, 7);
  const count = 200;
  const sum = createHash('sha256');
  for (let i = 0; i < count; i++) sum.update(piece);
  const etag = `"${sum.digest('hex')}"`;
  let received = 0;
  const { base } = await installation(
    () => {},
    (request, response) => {
      if (request.method === 'PUT') {
        request.on('data', (data: Buffer) => (received += data.length));
        request.on('end', () => json(response, { commit: 1 }, 201));
        return true;
      }
      response.writeHead(200, { 'odin-version': '1', etag, 'content-length': String(piece.length * count) });
      let sent = 0;
      const more = () => {
        while (sent < count) {
          sent++;
          if (!response.write(piece)) return void response.once('drain', more);
        }
        response.end();
      };
      more();
      return true;
    },
  );
  const folder = mkdtempSync(join(tmpdir(), 'odin-large-'));
  try {
    const path = join(folder, 'large');
    for (let i = 0; i < count; i++) writeFileSync(path, piece, { flag: 'a' });
    const space = new Odin({ baseUrl: base, key: KEY }).space();
    // What is still held, not what waits to be collected.
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    collect();
    const before = process.memoryUsage().arrayBuffers;
    let most = 0;
    const look = () => {
      collect();
      most = Math.max(most, process.memoryUsage().arrayBuffers - before);
    };
    const watch = setInterval(look, 20);
    await space.files.write('large.bin', await openAsBlob(path), { base: 0 });
    look();
    const down = await space.files.stream('large.bin');
    let got = 0;
    for await (const data of down.body as unknown as AsyncIterable<Uint8Array>) {
      got += data.length;
      if (got % (8 << 20) < data.length) look();
    }
    clearInterval(watch);
    expect([received, got]).toEqual([200 << 20, 200 << 20]);
    expect(most).toBeLessThan(120 << 20);
  } finally {
    rmSync(folder, { recursive: true });
  }
}, 60_000);

test('Changes_ReconnectsAndContinues', async () => {
  let asked = 0;
  const commit = (number: number) => ({ number, at: '2026-01-01T00:00:00Z', author: 'usr_1', changes: [] });
  const { base, seen } = await installation((_, response) => {
    asked++;
    if (asked === 1) return json(response, { commits: [commit(1)], head: 1 });
    if (asked <= 5) return response.destroy();
    json(response, { commits: [commit(2)], head: 2 });
  });
  const space = new Odin({ baseUrl: base, key: KEY, [internal]: { timing: clock() } }).space();
  const got: number[] = [];
  for await (const one of space.changes({ after: 0 })) {
    got.push(one.number);
    if (got.length === 2) break;
  }
  expect(got).toEqual([1, 2]);
  expect(seen.at(-1)!.url).toContain('after=1');
});

test('changes that are stopped during a pause leave no timer and no listener behind', async () => {
  let asked = 0;
  const fetching = async () =>
    ++asked === 1
      ? new Response(JSON.stringify({ commits: [{ number: 1 }] }), { headers: { 'content-type': 'application/json' } })
      : new Response('{}', { status: 429, headers: { 'content-type': 'application/json' } });
  const space = new Odin({ baseUrl: 'http://127.0.0.1:1', key: KEY, [internal]: { timing: { fetch: fetching } } }).space();
  const limit = new AbortController();
  let listeners = 0;
  const { signal } = limit;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<typeof add>) => (listeners++, add(...args))) as typeof add;
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => (listeners--, remove(...args))) as typeof remove;
  vi.useFakeTimers();
  try {
    const changes = space.changes({ after: 0, signal });
    await changes.next();
    const next = changes.next().catch((error: Error) => error.name);
    // Three pauses, and then the stop in the middle of the fourth.
    await vi.advanceTimersByTimeAsync(7_500);
    // One of the question that was refused and one of the pause: they do not pile up.
    expect(listeners).toBe(2);
    limit.abort();
    expect(await next).toBe('AbortError');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('management holds only what a key can be allowed to do', () => {
  expect(Object.keys(new Odin({ baseUrl: 'http://127.0.0.1', key: KEY }).admin).sort()).toEqual(['groups', 'usage', 'users']);
});

test('a slow failed fetch keeps the newer version', async () => {
  const time = clock();
  let asked = 0;
  let late: (() => void) | undefined;
  const { base } = await installation((_, response) => {
    asked += 1;
    if (asked === 2) late = () => fail(response, 500, 'internal');
    else json(response, served(asked === 1 ? 1 : 2));
  });
  const odin = new Odin({ baseUrl: base, key: KEY, [internal]: { timing: time } });
  await odin.prompts.get('answer');
  time.pass(60_000);
  const slow = odin.prompts.get('answer');
  await vi.waitFor(() => expect(late).toBeDefined());
  expect((await odin.prompts.get('answer')).version).toBe(2);
  late!();
  expect(await slow).toMatchObject({ version: 2, stale: false });
  expect(await odin.prompts.get('answer')).toMatchObject({ version: 2, stale: false });
});
