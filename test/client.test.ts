import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { internal, Odin, type OdinOptions } from '../src/client.js';
import { OdinError, type EventStream, type Http, type ServerEvent, type Timing } from '../src/http.js';
import { paginate } from '../src/list.js';
import * as raw from '../src/raw/index.js';
import { descriptions, operations, type Names } from './descriptions.js';

// Made up for these tests.
const KEY = 'odk_01testtesttesttesttesttest_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}
/** An answer of the fake server; 'drop' cuts the connection, 'half' cuts it inside the answer. */
type Reply = 'drop' | 'half' | { status?: number; headers?: Record<string, string>; body?: string };

const open: (() => void)[] = [];
afterEach(() => {
  open.splice(0).forEach((close) => close());
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** A server that gives the replies in turn, and the last one from then on. */
async function server(...replies: Reply[]) {
  const seen: Seen[] = [];
  const srv = createServer((req, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
      const reply = replies[Math.min(seen.length, replies.length) - 1] ?? {};
      if (reply === 'drop') return void req.socket.destroy();
      if (reply === 'half') {
        res.writeHead(200, { 'content-length': '10' }).write('{"a"', () => req.socket.destroy());
        return;
      }
      res.writeHead(reply.status ?? 200, reply.headers).end(reply.body ?? '{}');
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  open.push(() => {
    srv.closeAllConnections();
    srv.close();
  });
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen };
}

/** A client that records its waits and never waits. */
function client(options: OdinOptions, timing: Partial<Timing> = {}) {
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  const odin = new Odin({ key: KEY, ...options, [internal]: { timing: { sleep, random: () => 0, ...timing } } });
  return { odin, waits };
}

type Sent = Parameters<Http['request']>[0];
const GET: Sent = { method: 'GET', path: '/odin/v1/things', answer: 'json' };
const POST: Sent = { ...GET, method: 'POST', body: { a: 1 }, contentType: 'application/json' };
// The route's description declares the header Idempotency-Key.
const DECLARED: Sent = { ...POST, idempotent: true };
const no = (status: number, code: string, headers: Record<string, string> = {}) => ({
  status,
  headers,
  body: JSON.stringify({ error: { code, message: 'plain words', request_id: 'rqs_1', details: { field: 'a' } } }),
});
const caught = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable('no error'),
    (error: unknown) => error as OdinError,
  );

it('Retry_NetworkAnd5xx_ThreeTimes_SameIdempotencyKey', async () => {
  const { url, seen } = await server('drop', { status: 502 }, { status: 503 }, no(504, 'upstream_timeout'));
  const { odin, waits } = client({ baseUrl: url });
  const error = await caught(odin.http.request(DECLARED));
  expect(error).toMatchObject({ status: 504, code: 'upstream_timeout' });
  expect(seen).toHaveLength(4);
  expect(waits).toEqual([500, 1000, 2000]);
  const keys = new Set(seen.map((s) => s.headers['idempotency-key']));
  expect(keys.size).toBe(1);
  expect([...keys][0]).toMatch(/^[0-9a-f]{32}$/);
  expect(new Set(seen.map((s) => s.body))).toEqual(new Set(['{"a":1}']));

  await caught(odin.http.request(DECLARED));
  expect(seen[4]!.headers['idempotency-key']).not.toBe(seen[0]!.headers['idempotency-key']);
});

describe('a write that the server may do twice', () => {
  it('is sent once, whatever broke after the connection was made', async () => {
    for (const method of ['POST', 'PATCH']) {
      for (const reply of ['drop', 'half', { status: 502 }, { status: 503 }, { status: 504 }] as Reply[]) {
        const { url, seen } = await server(reply);
        const { odin, waits } = client({ baseUrl: url });
        await caught(odin.http.request({ ...POST, method }));
        expect({ tries: seen.length, waits }).toEqual({ tries: 1, waits: [] });
        // The key goes along all the same: the server may keep to it one day.
        expect(seen[0]!.headers['idempotency-key']).toMatch(/^[0-9a-f]{32}$/);
      }
    }
  });

  it('is sent again when no connection was made', async () => {
    const { url } = await server({});
    open.splice(0).forEach((close) => close());
    const refused = client({ baseUrl: url });
    await caught(refused.odin.http.request(POST));
    expect(refused.waits).toEqual([500, 1000, 2000]);
  });

  it.each([
    ['a refused connection', { code: 'ECONNREFUSED', syscall: 'connect' }, 4],
    ['a name that was not found', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }, 4],
    ['no connection in time', { code: 'UND_ERR_CONNECT_TIMEOUT' }, 4],
    ['every address refused', { code: 'ECONNREFUSED', errors: [{ syscall: 'connect' }, { syscall: 'connect' }] }, 4],
    ['one address that says something else', { errors: [{ syscall: 'connect' }, { syscall: 'read' }] }, 1],
    ['no address at all', { errors: [] }, 1],
    ['a connection that was cut', { code: 'ECONNRESET', syscall: 'read' }, 1],
    ['an answer that did not come', { code: 'UND_ERR_HEADERS_TIMEOUT' }, 1],
    // A browser tells nothing.
    ['no reason', undefined, 1],
  ])('%s', async (_name, cause, tries) => {
    let sent = 0;
    const fetch = async () => {
      sent++;
      throw new TypeError('fetch failed', { cause });
    };
    await caught(client({ baseUrl: 'https://h' }, { fetch }).odin.http.request(POST));
    expect(sent).toBe(tries);
  });
});

describe('every route of every description', () => {
  const REPEATABLE = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'];

  it('is sent again only when it is safe', async () => {
    const names = JSON.parse(await readFile(new URL('../api/names.json', import.meta.url), 'utf8')) as Names;
    const wrong: string[] = [];
    const count = { again: 0, once: 0 };
    for (const [product, doc] of Object.entries(await descriptions())) {
      const functions = raw[product as keyof typeof raw] as unknown as Record<string, (http: Http, args: object) => Promise<unknown>>;
      for (const { method, line, operation, parameters } of operations(doc)) {
        if (!Object.keys(operation.responses).some((status) => status.startsWith('2'))) continue;
        const name = operation.operationId ?? names[product]?.[line] ?? '';
        const declared = parameters.some((p) => p.in === 'header' && p.name.toLowerCase() === 'idempotency-key');
        const safe = REPEATABLE.includes(method) || declared;
        count[safe ? 'again' : 'once']++;
        const path = Object.fromEntries(parameters.filter((p) => p.in === 'path').map((p) => [p.name, 'a']));
        for (const call of [functions[name], functions[`${name}_stream`]]) {
          if (!call) continue;
          const cases: [string, () => Response, number][] = [
            ['a cut connection', () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); }, safe ? 4 : 1],
            ['502', () => new Response('', { status: 502 }), safe ? 4 : 1],
            ['503', () => new Response('', { status: 503 }), safe ? 4 : 1],
            ['504', () => new Response('', { status: 504 }), safe ? 4 : 1],
            ['503 for an hour', () => new Response('', { status: 503, headers: { 'retry-after': '3600' } }), 1],
            ['500', () => new Response('', { status: 500 }), 1],
            // Turned away at the door: nothing was done.
            ['429', () => new Response('', { status: 429, headers: { 'retry-after': '1' } }), 4],
            ['429 without a time', () => new Response('', { status: 429 }), 1],
          ];
          for (const [what, answer, tries] of cases) {
            const keys: (string | null)[] = [];
            const fetch: Timing['fetch'] = async (_, init) => {
              keys.push(new Headers(init.headers).get('idempotency-key'));
              return answer();
            };
            await caught(call(client({ baseUrl: 'https://h' }, { fetch }).odin.http, { path, body: {}, parts: [] }));
            if (keys.length !== tries) wrong.push(`${product} ${line}, ${what}: ${keys.length} tries and not ${tries}`);
            if (new Set(keys).size !== 1) wrong.push(`${product} ${line}, ${what}: more than one key`);
          }
        }
        if (!functions[name]) wrong.push(`${product} ${line}: no function ${name}`);
      }
    }
    expect(wrong).toEqual([]);
    // Without this the test would pass over descriptions that hold nothing.
    expect(count.again).toBeGreaterThan(100);
    expect(count.once).toBeGreaterThan(40);
  }, 60_000);
});

it('the waits get up to a quarter of chance', async () => {
  const { url } = await server({ status: 503 });
  const { odin, waits } = client({ baseUrl: url }, { random: () => 0.999999 });
  await caught(odin.http.request(GET));
  expect(waits.map((ms) => Math.round(ms))).toEqual([625, 1250, 2500]);
});

it('a read is retried without an idempotency key, and succeeds', async () => {
  const { url, seen } = await server('drop', { body: '{"ok":true}' });
  const { odin } = client({ baseUrl: url });
  await expect(odin.http.request(GET)).resolves.toEqual({ ok: true });
  expect(seen.map((s) => s.headers['idempotency-key'])).toEqual([undefined, undefined]);
});

it('no write leaves without an idempotency key; the caller may give one', async () => {
  const { url, seen } = await server({ status: 503 }, {});
  const { odin } = client({ baseUrl: url });
  for (const method of ['PUT', 'DELETE']) await odin.http.request({ ...GET, method });
  await odin.http.request({ ...GET, method: 'PATCH' });
  await odin.http.request(POST, { headers: { 'Idempotency-Key': '' } });
  await odin.http.request(POST, { headers: { 'Idempotency-Key': 'mine' } });
  expect(seen.slice(0, -1).every((s) => Boolean(s.headers['idempotency-key']))).toBe(true);
  expect(seen[0]!.headers['idempotency-key']).toBe(seen[1]!.headers['idempotency-key']);
  expect(seen.at(-1)!.headers['idempotency-key']).toBe('mine');
});

it('a body that is a stream is sent once', async () => {
  for (const reply of ['drop', { status: 503 }, no(429, 'rate_limited', { 'retry-after': '1' })] as Reply[]) {
    const { url, seen } = await server(reply);
    const { odin, waits } = client({ baseUrl: url });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('bytes'));
        controller.close();
      },
    });
    await caught(odin.http.request({ ...POST, body, contentType: 'application/octet-stream' }));
    expect(seen.map((s) => s.body)).toEqual(['bytes']);
    expect(waits).toEqual([]);
  }
});

it('NoRetry_On4xx', async () => {
  for (const status of [400, 401, 403, 404, 408, 409, 500, 501]) {
    const { url, seen } = await server(no(status, 'invalid_request', { 'retry-after': '1' }));
    const { odin, waits } = client({ baseUrl: url });
    expect((await caught(odin.http.request(POST))).status).toBe(status);
    expect(seen).toHaveLength(1);
    expect(waits).toEqual([]);
  }
});

describe('429_WaitsShortRetryAfter_GivesLong', () => {
  const now = () => Date.parse('2026-01-01T00:00:00Z');
  const run = async (after: string | undefined) => {
    const limited = no(429, 'rate_limited', after === undefined ? {} : { 'retry-after': after });
    const { url, seen } = await server(limited, {});
    const { odin, waits } = client({ baseUrl: url }, { now, random: () => 0.9 });
    const error = await odin.http.request(POST).then(() => undefined, (e: OdinError) => e);
    return { error, waits, tries: seen.length };
  };

  it.each([
    ['0', 0],
    ['10', 10_000],
    ['Thu, 01 Jan 2026 00:00:07 GMT', 7000],
    ['Wed, 31 Dec 2025 23:59:00 GMT', 0],
  ])('waits for %s', async (after, ms) => {
    expect(await run(after)).toEqual({ error: undefined, waits: [ms], tries: 2 });
  });

  it.each(['11', 'Thu, 01 Jan 2026 00:00:11 GMT', 'soon', '-1', '1.5', undefined])('gives %s to the caller', async (after) => {
    const { error, waits, tries } = await run(after);
    expect(error).toMatchObject({ status: 429, code: 'rate_limited' });
    expect({ waits, tries }).toEqual({ waits: [], tries: 1 });
  });

  it('counts among the three tries', async () => {
    const { url, seen } = await server(no(429, 'rate_limited', { 'retry-after': '1' }));
    await caught(client({ baseUrl: url }).odin.http.request(GET));
    expect(seen).toHaveLength(4);
  });
});

describe('a Retry-After with 502, 503 or 504', () => {
  it.each([502, 503, 504])('nothing is sent before it ends: %i', async (status) => {
    const run = async (after: string) => {
      const { url, seen } = await server({ status, headers: { 'retry-after': after } }, {});
      const { odin, waits } = client({ baseUrl: url });
      const error = await odin.http.request(GET).then(() => undefined, (e: OdinError) => e.status);
      return { error, waits, tries: seen.length };
    };
    expect(await run('7')).toEqual({ error: undefined, waits: [7000], tries: 2 });
    // Shorter than the library's own wait, which then holds.
    expect(await run('0')).toEqual({ error: undefined, waits: [500], tries: 2 });
    // Longer than a call should wait: the caller hears of it, and no early try is made.
    expect(await run('11')).toEqual({ error: status, waits: [], tries: 1 });
    // One that cannot be read counts as none.
    expect(await run('soon')).toEqual({ error: undefined, waits: [500], tries: 2 });
  });
});

describe('streams', () => {
  const EVENTS: Sent = { ...GET, answer: 'events' };
  const type = { 'content-type': 'text/event-stream; charset=utf-8' };
  const read = async (stream: EventStream) => {
    const got: ServerEvent[] = [];
    let error: OdinError | undefined;
    try {
      for await (const event of stream) got.push(event);
    } catch (e) {
      error = e as OdinError;
    }
    return { got, error };
  };

  it('gives the events, however the bytes are cut', async () => {
    const text = '\ufeff: hello\r\ndata: a\u00e9\r\ndata: b\r\n\r\nevent: done\nid: 7\ndata:c\n\nretry: 5\n\ndata: last\r\r';
    const bytes = new TextEncoder().encode(text);
    for (const size of [1, 2, 3, 7, bytes.length]) {
      const fetch = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
              controller.close();
            },
          }),
          { headers: type },
        );
      const stream = await client({ baseUrl: 'https://h' }, { fetch }).odin.http.request<EventStream>(EVENTS);
      expect(await read(stream)).toEqual({
        got: [
          { event: 'message', data: 'a\u00e9\nb', id: '' },
          { event: 'done', data: 'c', id: '7' },
          { event: 'message', data: 'last', id: '7' },
        ],
        error: undefined,
      });
    }
  });

  it('a broken stream is an error and never an end, and is not asked for again', async () => {
    for (const body of ['data: a\n\ndata: cut', 'data: a\n\ndata: cut\n', 'data: a\n\ndata: cut\r']) {
      const { url, seen } = await server({ headers: type, body });
      const stream = await client({ baseUrl: url }).odin.http.request<EventStream>(EVENTS);
      const { got, error } = await read(stream);
      expect(got.map((event) => event.data)).toEqual(['a']);
      expect(error).toBeInstanceOf(OdinError);
      expect(error).toMatchObject({ status: 0, details: { reason: 'incomplete' } });
      expect(inspect(error)).not.toContain('cut');
      expect(seen).toHaveLength(1);
    }
    const { url } = await server('half');
    const error = await caught(client({ baseUrl: url }).odin.http.request(EVENTS));
    expect(error.message).toBe('HTTP 200 with an answer that is not a stream of events');
  });

  it('closing early frees the connection', async () => {
    for (const leave of ['break', 'close', 'throw']) {
      let cancelled = 0;
      let sent = 0;
      const pull = (controller: ReadableStreamDefaultController) => {
        controller.enqueue(new TextEncoder().encode('data: a\n\n'));
        if (++sent === 40) controller.close();
      };
      const fetch = async () =>
        new Response(new ReadableStream({ pull, cancel: () => void cancelled++ }), { headers: type });
      const stream = await client({ baseUrl: 'https://h' }, { fetch }).odin.http.request<EventStream>(EVENTS);
      if (leave === 'close') await stream.close();
      else {
        const loop = async () => {
          for await (const _ of stream) {
            if (leave === 'throw') throw new Error('mine');
            break;
          }
        };
        await loop().catch(() => {});
      }
      expect(cancelled, leave).toBe(1);
      await stream.close();
    }
  });

  it('an event without an end does not fill the memory', async () => {
    let sent = 0;
    const piece = new Uint8Array(1_000_000).fill(97);
    const pull = (controller: ReadableStreamDefaultController) => {
      sent++;
      controller.enqueue(sent === 1 ? new TextEncoder().encode('data: ') : piece);
      if (sent === 40) controller.close();
    };
    const fetch = async () => new Response(new ReadableStream({ pull }), { headers: type });
    const stream = await client({ baseUrl: 'https://h' }, { fetch }).odin.http.request<EventStream>(EVENTS);
    expect((await read(stream)).error).toMatchObject({ status: 0, details: { reason: 'event_too_large' } });
    expect(sent).toBeLessThan(20);
  });

  it('bytes come piece by piece', async () => {
    const { url } = await server({ body: 'bytes' });
    const stream = await client({ baseUrl: url }).odin.http.request<ReadableStream<Uint8Array>>({ ...GET, answer: 'stream' });
    expect(await new Response(stream).text()).toBe('bytes');
  });
});

it('a form and parts are sent as the descriptions say', async () => {
  const { url, seen } = await server({ status: 503 }, {});
  const { odin } = client({ baseUrl: url });
  const form = { a: 'b c&d', n: 1, gone: undefined };
  await odin.http.request({ ...POST, method: 'PUT', body: form, contentType: 'application/x-www-form-urlencoded' });
  expect(seen.map((s) => [s.body, s.headers['content-type']])).toEqual(
    Array(2).fill(['a=b+c%26d&n=1', 'application/x-www-form-urlencoded']),
  );

  const parts = [['f1', new TextEncoder().encode('one')], ['f2', new Blob(['two'])]] as const;
  await odin.http.request({ ...POST, body: { changes: [{ path: 'a' }] }, parts, contentType: 'multipart/form-data' });
  const { headers, body } = seen.at(-1)!;
  const edge = /^multipart\/form-data; boundary=([0-9a-f]{32})$/.exec(headers['content-type'] ?? '')?.[1];
  expect(edge).toBeDefined();
  const part = (name: string, type: string, data: string) =>
    `--${edge}\r\nContent-Disposition: form-data; name="${name}"\r\nContent-Type: ${type}\r\n\r\n${data}\r\n`;
  expect(body).toBe(
    part('changes', 'application/json', '[{"path":"a"}]') +
      part('f1', 'application/octet-stream', 'one') +
      part('f2', 'application/octet-stream', 'two') +
      `--${edge}--\r\n`,
  );
  const bad = odin.http.request({ ...POST, body: {}, parts: [['a"\r\nx: y', new Uint8Array()]], contentType: 'multipart/form-data' });
  await expect(bad).rejects.toThrow(TypeError);
});

it('Error_Shape', async () => {
  const { url } = await server(no(400, 'invalid_request'));
  const error = await caught(client({ baseUrl: url }).odin.http.request(GET));
  expect(error).toBeInstanceOf(OdinError);
  expect(error).toBeInstanceOf(Error);
  expect({ ...error, message: error.message }).toEqual({
    name: 'OdinError',
    code: 'invalid_request',
    status: 400,
    message: 'plain words',
    requestId: 'rqs_1',
    details: { field: 'a' },
  });
});

it('an error answer that is not an Odin error still gives an OdinError', async () => {
  for (const body of ['<html>bad gateway</html>', '', '"text"', 'null', '{"error":"text"}']) {
    const { url } = await server({ status: 418, body, headers: { 'odin-request-id': 'rqs_2' } });
    const error = await caught(client({ baseUrl: url }).odin.http.request(GET));
    expect(error).toMatchObject({ code: '', status: 418, requestId: 'rqs_2', details: {} });
    expect(error.message).toBe('HTTP 418 without an Odin error');
  }
});

it('a good status with an answer that is not JSON gives an OdinError that quotes nothing', async () => {
  const { url, seen } = await server({ body: `<html>${KEY}</html>` });
  const error = await caught(client({ baseUrl: url }).odin.http.request(GET));
  expect(error).toBeInstanceOf(OdinError);
  expect(inspect(error)).not.toContain('<html>');
  expect(seen).toHaveLength(1);
});

it('a network failure that lasts is given to the caller', async () => {
  const { url } = await server('drop');
  const error = await caught(client({ baseUrl: url }).odin.http.request(GET));
  expect(error).toBeInstanceOf(TypeError);
  expect(inspect(error, { depth: 10 })).not.toContain(KEY);
});

it('List_FollowsCursor', async () => {
  const page = (things: number[], next_cursor: string | null) => ({ body: JSON.stringify({ things, next_cursor }) });
  const { url, seen } = await server(page([1, 2], 'a b&c'), page([], 'd'), page([3], null));
  const { odin } = client({ baseUrl: url });
  const list = paginate(
    (cursor) =>
      odin.http.request<{ things: number[]; next_cursor: string | null }>({ ...GET, query: { limit: 2, cursor } }),
    'things',
  );
  const got: number[] = [];
  for await (const item of list) got.push(item);
  expect(got).toEqual([1, 2, 3]);
  expect(seen.map((s) => s.url)).toEqual([
    '/odin/v1/things?limit=2',
    '/odin/v1/things?limit=2&cursor=a+b%26c',
    '/odin/v1/things?limit=2&cursor=d',
  ]);
});

it('Key_RefusedInBrowser', () => {
  vi.stubGlobal('window', {});
  const baseUrl = 'https://odin.example.com';
  expect(() => new Odin({ baseUrl, key: KEY })).toThrow(/every visitor of the page could read it/);
  vi.stubEnv('ODIN_KEY', KEY);
  expect(() => new Odin({ baseUrl })).toThrow(/browser/);
  expect(() => new Odin({ baseUrl, clientId: 'my-app' })).not.toThrow();
  const allowed = new Odin({ baseUrl, key: KEY, dangerouslyAllowBrowserKey: true });
  expect(() => allowed.forUser('usr_1')).not.toThrow();
});

it('ForUser_SendsOdinUser', async () => {
  const { url, seen } = await server({});
  const { odin } = client({ baseUrl: url });
  const asUser = odin.forUser('usr_1');
  await asUser.http.request(GET, { headers: { 'odin-user': 'usr_other' } });
  await odin.http.request(GET);
  expect(seen.map((s) => [s.headers['odin-user'], s.headers.authorization])).toEqual([
    ['usr_1', `Bearer ${KEY}`],
    [undefined, `Bearer ${KEY}`],
  ]);
  expect(() => odin.forUser('usr_1\r\nx: y')).toThrow(TypeError);
});

it('NoEnvBeyondDocumented', async () => {
  const src = fileURLToPath(new URL('../src', import.meta.url));
  for (const name of await readdir(src, { recursive: true })) {
    if (!name.endsWith('.ts') || name.startsWith('raw')) continue;
    const text = await readFile(path.join(src, name), 'utf8');
    // The one place that reads the environment takes only the two names.
    const reads = text.match(/\.env\b.*|process\.env/g) ?? [];
    expect(reads.length, name).toBe(name === 'client.ts' ? 1 : 0);
  }

  const read = new Set<string>();
  const env = new Proxy<Record<string, string>>(
    { ODIN_BASE_URL: 'https://odin.example.com/', ODIN_KEY: KEY },
    { get: (target, name) => (read.add(String(name)), target[String(name)]) },
  );
  vi.stubGlobal('process', { ...process, env });
  const sent: Headers[] = [];
  const fetch: Timing['fetch'] = async (_, init) => (sent.push(new Headers(init.headers)), new Response('{}'));
  const odin = new Odin({ [internal]: { timing: { fetch } } });
  await odin.forUser('usr_1').http.request(POST);
  expect([...read].sort()).toEqual(['ODIN_BASE_URL', 'ODIN_KEY']);
  expect(odin.baseUrl).toBe('https://odin.example.com');
  expect(sent[0]!.get('authorization')).toBe(`Bearer ${KEY}`);

  // A device's client takes no key from the environment.
  read.clear();
  new Odin({ clientId: 'my-app' });
  expect([...read]).toEqual(['ODIN_BASE_URL']);
});

it('an aborted signal ends the wait between tries at once', async () => {
  const { url, seen } = await server({ status: 503 });
  const controller = new AbortController();
  const reason = new Error('enough');
  // A wait that never ends by itself.
  const sleep = () => (queueMicrotask(() => controller.abort(reason)), new Promise<void>(() => {}));
  const { odin } = client({ baseUrl: url }, { sleep });
  await expect(odin.http.request(GET, { signal: controller.signal })).rejects.toBe(reason);
  await expect(odin.http.request(GET, { signal: controller.signal })).rejects.toBe(reason);
  expect(seen).toHaveLength(1);
});

it('an aborted wait leaves no timer behind', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fetch = async () => new Response('', { status: 503 });
  const odin = new Odin({ baseUrl: 'https://odin.example.com', key: KEY, [internal]: { timing: { fetch } } });
  const call = caught(odin.http.request(GET, { signal: controller.signal }));
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
  controller.abort();
  expect((await call).name).toBe('AbortError');
  expect(vi.getTimerCount()).toBe(0);
});

it('a redirect is not followed, to another origin or to the same', async () => {
  const other = await server({});
  for (const location of [`${other.url}/steal`, '/elsewhere']) {
    for (const status of [302, 307]) {
      const { url, seen } = await server({ status, headers: { location } }, {});
      const error = await caught(client({ baseUrl: url }).odin.http.request(POST));
      expect(error).toMatchObject({ status, code: '' });
      expect(seen).toHaveLength(1);
    }
  }
  expect(other.seen).toEqual([]);
});

it('a path cannot leave the origin of the base address', async () => {
  const other = await server({});
  const { url } = await server({});
  const { odin } = client({ baseUrl: url });
  const host = other.url.slice('http://'.length);
  for (const bad of [`@${host}/x`, 'x', '.evil.example/x']) {
    await expect(odin.http.request({ ...GET, path: bad })).rejects.toThrow('not a path of the installation');
  }
  expect(other.seen).toEqual([]);
});

it('a base address may have a path and a trailing slash', async () => {
  const { url, seen } = await server({});
  for (const baseUrl of [url, `${url}/`, `${url}/a/b`, `${url}/a/b//`]) {
    await client({ baseUrl }).odin.http.request(GET);
  }
  expect(seen.map((s) => s.url)).toEqual([
    '/odin/v1/things',
    '/odin/v1/things',
    '/a/b/odin/v1/things',
    '/a/b/odin/v1/things',
  ]);
});

it('a base address with credentials, a query or another scheme is refused without being repeated', () => {
  const bad = ['https://u:hunter2@h', 'https://h/?hunter2', 'https://h/#hunter2', 'ftp://hunter2', 'hunter2', ''];
  for (const baseUrl of bad) {
    let error: unknown;
    try {
      new Odin({ baseUrl, key: KEY });
    } catch (e) {
      error = e;
    }
    expect(error, baseUrl).toBeInstanceOf(TypeError);
    expect(inspect(error)).not.toContain('hunter2');
  }
});

it('no credential in an error, or in a print of the client', async () => {
  const echo = {
    status: 400,
    headers: { 'odin-request-id': KEY },
    body: JSON.stringify({ error: { code: KEY, message: `bad Bearer ${KEY}`, details: { sent: [KEY] } } }),
  };
  const { url } = await server(echo);
  const { odin } = client({ baseUrl: url });
  const shown = (value: unknown) =>
    [String(value), JSON.stringify(value), inspect(value, { depth: 10, showHidden: true })].join('\n');
  for (const one of [odin, odin.forUser('usr_1')]) {
    expect(shown(one)).not.toContain(KEY);
    const error = await caught(one.http.request(GET));
    expect(error.message).toBe('bad Bearer [credential]');
    expect(shown(error) + error.message + error.stack).not.toContain(KEY);
  }
});

it('a key or a header that a header cannot hold is refused without being repeated', async () => {
  for (const key of [`${KEY}\n`, `${KEY} x`, `${KEY}\u00e9`, '']) {
    expect(() => new Odin({ baseUrl: 'https://h', key })).toThrow(/^the key is empty or holds/);
  }
  const { odin } = client({ baseUrl: 'https://h' });
  const error = await caught(odin.http.request(GET, { headers: { authorization: 'Bearer se\ncret' } }));
  expect(inspect(error)).not.toContain('cret');
});
