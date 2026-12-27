// A stand-in for the installation: it notes each request and answers as Saga and Huginn do.
import { internal, Odin, type OdinOptions } from '../src/client.js';
import type { Timing } from '../src/http.js';

// Made up for these tests.
export const KEY = 'odk_01testtesttesttesttesttest_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
export const BASE = 'https://odin.example.com';

export interface Call {
  method: string;
  url: string;
  path: string;
  headers: Headers;
  body: string;
  init: RequestInit;
  /** By the steady clock. */
  at: number;
}
export interface SentSpan {
  trace: string;
  span: string;
  parent?: string;
  name: string;
  kind: string;
  at: string;
  ms: number;
  status: string;
  session?: string;
  tags?: Record<string, string>;
  meta?: Record<string, string>;
  input?: string;
  output?: string;
  media?: string[];
}
export interface SentScore {
  trace: string;
  span?: string;
  name?: string;
  config?: string;
  value: unknown;
  comment?: string;
}
export type Answer = (call: Call) => Response | undefined | Promise<Response | undefined>;

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export function fake(answer: Answer = () => undefined) {
  const calls: Call[] = [];
  const fetch: Timing['fetch'] = async (url, init) => {
    const body = typeof init.body === 'string' ? init.body : init.body ? await new Response(init.body).text() : '';
    const call: Call = {
      method: init.method ?? 'GET',
      url: url.href,
      path: url.pathname,
      headers: new Headers(init.headers),
      body,
      init,
      at: performance.now(),
    };
    calls.push(call);
    const own = await answer(call);
    if (own) return own;
    if (call.path === '/saga/v1/spans') return json(202, { accepted: (JSON.parse(body) as { spans: unknown[] }).spans.length });
    if (call.path === '/saga/v1/scores') return json(call.headers.has('odin-user') ? 202 : 201, { ids: ['scr_1'] });
    return json(200, {});
  };
  const to = (path: string) => calls.filter((call) => call.path === path);
  return {
    calls,
    fetch,
    to,
    spans: () => to('/saga/v1/spans').flatMap((call) => (JSON.parse(call.body) as { spans: SentSpan[] }).spans),
    scores: () => to('/saga/v1/scores').flatMap((call) => (JSON.parse(call.body) as { scores: SentScore[] }).scores),
  };
}

export type Fake = ReturnType<typeof fake>;

export function client(saga: Fake, options: OdinOptions = {}, timing: Partial<Timing> = {}): Odin {
  return new Odin({ baseUrl: BASE, key: KEY, ...options, [internal]: { timing: { fetch: saga.fetch, random: () => 0, ...timing } } });
}

/** A promise that the test settles. */
export function gate<T = void>() {
  let open!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => ([open, fail] = [resolve, reject]));
  return { promise, open, fail };
}
