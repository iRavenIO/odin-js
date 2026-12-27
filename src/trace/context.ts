// Which block runs now, and what a model call says of it.

/** How much is kept: `content` keeps the inputs and outputs that the program gives, `facts` none of them. */
export type Capture = 'content' | 'facts';

/** What work inside a block has to know of it. */
export interface Frame {
  /** The installation, the key and the user that the trace belongs to. */
  readonly base: string;
  readonly key: string | undefined;
  readonly user: string | undefined;
  readonly trace: string;
  readonly span: string;
  readonly session: string | undefined;
  /** Only ever set, never taken back. */
  facts: boolean;
  /** The block around this one. */
  readonly above?: Frame | undefined;
  /** The prompts filled in here: `name@version`, and the texts that a call which uses one sends. */
  prompts?: { readonly value: string; readonly texts: readonly string[] }[];
  /** What runs on after the block has ended begins a trace of its own, and keeps the level. */
  ended: boolean;
}

/** Who asks: a client, and whether the whole client is one of facts. */
export interface Place {
  readonly base: string;
  readonly key: string | undefined;
  readonly user: string | undefined;
  readonly facts: boolean;
}

interface Store {
  run<T>(frame: Frame | undefined, fn: () => T): T;
  getStore(): Frame | undefined;
}
interface Platform {
  AsyncLocalStorage?: new () => Store;
  window?: unknown;
  process?: { getBuiltinModule?(name: string): { AsyncLocalStorage?: new () => Store } | undefined };
}

function open(): Store | undefined {
  try {
    const { AsyncLocalStorage, process, window } = globalThis as Platform;
    // A browser has nothing that follows asynchronous work. A page never has it, also not in a test on Node.
    if (window !== undefined) return undefined;
    const Found = AsyncLocalStorage ?? process?.getBuiltinModule?.('node:async_hooks')?.AsyncLocalStorage;
    return Found && new Found();
  } catch {
    return undefined;
  }
}
// Opened at the first use: importing the package touches nothing of the page.
let store: { of: Store | undefined } | undefined;

/** The block that runs now, where the platform can tell. Before the first block there is none. */
export const present = (): Frame | undefined => store?.of?.getStore();

/** Runs `fn` inside a block, or inside none. */
export function within<T>(frame: Frame | undefined, fn: () => T): T {
  store ??= { of: open() };
  return store.of ? store.of.run(frame, fn) : fn();
}

/** Whether work of this client is a part of the trace: the same installation and key, and no other user. */
const belongs = (place: Place, frame: Frame) =>
  !frame.ended && frame.base === place.base && frame.key === place.key && (place.user === undefined || place.user === frame.user);

/** The block under which new work of this client begins. */
export function parentOf(place: Place): Frame | undefined {
  const frame = present();
  return frame && belongs(place, frame) ? frame : undefined;
}

const SESSION = /^[A-Za-z0-9._:-]{1,64}$/;

/** How many filled prompts a block remembers. A call of an older one names none. */
const PROMPTS = 100;

/** Remembers a filled prompt in the block that runs now. Outside a block nothing tells which calls belong to it. */
export function attach(place: Place, value: string, texts: readonly string[]): void {
  const frame = parentOf(place);
  const said = texts.filter((text) => text !== '');
  if (!frame || said.length === 0 || !/^[\x21-\x7e]+$/.test(value)) return;
  (frame.prompts ??= []).push({ value, texts: said });
  if (frame.prompts.length > PROMPTS) frame.prompts.shift();
}

/** The headers that join a model call to a block. */
export function joining(frame: Frame): Record<string, string> {
  return {
    'odin-trace-id': frame.trace,
    'odin-parent-id': frame.span,
    ...(frame.session !== undefined && SESSION.test(frame.session) ? { 'odin-session-id': frame.session } : {}),
  };
}

const MODEL_CALL = /^\/huginn\/(?:v1\/(?:chat\/completions|responses|messages|embeddings)|p\/[^/]+\/.+)$/;

/** The texts that the body of a call holds, without the names of roles, kinds and models. */
function textsOf(body: unknown): Set<string> {
  const found = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (typeof value === 'string') found.add(value);
    else if (typeof value === 'object' && value !== null && depth < 16) {
      for (const [name, item] of Object.entries(value)) {
        if (name !== 'role' && name !== 'type' && name !== 'model') walk(item, depth + 1);
      }
    }
  };
  try {
    const text = body instanceof Uint8Array ? new TextDecoder().decode(body) : body;
    walk(typeof text === 'string' ? JSON.parse(text) : text, 0);
  } catch {
    // A body that is not JSON tells nothing.
  }
  return found;
}

/**
 * The prompt that a call used: the one whose filled texts the body holds. None, or two, and nothing tells which, so no
 * version is named. The body itself decides, so a call that is sent again names the same one.
 */
function promptOf(block: Frame, body: unknown): string | undefined {
  let sent: Set<string> | undefined;
  const found = new Set<string>();
  for (let frame: Frame | undefined = block; frame; frame = frame.above) {
    for (const { value, texts } of frame.prompts ?? []) {
      sent ??= textsOf(body);
      if (texts.every((text) => sent!.has(text))) found.add(value);
    }
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/** Joins a model call to the block that runs now. What the caller set stays, but `odin-trace` is only lowered. */
export function mark(place: Place, path: string, headers: Headers, body?: unknown): void {
  if (!MODEL_CALL.test(path)) return;
  if ((place.facts || present()?.facts) && headers.get('odin-trace') !== 'off') headers.set('odin-trace', 'facts');
  const parent = parentOf(place);
  if (!parent) return;
  // An embedding is not made from a prompt.
  const prompt = /embed[^/]*$/i.test(path) || headers.has('odin-prompt') ? undefined : promptOf(parent, body);
  if (prompt !== undefined) headers.set('odin-prompt', prompt);
  if (headers.has('odin-trace-id') || headers.has('odin-parent-id')) return;
  for (const [name, value] of Object.entries(joining(parent))) if (!headers.has(name)) headers.set(name, value);
}
