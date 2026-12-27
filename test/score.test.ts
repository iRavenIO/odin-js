// A score given at once, and what becomes of the traces when the code that sends them cannot be loaded.
import { afterEach, expect, it, vi } from 'vitest';
import { client, fake, json, KEY } from './saga.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('../src/trace/send.js');
  vi.resetModules();
});

it('odin.score sends at once and says whether the score is kept', async () => {
  const saga = fake();
  const odin = client(saga);
  await expect(odin.score('trc_1', 'helpful', 1, { spanId: 'spn_1', comment: 'good' })).resolves.toEqual({ id: 'scr_1', stored: true });
  await expect(odin.forUser('usr_1').score('trc_1', { config: 'tone' }, true)).resolves.toEqual({ id: 'scr_1', stored: false });
  expect(saga.scores()).toEqual([
    { trace: 'trc_1', span: 'spn_1', name: 'helpful', value: 1, comment: 'good' },
    { trace: 'trc_1', config: 'tone', value: true },
  ]);
  await expect(odin.score('trc_1', 'helpful', NaN)).rejects.toThrow(TypeError);
  await expect(odin.score('', 'helpful', 1)).rejects.toThrow(TypeError);
  const no = client(fake(() => json(404, { error: { code: 'not_found', message: 'no' } })));
  await expect(no.score('trc_1', 'helpful', 1)).rejects.toMatchObject({ code: 'not_found' });
});

it('odin.score of a client or in a block of facts has no comment, and never the key', async () => {
  const saga = fake();
  await client(saga, { capture: 'facts' }).score('trc_1', 'a', 1, { comment: 'secret' });
  const odin = client(saga);
  await odin.trace('t', { capture: 'facts' }, () => odin.score('trc_1', 'a', 1, { comment: 'secret' }));
  await odin.score('trc_1', 'a', KEY, { comment: KEY });
  await odin.flush();
  expect(saga.calls.map((call) => call.body).join()).not.toMatch(new RegExp(`secret|${KEY}`));
});

it('a page that cannot load the sending code goes on, and the spans are counted', async () => {
  vi.resetModules();
  vi.doMock('../src/trace/send.js', () => {
    throw new Error('no such piece');
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const saga = fake();
  const { Odin, internal } = await import('../src/client.js');
  const odin = new Odin({ baseUrl: 'https://odin.example.com', key: 'k', [internal]: { timing: { fetch: saga.fetch } } });
  expect(odin.trace('t', () => 'fine')).toBe('fine');
  await expect(odin.flush()).resolves.toBe(true);
  expect(odin.trace('t', () => 'fine')).toBe('fine');
  await odin.close();
  expect(odin.stats()).toMatchObject({ spansWaiting: 0, spansDropped: 2, reasons: { failed: 2 } });
  expect(warn.mock.calls.flat()).toEqual(['odin: spans, contents, files or scores were not sent: failed 1.']);
  expect(saga.calls).toEqual([]);
});
