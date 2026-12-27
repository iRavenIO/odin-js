// The data of one user, or of a space that several share: files, tables, collections, memory.
import { OdinError } from './error.js';
import { createHttp, type Http, type HttpSettings, type RequestOptions } from './http.js';
import { paginate } from './list.js';
import * as muninn from './raw/muninn.js';

/** How often `update` begins again after a conflict. */
const AGAIN = 5;
const WAIT = 30;
const LIMIT = 60_000;
const LONGEST_PAUSE = 30_000;

type Args<F extends (...args: never[]) => unknown> = Parameters<F>[1];
export type SqlValue = number | string | boolean | Uint8Array | null;
export type Statement = string | { sql: string; params?: readonly SqlValue[] | undefined };
export type Content = string | Uint8Array | ArrayBuffer | Blob;
type Written = Awaited<ReturnType<typeof muninn.putSpaceFile>>;
export type Commit = Awaited<ReturnType<typeof muninn.listSpaceChanges>>['commits'][number];

export interface FileVersion {
  id: string;
  version: number;
  sha256: string;
}
export interface FileContent extends FileVersion {
  data: Uint8Array;
  readonly text: string;
}

const checked = (path: string) => {
  if (typeof path !== 'string' || path === '') throw new TypeError('not a path of a file');
  return path;
};
const named = (path: string) => `path:${checked(path)}`;

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes: Uint8Array) => hex(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));

interface Hash {
  update(data: Uint8Array): void;
  digest(encoding: 'hex'): string;
}
type Builtin = { getBuiltinModule?(name: string): { createHash?(kind: string): Hash } | undefined };

/** The stream, which ends in an error when its bytes are not the file's. A browser cannot hash piece by piece. */
function verified(body: ReadableStream<Uint8Array>, wanted: string): ReadableStream<Uint8Array> {
  const hash = (globalThis as { process?: Builtin }).process?.getBuiltinModule?.('node:crypto')?.createHash?.('sha256');
  if (!hash) return body;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, out) {
        hash.update(piece);
        out.enqueue(piece);
      },
      flush() {
        if (hash.digest('hex') !== wanted) throw disagrees();
      },
    }),
  );
}

const disagrees = () =>
  new OdinError({ code: '', status: 200, message: 'the bytes of the file do not agree with its checksum', requestId: '', details: {} });
const without = (status: number, what: string) =>
  new OdinError({ code: '', status, message: `HTTP ${status} with a file but not its ${what}`, requestId: '', details: {} });

/** An `Http` that keeps the headers of the answer. */
function listening(settings: HttpSettings) {
  let answered: Response | undefined;
  const send = settings.timing?.fetch ?? ((url: URL, init: RequestInit) => fetch(url, init));
  const http = createHttp({
    ...settings,
    timing: { ...settings.timing, fetch: async (url, init) => (answered = await send(url, init)) },
  });
  return { http, header: (name: string) => answered?.headers.get(name) ?? '', status: () => answered?.status ?? 0 };
}

function version(heard: ReturnType<typeof listening>): FileVersion {
  const number = heard.header('odin-version');
  if (!/^\d{1,18}$/.test(number)) throw without(heard.status(), 'version');
  const sum = /^(?:W\/)?"([0-9a-f]{64})"$/.exec(heard.header('etag'))?.[1];
  if (!sum) throw without(heard.status(), 'checksum');
  return { id: heard.header('odin-file-id'), version: Number(number), sha256: sum };
}

export class Files {
  readonly #settings: HttpSettings;
  readonly #http: Http;
  readonly #space: string;

  constructor(settings: HttpSettings, http: Http, space: string) {
    this.#settings = settings;
    this.#http = http;
    this.#space = space;
  }

  /** A whole file and its version. A large file is for `stream`. */
  async read(path: string, options: RequestOptions & { version?: number | undefined } = {}): Promise<FileContent> {
    const heard = listening(this.#settings);
    const blob = await muninn.getSpaceFile(
      heard.http,
      { path: { space: this.#space, file: named(path) }, query: { version: options.version } } as Args<typeof muninn.getSpaceFile>,
      options,
    );
    const found = version(heard);
    const data = new Uint8Array(await (blob as Blob).arrayBuffer());
    if ((await sha256(data)) !== found.sha256) throw disagrees();
    return {
      ...found,
      data,
      get text() {
        return new TextDecoder('utf-8', { fatal: true }).decode(data);
      },
    };
  }

  /** The file piece by piece, never held whole. In Node the end is checked against the file's SHA-256. */
  async stream(
    path: string,
    options: RequestOptions & { version?: number | undefined } = {},
  ): Promise<FileVersion & { body: ReadableStream<Uint8Array> }> {
    const heard = listening(this.#settings);
    const body = await muninn.getSpaceFile_stream(
      heard.http,
      { path: { space: this.#space, file: named(path) }, query: { version: options.version } } as Args<typeof muninn.getSpaceFile>,
      options,
    );
    const found = version(heard);
    return { ...found, body: verified(body as ReadableStream<Uint8Array>, found.sha256) };
  }

  /**
   * Writes a whole file. `base` is the version that was read before, or 0 for a new file. A Blob, such as that of
   * `fs.openAsBlob`, is sent piece by piece. A stream has no length, which the server needs.
   */
  write(
    path: string,
    content: Content,
    options: RequestOptions & { base: number; mediaType?: string | undefined },
  ): Promise<Written> {
    const body = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    if (typeof body === 'object' && body !== null && ('getReader' in body || Symbol.asyncIterator in body) && !(body instanceof Blob)) {
      return Promise.reject(new TypeError('a file is not written from a stream: give its bytes, or a Blob'));
    }
    const headers = { 'odin-base': options.base, 'Content-Type': options.mediaType } as Args<typeof muninn.putSpaceFile>['headers'];
    return muninn.putSpaceFile(this.#http, { path: { space: this.#space, file: named(path) }, headers, body }, options);
  }

  /**
   * Reads a text file and writes what `change` makes of it. When somebody else wrote it meanwhile, the newest version
   * is read and `change` runs again, up to five times. So `change` must do nothing but give the new text. A write
   * counts as done only by the server's answer to it.
   */
  async update(path: string, change: (old: string) => string, options: RequestOptions = {}): Promise<Written> {
    for (let tried = 0; ; tried++) {
      const old = await this.read(path, options);
      const text = change(old.text);
      if (typeof text !== 'string') throw new TypeError('the function of an update gives back the new text');
      try {
        return await this.write(path, text, { ...options, base: old.version });
      } catch (error) {
        const conflict = error instanceof OdinError && error.status === 409 && error.code === 'version_conflict';
        if (!conflict || tried === AGAIN) throw error;
      }
    }
  }

  list(
    options: { prefix?: string; kind?: 'note' | 'table' | 'vectors' | 'text' | 'blob'; trash?: boolean } = {},
  ) {
    const query = { prefix: options.prefix, kind: options.kind, trash: options.trash ? ('1' as const) : undefined };
    return paginate(
      (after) =>
        muninn.listSpaceFiles(this.#http, { path: { space: this.#space }, query: { ...query, after } } as Args<typeof muninn.listSpaceFiles>),
      'files',
    );
  }

  async versions(path: string) {
    return (await muninn.listSpaceFileVersions(this.#http, { path: { space: this.#space, file: named(path) } })).versions;
  }

  move(path: string, to: string, options: { base: number }) {
    return muninn.moveSpaceFile(this.#http, {
      path: { space: this.#space, file: named(path) },
      body: { path: checked(to), base: options.base },
    });
  }

  restore(path: string, options: { base: number; version?: number }) {
    return muninn.restoreSpaceFile(this.#http, {
      path: { space: this.#space, file: named(path) },
      body: { base: options.base, ...(options.version === undefined ? {} : { version: options.version }) },
    });
  }

  async delete(path: string, options: { base: number; purge?: boolean }): Promise<number> {
    const answer = await muninn.deleteSpaceFile(this.#http, {
      path: { space: this.#space, file: named(path) },
      headers: { 'odin-base': options.base } as Args<typeof muninn.deleteSpaceFile>['headers'],
      query: { purge: options.purge ? 'true' : undefined } as Args<typeof muninn.deleteSpaceFile>['query'],
    });
    return answer.commit;
  }
}

function sqlValues(values: readonly SqlValue[] = []): unknown[] {
  if (!Array.isArray(values)) throw new TypeError('the values of a statement are a list');
  return values.map((value: unknown) => {
    if (value instanceof Uint8Array) return { $blob: btoa(Array.from(value, (b) => String.fromCharCode(b)).join('')) };
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('a table has no value that is infinite or not a number');
    if (typeof value === 'boolean') return Number(value);
    if (value === null || typeof value === 'number' || typeof value === 'string') return value;
    throw new TypeError(`a table has no value of the type ${typeof value}: only numbers, text, bytes and null`);
  });
}
const statement = (given: Statement) =>
  typeof given === 'string' ? { sql: given } : { sql: given.sql, params: sqlValues(given.params) };
const cell = (value: unknown) =>
  typeof value === 'object' && value !== null && '$blob' in value
    ? Uint8Array.from(atob(String(value.$blob)), (c) => c.charCodeAt(0))
    : (value as number | string | null);

export class Table {
  readonly #http: Http;
  readonly #space: string;
  readonly #path: string;

  constructor(http: Http, space: string, path: string) {
    this.#http = http;
    this.#space = space;
    this.#path = path;
  }

  async query(sql: string, params: readonly SqlValue[] = [], options: { version?: number } = {}) {
    const body = {
      file: named(this.#path),
      sql,
      params: sqlValues(params),
      ...(options.version === undefined ? {} : { version: options.version }),
    };
    const answer = await muninn.querySpaceSql(this.#http, { path: { space: this.#space }, body } as Args<typeof muninn.querySpaceSql>);
    return { ...answer, rows: (answer.rows as unknown[][]).map((row) => row.map(cell)) };
  }

  /** All statements or none, on version `base`. */
  exec(base: number, statements: readonly Statement[]) {
    const body = { file: named(this.#path), base, statements: statements.map(statement) };
    return muninn.execSpaceSql(this.#http, { path: { space: this.#space }, body } as Args<typeof muninn.execSpaceSql>);
  }

  create(statements?: readonly Statement[]) {
    const body = { path: checked(this.#path), ...(statements ? { statements: statements.map(statement) } : {}) };
    return muninn.createSpaceSql(this.#http, { path: { space: this.#space }, body } as Args<typeof muninn.createSpaceSql>);
  }

  schema(options: { version?: number } = {}) {
    return muninn.getSpaceSqlSchema(this.#http, {
      path: { space: this.#space },
      query: { file: named(this.#path), version: options.version },
    } as Args<typeof muninn.getSpaceSqlSchema>);
  }
}

type Items = Args<typeof muninn.createSpaceCollectionItem>['body']['items'];
type Query = Args<typeof muninn.querySpaceCollection>['body'];

export class Collection {
  readonly #http: Http;
  readonly #space: string;
  readonly #path: string;
  #id: string | undefined;

  constructor(http: Http, space: string, path: string) {
    this.#http = http;
    this.#space = space;
    this.#path = checked(path);
  }

  async create(options: { dimension?: number; distance?: 'cosine' | 'l2' | 'dot'; embed?: unknown } = {}) {
    const made = await muninn.createSpaceCollection(this.#http, {
      path: { space: this.#space },
      body: { path: this.#path, ...options },
    } as Args<typeof muninn.createSpaceCollection>);
    this.#id = made.id;
    return made;
  }

  info() {
    return this.#with((path) => muninn.getSpaceCollection(this.#http, { path }));
  }

  upsert(items: Items) {
    return this.#with((path) => muninn.createSpaceCollectionItem(this.#http, { path, body: { items } }));
  }

  /** By a vector, or by a text in a collection that embeds by itself. */
  async query(query: Omit<Query, 'k'> & { k?: number }) {
    const answer = await this.#with((path) =>
      muninn.querySpaceCollection(this.#http, { path, body: { k: 10, ...query } as Query }),
    );
    return answer.items;
  }

  deleteItems(which: { ids?: readonly string[]; filter?: unknown }) {
    if (!which.ids && !which.filter) throw new TypeError('name the items by ids or by a filter');
    return this.#with((path) =>
      muninn.deleteSpaceCollectionItems(this.#http, { path, body: which } as Args<typeof muninn.deleteSpaceCollectionItems>),
    );
  }

  async delete(): Promise<number> {
    this.#id = undefined;
    const path = { space: this.#space, collection: named(this.#path) };
    return (await muninn.deleteSpaceCollection(this.#http, { path })).commit;
  }

  async #with<T>(call: (path: { space: string; collection: string }) => Promise<T>): Promise<T> {
    if (this.#id === undefined) {
      const { collections } = await muninn.listSpaceCollections(this.#http, { path: { space: this.#space } });
      const found = (collections as readonly { id?: string; path?: string }[]).find((one) => one.path === this.#path);
      if (!found?.id) {
        throw new OdinError({ code: 'collection_not_found', status: 404, message: 'no collection has this path', requestId: '', details: {} });
      }
      this.#id = found.id;
    }
    try {
      return await call({ space: this.#space, collection: this.#id });
    } catch (error) {
      // Made anew, it has another id.
      if (error instanceof OdinError && error.status === 404) this.#id = undefined;
      throw error;
    }
  }
}

type Remember = Args<typeof muninn.rememberSpaceMemory>['body'];
type Recall = Args<typeof muninn.recallSpaceMemory>['body'];

export class Memory {
  readonly #http: Http;
  readonly #space: string;

  constructor(http: Http, space: string) {
    this.#http = http;
    this.#space = space;
  }

  remember(text: string, options: Partial<Omit<Remember, 'text'>> = {}) {
    return muninn.rememberSpaceMemory(this.#http, { path: { space: this.#space }, body: { ...options, text } as Remember });
  }

  async recall(q: string, options: Partial<Omit<Recall, 'q'>> = {}) {
    const answer = await muninn.recallSpaceMemory(this.#http, { path: { space: this.#space }, body: { ...options, q } as Recall });
    return answer.items;
  }

  async forget(id: string): Promise<void> {
    await muninn.deleteSpaceMemory(this.#http, { path: { space: this.#space, id } });
  }
}

export class Space {
  readonly files: Files;
  readonly memory: Memory;
  readonly #settings: HttpSettings;
  readonly #http: Http;
  readonly #id: string;

  constructor(settings: HttpSettings, http: Http, id: string) {
    if (!/^[\x21-\x7e]+$/.test(id) || id === '.' || id === '..') throw new TypeError('not the id of a space');
    this.#settings = settings;
    this.#http = http;
    this.#id = id;
    this.files = new Files(settings, http, id);
    this.memory = new Memory(http, id);
  }

  info() {
    return muninn.getSpace(this.#http, { path: { space: this.#id } });
  }

  table(path: string): Table {
    return new Table(this.#http, this.#id, path);
  }

  collection(path: string): Collection {
    return new Collection(this.#http, this.#id, path);
  }

  async collections() {
    return (await muninn.listSpaceCollections(this.#http, { path: { space: this.#id } })).collections;
  }

  search(q: string, options: Partial<Omit<Args<typeof muninn.searchSpace>['body'], 'q'>> = {}) {
    return muninn.searchSpace(this.#http, {
      path: { space: this.#id },
      body: { ...options, q } as Args<typeof muninn.searchSpace>['body'],
    });
  }

  /** The whole space as an archive, piece by piece, and the number of the commit it shows. */
  async export(options: RequestOptions = {}): Promise<{ head: number; body: ReadableStream<Uint8Array> }> {
    const heard = listening(this.#settings);
    const body = await muninn.getSpaceExport_stream(heard.http, { path: { space: this.#id } }, options);
    const head = heard.header('odin-head');
    if (!/^\d{1,18}$/.test(head)) throw without(heard.status(), 'commit');
    return { head: Number(head), body: body as ReadableStream<Uint8Array> };
  }

  /**
   * The commits after number `after`, one by one, and then each new one as it is made. Keep the number of the last one
   * you dealt with. A broken connection is mended after 1 second, then 2, up to 30. An error before the first answer
   * and a refusal end it, as does the `signal`.
   */
  async *changes(options: { after: number; signal?: AbortSignal | undefined }): AsyncGenerator<Commit, void, undefined> {
    const { signal } = options;
    const timing = this.#settings.timing;
    const now = timing?.now ?? Date.now;
    const sleep = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = () => {
          clearTimeout(timer);
          reject(signal!.reason);
        };
        const done = () => {
          signal?.removeEventListener('abort', stop);
          resolve();
        };
        signal?.addEventListener('abort', stop, { once: true });
        if (timing?.sleep) void timing.sleep(ms, signal).then(done);
        else timer = setTimeout(done, ms);
      });
    let after = options.after;
    let pause = 1000;
    let answered = false;
    for (;;) {
      signal?.throwIfAborted();
      const limit = new AbortController();
      const stop = () => limit.abort(signal?.reason);
      signal?.addEventListener('abort', stop, { once: true });
      const timer = setTimeout(() => limit.abort(new TypeError('the server did not answer in time')), LIMIT);
      const asked = now();
      let page: Awaited<ReturnType<typeof muninn.listSpaceChanges>>;
      try {
        page = await muninn.listSpaceChanges(
          this.#http,
          { path: { space: this.#id }, query: { after, wait: WAIT } },
          { signal: limit.signal },
        );
      } catch (error) {
        const passing =
          !(error instanceof OdinError) || error.status === 0 || [429, 502, 503, 504].includes(error.status);
        if (signal?.aborted || !answered || !passing) throw error;
        const named = error instanceof OdinError ? Number(error.details['retry_after'] ?? 0) * 1000 : 0;
        await sleep(Math.max(pause, Math.min(named, 86_400_000)));
        pause = Math.min(pause * 2, LONGEST_PAUSE);
        continue;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      }
      answered = true;
      pause = 1000;
      for (const commit of page.commits) {
        // Going on would give the same commits for ever.
        if (commit.number <= after) {
          throw new OdinError({ code: '', status: 200, message: 'the changes do not go forward', requestId: '', details: { reason: 'repeated_cursor' } });
        }
        after = commit.number;
        yield commit;
      }
      // A server that has nothing holds the question. One that answers "nothing" at once is about to stop.
      if (page.commits.length === 0 && now() - asked < 1000) await sleep(1000);
    }
  }
}
