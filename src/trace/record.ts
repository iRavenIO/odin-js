// How what a program says of a block becomes a record that the server takes. The server refuses a whole batch for one
// wrong field, so a value that does not fit is made to fit or left out. Nothing here calls code of the program: a
// getter or a toJSON could be slow, throw, or ask a database.

export const KINDS = ['agent', 'tool', 'retrieval', 'step', 'event', 'custom'] as const;
export type Kind = (typeof KINDS)[number];

export const FILE_TYPES = [
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4',
  'video/mp4', 'video/webm', 'application/pdf',
] as const;
export type FileType = (typeof FILE_TYPES)[number];

export const LONGEST_NAME = 200;
const LONGEST_VALUE = 256;
const MOST_PAIRS = 16;
/** One side of the content, in characters: more than the server keeps, so that the server sees and marks each cut. */
export const MOST_SIDE = 1 << 20;
// What the brackets and marks may add after the room is used up.
const SPARE = 2000;
const MOST_VALUES = 20_000;
const DEEPEST = 50;
const MOST_BITS = 10_000;

const PAIR = /^[a-z0-9_]{1,32}$/;
const WORD = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g;
const SECRET_WORDS = new Set([
  'key', 'keys', 'token', 'tokens', 'pass', 'pwd', 'auth', 'authorization', 'cookie', 'cookies', 'bearer', 'jwt', 'pin', 'otp',
  'signature',
]);
const SECRET_PARTS =
  /passw|secret|credential|passphrase|apikey|privatekey|accesskey|accesstoken|authtoken|refreshtoken|idtoken/;
const HIDDEN = '"[hidden]"';
const MORE = '"[more]"';

/** Whether a value of this name is taken for a secret: by a word of the name, or by a part of it. */
function secret(name: string): boolean {
  // A name that is too long to be read whole could be the name of one.
  if (name.length > LONGEST_NAME) return true;
  // The sign of kelvin and letters of full width are ordinary letters here.
  name = name.normalize('NFKC');
  const parts = name.split(/[^a-z]+/i);
  const letters = parts.join('');
  if (SECRET_PARTS.test(letters.toLowerCase())) return true;
  // All letters together, for `p-i-n`; the parts between other characters, for `db_ToKen`; and the words that capitals
  // begin, for `sessionKey`.
  return [letters, ...parts, ...(name.match(WORD) ?? [])].some((word) => SECRET_WORDS.has(word.toLowerCase()));
}

/** The count of tokens is no secret. */
const hides = (name: string, value: unknown): boolean => secret(name) && !(typeof value === 'number' && /tokens$/i.test(name));

// So much of a text is read to see whether it is a name.
const MOST_OF_A_NAME = 4 * LONGEST_NAME;
const getter = (prototype: object, name: string) => Object.getOwnPropertyDescriptor(prototype, name)!.get!;
const TYPED = Object.getPrototypeOf(Uint8Array.prototype) as object;

/** A text, also one that was made with `new String`. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null || isProxy(value) || !(value instanceof String)) return undefined;
  try {
    return String.prototype.valueOf.call(value);
  } catch {
    return undefined;
  }
}

/** The beginning of what may be a name: a text, or its bytes, as servers give the headers of a request. */
function nameOf(value: unknown): string | undefined {
  const text = textOf(value);
  if (text !== undefined) return text.slice(0, MOST_OF_A_NAME);
  if (typeof value !== 'object' || value === null || isProxy(value)) return undefined;
  try {
    let bytes: Uint8Array;
    if (ArrayBuffer.isView(value)) {
      // With the platform's own getters: a class of the program could have others.
      const from = value instanceof DataView ? DataView.prototype : TYPED;
      const [buffer, offset, length] = ['buffer', 'byteOffset', 'byteLength'].map((name) => getter(from, name).call(value) as unknown);
      bytes = new Uint8Array(buffer as ArrayBuffer, offset as number, Math.min(length as number, MOST_OF_A_NAME));
    } else if (value instanceof ArrayBuffer) {
      const length = getter(ArrayBuffer.prototype, 'byteLength').call(value) as number;
      bytes = new Uint8Array(value, 0, Math.min(length, MOST_OF_A_NAME));
    } else return undefined;
    return String.fromCharCode(...bytes);
  } catch {
    return undefined;
  }
}

/** What is stored under a name. A getter has no field. */
type Field = { value: unknown } | undefined;

// The two halves of one header, variable or field, in every writing.
const NAME = /^(?:name|key|header|k)$/;
const VALUE = /^(?:values?|v)$/;
const plain = (name: string) => name.normalize('NFKC').replace(/[\s_-]+/g, '').toLowerCase();

/** Whether a `value` is left out for the `name` beside it. One among entries that are not read could be a secret's. */
function pairOf(entries: readonly (readonly [name: string | undefined, field: Field])[], unread: boolean) {
  let [text, number] = [unread, unread];
  for (const [name, field] of entries) {
    if (name === undefined || !NAME.test(plain(name))) continue;
    // Nobody can tell what a getter or a proxy would say.
    const says = !field || isProxy(field.value) ? 'secret' : nameOf(field.value);
    if (says === undefined) continue;
    text ||= hides(says, '');
    number ||= hides(says, 0);
  }
  return (name: string, value: unknown) => (typeof value === 'number' ? number : text) && VALUE.test(plain(name));
}

/** A sentence is no name in a list. An option has dashes before it. */
function namesOne(text: string): boolean {
  const name = text.trim().normalize('NFKC');
  return /^[\w.-]{1,64}$/.test(name) && secret(name);
}

/**
 * What a text in a list says of a secret: where its value begins in the same text (`--password=...`,
 * `--header=Authorization: ...`), or that it is the next item (`--password`, `Cookie:`).
 */
function tells(text: string): number | 'next' | undefined {
  const read = text.slice(0, MOST_OF_A_NAME);
  let from = 0;
  for (const { index } of read.matchAll(/[:=]/g)) {
    if (namesOne(read.slice(from, index))) {
      const value = text.slice(index + 1).search(/\S/);
      return value < 0 ? 'next' : index + 1 + value;
    }
    from = index + 1;
  }
  return from === 0 && namesOne(read) ? 'next' : undefined;
}

interface Platform {
  process?: { getBuiltinModule?(name: string): { types?: { isProxy?(value: unknown): boolean } } | undefined };
}
let proxies: ((value: unknown) => boolean) | undefined;
try {
  proxies = (globalThis as Platform).process?.getBuiltinModule?.('node:util')?.types?.isProxy;
} catch {
  // As in a browser: nothing there tells a proxy, so one that is recorded is asked.
}
export const isProxy = (value: unknown): boolean => proxies?.(value) === true;

/** Takes the client's own key out of a text. */
export type Clean = { readonly key: string | undefined };

/** At most so many characters, without the key and without halves of a character. */
export function fit(text: string, most: number, { key }: Clean): string {
  let piece = text.slice(0, Math.max(0, most) + (key?.length ?? 0));
  if (key) piece = piece.replaceAll(key, '[credential]');
  return piece.slice(0, Math.max(0, most)).replace(/\p{Surrogate}/gu, '\ufffd');
}

const short = (value: bigint) => BigInt.asIntN(MOST_BITS, value) === value;

/** The text of a plain value. Any other could give away what it holds, so it has none. */
function word(value: unknown, most: number, clean: Clean): string | undefined {
  if (typeof value === 'string') return fit(value, most, clean);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'bigint') return short(value) ? String(value).slice(0, most) : '[int]';
  return undefined;
}

export const label = (value: unknown, most: number, clean: Clean): string => word(value, most, clean) ?? '';

/** The value of a field as it is stored. A getter has none. */
function stored(object: object, name: PropertyKey): { value: unknown } | undefined {
  const field = Object.getOwnPropertyDescriptor(object, name);
  return field && !field.get && !field.set ? { value: field.value } : undefined;
}

/** Tags or meta: the first 16 whose name and value can be sent. */
export function pairs(values: unknown, clean: Clean): Record<string, string> {
  const found: Record<string, string> = {};
  if (typeof values !== 'object' || values === null || isProxy(values)) return found;
  let left = MOST_PAIRS;
  const names = Object.keys(values);
  const entries = names.slice(0, MOST_VALUES).map((name) => [name, stored(values, name)] as const);
  const besideName = pairOf(entries, names.length > entries.length);
  for (const [name, field] of entries) {
    const text = PAIR.test(name) ? word(field?.value, LONGEST_VALUE, clean) : undefined;
    if (text === undefined) continue;
    found[name] = hides(name, field?.value) || besideName(name, field?.value) ? '[hidden]' : text;
    if (--left === 0) break;
  }
  return found;
}

/** The name of a value's kind, from what is stored in its classes. */
function kindOf(value: object): string {
  let at: object | null = value;
  for (let i = 0; i < 20 && (at = Object.getPrototypeOf(at) as object | null) && !isProxy(at); i++) {
    const made = stored(at, 'constructor')?.value;
    const name = typeof made === 'function' && !isProxy(made) ? stored(made, 'name')?.value : undefined;
    const text = typeof name === 'string' && name ? name : stored(at, Symbol.toStringTag)?.value;
    if (typeof text === 'string' && text) return text.slice(0, LONGEST_NAME);
  }
  return 'object';
}

export const kindOfError = (error: unknown): string => {
  try {
    if (typeof error !== 'object' || error === null) return typeof error;
    return isProxy(error) ? 'Proxy' : kindOf(error);
  } catch {
    return 'Error';
  }
};

const isPlain = (value: object) => {
  const above = Object.getPrototypeOf(value) as object | null;
  // Also of another window or context.
  return above === null || (!isProxy(above) && Object.getPrototypeOf(above) === null && Object.hasOwn(above, 'hasOwnProperty'));
};

const sizeOf = Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!;

/** Writes values as JSON. It stops when it has written as much as is kept, so a large value costs no more. */
export class Writer {
  #left = MOST_VALUES;
  #room = MOST_SIDE - SPARE;
  readonly #clean: Clean;
  readonly #around: object[] = [];

  constructor(clean: Clean) {
    this.#clean = clean;
  }

  full(): boolean {
    return this.#left <= 0 || this.#room <= 0;
  }

  write(value: unknown): string {
    this.#left--;
    if (this.#left < 0 || this.#room <= 0) return MORE;
    switch (typeof value) {
      case 'string':
        return this.#text(value);
      case 'number':
        return this.#take(Number.isFinite(value) ? String(value) : `"${value}"`);
      case 'boolean':
        return this.#take(String(value));
      case 'bigint':
        return this.#take(`"${short(value) ? value : '[int]'}"`);
      case 'undefined':
        return this.#take('null');
      case 'object':
        return value === null ? this.#take('null') : this.#object(value);
      default:
        return this.#take(`"[${typeof value}]"`);
    }
  }

  #take(text: string): string {
    this.#room -= text.length + 1;
    return text;
  }

  #text(value: string): string {
    let piece = fit(value, this.#room, this.#clean);
    let text = JSON.stringify(piece);
    // A character may take six in JSON.
    while (text.length > this.#room + 2) {
      piece = piece.slice(0, Math.floor((piece.length * this.#room) / text.length));
      text = JSON.stringify(piece);
    }
    return this.#take(text);
  }

  #object(value: object): string {
    if (isProxy(value)) return this.#take('"[Proxy]"');
    if (this.#around.includes(value)) return this.#take('"[circle]"');
    if (this.#around.length >= DEEPEST) return this.#take(MORE);
    this.#around.push(value);
    try {
      if (Array.isArray(value)) return this.#list(value.length, (i) => stored(value, i) ?? (i in value ? undefined : { value: null }));
      if (value instanceof Date) {
        const time = Date.prototype.getTime.call(value);
        return this.#take(Number.isNaN(time) ? '"[Date]"' : `"${Date.prototype.toISOString.call(value)}"`);
      }
      const text = textOf(value);
      if (text !== undefined) return this.#text(text);
      if (value instanceof Map) {
        const all = Map.prototype.entries.call(value) as Iterator<[unknown, unknown]>;
        const entries: [unknown, Field][] = [];
        for (let step = all.next(); !step.done && entries.length <= this.#left; step = all.next()) entries.push([step.value[0], { value: step.value[1] }]);
        return this.#named(entries);
      }
      if (value instanceof Set) {
        const items = Set.prototype.values.call(value);
        return this.#list(sizeOf.call(value) as number, () => ({ value: items.next().value }));
      }
      const plain = isPlain(value);
      // The enumerable fields of an error can hold its message or its request.
      if (!plain && (value instanceof Error || ArrayBuffer.isView(value))) return this.#text(`[${kindOf(value)}]`);
      const names = Object.keys(value);
      if (!plain && names.length === 0) return this.#text(`[${kindOf(value)}]`);
      return this.#named(names.slice(0, this.#left + 1).map((name) => [name, stored(value, name)]));
    } finally {
      this.#around.pop();
    }
  }

  #list(length: number, at: (i: number) => Field): string {
    const items: string[] = [];
    let hidden = false;
    for (let i = 0; i < length; i++) {
      if (this.full()) {
        items.push(MORE);
        break;
      }
      const item = at(i);
      if (hidden) {
        // ["authorization", "..."]: the way headers and arguments are written as a list. It names nothing itself.
        items.push(this.#hide());
        hidden = false;
        continue;
      }
      const text = item && (textOf(item.value) ?? nameOf(item.value));
      const told = text === undefined ? undefined : tells(text);
      if (typeof told === 'number' && item && textOf(item.value) !== undefined) {
        this.#left--;
        items.push(this.#text(`${text!.slice(0, told)}[hidden]`));
        continue;
      }
      hidden = told === 'next';
      items.push(item ? this.write(item.value) : this.#take('"[getter]"'));
    }
    return `[${items.join()}]`;
  }

  #hide(): string {
    this.#left--;
    return this.#take(HIDDEN);
  }

  /** The fields of an object, or the entries of a Map: one more than can be written, when there are more. */
  #named(entries: readonly (readonly [name: unknown, field: Field])[]): string {
    const items: string[] = [];
    const besideName = pairOf(entries.map(([name, field]) => [nameOf(name), field]), entries.length > this.#left);
    for (const [name, field] of entries) {
      if (this.full()) {
        items.push(`${MORE}:${MORE}`);
        break;
      }
      if (field && field.value === undefined) {
        this.#left--;
        continue;
      }
      const written = word(textOf(name) ?? name, LONGEST_NAME + 1, this.#clean);
      const own = written ?? `[${typeof name === 'object' && name && !isProxy(name) ? kindOf(name) : typeof name}]`;
      const read = written ?? nameOf(name);
      // What cannot be read could be the name of a secret, as one that is too long.
      const hidden = read === undefined || hides(read, field?.value) || besideName(read, field?.value);
      const key = this.#text(own.slice(0, LONGEST_NAME));
      items.push(`${key}:${hidden ? this.#hide() : field ? this.write(field.value) : this.#take('"[getter]"')}`);
    }
    return `{${items.join()}}`;
  }
}

/** The text of an input or an output: a text as it is, and anything else as JSON. */
export function content(value: unknown, clean: Clean): string | undefined {
  if (value === undefined) return undefined;
  try {
    return typeof value === 'string' ? fit(value, MOST_SIDE, clean) : new Writer(clean).write(value);
  } catch {
    return '[unreadable]';
  }
}

export type Plain = string | number | boolean | readonly Plain[] | { readonly [name: string]: Plain | undefined };

/** JSON of a record of our own, without a toJSON that the program may have put on every object. */
export function json(value: Plain): string {
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${(value as readonly Plain[]).map(json).join()}]`;
  const fields = Object.entries(value as Record<string, Plain | undefined>).filter((field): field is [string, Plain] => field[1] !== undefined);
  return `{${fields.map(([name, item]) => `${JSON.stringify(name)}:${json(item)}`).join()}}`;
}
