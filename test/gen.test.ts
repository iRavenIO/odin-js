import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Http } from '../src/http.js';
import { descriptions, operations, type Description, type Names } from './descriptions.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const gen = path.join(root, 'scripts', 'gen.mjs');
const fixtures = path.join(root, 'test', 'fixtures');
const rich = JSON.parse(await readFile(path.join(fixtures, 'rich.yaml'), 'utf8')) as Description;
const wide = JSON.parse(await readFile(path.join(fixtures, 'wide.yaml'), 'utf8')) as Description;
const wideNames = { wide: { 'POST /wide/v1/chat': 'createChat' } };

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temporary folder with api/<product>.yaml for each description. */
async function project(descriptions: Record<string, unknown>, names?: Names) {
  const dir = await mkdtemp(path.join(tmpdir(), 'odin-test-'));
  made.push(dir);
  const api = path.join(dir, 'api');
  const out = path.join(dir, 'src', 'raw');
  await mkdir(api);
  if (names) await writeFile(path.join(api, 'names.json'), JSON.stringify(names));
  for (const [product, doc] of Object.entries(descriptions)) {
    await writeFile(path.join(api, `${product}.yaml`), JSON.stringify(doc, null, 2));
  }
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [gen, '--api', api, '--out', out, ...args], { encoding: 'utf8' });
  return { dir, api, out, run };
}

/** A description with one operation, changed as asked. */
function one(operation: object = {}, route = '/x', extra: object = {}) {
  return {
    openapi: '3.1.0',
    info: { title: 'x', version: '0.0.0' },
    paths: { [route]: { get: { operationId: 'getX', responses: { '204': { description: 'ok' } }, ...operation } } },
    ...extra,
  };
}

const answering = (schema: object) => ({
  responses: { '200': { description: 'ok', content: { 'application/json': { schema } } } },
});

/** Compiles the generated code, and any extra file, under the strict tsconfig. */
async function compile(dir: string, extra = '') {
  for (const name of ['http.ts', 'error.ts', 'events.ts']) await cp(path.join(root, 'src', name), path.join(dir, 'src', name));
  await writeFile(path.join(dir, 'src', 'use.ts'), `export {};\n${extra}`);
  await writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
  await writeFile(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      extends: path.join(root, 'tsconfig.json'),
      compilerOptions: { types: [], noEmit: false, rootDir: 'src', outDir: 'out' },
      include: ['src'],
    }),
  );
  const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = spawnSync(process.execPath, [tsc, '-p', dir], { encoding: 'utf8' });
  expect(result.stdout).toBe('');
  expect(result.status).toBe(0);
}

describe('gen', () => {
  it('has a function for every operation of every description', async () => {
    const real = await descriptions();
    expect(Object.keys(real).sort()).toEqual(['heimdall', 'huginn', 'muninn', 'odin', 'saga']);
    const names = JSON.parse(await readFile(path.join(root, 'api', 'names.json'), 'utf8')) as Names;
    let number = 0;
    for (const [docs, table] of [[real, names], [{ rich, other: one() }, {}]] as [typeof real, Names][]) {
      const { out, run } = await project(docs, table);
      const result = run();
      expect(result.stderr).toBe('');
      for (const [product, doc] of Object.entries(docs)) {
        const wanted = operations(doc)
          .filter(({ operation }) => {
            const statuses = Object.keys(operation.responses);
            return statuses.some((s) => s.startsWith('2'));
          })
          .map(({ line, operation }) => operation.operationId ?? table[product]?.[line]);
        number += wanted.length;
        const code = await readFile(path.join(out, `${product}.ts`), 'utf8');
        const found = [...code.matchAll(/^export function (\w+)\(/gm)].map((m) => m[1]!);
        expect(found.filter((name) => !name.endsWith('_stream')).sort()).toEqual(wanted.sort());
      }
      // What only redirects is a page for a browser.
      if (docs === real) expect(result.stdout.match(/^left out /gm)).toHaveLength(5);
    }
    // A description that holds nothing would pass all of the above.
    expect(number).toBeGreaterThan(200);
  });

  it('takes a missing name from names.json, and fails on a table that does not fit', async () => {
    const { operationId: _, ...nameless } = one().paths['/x']!.get;
    const doc = { ...one(), paths: { '/x': { get: nameless } } };
    const good = await project({ x: doc }, { x: { 'GET /x': 'getThing' } });
    expect(good.run().stderr).toBe('');
    expect(await readFile(path.join(good.out, 'x.ts'), 'utf8')).toContain('export function getThing(');
    for (const [table, message] of [
      [{ x: {} }, '$.paths["/x"].get: operation without operationId, and without a line in names.json'],
      [{ x: { 'GET /x': 'getThing', 'GET /gone': 'getGone' } }, 'names.json: "GET /gone" is not an operation'],
      [{ x: { 'GET /x': 'getThing' }, y: {} }, 'names.json: no description of "y"'],
    ] as const) {
      const { run } = await project({ x: doc }, table);
      expect(run().stderr).toContain(message);
    }
    const twice = await project({ x: one() }, { x: { 'GET /x': 'getThing' } });
    expect(twice.run().stderr).toContain('names.json: "GET /x" has its own operationId now');
  });

  it('check passes on fresh output and fails on a changed, missing or extra file', async () => {
    const { api, out, run } = await project({ x: one() });
    expect(run().status).toBe(0);
    expect(run('--check').status).toBe(0);

    await writeFile(path.join(api, 'x.yaml'), JSON.stringify(one({ operationId: 'getY' })));
    const changed = run('--check');
    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain(`differs: ${path.join(out, 'x.ts')}`);
    expect(changed.stderr).toContain(`differs: ${path.join(out, 'x.types.ts')}`);

    run();
    await rm(path.join(out, 'index.ts'));
    await writeFile(path.join(out, 'old.ts'), '');
    const moved = run('--check');
    expect(moved.status).toBe(1);
    expect(moved.stderr).toContain(`missing: ${path.join(out, 'index.ts')}`);
    expect(moved.stderr).toContain(`extra: ${path.join(out, 'old.ts')}`);
  });

  const FORM = 'application/x-www-form-urlencoded';
  const get = '$.paths["/x"].get';
  const body = `${get}.responses["200"].content["application/json"].schema`;
  it.each([
    ['no operationId', one({ operationId: undefined }), `${get}: operation without operationId`],
    ['an operationId with a dash', one({ operationId: 'get-x' }), `${get}.operationId: "get-x" is not`],
    ['a reserved word', one({ operationId: 'delete' }), `${get}.operationId: "delete" is not`],
    ['anyOf', one(answering({ anyOf: [{ type: 'string' }] })), `${body}.anyOf: unsupported`],
    ['a oneOf of nothing', one(answering({ oneOf: [] })), `${body}.oneOf: no alternatives`],
    ['a keyword beside oneOf', one(answering({ oneOf: [{ type: 'null' }], enum: ['a'] })), `${body}.enum: unsupported`],
    ['a const that is a number', one(answering({ const: 1 })), `${body}.const: a const is a string or a boolean`],
    ['a const of another type', one(answering({ type: 'boolean', const: 'a' })), `${body}.const: a const of another type`],
    ['two types with an object', one(answering({ type: ['string', 'object'] })), `${body}.type: unsupported`],
    ['two types with an enum', one(answering({ type: ['string', 'integer'], enum: ['a'] })), `${body}.type: unsupported`],
    ['nullable: false', one(answering({ type: 'string', nullable: false })), `${body}.nullable: must be true`],
    ['nullable without a type', one(answering({ nullable: true })), `${body}.nullable: must be true`],
    ['a foreign $ref', one(answering({ $ref: 'other.yaml#/A' })), `${body}["$ref"]: unsupported`],
    [
      'an unknown shared answer',
      one({ responses: { '204': { description: 'ok' }, default: { $ref: '#/components/responses/No' } } }),
      `${get}.responses.default["$ref"]: unsupported or unknown reference`,
    ],
    [
      'a shared answer that is a reference',
      one({}, '/x', { components: { responses: { A: { $ref: '#/components/responses/A' } } } }),
      '$.components.responses.A["$ref"]: unsupported',
    ],
    [
      'a text where true or false belongs',
      one({ parameters: [{ name: 'a', in: 'query', required: 'true', schema: { type: 'string' } }] }),
      `${get}.parameters[0].required: must be true or false`,
    ],
    [
      'a form that is not required',
      one({ requestBody: { content: { [FORM]: { schema: { type: 'object', properties: { a: { type: 'string' } } } } } } }),
      `${get}.requestBody: a form must be required`,
    ],
    [
      'a form with an object in it',
      one({
        requestBody: {
          required: true,
          content: { [FORM]: { schema: { type: 'object', properties: { a: { type: 'object' } } } } },
        },
      }),
      `${get}.requestBody.content["${FORM}"].schema.properties.a: a field of a form is a single value`,
    ],
    [
      'parts without binary files',
      one({
        requestBody: {
          required: true,
          content: { 'multipart/form-data': { schema: { type: 'object', properties: { a: { type: 'string' } } } } },
        },
      }),
      `${get}.requestBody.content["multipart/form-data"].schema: parts need additionalProperties that are binary`,
    ],
    [
      'bytes beside JSON',
      one({
        responses: { '200': { description: 'ok', content: { 'application/json': { schema: {} }, 'image/png': {} } } },
      }),
      `${get}.responses["200"].content: unsupported: a binary answer beside another kind`,
    ],
    [
      'a required name with a part to choose',
      one({ parameters: [{ name: 'tag.{n}', in: 'query', required: true, schema: { type: 'string' } }] }),
      `${get}.parameters[0]: a name with a part to choose`,
    ],
    ['an undeclared path parameter', one({}, '/x/{id}'), 'path parameter {id} is not declared'],
    [
      'a cookie parameter',
      one({ parameters: [{ name: 'a', in: 'cookie', schema: { type: 'string' } }] }),
      `${get}.parameters[0].in: unsupported`,
    ],
    [
      'an operationId used twice',
      one({}, '/x', {
        paths: Object.fromEntries(['/x', '/y'].map((route) => [route, one().paths['/x']])),
      }),
      '$.paths["/y"].get.operationId: operationId getX is used twice',
    ],
  ])('fails on %s, naming the place', async (_name, doc, message) => {
    const { api, run } = await project({ x: doc });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${path.join(api, 'x.yaml')}: `);
    expect(result.stderr).toContain(message);
  });

  it('makes code that compiles and takes the typed arguments', async () => {
    const { dir, run } = await project({ rich });
    expect(run().stderr).toBe('');
    await compile(
      dir,
      `import type { Http } from './http.js';
import * as api from './raw/rich.js';
declare const http: Http;
export const bytes: Promise<Blob> = api.getFile(http, { path: { space: 's', file: 'f' } });
export const gone: Promise<void> = api.putFile(http, { path: { space: 's', file: 1 }, query: { base: 'b' }, body: new Uint8Array() });
export const item = api.createItem(http, { headers: { 'Idempotency-Key': 'k' }, body: { name: 'n', colour: null } });
export const next: Promise<string | null> = api.listItems(http, {}).then((page) => page.next_cursor);
export const up: Promise<void> = api.ping(http, { signal: new AbortController().signal });
// @ts-expect-error a path parameter is missing
void api.getFile(http, { path: { space: 's' } });
// @ts-expect-error not one of the enum
void api.createItem(http, { headers: { 'Idempotency-Key': 'k' }, body: { name: 'n', kind: 'other' } });
`,
    );
  });

  it('encodes a value in a path and passes the rest on', async () => {
    const { dir, run } = await project({ rich });
    run();
    await compile(dir);
    const module = (await import(pathToFileURL(path.join(dir, 'out', 'raw', 'rich.js')).href)) as {
      getFile(http: Http, args: object): Promise<unknown>;
    };
    const seen: unknown[] = [];
    const http: Http = {
      request: <T>(request: unknown) => {
        seen.push(request);
        return Promise.resolve(undefined as T);
      },
    };
    await module.getFile(http, { path: { space: 'a/b c?#', file: 'ü%' }, query: { version: 2 } });
    expect(seen).toEqual([
      { method: 'GET', path: '/rich/v1/spaces/a%2Fb%20c%3F%23/files/%C3%BC%25', query: { version: 2 }, answer: 'binary' },
    ]);
    expect(() => module.getFile(http, { path: { space: '..', file: 'f' } })).toThrow(TypeError);
  });

  it('knows the wider constructs: const, null, oneOf, forms, parts, events and names to choose', async () => {
    const { dir, out, run } = await project({ wide }, wideNames);
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('left out wide GET /wide/authorize: it answers with a redirect only');
    await compile(
      dir,
      `import type { EventStream, Http } from './http.js';
import * as api from './raw/wide.js';
declare const http: Http;
const reply = await api.createChat(http, { headers: { 'Odin-Trace': 'facts', 'Odin-Tag-feature': 'chat' }, body: {} });
export const id: string | null = reply.id;
export const role: 'assistant' = reply.role;
export const state: string | number = reply.state;
export const note: string | null = reply.note;
export const list: unknown[] = reply.list;
export const events: Promise<EventStream> = api.createChat_stream(http, { body: { stream: true } });
export const live: Promise<EventStream> = api.live(http, { query: { 'tag.feature': 'chat' } });
export const token: Promise<void> = api.token(http, { body: { grant: 'g' } });
export const done = api.commit(http, { body: { changes: ['a'] }, parts: [['f1', new Uint8Array()], ['f2', new Blob([])]] });
export const whole: Promise<Blob> = api.getPicture(http, { path: { id: 'p' } });
export const pieces: Promise<ReadableStream<Uint8Array>> = api.getPicture_stream(http, { path: { id: 'p' } });
// @ts-expect-error a tag is a text
void api.createChat(http, { headers: { 'Odin-Tag-feature': 1 }, body: {} });
// @ts-expect-error not the constant
void api.createChat(http, { headers: { 'Odin-Trace': 'content' }, body: {} });
// @ts-expect-error further fields have no type
void reply.other;
`,
    );
    const code = await readFile(path.join(out, 'wide.ts'), 'utf8');
    expect(code.match(/idempotent: true/g)).toHaveLength(1);
    expect(code.slice(code.indexOf('function commit('))).toMatch(/^[^}]*\}[^}]*idempotent: true/s);
  });

  it('text of a description cannot break out of the code', async () => {
    const nasty = '*/ throw 1; /* `${process.exit()}` \u2028 \' "';
    const doc = one({ description: nasty, ...answering({ type: 'object', description: nasty, properties: { [nasty]: { type: 'string', const: nasty } } }) });
    const { dir, run } = await project({ x: doc });
    expect(run().stderr).toBe('');
    await compile(dir);
  });
});

describe('copy-api', () => {
  it('writes the document of a release in JSON form', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'odin-test-'));
    made.push(dir);
    const repo = path.join(dir, 'workspace', 'saga');
    const target = path.join(dir, 'api');
    await mkdir(repo, { recursive: true });
    await cp(path.join(fixtures, 'small.yaml'), path.join(repo, 'openapi.yaml'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
        '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
        { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'one');
    git('tag', '1.2.3');
    // What came after the release is not copied.
    await writeFile(path.join(repo, 'openapi.yaml'), 'openapi: 3.1.0\n');
    for (const product of ['heimdall', 'odin', 'huginn', 'muninn']) await cp(path.join(repo, '.git'), path.join(dir, 'workspace', product, '.git'), { recursive: true });

    const script = path.join(root, 'scripts', 'copy-api.mjs');
    const copy = (...args: string[]) => spawnSync(process.execPath, [script, path.join(dir, 'workspace'), target, ...args], { encoding: 'utf8' });
    expect(copy('1.2.3').stderr).toBe('');

    const copied = await readFile(path.join(target, 'saga.yaml'), 'utf8');
    const expected = {
      openapi: '3.1.0',
      info: { title: 'small', version: '0.0.0' },
      paths: {
        '/small/v1/things/{id}': {
          get: {
            operationId: 'getThing',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
              '200': {
                description: 'the thing, since 2026-12-22',
                content: { 'application/json': { schema: { type: ['string', 'null'], example: '2026-12-22' } } },
              },
            },
          },
        },
      },
    };
    expect(copied).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(await readFile(path.join(target, 'SOURCES'), 'utf8')).toBe('heimdall 1.2.3\nodin 1.2.3\nhuginn 1.2.3\nsaga 1.2.3\nmuninn 1.2.3\n');
    // A release that is not there, and none.
    expect(copy('9.9.9').status).toBe(1);
    expect(copy().status).toBe(2);
  });
});
