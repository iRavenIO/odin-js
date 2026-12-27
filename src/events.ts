import { OdinError } from './error.js';

/** One server-sent event. */
export interface ServerEvent {
  readonly event: string;
  readonly data: string;
  readonly id: string;
}

// Of the characters of one event. A larger one would fill the memory of the program.
const LARGEST = 10_000_000;

const broken = (reason: string, message: string) =>
  new OdinError({ code: '', status: 0, message, requestId: '', details: { reason } });

/** The event stream format of the HTML standard, but an event that is cut off is not dropped in silence. */
class Decoder {
  #text = new TextDecoder();
  #tail = '';
  #event = '';
  #id = '';
  #data: string[] = [];
  #size = 0;
  #begun = false;

  *feed(bytes: Uint8Array): Generator<ServerEvent, void, undefined> {
    const text = this.#text.decode(bytes, { stream: true });
    // Looked for in the new piece alone: a long line in many pieces is not read again and again.
    if (!/[\r\n]/.test(text) && !this.#tail.endsWith('\r')) this.#tail += text;
    else {
      const lines = (this.#tail + text).split(/\r\n|\n|\r(?!$)/);
      this.#tail = lines.pop() ?? '';
      const found: ServerEvent[] = [];
      for (const line of lines) this.#line(line, found);
      yield* found;
    }
    if (this.#size + this.#tail.length > LARGEST) {
      throw broken('event_too_large', `An event of the stream has more than ${LARGEST} characters`);
    }
  }

  /** What the end of the stream completes. Throws when it cuts an event. */
  end(): ServerEvent[] {
    const found: ServerEvent[] = [];
    const rest = this.#tail + this.#text.decode();
    // A last "\r" waited for a "\n" that may have followed.
    if (rest.endsWith('\r')) this.#line(rest.slice(0, -1), found);
    if (this.#begun || (rest !== '' && !rest.endsWith('\r'))) {
      throw broken('incomplete', 'The stream broke off inside an event');
    }
    return found;
  }

  #line(line: string, found: ServerEvent[]): void {
    if (line === '') {
      if (this.#data.length > 0) found.push({ event: this.#event || 'message', data: this.#data.join('\n'), id: this.#id });
      this.#event = '';
      this.#data = [];
      this.#size = 0;
      this.#begun = false;
      return;
    }
    if (line.startsWith(':')) return;
    this.#size += line.length;
    const colon = line.indexOf(':');
    const name = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (name === 'event') this.#event = value;
    else if (name === 'data') this.#data.push(value);
    else if (name === 'id' && !value.includes('\0')) this.#id = value;
    else return;
    this.#begun = true;
  }
}

/**
 * The events of an answer: `for await (const event of stream)`. It is read once. Leaving the loop, or `close()`,
 * gives the connection back. A stream that breaks throws an `OdinError` and never looks like an end.
 */
export class EventStream implements AsyncIterable<ServerEvent> {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  readonly #events: AsyncGenerator<ServerEvent, void, undefined>;
  readonly #signal: AbortSignal | undefined;

  constructor(body: ReadableStream<Uint8Array> | null, signal?: AbortSignal) {
    this.#reader = body?.getReader();
    this.#signal = signal;
    this.#events = this.#read();
  }

  [Symbol.asyncIterator](): AsyncIterator<ServerEvent, void, undefined> {
    return this.#events;
  }

  async close(): Promise<void> {
    await this.#reader?.cancel().catch(() => {});
  }

  async *#read(): AsyncGenerator<ServerEvent, void, undefined> {
    const decoder = new Decoder();
    try {
      for (;;) {
        const piece = await this.#next();
        yield* piece === undefined ? decoder.end() : decoder.feed(piece);
        if (piece === undefined) return;
      }
    } finally {
      await this.close();
    }
  }

  async #next(): Promise<Uint8Array | undefined> {
    try {
      const result = await this.#reader?.read();
      return result?.value;
    } catch {
      this.#signal?.throwIfAborted();
      throw broken('incomplete', 'The stream broke off');
    }
  }
}
