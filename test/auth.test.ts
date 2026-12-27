import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { internal, Odin } from '../src/client.js';
import type { Http, Timing } from '../src/http.js';

const CLIENT = 'cli_app';
const APP = 'https://app.example.com';
const GET: Parameters<Http['request']>[0] = { method: 'GET', path: '/odin/v1/things', answer: 'json' };

const open: (() => void)[] = [];
afterEach(() => {
  open.splice(0).forEach((close) => close());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

const jwt = (claims: object) =>
  ['{"alg":"ES256"}', JSON.stringify(claims), 'sig'].map((p) => Buffer.from(p).toString('base64url')).join('.');

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  form: URLSearchParams;
}
type Answer = { status: number; body?: unknown; headers?: Record<string, string> } | 'drop';

/** An installation: refresh tokens work once, and only the last access token is taken. */
async function heimdall() {
  const fake = {
    url: '',
    seen: [] as Seen[],
    refresh: new Set<string>(),
    access: new Set<string>(),
    reused: [] as string[],
    groups: ['grp_a'],
    /** Of the access tokens. */
    audience: ['odin', CLIENT] as unknown,
    nonce: '',
    challenge: '',
    identity: {} as Record<string, unknown>,
    /** Says how the next requests of a route are answered instead. */
    instead: {} as Record<string, Answer | undefined>,
    /** A route waits for its gate. */
    gate: {} as Record<string, Promise<void> | undefined>,
    n: 0,
    of: (route: string) => fake.seen.filter((s) => s.url.startsWith(`/heimdall/${route}`)),
    grants: (type: string) => fake.of('token').filter((s) => s.form.get('grant_type') === type),
    issue() {
      const n = ++fake.n;
      const access = jwt({ sub: 'usr_1', aud: fake.audience, n, groups: fake.groups, attrs: { plan: 'pro' } });
      const refresh = `refresh-${n}-secret`;
      fake.access = new Set([access]);
      fake.refresh.add(refresh);
      return { access_token: access, token_type: 'Bearer', expires_in: 600, refresh_token: refresh, scope: 'openid' };
    },
  };
  const respond = (seen: Seen): Answer => {
    const route = seen.url.split('?')[0]!;
    const set = fake.instead[route];
    if (set) return set;
    if (route === '/heimdall/token') {
      const { form } = seen;
      if (form.get('grant_type') === 'authorization_code') {
        const challenge = createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
        if (challenge !== fake.challenge) return { status: 400, body: { error: 'invalid_grant' } };
        const tokens = fake.issue();
        const identity = {
          iss: `${fake.url}/heimdall`,
          aud: CLIENT,
          sub: 'usr_1',
          exp: Date.now() / 1000 + 600,
          nonce: fake.nonce,
          name: 'Ada',
          ...fake.identity,
        };
        return { status: 200, body: { ...tokens, id_token: jwt(identity) } };
      }
      const token = form.get('refresh_token')!;
      if (!fake.refresh.delete(token)) {
        fake.reused.push(token);
        return { status: 400, body: { error: 'invalid_grant' } };
      }
      return { status: 200, body: fake.issue() };
    }
    if (route === '/heimdall/revoke') {
      fake.refresh.delete(seen.form.get('token')!);
      return { status: 200 };
    }
    const bearer = String(seen.headers.authorization).replace('Bearer ', '');
    if (!fake.access.has(bearer)) return { status: 401, body: { error: { code: 'invalid_token', message: 'no' } } };
    return { status: 200, body: route === '/heimdall/userinfo' ? { sub: 'usr_1', name: 'Ada' } : { ok: true } };
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const seen = {
        method: req.method!,
        url: req.url!,
        headers: req.headers,
        form: new URLSearchParams(Buffer.concat(chunks).toString()),
      };
      fake.seen.push(seen);
      await fake.gate[seen.url.split('?')[0]!];
      const answer = respond(seen);
      if (answer === 'drop') return void req.socket.destroy();
      res.writeHead(answer.status, answer.headers).end(JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  open.push(() => {
    server.closeAllConnections();
    server.close();
  });
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

class Store {
  data = new Map<string, string>();
  writes: string[] = [];
  getItem = (key: string) => this.data.get(key) ?? null;
  setItem = (key: string, value: string) => {
    this.writes.push(value);
    this.data.set(key, value);
  };
  removeItem = (key: string) => void this.data.delete(key);
  clone() {
    const copy = new Store();
    copy.data = new Map(this.data);
    return copy;
  }
  refresh = () => [...this.data].find(([key]) => key.startsWith('odin.refresh.'))?.[1];
  pending = () => [...this.data].find(([key]) => key.startsWith('odin.signin.'))?.[1];
}

/** The locks of one browser: every tab sees the same names. */
function lockManager() {
  const held = new Set<string>();
  return {
    async request(name: string, _options: unknown, run: (lock: object | null) => unknown) {
      if (held.has(name)) return run(null);
      held.add(name);
      try {
        return await run({});
      } finally {
        held.delete(name);
      }
    },
  };
}

/** A tab: what the library uses of `window`. */
function tab(address: string, storage = new Store(), locks = lockManager()) {
  const page = {
    location: new URL(address) as URL & { assign(url: string): void },
    assigned: [] as string[],
    history: {
      state: null,
      replaced: [] as string[],
      replaceState(_state: unknown, _title: string, to: string) {
        this.replaced.push(to);
        const next = new URL(to, page.location.href);
        if (next.origin !== page.location.origin) throw new Error('another origin');
        page.location.href = next.href;
      },
    },
    sessionStorage: storage,
    localStorage: new Store(),
    navigator: { locks },
    addEventListener() {},
  };
  page.location.assign = (url) => void page.assigned.push(url);
  vi.stubGlobal('window', page);
  vi.stubGlobal('localStorage', page.localStorage);
  return page;
}

type Fake = Awaited<ReturnType<typeof heimdall>>;

function client(fake: Fake, timing: Partial<Timing> = {}, scopes?: string[]) {
  const sleep = async () => {};
  return new Odin({ baseUrl: fake.url, clientId: CLIENT, scopes, [internal]: { timing: { sleep, ...timing } } });
}

/** The first half: the user leaves for Heimdall from `from`. */
async function leave(fake: Fake, from = `${APP}/notes?q=1#top`, returnTo?: string, scopes?: string[]) {
  const first = tab(from);
  await client(fake, {}, scopes).auth.signIn(returnTo);
  const to = new URL(first.assigned[0]!);
  fake.nonce = to.searchParams.get('nonce')!;
  fake.challenge = to.searchParams.get('code_challenge')!;
  return { to, storage: first.sessionStorage, state: to.searchParams.get('state')! };
}

/** The second half: the page that Heimdall sends the user back to. */
function back(fake: Fake, storage: Store, query: string, timing?: Partial<Timing>) {
  const page = tab(`${APP}/callback?${query}`, storage);
  const odin = client(fake, timing);
  return { page, odin };
}

async function signedIn(fake: Fake, timing?: Partial<Timing>) {
  const { storage, state } = await leave(fake);
  const { page, odin } = back(fake, storage, `code=the-code&state=${state}`, timing);
  await odin.auth.ready();
  return { page, odin, storage };
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable('no error'),
    (error: unknown) => error as Error & { code?: string },
  );

/** A clock that the test moves. */
function clock() {
  let now = Date.now();
  return { timing: { now: () => now }, pass: (seconds: number) => void (now += seconds * 1000) };
}

describe('the code flow', () => {
  it('asks for the scopes of the application too, each once', async () => {
    const fake = await heimdall();
    const { to } = await leave(fake, undefined, undefined, ['huginn.call', 'openid', 'huginn.call']);
    expect(to.searchParams.get('scope')).toBe('openid profile email offline_access huginn.call');
  });

  it('refuses a scope of the wrong form, and too many', () => {
    const make = (scopes: unknown) => () => new Odin({ baseUrl: APP, clientId: CLIENT, scopes: scopes as string[] });
    for (const wrong of ['', 'a b', 'Huginn.call', 'huginn-call', 'a,b', 'a'.repeat(65), 1, null]) {
      expect(make([wrong]), String(wrong)).toThrow(TypeError);
    }
    expect(make('huginn.call')).toThrow(TypeError);
    const many = Array.from({ length: 17 }, (_, i) => `s${i}`);
    expect(make(many)).toThrow(TypeError);
    expect(make(many.slice(1))).not.toThrow();
    expect(make(['a'.repeat(64)])).not.toThrow();
  });

  it('asks for a code with PKCE, state and nonce, and takes the callback', async () => {
    const fake = await heimdall();
    const { to, storage, state } = await leave(fake);
    expect(to.origin + to.pathname).toBe(`${fake.url}/heimdall/authorize`);
    const { code_challenge, state: s, nonce, ...rest } = Object.fromEntries(to.searchParams);
    expect(rest).toEqual({
      client_id: CLIENT,
      redirect_uri: `${APP}/callback`,
      response_type: 'code',
      scope: 'openid profile email offline_access',
      code_challenge_method: 'S256',
    });
    for (const value of [code_challenge, s, nonce]) expect(value).toMatch(/^[\w-]{43}$/);
    expect(s).not.toBe(nonce);
    const { verifier } = JSON.parse(storage.pending()!);
    expect(to.href).not.toContain(verifier);

    const { page, odin } = back(fake, storage, `code=the-code&state=${state}`);
    // Before anything is awaited.
    expect(page.location.href).toBe(`${APP}/callback`);
    await expect(odin.auth.ready()).resolves.toEqual({
      id: 'usr_1',
      name: 'Ada',
      groups: ['grp_a'],
      attributes: { plan: 'pro' },
    });
    expect(page.location.href).toBe(`${APP}/notes?q=1#top`);
    expect(page.history.replaced).toEqual(['/callback', '/notes?q=1#top']);
    expect(storage.pending()).toBeUndefined();
    const sent = fake.grants('authorization_code');
    expect(sent).toHaveLength(1);
    expect(Object.fromEntries(sent[0]!.form)).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: `${APP}/callback`,
      code_verifier: verifier,
      client_id: CLIENT,
    });
  });

  it('a callback with another state, or that nothing asked for, is refused and uses up the sign-in', async () => {
    const fake = await heimdall();
    const { storage, state } = await leave(fake);
    for (const query of ['code=the-code&state=forged', `code=the-code&state=${state}`]) {
      const { page, odin } = back(fake, storage, query);
      await expect(odin.auth.ready()).rejects.toThrow('No sign-in of this tab waits');
      expect(page.location.search).toBe('');
      expect(storage.pending()).toBeUndefined();
    }
    expect(fake.seen).toEqual([]);
  });

  it('a refusal uses up the sign-in too, and tells nothing of the address', async () => {
    const fake = await heimdall();
    const { storage, state } = await leave(fake);
    const { page, odin } = back(fake, storage, `error=access_denied&error_description=planted&state=${state}`);
    const error = await failure(odin.auth.ready());
    expect(error.code).toBe('access_denied');
    expect(inspect(error)).not.toContain('planted');
    expect(storage.pending()).toBeUndefined();
    expect(page.location.search).toBe('');
    expect(fake.seen).toEqual([]);
  });

  it('a code that the server refuses leaves nothing behind', async () => {
    const fake = await heimdall();
    const { storage, state } = await leave(fake);
    fake.challenge = 'another';
    const { odin } = back(fake, storage, `code=the-code&state=${state}`);
    await expect(odin.auth.ready()).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(storage.pending()).toBeUndefined();
    expect(storage.refresh()).toBeUndefined();
    expect(odin.auth.user).toBeUndefined();
  });

  it.each([
    ['issuer', { iss: 'https://evil.example/heimdall' }],
    ['audience', { aud: 'cli_other' }],
    ['audience', { aud: [CLIENT, 'cli_other'] }],
    ['audience', { azp: 'cli_other' }],
    ['expiry', { exp: Date.now() / 1000 - 120 }],
    ['expiry', { exp: undefined }],
    ['nonce', { nonce: 'another' }],
    ['nonce', { nonce: undefined }],
    ['subject', { sub: 'usr_2' }],
  ])('an identity token with a wrong %s is refused: %o', async (what, identity) => {
    const fake = await heimdall();
    const { storage, state } = await leave(fake);
    fake.identity = identity;
    const { odin } = back(fake, storage, `code=the-code&state=${state}`);
    await expect(odin.auth.ready()).rejects.toThrow(`The identity token was refused: ${what}`);
    expect(storage.refresh()).toBeUndefined();
    expect(odin.auth.user).toBeUndefined();
    // The session that came with it is ended.
    expect(fake.of('revoke').map((s) => s.form.get('token'))).toEqual(['refresh-1-secret']);
  });

  it.each([
    'https://evil.example/x',
    '//evil.example/x',
    '/\\evil.example',
    '/\t/evil.example',
    '/.//evil.example',
    'javascript:alert(1)',
    '/notes\\x',
    '/callback?code=again',
  ])('the return path is one of this origin: %j', async (returnTo) => {
    const fake = await heimdall();
    const { storage, state } = await leave(fake, `${APP}/notes`, returnTo);
    expect(JSON.parse(storage.pending()!).path).toBe('/');
    // And what was changed in storage since is not used either.
    const [key, value] = [...storage.data].find(([k]) => k.startsWith('odin.signin.'))!;
    storage.data.set(key, JSON.stringify({ ...JSON.parse(value), path: returnTo }));
    const { page, odin } = back(fake, storage, `code=the-code&state=${state}`);
    await odin.auth.ready();
    expect(page.location.href).toBe(`${APP}/`);
  });

  it('a redirectUri of another origin is refused', () => {
    tab(`${APP}/`);
    expect(
      () => new Odin({ baseUrl: 'https://odin.example.com', clientId: CLIENT, redirectUri: 'https://evil.example/c' }),
    ).toThrow('redirectUri');
  });

  it('a code on another page of the application is left alone', async () => {
    const fake = await heimdall();
    const page = tab(`${APP}/other-provider?code=theirs&state=x`);
    await client(fake).auth.ready();
    expect(page.location.search).toBe('?code=theirs&state=x');
  });
});

describe('the audience of an access token', () => {
  // Heimdall writes ["odin", <client id>]. A token of another application has "odin" too.
  const wrong: [string, unknown][] = [
    ['another application', ['odin', 'cli_other']],
    ['the platform alone', ['odin']],
    ['this application without the platform', [CLIENT]],
    ['no audience', undefined],
    ['an empty list', []],
    ['a text, as in an identity token', CLIENT],
    ['a text that holds both', `odin ${CLIENT}`],
    ['null', null],
    ['a list with something that is no text', ['odin', CLIENT, 1]],
  ];

  it.each(wrong)('is checked at the sign-in: %s', async (_name, audience) => {
    const fake = await heimdall();
    const { storage, state } = await leave(fake);
    fake.audience = audience;
    const { odin } = back(fake, storage, `code=the-code&state=${state}`);
    const error = await failure(odin.auth.ready());
    expect(error.message).toBe('The access token was refused: audience');
    expect(inspect(error)).not.toMatch(/eyJ|secret|cli_other/);
    expect(odin.auth.user).toBeUndefined();
    expect(storage.writes.join()).not.toContain('refresh-');
    await odin.http.request(GET).catch(() => {});
    expect(fake.seen.every((s) => s.headers.authorization === undefined)).toBe(true);
    expect(fake.of('revoke').map((s) => s.form.get('token'))).toEqual(['refresh-1-secret']);
  });

  it.each(wrong)('is checked at a renewal: %s', async (_name, audience) => {
    const fake = await heimdall();
    const time = clock();
    const { odin, storage } = await signedIn(fake, time.timing);
    const before = fake.seen.length;
    fake.audience = audience;
    // Near its end, where the old token would still work.
    time.pass(580);
    const error = await failure(odin.http.request(GET));
    expect(error.message).toBe('The access token was refused: audience');
    // The old refresh token is used up and the new one is not ours: nobody is signed in.
    expect(odin.auth.user).toBeUndefined();
    expect(storage.refresh()).toBeUndefined();
    expect(storage.writes.join()).not.toContain('refresh-2');
    expect(fake.of('revoke').map((s) => s.form.get('token'))).toEqual(['refresh-2-secret']);
    expect(fake.seen.slice(before).every((s) => s.headers.authorization === undefined)).toBe(true);
  });

  it('may hold more than one application', async () => {
    const fake = await heimdall();
    fake.audience = ['cli_other', CLIENT, 'odin'];
    const { odin } = await signedIn(fake);
    expect(odin.auth.user?.id).toBe('usr_1');
  });
});

it('a 401 with a Retry-After: the call goes out again no sooner, and not at all after a long one', async () => {
  for (const [after, waits] of [['7', [7000]], ['11', []]] as const) {
    const fake = await heimdall();
    const slept: number[] = [];
    const { odin } = await signedIn(fake, { sleep: async (ms) => void slept.push(ms) });
    fake.access.clear();
    fake.instead['/odin/v1/things'] = { status: 401, headers: { 'retry-after': after } };
    const error = await failure(odin.http.request(GET));
    expect(error).toMatchObject({ status: 401 });
    expect(slept).toEqual(waits);
    expect(fake.seen.filter((s) => s.url === '/odin/v1/things')).toHaveLength(waits.length + 1);
  }
});

describe('the tokens', () => {
  it('RefreshTokenOnlyInSessionStorage', async () => {
    const fake = await heimdall();
    const time = clock();
    const { page, odin, storage } = await signedIn(fake, time.timing);
    await odin.http.request(GET);
    time.pass(600);
    await odin.http.request(GET);
    expect(storage.refresh()).toBe('refresh-2-secret');
    for (const access of [...fake.access, fake.of('userinfo')[0]?.headers.authorization ?? 'eyJ']) {
      expect(storage.writes.join()).not.toContain(access.replace('Bearer ', ''));
    }
    expect(storage.writes.join()).not.toContain('eyJ');
    expect([...storage.data.keys()].map((k) => k.split('.')[1]).sort()).toEqual(['refresh', 'tab']);
    expect(page.localStorage.writes).toEqual([]);
    expect(inspect([odin, odin.auth], { depth: 5 })).not.toMatch(/eyJ|secret/);
  });

  it('OneRenewalForManyCalls', async () => {
    const fake = await heimdall();
    const time = clock();
    const { odin } = await signedIn(fake, time.timing);
    const second = client(fake, time.timing);
    const calls = () => Promise.all([odin, second, odin, second, odin].map((o) => o.http.request(GET)));

    // Near the end of the access token.
    time.pass(580);
    await calls();
    expect(fake.grants('refresh_token')).toHaveLength(1);

    // Refused by a route: many 401 at once.
    fake.access.clear();
    await calls();
    expect(fake.grants('refresh_token')).toHaveLength(2);
    expect(fake.reused).toEqual([]);
  });

  it('a 401 that arrives after another call has renewed does not renew again', async () => {
    const fake = await heimdall();
    const { odin } = await signedIn(fake);
    let release = () => {};
    fake.gate['/odin/v1/slow'] = new Promise((resolve) => (release = resolve));
    const slow = odin.http.request({ ...GET, path: '/odin/v1/slow' });
    await vi.waitFor(() => expect(fake.seen.some((s) => s.url === '/odin/v1/slow')).toBe(true));
    fake.access.clear();
    await odin.http.request(GET);
    release();
    await slow;
    expect(fake.grants('refresh_token')).toHaveLength(1);
  });

  it('a call is sent again once only, also when the new token was replaced meanwhile', async () => {
    const fake = await heimdall();
    const { odin } = await signedIn(fake);
    const slow = () => fake.seen.filter((s) => s.url === '/odin/v1/slow').length;
    const gate = (route: string) => {
      let release = () => {};
      fake.gate[route] = new Promise((resolve) => (release = resolve));
      return release;
    };
    fake.instead['/odin/v1/slow'] = { status: 401 };
    const renewal = gate('/heimdall/token');
    const call = failure(odin.http.request({ ...GET, path: '/odin/v1/slow' }));
    await vi.waitFor(() => expect(fake.grants('refresh_token')).toHaveLength(1));
    const retry = gate('/odin/v1/slow');
    renewal();
    await vi.waitFor(() => expect(slow()).toBe(2));
    fake.access.clear();
    await odin.http.request(GET);
    retry();
    await expect(call).resolves.toMatchObject({ status: 401 });
    expect(slow()).toBe(2);
    expect(odin.auth.user?.id).toBe('usr_1');
  });

  it('a reload renews once and finds the name again', async () => {
    const fake = await heimdall();
    const { storage } = await signedIn(fake);
    tab(`${APP}/`, storage);
    const odin = client(fake);
    await Promise.all([odin.auth.ready(), odin.http.request(GET), odin.http.request(GET)]);
    expect(odin.auth.user?.name).toBe('Ada');
    expect(fake.grants('refresh_token')).toHaveLength(1);
  });

  it('a copied tab does not use the copied refresh token, and the first keeps its session', async () => {
    const fake = await heimdall();
    const locks = lockManager();
    const { storage, state } = await leave(fake);
    tab(`${APP}/callback?code=c&state=${state}`, storage, locks);
    const time = clock();
    const first = client(fake, time.timing);
    await first.auth.ready();

    tab(`${APP}/`, storage.clone(), locks);
    const copy = client(fake);
    await expect(copy.auth.ready()).resolves.toBeUndefined();
    expect(fake.grants('refresh_token')).toHaveLength(0);
    await copy.auth.signOut();
    expect(fake.of('revoke')).toHaveLength(0);

    time.pass(600);
    await first.http.request(GET);
    expect(fake.reused).toEqual([]);
    expect(first.auth.user?.id).toBe('usr_1');
  });

  it('a renewal that the network fails keeps the session', async () => {
    const fake = await heimdall();
    const time = clock();
    const { odin, storage } = await signedIn(fake, time.timing);
    const changes: unknown[] = [];
    odin.auth.onChange((user) => changes.push(user));
    for (const answer of ['drop', { status: 503 }, { status: 429 }] as const) {
      fake.instead['/heimdall/token'] = answer;
      time.pass(600);
      const before = fake.grants('refresh_token').length;
      await expect(odin.http.request(GET)).rejects.toThrow(/Heimdall/);
      // Tried once: a second try would use the token twice.
      expect(fake.grants('refresh_token')).toHaveLength(before + 1);
      expect(storage.refresh()).toBe('refresh-1-secret');
    }
    expect(changes).toEqual([]);
    fake.instead = {};
    await odin.http.request(GET);
    expect(storage.refresh()).toBe('refresh-2-secret');
  });

  it('an access token that still works is used while the renewal fails', async () => {
    const fake = await heimdall();
    const time = clock();
    const { odin } = await signedIn(fake, time.timing);
    fake.instead['/heimdall/token'] = 'drop';
    time.pass(580);
    await expect(odin.http.request(GET)).resolves.toEqual({ ok: true });
  });

  it('a refused renewal ends the session and tells onChange', async () => {
    const fake = await heimdall();
    const time = clock();
    const { page, odin, storage } = await signedIn(fake, time.timing);
    const changes: unknown[] = [];
    odin.auth.onChange((user) => changes.push(user));
    fake.refresh.clear();
    time.pass(600);
    await expect(odin.http.request(GET)).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(changes).toEqual([undefined]);
    expect(storage.refresh()).toBeUndefined();
    expect(odin.auth.user).toBeUndefined();
    await odin.auth.signIn();
    expect(new URL(page.assigned.at(-1)!).searchParams.get('prompt')).toBe('login');
  });

  it('a second 401 ends the session', async () => {
    const fake = await heimdall();
    const { odin, storage } = await signedIn(fake);
    fake.instead['/odin/v1/things'] = { status: 401 };
    await expect(odin.http.request(GET)).rejects.toMatchObject({ status: 401 });
    expect(fake.of('token').length).toBe(2);
    expect(fake.seen.filter((s) => s.url === '/odin/v1/things')).toHaveLength(2);
    expect(odin.auth.user).toBeUndefined();
    expect(storage.refresh()).toBeUndefined();
  });

  it('a token goes only to the installation, never in an address, and no redirect is followed', async () => {
    const fake = await heimdall();
    const other = await heimdall();
    const time = clock();
    const sent: string[] = [];
    const { odin } = await signedIn(fake, {
      ...time.timing,
      fetch: (url, init) => {
        sent.push(url.href);
        return fetch(url, init);
      },
    });
    for (const route of ['/odin/v1/things', '/heimdall/token', '/heimdall/revoke', '/heimdall/userinfo']) {
      fake.instead[route] = { status: 307, headers: { location: `${other.url}${route}` } };
    }
    await expect(odin.http.request(GET)).rejects.toMatchObject({ status: expect.any(Number) });
    time.pass(600);
    await expect(odin.http.request(GET)).rejects.toThrow();
    await odin.auth.signOut();
    expect(other.seen).toEqual([]);
    for (const url of sent) {
      expect(new URL(url).origin).toBe(fake.url);
      expect(url).not.toMatch(/eyJ|secret|the-code/);
    }
  });

  it('no token, code or verifier is in an error or on the console', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level));
    const fake = await heimdall();
    const { storage, state } = await leave(fake);
    const { verifier } = JSON.parse(storage.pending()!);
    const echo = `the-code ${verifier} refresh-1-secret`;
    fake.instead['/heimdall/token'] = { status: 400, body: { error: echo, error_description: echo } };
    const { odin } = back(fake, storage, `code=the-code&state=${state}`);
    const errors = [await failure(odin.auth.ready())];
    fake.instead = {};
    const time = clock();
    const again = await signedIn(fake, time.timing);
    time.pass(600);
    fake.instead['/heimdall/token'] = { status: 200, body: { access_token: 'eyJ.secret' } };
    errors.push(await failure(again.odin.http.request(GET)));
    for (const error of errors) {
      expect(inspect(error, { depth: 5 }) + error.stack).not.toMatch(new RegExp(`the-code|secret|eyJ|${verifier}`));
    }
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

describe('the end of a session and its news', () => {
  it('SignOut_Revokes', async () => {
    const fake = await heimdall();
    const { page, odin, storage } = await signedIn(fake);
    await odin.auth.signOut();
    expect(fake.of('revoke').map((s) => Object.fromEntries(s.form))).toEqual([
      { token: 'refresh-1-secret', client_id: CLIENT },
    ]);
    expect(storage.refresh()).toBeUndefined();
    expect(storage.pending()).toBeUndefined();
    expect(odin.auth.user).toBeUndefined();
    const out = new URL(page.assigned.at(-1)!);
    expect(out.origin + out.pathname).toBe(`${fake.url}/heimdall/logout`);
    expect(Object.fromEntries(out.searchParams)).toEqual({ client_id: CLIENT, post_logout_redirect_uri: `${APP}/` });
    await odin.http.request(GET).catch(() => {});
    expect(fake.seen.at(-1)!.headers.authorization).toBeUndefined();
  });

  it.each(['drop', { status: 503 }] as const)('sign-out forgets all when revoking gets %o', async (answer) => {
    const fake = await heimdall();
    const { page, odin, storage } = await signedIn(fake);
    fake.instead['/heimdall/revoke'] = answer;
    await odin.auth.signOut();
    expect(storage.refresh()).toBeUndefined();
    expect(odin.auth.user).toBeUndefined();
    expect(page.assigned.at(-1)).toContain('/heimdall/logout');
  });

  it('sign-out revokes the token of a renewal that is on its way, and takes nothing from it', async () => {
    const fake = await heimdall();
    const time = clock();
    const { odin, storage } = await signedIn(fake, time.timing);
    let release = () => {};
    fake.gate['/heimdall/token'] = new Promise((resolve) => (release = resolve));
    time.pass(600);
    const call = odin.http.request(GET).catch(() => {});
    await vi.waitFor(() => expect(fake.grants('refresh_token')).toHaveLength(1));
    const out = odin.auth.signOut();
    await vi.waitFor(() => expect(odin.auth.user).toBeUndefined());
    expect(storage.refresh()).toBeUndefined();
    release();
    await Promise.all([call, out]);
    expect(fake.of('revoke').map((s) => s.form.get('token'))).toEqual(['refresh-2-secret']);
    expect(storage.refresh()).toBeUndefined();
    expect(odin.auth.user).toBeUndefined();
  });

  it('sign-out during the callback revokes what the callback brings', async () => {
    const fake = await heimdall();
    const { storage, state } = await leave(fake);
    let release = () => {};
    fake.gate['/heimdall/token'] = new Promise((resolve) => (release = resolve));
    const { odin } = back(fake, storage, `code=c&state=${state}`);
    await vi.waitFor(() => expect(fake.grants('authorization_code')).toHaveLength(1));
    await odin.auth.signOut();
    release();
    await odin.auth.ready();
    expect(fake.of('revoke').map((s) => s.form.get('token'))).toEqual(['refresh-1-secret']);
    expect(storage.refresh()).toBeUndefined();
    expect(odin.auth.user).toBeUndefined();
  });

  it('OnChange_Fires', async () => {
    const fake = await heimdall();
    const time = clock();
    const { storage, state } = await leave(fake);
    const { odin } = back(fake, storage, `code=c&state=${state}`, time.timing);
    const changes: (string[] | undefined)[] = [];
    const stop = odin.auth.onChange((user) => changes.push(user && [...user.groups]));
    odin.auth.onChange(() => {
      throw new Error('of the application');
    });
    await odin.auth.ready();
    expect(changes).toEqual([['grp_a']]);
    // A renewal that changes nothing is no news.
    time.pass(600);
    await odin.http.request(GET);
    expect(changes).toHaveLength(1);
    fake.groups = ['grp_b'];
    time.pass(600);
    await odin.http.request(GET);
    await odin.auth.signOut();
    expect(changes).toEqual([['grp_a'], ['grp_b'], undefined]);
    stop();
  });
});

describe('outside a browser', () => {
  it('importing the package touches neither window nor storage', async () => {
    let touched = 0;
    for (const name of ['window', 'sessionStorage', 'localStorage', 'document', 'location']) {
      Object.defineProperty(globalThis, name, { configurable: true, get: () => void touched++ });
      open.push(() => Reflect.deleteProperty(globalThis, name));
    }
    vi.resetModules();
    await import('../src/index.js');
    expect(touched).toBe(0);
  });

  it('a client with a clientId works on a server, and sign-in says what it needs', async () => {
    const fake = await heimdall();
    const odin = client(fake);
    await expect(odin.auth.ready()).resolves.toBeUndefined();
    expect(odin.auth.user).toBeUndefined();
    await expect(odin.auth.signIn()).rejects.toThrow('needs a browser');
    await odin.http.request(GET).catch(() => {});
    expect(fake.seen.map((s) => s.headers.authorization)).toEqual([undefined]);
  });
});
