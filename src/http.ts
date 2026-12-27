import { OdinError } from './error.js';
import { EventStream } from './events.js';

export { OdinError } from './error.js';
export { EventStream, type ServerEvent } from './events.js';

/** Settings of one call. */
export interface RequestOptions {
  signal?: AbortSignal | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
}

/** What the generated functions call. The client implements it. */
export interface Http {
  request<T>(
    request: {
      method: string;
      /** The path, with its parameters already encoded. */
      path: string;
      query?: object | undefined;
      headers?: object | undefined;
      body?: unknown;
      /** The content type of the body. A form is given as an object. */
      contentType?: string | undefined;
      /** The files that follow the fields of a body of `multipart/form-data`. */
      parts?: readonly Part[] | undefined;
      /** The server keeps to the header Idempotency-Key here, so this write may be sent again. */
      idempotent?: boolean | undefined;
      /**
       * How to read the answer: a parsed JSON value, a Blob, a stream of bytes, an `EventStream`, or nothing.
       */
      answer: 'json' | 'binary' | 'stream' | 'events' | 'empty';
    },
    options?: RequestOptions,
  ): Promise<T>;
}

/** A file of a `multipart/form-data` body: its name and its bytes. */
export type Part = readonly [name: string, data: Uint8Array | ArrayBuffer | Blob];

/** What waits, chance and time come from. The tests replace them. */
export interface Timing {
  fetch(url: URL, init: RequestInit): Promise<Response>;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** From 0 up to 1. */
  random(): number;
  now(): number;
}

const timing: Timing = {
  // Called as a plain function: a browser's fetch refuses any other `this`.
  fetch: (url, init) => fetch(url, init),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    }),
  random: Math.random,
  now: Date.now,
};

const WAITS = [500, 1000, 2000];
const LONGEST_RETRY_AFTER = 10_000;
const LARGE = 8 * 1024 * 1024;
const inNode = () => typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node === 'string';
const READS = ['GET', 'HEAD', 'OPTIONS'];
// Doing one of these twice leaves what doing it once leaves.
const REPEATABLE = [...READS, 'PUT', 'DELETE'];

/** Waits, and throws the signal's reason as soon as it aborts. */
async function wait(time: Timing, ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) return time.sleep(ms);
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    await Promise.race([time.sleep(ms, signal), aborted]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** The milliseconds a `Retry-After` header asks for: seconds, or a date. */
export function retryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = /[a-z]/i.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * Whether a failure of `fetch` says that no connection was made, so that nothing was sent. Node says it in the
 * cause; a browser says nothing. What cannot be told counts as a failure after the connection.
 */
function notConnected(error: unknown): boolean {
  const before = (cause: unknown): boolean => {
    if (typeof cause !== 'object' || cause === null) return false;
    const { code, syscall, errors } = cause as { code?: unknown; syscall?: unknown; errors?: unknown };
    // A name with several addresses: each was tried.
    if (Array.isArray(errors)) return errors.length > 0 && errors.every(before);
    return code === 'UND_ERR_CONNECT_TIMEOUT' || syscall === 'connect' || syscall === 'getaddrinfo';
  };
  return error instanceof TypeError && before(error.cause);
}

/** The body as it is sent, and its content type. */
function encode(body: unknown, type: string | undefined, parts: readonly Part[] | undefined): [unknown, string | undefined] {
  if (type === undefined) return [body, type];
  if (/^application\/(?:[\w.-]+\+)?json$/.test(type)) return [JSON.stringify(body), type];
  if (type === 'application/x-www-form-urlencoded') {
    const fields = Object.entries(body as object).filter(([, value]) => value !== undefined && value !== null);
    return [new URLSearchParams(fields.map(([name, value]) => [name, String(value)])).toString(), type];
  }
  if (type !== 'multipart/form-data') return [body, type];
  // Not FormData: it gives every part a file name, and the server takes a part with one for a file.
  const edge = hex();
  const pieces: BlobPart[] = [];
  const add = (name: string, kind: string, data: BlobPart) => {
    if (!/^[\x20\x21\x23-\x5b\x5d-\x7e]+$/.test(name)) throw new TypeError(`not the name of a part: ${JSON.stringify(name)}`);
    pieces.push(`--${edge}\r\nContent-Disposition: form-data; name="${name}"\r\nContent-Type: ${kind}\r\n\r\n`, data, '\r\n');
  };
  for (const [name, value] of Object.entries(body as object)) {
    if (value !== undefined) add(name, 'application/json', JSON.stringify(value));
  }
  for (const [name, data] of parts ?? []) add(name, 'application/octet-stream', data as BlobPart);
  return [new Blob([...pieces, `--${edge}--\r\n`]), `${type}; boundary=${edge}`];
}

export const hex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

function setHeader(headers: Headers, name: string, value: string): void {
  try {
    headers.set(name, value);
  } catch {
    // The platform's message holds the value, which may be a credential.
    throw new TypeError(`not a header: ${JSON.stringify(name)}`);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

async function failure(response: Response, secret: string | undefined): Promise<OdinError> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    // The status says enough.
  }
  // A server or a proxy may repeat the request in its answer.
  const clean = (s: string) => (secret ? s.replaceAll(secret, '[credential]') : s);
  let error: Record<string, unknown> = {};
  try {
    const body: unknown = JSON.parse(clean(text));
    if (isObject(body) && isObject(body['error'])) error = body['error'];
  } catch {
    // Not JSON: nothing of it goes into the error.
  }
  const string = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return new OdinError({
    code: string(error['code']) ?? '',
    status: response.status,
    message: string(error['message']) ?? `HTTP ${response.status} without an Odin error`,
    requestId: string(error['request_id']) ?? clean(response.headers.get('odin-request-id') ?? ''),
    details: isObject(error['details']) ? error['details'] : {},
  });
}

type Request = Parameters<Http['request']>[0];

async function read(response: Response, answer: Request['answer'], signal: AbortSignal | undefined): Promise<unknown> {
  if (answer === 'binary') return response.blob();
  if (answer === 'stream') return response.body ?? new Blob([]).stream();
  if (answer === 'events') {
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (type === 'text/event-stream') return new EventStream(response.body, signal);
    await response.body?.cancel().catch(() => {});
    throw new OdinError({
      code: '',
      status: response.status,
      message: `HTTP ${response.status} with an answer that is not a stream of events`,
      requestId: response.headers.get('odin-request-id') ?? '',
      details: {},
    });
  }
  const text = await response.text();
  if (answer === 'empty' || text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // The platform's message quotes the body.
    throw new OdinError({
      code: '',
      status: response.status,
      message: `HTTP ${response.status} with an answer that is not JSON`,
      requestId: response.headers.get('odin-request-id') ?? '',
      details: {},
    });
  }
}

/** Where the token of a signed-in user comes from. */
export interface UserTokens {
  token(): Promise<string | undefined>;
  after401(used: string): Promise<string | undefined>;
  refuse(used: string): void;
}

/** The promise's value, or the signal's reason as soon as it aborts. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export interface HttpSettings {
  /** An http or https address without credentials, query or fragment. */
  base: URL;
  key?: string | undefined;
  user?: string | undefined;
  session?: UserTokens | undefined;
  timing?: Partial<Timing> | undefined;
  /** Adds what a trace says of a call. The path is that of the installation, without the base. */
  mark?: ((path: string, headers: Headers, body?: unknown) => void) | undefined;
  /** One try: whoever calls has retries of its own. */
  once?: boolean | undefined;
}

/** The client's `Http`: the credential, the idempotency key and the retries. */
export function createHttp(settings: HttpSettings): Http {
  const { base, key, user, session } = settings;
  const time = { ...timing, ...settings.timing };
  const prefix = base.origin + base.pathname.replace(/\/+$/, '');

  return {
    async request<T>(request: Request, options: RequestOptions = {}): Promise<T> {
      const { signal } = options;
      const method = request.method.toUpperCase();
      const repeatable = REPEATABLE.includes(method) || request.idempotent === true;

      // Without the slash, a path such as "@host" would name another server.
      if (!request.path.startsWith('/')) throw new TypeError('not a path of the installation');
      const url = new URL(prefix + request.path);
      for (const [name, value] of Object.entries(request.query ?? {})) {
        for (const item of [value].flat()) {
          if (item !== undefined && item !== null) url.searchParams.append(name, String(item));
        }
      }

      const headers = new Headers();
      for (const [name, value] of [...Object.entries(request.headers ?? {}), ...Object.entries(options.headers ?? {})]) {
        if (value !== undefined) setHeader(headers, name, String(value));
      }
      if (key !== undefined) setHeader(headers, 'authorization', `Bearer ${key}`);
      if (user !== undefined) setHeader(headers, 'odin-user', user);
      settings.mark?.(url.href.slice(prefix.length).split(/[?#]/)[0]!, headers, request.body);
      // One key for every try of this write.
      if (!READS.includes(method) && !headers.get('idempotency-key')) headers.set('idempotency-key', hex());
      // The user's token, unless the caller brought a credential.
      let token: string | undefined;
      if (session && key === undefined && !headers.has('authorization')) {
        token = await unlessAborted(session.token(), signal);
        if (token !== undefined) setHeader(headers, 'authorization', `Bearer ${token}`);
      }
      let renewed = false;
      let secret = key ?? headers.get('authorization')?.replace(/^Bearer /i, '');

      let body = request.body;
      let stream = false;
      if (body !== undefined) {
        const [encoded, type] = encode(body, request.contentType, request.parts);
        body = encoded;
        if (type !== undefined && (request.parts || !headers.has('content-type'))) headers.set('content-type', type);
        stream = typeof body === 'object' && body !== null && (Symbol.asyncIterator in body || 'getReader' in body);
      }

      // A redirect is never followed, so the credential stays with this origin.
      const init: RequestInit & { duplex?: 'half' } = { method, headers, redirect: 'manual' };
      if (body !== undefined) init.body = body as BodyInit;
      if (stream) init.duplex = 'half';
      if (signal) init.signal = signal;
      // Node's fetch keeps the whole of a Blob that it has sent. A large one, such as a file of `fs.openAsBlob`, goes
      // as a stream with its length; each try reads it from its beginning.
      const large = body instanceof Blob && body.size > LARGE && inNode() ? body : undefined;
      if (large) {
        headers.set('content-length', String(large.size));
        init.duplex = 'half';
        // Node 22 keeps a copy of a streamed body unless a redirect is an error for it and the request has no window.
        // A redirect is not followed either way; here it reads as a failure of the network.
        init.redirect = 'error';
        (init as { window?: null }).window = null;
      }

      for (let tried = 0; ; tried++) {
        signal?.throwIfAborted();
        const backoff = WAITS[tried];
        const again = backoff !== undefined && !stream && !settings.once;
        const jittered = () => backoff! * (1 + 0.25 * time.random());
        let delay: number;
        let unauthorized: Response | undefined;
        try {
          const response = await time.fetch(url, large ? { ...init, body: large.stream() } : init);
          if (response.ok) return (await read(response, request.answer, signal)) as T;
          if (response.status === 401 && token !== undefined) unauthorized = response;
          const after = retryAfter(response.headers.get('retry-after'), time.now());
          // Nothing is sent before the time the server named. A longer one than a call should wait is told the caller.
          const inTime = after === undefined || after <= LONGEST_RETRY_AFTER;
          if (!unauthorized) {
            if (again && repeatable && inTime && [502, 503, 504].includes(response.status)) {
              delay = Math.max(after ?? 0, jittered());
            } else if (again && inTime && after !== undefined && response.status === 429) delay = after;
            else throw await failure(response, secret);
            await response.body?.cancel().catch(() => {});
          } else if (inTime) delay = after ?? 0;
          else throw await failure(response, secret);
        } catch (error) {
          signal?.throwIfAborted();
          // A large body is sent with a redirect as an error, which reads as a failure of the network. It is none.
          if (large && /redirect/i.test(String((error as { cause?: { message?: unknown } }).cause?.message))) {
            const message = 'the server answered with a redirect, which is not followed';
            throw new OdinError({ code: '', status: 0, message, requestId: '', details: { reason: 'redirect' } });
          }
          // What is left is a failure of the network. A write that may have arrived is not sent twice.
          if (error instanceof OdinError || !again || !(repeatable || notConnected(error))) throw error;
          delay = jittered();
        }
        // Outside the try: a renewal that fails is not a failure of this call to be tried again.
        if (unauthorized && token !== undefined) {
          // A second 401 ends the session.
          if (renewed) session!.refuse(token);
          const next = renewed || stream ? undefined : await unlessAborted(session!.after401(token), signal);
          if (next === undefined) throw await failure(unauthorized, secret);
          await unauthorized.body?.cancel().catch(() => {});
          renewed = true;
          token = secret = next;
          setHeader(headers, 'authorization', `Bearer ${next}`);
          // The renewal is not one of the tries.
          tried--;
          if (delay > 0) await wait(time, delay, signal);
          continue;
        }
        await wait(time, delay, signal);
      }
    },
  };
}
