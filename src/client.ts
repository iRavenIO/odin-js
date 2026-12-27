import { admin, type Admin } from './admin.js';
import { Auth, session } from './auth/auth.js';
import { createHttp, type Http, type HttpSettings, type Timing } from './http.js';
import { Huginn } from './huginn.js';
import { Prompts } from './prompts.js';
import { Space } from './space.js';
import { mark, present, type Place } from './trace/context.js';
import { Queue, type Stats } from './trace/queue.js';
import {
  runSpan,
  runTrace,
  scoreBody,
  wrap,
  type Capture,
  type ScoreName,
  type ScoreValue,
  type Span,
  type SpanOptions,
  type TracedOptions,
  type TraceOptions,
  type Tracer,
} from './trace/trace.js';

/** How the tests give a client its waits, and how `forUser` hands on what is shared. Not part of the package. */
export const internal: unique symbol = Symbol('odin.internal');

export interface OdinOptions {
  /** The installation's address. Default: ODIN_BASE_URL. */
  baseUrl?: string | undefined;
  /** A server's key. Default, when there is no clientId: ODIN_KEY. */
  key?: string | undefined;
  /** The client of an application on a user's device. */
  clientId?: string | undefined;
  /** Where Heimdall sends the user back, as registered. Default: `/callback` of this origin. */
  redirectUri?: string | undefined;
  /** Where Heimdall goes after a sign-out, as registered. Default: `/` of this origin. */
  postLogoutRedirectUri?: string | undefined;
  /** Scopes to ask for at sign-in besides openid, profile, email and offline_access, such as `huginn.call`. */
  scopes?: readonly string[] | undefined;
  /** Accept a key in a browser, where every visitor can read it. */
  dangerouslyAllowBrowserKey?: boolean | undefined;
  /**
   * `facts`: this client and those of its `forUser` send no input, output, file or comment in traces and scores, and
   * each of their model calls asks the gateway to keep none. It holds in every environment and nothing takes it back.
   * A function of `raw` that writes to Saga still sends what it is given. Default: `content`, which sends what the
   * program sets as `input` and `output`, and nothing by itself.
   */
  capture?: Capture | undefined;
  [internal]?: { timing?: Partial<Timing> | undefined; user?: string | undefined; queue?: Queue } | undefined;
}

// Visible ASCII without spaces: what a header takes unchanged.
const TOKEN = /^[\x21-\x7e]+$/;

const environment = (name: 'ODIN_BASE_URL' | 'ODIN_KEY'): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name] || undefined;

function address(value: string | undefined): URL {
  if (!value) throw new TypeError('Odin needs baseUrl, or the variable ODIN_BASE_URL');
  // No message here holds the address: it may carry a password.
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError('baseUrl is not an address');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('baseUrl must be an http or https address without credentials, query or fragment');
  }
  return url;
}

export class Odin {
  readonly baseUrl: string;
  readonly clientId: string | undefined;
  /** What the functions of `raw` call. */
  readonly http: Http;
  /** The sign-in of a user in a browser. */
  readonly auth: Auth;
  /** Model calls through a vendor's own client library. */
  readonly huginn: Huginn;
  readonly prompts: Prompts;
  /** Management, for servers. */
  readonly admin: Admin;
  // Private, so that no print or serialisation of the client shows the key.
  readonly #options: OdinOptions;
  readonly #settings: HttpSettings;
  readonly #tracer: Tracer;

  constructor(options: OdinOptions = {}) {
    const base = address(options.baseUrl ?? environment('ODIN_BASE_URL'));
    const key = options.key ?? (options.clientId === undefined ? environment('ODIN_KEY') : undefined);
    if (key !== undefined) {
      if (typeof (globalThis as { window?: unknown }).window !== 'undefined' && !options.dangerouslyAllowBrowserKey) {
        throw new Error(
          'Odin refuses a key in a browser: every visitor of the page could read it and use it. ' +
            'Use clientId and sign the user in, or set dangerouslyAllowBrowserKey.',
        );
      }
      if (!TOKEN.test(key)) throw new TypeError('the key is empty or holds a space, a line break or another such character');
    }
    const { capture } = options;
    if (capture !== undefined && capture !== 'content' && capture !== 'facts') throw new TypeError('capture is content or facts');
    this.baseUrl = base.href.replace(/\/+$/, '');
    this.clientId = options.clientId;
    const { timing, user, queue } = options[internal] ?? {};
    this.auth = new Auth(
      options.clientId === undefined || key !== undefined
        ? undefined
        : {
            baseUrl: this.baseUrl,
            clientId: options.clientId,
            redirectUri: options.redirectUri,
            postLogoutRedirectUri: options.postLogoutRedirectUri,
            scopes: options.scopes,
            timing: { fetch: (url, init) => fetch(url, init), now: Date.now, ...timing },
          },
    );
    const place: Place = { base: this.baseUrl, key, user, facts: capture === 'facts' };
    this.#settings = {
      base, key, user, session: this.auth[session], timing,
      mark: (path, headers, body) => mark(place, path, headers, body),
    };
    this.http = createHttp(this.#settings);
    this.huginn = new Huginn(this.#settings);
    this.prompts = new Prompts(this.http, place, timing?.now);
    this.admin = admin(this.http);
    this.#tracer = { place, clean: { key }, queue: queue ?? new Queue(this.#settings) };
    this.#options = { ...options, baseUrl: this.baseUrl, key, [internal]: { timing, user, queue: this.#tracer.queue } };
  }

  /** The files, tables, collections and memory of the client's user, or of another space by its id. Asks nothing yet. */
  space(id = 'me'): Space {
    return new Space(this.#settings, this.http, id);
  }

  /** The same client, acting for a user. The key needs the scope act_for_user. Both share what waits to be sent. */
  forUser(userId: string): Odin {
    if (!TOKEN.test(userId)) throw new TypeError('not a user id');
    return new Odin({ ...this.#options, [internal]: { ...this.#options[internal], user: userId } });
  }

  /**
   * Runs the function as the first block of a new trace and gives back what it returns. The block ends with the
   * promise that the function returns, or else when it returns. What goes wrong with the trace never changes what the
   * function does.
   */
  trace<T>(name: string, fn: (span: Span) => T): T;
  trace<T>(name: string, options: TraceOptions, fn: (span: Span) => T): T;
  trace<T>(name: string, options: TraceOptions | ((span: Span) => T), fn?: (span: Span) => T): T {
    return runTrace(this.#tracer, name, options, fn);
  }

  /**
   * Runs the function as a block below the one that runs now, or as a new trace if there is none. In a browser nothing
   * tells which block runs, so there it is always a new trace: use `t.span`.
   */
  span<T>(name: string, fn: (span: Span) => T): T;
  span<T>(name: string, options: SpanOptions, fn: (span: Span) => T): T;
  span<T>(name: string, options: SpanOptions | ((span: Span) => T), fn?: (span: Span) => T): T {
    return runSpan(this.#tracer, name, options, fn);
  }

  /** The same function, with each of its calls recorded as a block, as `span` does. For generators too. */
  traced<F extends (...args: never[]) => unknown>(fn: F, options?: TracedOptions): F {
    return wrap(this.#tracer, fn, options);
  }

  /**
   * Scores a trace, or one block of it, at once: for an opinion that comes later, such as the user's. `stored` is false
   * when the server has only taken it: a user's score is kept only if the trace is stored, so give it a few seconds
   * after the end of the trace.
   */
  async score(
    traceId: string,
    name: ScoreName,
    value: ScoreValue,
    options: { spanId?: string | undefined; comment?: string | undefined } = {},
  ): Promise<{ id: string; stored: boolean }> {
    const facts = this.#tracer.place.facts || present()?.facts;
    const score = scoreBody(traceId, options.spanId, name, value, facts ? undefined : options.comment, this.#tracer.clean);
    if (!score) throw new TypeError('a score needs a trace, a name, and a value that is a number, a text or a boolean');
    const send = this.#settings.timing?.fetch ?? ((url: URL, init: RequestInit) => fetch(url, init));
    let status = 0;
    const http = createHttp({
      ...this.#settings,
      timing: {
        ...this.#settings.timing,
        fetch: async (url, init) => {
          const response = await send(url, init);
          status = response.status;
          return response;
        },
      },
    });
    const answer = await http.request<{ ids: string[] }>({
      method: 'POST', path: '/saga/v1/scores', body: { scores: [score] }, contentType: 'application/json', answer: 'json',
    });
    return { id: answer.ids[0] ?? '', stored: status === 201 };
  }

  /**
   * Waits until the spans and scores given so far are sent or given up, at most so many milliseconds: 10,000 if not
   * said. False when the time ended first, or when the server asked for a longer pause. Never rejects. Call it before
   * `process.exit()`, and at the end of a request on a platform that freezes the program between requests.
   */
  flush(ms?: number): Promise<boolean> {
    return this.#tracer.queue.flush(ms);
  }

  /**
   * Sends what waits, for at most 5 seconds, and gives up the rest. Later traces are dropped and counted; everything
   * else of the client works on. It is one for this client and those of its `forUser`. Never rejects.
   */
  close(): Promise<void> {
    return this.#tracer.queue.close();
  }

  /** What became of the traces and scores of this client and those of its `forUser`. */
  stats(): Stats {
    return this.#tracer.queue.stats();
  }
}
