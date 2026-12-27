// Prompts: fetched from Saga, kept 60 seconds, filled in, and named on the model call that uses them.
import { OdinError } from './error.js';
import type { Http, RequestOptions } from './http.js';
import { getPrompt } from './raw/saga.js';
import { attach } from './trace/context.js';
import type { Place } from './trace/context.js';

export interface PromptMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Prompt<Body extends string | PromptMessage[] = string | PromptMessage[]> {
  readonly name: string;
  readonly kind: 'text' | 'chat';
  readonly version: number;
  readonly label: string;
  readonly body: Body;
  readonly variables: readonly string[];
  readonly config: Readonly<Record<string, unknown>>;
  /** Saga was away when the prompt was due to be fetched again: this is the last version it gave. */
  readonly stale: boolean;
  /**
   * The header that names this version on a model call. Inside a traced block it is set by itself on a call that sends
   * the filled texts as `render` gave them. Set it yourself when the program changes them.
   */
  readonly headers: Readonly<Record<string, string>>;
  /** The body with its `{{variables}}` filled in. Throws, before anything is paid for, when one has no value. */
  render(values?: Readonly<Record<string, string | number | boolean>>): Body;
}

export interface PromptOptions extends RequestOptions {
  /** Default: `production`, when no version is given. */
  label?: string | undefined;
  version?: number | undefined;
}

const KEPT = 60_000;
/** How long the last version stands in before Saga is asked again. */
const AWAY = 10_000;
/** How long a fetch may take when there is a last version to fall back on. */
const PATIENCE = 5_000;
const VARIABLE = /\{\{([a-z][a-z0-9_]{0,31})\}\}/g;

type Served = Awaited<ReturnType<typeof getPrompt>>;

/** Whether the failure says that Saga is away. A refusal, such as `prompt_not_found`, is an answer. */
const away = (error: unknown) =>
  !(error instanceof OdinError) || error.status === 0 || error.status === 429 || error.status >= 500;

export class Prompts {
  readonly #http: Http;
  readonly #place: Place;
  readonly #now: () => number;
  readonly #kept = new Map<string, { served: Served; until: number; stale: boolean }>();

  constructor(http: Http, place: Place, now: () => number = Date.now) {
    this.#http = http;
    this.#place = place;
    this.#now = now;
  }

  async get(name: string, options: PromptOptions = {}): Promise<Prompt> {
    const { version, signal } = options;
    const label = version === undefined ? (options.label ?? 'production') : options.label;
    const slot = JSON.stringify([name, label, version]);
    let entry = this.#kept.get(slot);
    if (!entry || this.#now() >= entry.until) {
      const limit = new AbortController();
      const stop = () => limit.abort(signal?.reason);
      signal?.addEventListener('abort', stop, { once: true });
      const timer = entry && setTimeout(() => limit.abort(new TypeError('Saga took too long')), PATIENCE);
      try {
        signal?.throwIfAborted();
        const served = await getPrompt(this.#http, { path: { name }, query: { label, version } } as Parameters<typeof getPrompt>[1], { ...options, signal: limit.signal });
        entry = { served, until: this.#now() + KEPT, stale: false };
      } catch (error) {
        const newer = this.#kept.get(slot);
        // Another call was answered meanwhile: nothing older takes its place.
        if (!signal?.aborted && away(error) && newer && newer !== entry) return this.#prompt(newer.served, newer.stale);
        if (signal?.aborted || !entry || !away(error)) {
          if (!signal?.aborted && !away(error) && newer === entry) this.#kept.delete(slot);
          throw error;
        }
        entry = { served: entry.served, until: this.#now() + AWAY, stale: true };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      }
      this.#kept.set(slot, entry);
    }
    return this.#prompt(entry.served, entry.stale);
  }

  #prompt(served: Served, stale: boolean): Prompt {
    const value = `${served.name}@${served.version}`;
    const place = this.#place;
    // A copy each time: what a program does with one answer does not reach the next.
    const data = structuredClone(served);
    return {
      name: data.name,
      kind: data.kind,
      version: data.version,
      label: data.label,
      body: data.body as string | PromptMessage[],
      variables: data.variables,
      config: data.config as Record<string, unknown>,
      stale,
      headers: { 'odin-prompt': value },
      render(values = {}) {
        const missing = new Set<string>();
        const fill = (text: string) =>
          text.replace(VARIABLE, (whole, key: string) => {
            const given = Object.hasOwn(values, key) ? values[key] : undefined;
            if (given === undefined || given === null) missing.add(key);
            return given === undefined || given === null ? whole : String(given);
          });
        const body = data.body as string | PromptMessage[];
        const filled =
          typeof body === 'string' ? fill(body) : body.map(({ role, content }) => ({ role, content: fill(content) }));
        // The names of the variables only: a value is content.
        if (missing.size > 0) throw new TypeError(`the prompt has no value for: ${[...missing].join(', ')}`);
        attach(place, value, typeof filled === 'string' ? [filled] : filled.map((message) => message.content));
        return filled;
      },
    };
  }
}
