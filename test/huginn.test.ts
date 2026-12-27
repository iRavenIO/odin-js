// The fetch of the vendor options for a signed-in user, and in the hands of clients that work as the vendors' do.
import { describe, expect, it } from 'vitest';
import type { UserTokens } from '../src/http.js';
import { Huginn, type VendorOptions } from '../src/huginn.js';
import { BASE, client, fake, json, KEY, type Answer } from './saga.js';

const ADDRESS = `${BASE}/huginn/v1/responses`;

function signedIn(answer: Answer) {
  const saga = fake(answer);
  const log: string[] = [];
  let token = 'first';
  const session: UserTokens = {
    token: async () => token,
    after401: async (used) => (log.push(`renew ${used}`), (token = 'second')),
    refuse: (used) => void log.push(`refuse ${used}`),
  };
  const huginn = new Huginn({ base: new URL(BASE), session, timing: { fetch: saga.fetch } });
  const used = () => saga.calls.map((call) => call.headers.get('authorization'));
  return { saga, log, used, fetch: huginn.openai().fetch };
}

describe("a user's token", () => {
  it('is renewed once after a 401, and the call is sent again whole', async () => {
    const { saga, log, used, fetch } = signedIn((call) => (call.headers.get('authorization') === 'Bearer first' ? json(401, {}) : undefined));
    expect((await fetch(ADDRESS, { method: 'POST', body: '{"a":1}' })).status).toBe(200);
    expect(used()).toEqual(['Bearer first', 'Bearer second']);
    expect(saga.calls.map((call) => call.body)).toEqual(['{"a":1}', '{"a":1}']);
    expect(log).toEqual(['renew first']);
  });

  it('that is refused twice ends the session, and the vendor sees the 401', async () => {
    const { log, used, fetch } = signedIn(() => json(401, {}));
    expect((await fetch(ADDRESS, { method: 'POST', body: '{}' })).status).toBe(401);
    expect(used()).toHaveLength(2);
    expect(log).toEqual(['renew first', 'refuse second']);
  });

  it('nothing is sent again under a Retry-After, or when the body is used up', async () => {
    const paused = signedIn(() => json(401, {}, { 'retry-after': '5' }));
    expect((await paused.fetch(ADDRESS, { method: 'POST', body: '{}' })).status).toBe(401);
    expect(paused.used()).toHaveLength(1);
    const { used, fetch } = signedIn(() => json(401, {}));
    const body = new Blob(['{}']).stream();
    const sent = fetch(ADDRESS, { method: 'POST', body, duplex: 'half' } as RequestInit);
    expect(await sent.then((response) => response.status, () => 'failed')).toBe(401);
    expect(used()).toHaveLength(1);
  });
});

// Written after the clients of openai 7.80 and @anthropic-ai/sdk 0.104: the constructor takes these options, a request
// goes to baseURL + path with a header for the key, and `fetch` is called without a `this`.
class Vendor {
  constructor(
    readonly options: VendorOptions & { defaultHeaders?: Record<string, string> },
    readonly keyHeader: (key: string) => Record<string, string>,
  ) {}
  async post(path: string, body: unknown, options: { headers?: Record<string, string>; signal?: AbortSignal } = {}) {
    const headers = new Headers({ ...this.keyHeader(this.options.apiKey), 'content-type': 'application/json', ...this.options.defaultHeaders, ...options.headers });
    const { fetch } = this.options;
    const init: RequestInit = { method: 'POST', headers, body: JSON.stringify(body), signal: options.signal ?? null };
    return (await fetch.call(undefined, this.options.baseURL + path, init)).json() as Promise<unknown>;
  }
}

it('works in the hands of the clients of both vendors', async () => {
  const saga = fake((call) => (call.path.startsWith('/huginn/') ? json(200, { path: call.path }) : undefined));
  const odin = client(saga).forUser('usr_1');
  const openai = new Vendor(odin.huginn.openai(), (key) => ({ authorization: `Bearer ${key}` }));
  const anthropic = new Vendor({ ...odin.huginn.anthropic(), defaultHeaders: { authorization: 'Bearer of-the-environment', cookie: 'a=b' } }, (key) => ({ 'x-api-key': key }));
  const signal = new AbortController().signal;
  await odin.trace('root', async (t) => {
    const headers = odin.huginn.headers({ tags: { feature: 'x' }, noCache: true });
    await expect(openai.post('/responses', { a: 1 }, { headers, signal })).resolves.toEqual({ path: '/huginn/v1/responses' });
    await expect(anthropic.post('/v1/messages', {})).resolves.toEqual({ path: '/huginn/v1/messages' });
    const [one, two] = saga.calls;
    expect(one!.init.signal).toBe(signal);
    expect(one!.body).toBe('{"a":1}');
    expect([one!.headers.get('odin-tag-feature'), one!.headers.get('odin-cache')]).toEqual(['x', 'no-store']);
    for (const call of [one!, two!]) {
      expect(call.headers.get('authorization')).toBe(`Bearer ${KEY}`);
      expect([call.headers.has('x-api-key'), call.headers.has('cookie')]).toEqual([false, false]);
      expect([call.headers.get('odin-user'), call.headers.get('odin-trace-id')]).toEqual(['usr_1', t.traceId]);
    }
  });
});
