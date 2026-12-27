// The built package: how a process ends with it, what a bundle of it holds, and what its types say.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let dir = '';
let dist = '';

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'odin-test-'));
  dist = path.join(dir, 'dist');
  await writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
  const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = spawnSync(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.build.json'), '--outDir', dist], { encoding: 'utf8' });
  expect(result.stdout).toBe('');
});
afterAll(() => rm(dir, { recursive: true, force: true }));

/** Runs a program against a server that answers as told, to its natural end. */
async function program(code: string, answer: { status: number; headers?: Record<string, string> } | 'silence', flags: string[] = []) {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      bodies.push(body);
      if (answer !== 'silence') res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers }).end('{"accepted":1}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const file = path.join(dir, `program-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(
    file,
    `import { Odin } from ${JSON.stringify(pathToFileURL(path.join(dist, 'index.js')).href)};
const odin = new Odin({ baseUrl: 'http://127.0.0.1:${(server.address() as AddressInfo).port}', key: 'k' });
${code}`,
  );
  const child = spawn(process.execPath, [...flags, file], { env: { PATH: process.env['PATH'] } });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  // One that does not end by itself has no exit code.
  const end = setTimeout(() => child.kill('SIGKILL'), 60_000);
  const exit = await new Promise<number | null>((resolve) => child.on('close', resolve));
  clearTimeout(end);
  server.closeAllConnections();
  server.close();
  return { exit, output, names: bodies.flatMap((b) => (JSON.parse(b) as { spans: { name: string }[] }).spans.map((s) => s.name)) };
}

it('the end of a program sends what waits', async () => {
  const { exit, output, names } = await program(`odin.trace('last', () => {});`, { status: 202 });
  expect({ exit, output, names }).toEqual({ exit: 0, output: '', names: ['last'] });
});

it('the end of a program sends the block of a stream that nobody has read', async () => {
  const code = `
odin.trace('first', () => {}); await odin.flush();
odin.trace('stream', () => (async function* () { yield 1; })());`;
  const { exit, output, names } = await program(code, { status: 202 });
  expect({ exit, output, names }).toEqual({ exit: 0, output: '', names: ['first', 'stream'] });
});

it('a client that waits does not keep a program alive', async () => {
  // The second span waits for a day. A timer that holds the process would run into the time limit of the test.
  const code = `odin.trace('a', () => {}); await odin.flush(); odin.trace('b', () => {});`;
  const paused = await program(code, { status: 503, headers: { 'retry-after': '86400' } });
  expect(paused.exit).toBe(0);
  expect(paused.names).toEqual(['a']);
  const silent = await program(`odin.trace('a', () => {});`, 'silence');
  expect(silent.exit).toBe(0);
  // An awaited flush, on the other hand, is answered.
  const flushed = await program(`odin.trace('a', () => {}); console.log(await odin.flush(200));`, 'silence');
  expect(flushed.output).toContain('false');
  expect(flushed.exit).toBe(0);
});

it('makes no code from text, and runs where that is forbidden', async () => {
  for (const name of await readdir(dist, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const code = await readFile(path.join(dist, name), 'utf8');
    expect(code, name).not.toMatch(/\beval\s*\(|\bFunction\s*\(|\.constructor\s*\(|setTimeout\s*\(\s*['"`]/);
  }
  const code = `
const add = odin.traced(function add(a, b) { return a + b; }, { input: true });
const steps = odin.traced(function* steps() { yield 1; });
await odin.trace('t', async (t) => { add(1, 2); [...steps()]; });
await odin.flush();
console.log(odin.stats().spansWaiting);
try { new Function('1'); console.log('allowed'); } catch { console.log('forbidden'); }`;
  const { exit, output, names } = await program(code, { status: 202 }, ['--disallow-code-generation-from-strings']);
  expect({ exit, output }).toEqual({ exit: 0, output: '0\nforbidden\n' });
  expect(names.sort()).toEqual(['add', 'steps', 't']);
});

it('a bundle for a browser has nothing of Node, and what sends traces is a piece of its own', async () => {
  const theirs = createRequire(createRequire(import.meta.url).resolve('vitest'));
  const { build } = (await import(pathToFileURL(theirs.resolve('vite')).href)) as {
    build(config: object): Promise<{ output: { type: string; isEntry?: boolean; code: string; imports: string[]; dynamicImports: string[] }[] }[]>;
  };
  const input = path.join(dir, 'entry.js');
  await writeFile(input, `import { Odin } from './dist/index.js';\nglobalThis.odin = new Odin({ baseUrl: 'https://h', clientId: 'c' });\n`);
  const result = await build({
    root: dir, configFile: false, logLevel: 'silent',
    build: { write: false, minify: true, modulePreload: false, rollupOptions: { input } },
  });
  const { output } = [result].flat()[0]!;
  const chunks = output.filter((one) => one.type === 'chunk');
  const entry = chunks.find((chunk) => chunk.isEntry)!;
  const rest = chunks.filter((chunk) => !chunk.isEntry);
  expect(rest).toHaveLength(1);
  expect(entry.imports).toEqual([]);
  expect(entry.dynamicImports).toHaveLength(1);
  expect(entry.code).not.toContain('/saga/v1/spans');
  expect(rest[0]!.code).toContain('/saga/v1/spans');
  for (const chunk of chunks) expect(chunk.code).not.toMatch(/from\s*["']node:|import\(\s*["'`]node:|require\(/);
  const size = (code: string) => `${Buffer.byteLength(code)} bytes, ${gzipSync(code).length} with gzip`;
  console.log(`entry: ${size(entry.code)}; loaded at the first trace: ${size(rest[0]!.code)}`);
});

it('the public types have no any', async () => {
  for (const name of await readdir(dist, { recursive: true })) {
    if (!name.endsWith('.d.ts') || name.startsWith('raw')) continue;
    const text = (await readFile(path.join(dist, name), 'utf8')).replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    expect(text, name).not.toMatch(/\bany\b/);
  }
});

it('the types follow the functions of the program', async () => {
  await writeFile(
    path.join(dir, 'use.ts'),
    `import { Odin, type Span, type Stats, type VendorOptions } from './dist/index.js';
const odin = new Odin({ baseUrl: 'https://h', key: 'k', capture: 'facts' });
export const a: Promise<number> = odin.trace('t', { session: 's' }, async (t: Span) => t.span('x', () => 1));
export const b: string = odin.span('t', () => 'x');
export const c: (n: number) => string = odin.traced((n: number) => String(n), { kind: 'tool', input: true });
export const d: Generator<number, void, unknown> = odin.traced(function* () { yield 1; })();
export const e: Promise<boolean> = odin.flush(1000);
export const f: Stats = odin.stats();
export const g: VendorOptions = odin.huginn.openai();
export const h: Record<string, string> = odin.huginn.headers({ tags: { a: 'b' }, trace: 'off' });
odin.trace('t', (t) => { t.input = { any: ['thing'] }; t.score({ config: 'c' }, true); t.attach(new Uint8Array(1), 'image/png'); });
// @ts-expect-error not a kind
odin.span('t', { kind: 'other' }, () => {});
// @ts-expect-error a level that is misspelt
odin.trace('t', { capture: 'fact' }, () => {});
// @ts-expect-error a page is no picture
odin.trace('t', (t) => t.attach(new Uint8Array(1), 'text/html'));
// @ts-expect-error an object is no score
odin.trace('t', (t) => t.score('a', {}));
`,
  );
  await writeFile(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({ extends: path.join(root, 'tsconfig.json'), compilerOptions: { types: [], skipLibCheck: false, noUnusedLocals: false }, include: ['use.ts'] }),
  );
  const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = spawnSync(process.execPath, [tsc, '-p', dir], { encoding: 'utf8' });
  expect(result.stdout).toBe('');
});
