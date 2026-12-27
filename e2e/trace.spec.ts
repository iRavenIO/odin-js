// Traces in a real browser. Needs `npm run build`, and no stack: the page and a stand-in for Saga are served from here.
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';

interface Sent {
  path: string;
  names: string[];
  body: string;
  headers: Record<string, string | string[] | undefined>;
}
let server: Server;
let sent: Sent[];
let base: string;

const PAGE = `<!doctype html><title>Traces</title><p id="done"></p><script type="module" src="/app.js"></script>`;
const APP = `
import { Odin } from './dist/index.js';
const create = (options) => new Odin({ baseUrl: location.origin, key: 'k', dangerouslyAllowBrowserKey: true, ...options });
Object.assign(window, { create, odin: create() });
document.querySelector('#done').textContent = 'ready';`;

test.beforeEach(async () => {
  sent = [];
  server = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      const spans = path === '/saga/v1/spans' ? (JSON.parse(body) as { spans: { name: string }[] }).spans : [];
      sent.push({ path, names: spans.map((span) => span.name), body, headers: req.headers });
      res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: spans.length }));
      return;
    }
    const type = path.endsWith('.js') ? 'text/javascript' : 'text/html';
    const text = path === '/app.js' ? APP : path.startsWith('/dist/') ? await readFile(new URL(`..${path}`, import.meta.url)) : PAGE;
    // The rule of a careful page: its own scripts, and no code from text.
    res.writeHead(200, { 'content-type': type, 'content-security-policy': "default-src 'self'; script-src 'self'" }).end(text);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
test.afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const names = () => sent.flatMap((one) => one.names).sort();

interface Page {
  odin: import('../src/index.js').Odin;
  create(options: import('../src/index.js').OdinOptions): import('../src/index.js').Odin;
}

test('sends nested blocks, and loads the code that sends only then', async ({ page }) => {
  const loaded: string[] = [];
  const problems: string[] = [];
  page.on('request', (request) => loaded.push(new URL(request.url()).pathname));
  page.on('console', (message) => problems.push(message.text()));
  page.on('pageerror', (error) => problems.push(error.message));
  await page.goto(base);
  await expect(page.locator('#done')).toHaveText('ready');
  expect(loaded).not.toContain('/dist/trace/send.js');
  const flushed = await page.evaluate(async () => {
    const { odin } = window as unknown as Page;
    await odin.trace('root', { input: { password: 'x', a: 1 } }, async (t) => {
      await t.span('inner', async () => null);
      odin.traced(function* steps() {
        yield 1;
      })().next();
      const { baseURL, fetch } = odin.huginn.openai();
      await fetch(`${baseURL}/responses`, { method: 'POST', body: '{}', headers: t.headers() });
      t.attach(new Uint8Array(3), 'image/png');
    });
    return odin.flush();
  });
  expect(flushed).toBe(true);
  expect(loaded).toContain('/dist/trace/send.js');
  expect(names()).toEqual(['inner', 'root']);
  const all = sent.map((one) => one.body).join('\n');
  expect(all).toContain('[hidden]');
  const call = sent.find((one) => one.path === '/huginn/v1/responses')!;
  expect(call.headers['odin-trace-id']).toMatch(/^trc_/);
  expect(call.headers.authorization).toBe('Bearer k');
  // The stand-in stores no file: it is dropped, and the span arrives.
  expect(problems.filter((line) => !line.startsWith('odin: '))).toEqual([]);
});

test('what waits leaves with the page', async ({ page }) => {
  await page.goto(base);
  await expect(page.locator('#done')).toHaveText('ready');
  await page.evaluate(async () => {
    const { odin } = window as unknown as Page;
    odin.trace('first', () => {});
    await odin.flush();
    for (let i = 0; i < 3; i++) odin.trace(`left${i}`, { input: 'x'.repeat(1000) }, () => {});
  });
  await page.goto('about:blank');
  await expect.poll(names).toEqual(['first', 'left0', 'left1', 'left2']);
});

test('a client of facts sends no content from a browser', async ({ page }) => {
  await page.goto(base);
  await expect(page.locator('#done')).toHaveText('ready');
  await page.evaluate(async () => {
    const odin = (window as unknown as Page).create({ capture: 'facts' });
    await odin.trace('root', { capture: 'content', input: 'the-content' }, async (t) => {
      t.output = 'the-content';
      odin.span('other', { input: 'the-content' }, () => {});
      const { baseURL, fetch } = odin.huginn.anthropic();
      await fetch(`${baseURL}/v1/messages`, { method: 'POST', body: '{}' });
    });
    await odin.flush();
  });
  expect(names()).toEqual(['other', 'root']);
  expect(sent.map((one) => one.body).join()).not.toContain('the-content');
  expect(sent.find((one) => one.path === '/huginn/v1/messages')!.headers['odin-trace']).toBe('facts');
});
