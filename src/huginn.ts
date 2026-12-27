// The options that lead a model vendor's own client library to the gateway of the installation.
import type { HttpSettings } from './http.js';
import type { Pairs } from './trace/trace.js';

/** Options for the constructor of a vendor's client. No key stands in them: `fetch` adds the credential itself. */
export interface VendorOptions {
  baseURL: string;
  /** A placeholder. The vendor's library wants one, and `fetch` takes it out again. */
  apiKey: string;
  /** Sends a request with the client's credential, its user, and the headers of the trace that runs now. */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Only in a browser, where the vendor's library refuses to run without it. It sees no key there. */
  dangerouslyAllowBrowser?: true;
}

/** What one model call can say to the gateway. */
export interface CallOptions {
  /** At most 8. A name is 1 to 32 of `a-z0-9_`, a value at most 64 characters. */
  tags?: Pairs | undefined;
  /** Neither read nor write the cache for this call. */
  noCache?: boolean | undefined;
  /** Keep less of this call than the gateway would: only its facts, or nothing. */
  trace?: 'facts' | 'off' | undefined;
}

export class Huginn {
  readonly #settings: HttpSettings;

  constructor(settings: HttpSettings) {
    this.#settings = settings;
  }

  /** Options for the client of the package `openai`: `new OpenAI(odin.huginn.openai())`. */
  openai(): VendorOptions {
    return this.#options('/huginn/v1');
  }

  /** Options for the client of the package `@anthropic-ai/sdk`: `new Anthropic(odin.huginn.anthropic())`. */
  anthropic(): VendorOptions {
    return this.#options('/huginn');
  }

  /** The headers that say this for one call, through a vendor's client or `raw`. */
  headers({ tags = {}, noCache, trace }: CallOptions = {}): Record<string, string> {
    const headers: Record<string, string> = {};
    const names = Object.keys(tags);
    if (names.length > 8) throw new TypeError('a call takes at most 8 tags');
    for (const name of names) {
      const value = String(tags[name]);
      // The gateway refuses the call for one wrong tag. The message holds no value.
      if (!/^[a-z0-9_]{1,32}$/.test(name)) throw new TypeError('not the name of a tag: 1 to 32 of a-z0-9_');
      if (!/^[\x20-\x7e]{1,64}$/.test(value)) throw new TypeError(`not the value of a tag: ${name}`);
      headers[`odin-tag-${name}`] = value;
    }
    if (noCache) headers['odin-cache'] = 'no-store';
    if (trace !== undefined) {
      if (trace !== 'facts' && trace !== 'off') throw new TypeError('trace is facts or off');
      headers['odin-trace'] = trace;
    }
    return headers;
  }

  #options(path: string): VendorOptions {
    const { base, key, session } = this.#settings;
    if (key === undefined && session === undefined) {
      throw new Error('A vendor client needs a key, or in a browser a client with clientId whose user signs in');
    }
    return {
      baseURL: base.href.replace(/\/+$/, '') + path,
      apiKey: 'added-by-odin',
      fetch: (input, init) => this.#send(input, init),
      ...(typeof (globalThis as { window?: unknown }).window === 'undefined' ? {} : { dangerouslyAllowBrowser: true as const }),
    };
  }

  async #send(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const { base, key, user, session, timing, mark } = this.#settings;
    const prefix = base.pathname.replace(/\/+$/, '');
    if (input instanceof Request) {
      const request = new Request(input, init);
      const { method, signal, headers } = request;
      const body = ['GET', 'HEAD'].includes(method) ? {} : { body: new Uint8Array(await request.arrayBuffer()) };
      init = { ...init, method, signal, headers, ...body };
      input = request.url;
    }
    const url = URL.canParse(input) ? new URL(input) : undefined;
    // The credential goes to the models of this installation and nowhere else, whatever the vendor's library asks for.
    if (!url || url.origin !== base.origin || !url.pathname.startsWith(`${prefix}/huginn/`) || url.username || url.password) {
      throw new TypeError('not an address of the models of the installation');
    }

    const headers = new Headers(init.headers);
    // A placeholder, or a key of the vendor from a variable of the environment.
    for (const name of ['authorization', 'x-api-key', 'cookie']) headers.delete(name);
    if (user !== undefined) headers.set('odin-user', user);
    mark?.(url.pathname.slice(prefix.length), headers, init.body);
    let token = key ?? (await session?.token());
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);

    const go = timing?.fetch ?? ((to: URL, options: RequestInit) => fetch(to, options));
    // A redirect is not followed, so the credential stays with this origin.
    const send = () => go(url, { ...init, headers, redirect: 'manual' });
    const response = await send();
    if (response.status !== 401 || key !== undefined || token === undefined || !session) return response;
    const body: unknown = init.body;
    const stream = typeof body === 'object' && body !== null && (Symbol.asyncIterator in body || 'getReader' in body);
    // No renewal under a Retry-After, and no second sending of a body that is used up.
    if (stream || response.headers.has('retry-after')) return response;
    const next = await session.after401(token).catch(() => undefined);
    if (next === undefined) return response;
    await response.body?.cancel().catch(() => {});
    token = next;
    headers.set('authorization', `Bearer ${token}`);
    const second = await send();
    if (second.status === 401) session.refuse(token);
    return second;
  }
}
