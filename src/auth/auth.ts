// Sign-in of a user in a browser: the code flow with PKCE.
// The access token lives in memory only. sessionStorage holds the refresh token and, between the
// redirect and the callback, the state, the nonce, the code verifier and the return path.
// Nothing is written to localStorage. No message made here holds a token, a code or a verifier.

import { OdinError, type Timing } from '../http.js';
import { claimTab } from './tab.js';

/** Who is signed in, for display. The products check the token themselves. */
export interface User {
  readonly id: string;
  readonly name: string;
  readonly groups: readonly string[];
  readonly attributes: Readonly<Record<string, unknown>>;
}

export interface AuthSettings {
  /** The installation's address, without a slash at the end. */
  baseUrl: string;
  clientId: string;
  redirectUri?: string | undefined;
  postLogoutRedirectUri?: string | undefined;
  scopes?: readonly string[] | undefined;
  timing: Pick<Timing, 'fetch' | 'now'>;
}

interface Pending {
  state: string;
  nonce: string;
  verifier: string;
  path: string;
}
interface Tokens {
  access: string;
  refresh: string;
  expiresIn: number;
  identity: string | undefined;
}

const SCOPE = ['openid', 'profile', 'email', 'offline_access'];
// What Odin takes in a token: at most 20 scopes, each in this form. A token with another is refused everywhere.
const SCOPE_FORM = /^[a-z0-9._]{1,64}$/;
const MOST_SCOPES = 20;

/** The scopes to ask for: those of every sign-in and the application's own. */
function scope(added: readonly string[] = []): string {
  if (!Array.isArray(added) || !added.every((s) => typeof s === 'string' && SCOPE_FORM.test(s))) {
    throw new TypeError('scopes: each is 1 to 64 characters of a-z, 0-9, dot and underscore');
  }
  const all = [...new Set([...SCOPE, ...added])];
  if (all.length > MOST_SCOPES) {
    throw new TypeError(`scopes: at most ${MOST_SCOPES - SCOPE.length} besides ${SCOPE.join(' ')}`);
  }
  return all.join(' ');
}
// A request given up too early may already have used the token.
const TIMEOUT = 30_000;
// Renewed this long before the end.
const EARLY = 30_000;
// The leeway of the clocks, in seconds.
const LEEWAY = 60;

const refused = () =>
  new OdinError({ code: 'invalid_grant', status: 401, message: 'The session has ended.', requestId: '', details: {} });
const failed = (message: string, status = 0, code = '') =>
  new OdinError({ code, status, message, requestId: '', details: {} });

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' ? value : '');

function claims(token: string): Record<string, unknown> {
  try {
    const part = (token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(part), (c) => c.charCodeAt(0));
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

/** The path if it is one of this origin and not the callback, else `/`. */
function ownPath(path: unknown, origin: string, callback: string): string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return '/';
  // A browser reads a backslash as a slash and drops tabs and line ends.
  if (/[\\\u0000-\u001f\u007f]/.test(path)) return '/';
  const url = new URL(path, origin);
  // "/.//host" resolves to the path "//host", which names another server.
  if (url.origin !== origin || url.pathname.startsWith('//') || url.pathname === callback) return '/';
  return url.pathname + url.search + url.hash;
}

/** The sign-in of one client on one page. */
export class Session {
  readonly #settings: AuthSettings;
  readonly #page: Window;
  readonly #authority: string;
  readonly #redirect: URL;
  readonly #keys: { refresh: string; pending: string; tab: string };
  readonly #listeners = new Set<(user: User | undefined) => void>();
  #access: { value: string; renewAt: number; expiresAt: number } | undefined;
  #user: User | undefined;
  // Grows at every sign-out: an answer that was asked for before it is not taken.
  #generation = 0;
  #leaving = false;
  #askPassword = false;
  #renewing: Promise<string> | undefined;
  #signingIn: Promise<void> | undefined;
  #claimed: Promise<void> = Promise.resolve();
  #booting: Promise<void> | undefined;

  constructor(settings: AuthSettings, page: Window) {
    this.#settings = settings;
    this.#page = page;
    this.#authority = `${settings.baseUrl}/heimdall`;
    this.#redirect = new URL(settings.redirectUri ?? '/callback', page.location.origin);
    if (this.#redirect.origin !== page.location.origin) {
      throw new TypeError('redirectUri must be of the origin of this page');
    }
    const name = `${settings.clientId}@${settings.baseUrl}`;
    this.#keys = { refresh: `odin.refresh.${name}`, pending: `odin.signin.${name}`, tab: `odin.tab.${name}` };
  }

  get user(): User | undefined {
    return this.#user;
  }

  onChange(listener: (user: User | undefined) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Takes the callback and claims the tab, once. The address is cleaned before anything is awaited. */
  boot(): Promise<void> {
    if (this.#booting) return this.#booting;
    const { location, history, sessionStorage: storage } = this.#page;
    let callback: { query: URLSearchParams; pending: Pending | undefined } | undefined;
    const url = new URL(location.href);
    const here = url.origin === this.#redirect.origin && url.pathname === this.#redirect.pathname;
    if (here && (url.searchParams.has('code') || url.searchParams.has('error'))) {
      const query = new URLSearchParams(url.search);
      for (const name of ['code', 'state', 'error', 'error_description']) url.searchParams.delete(name);
      history.replaceState(history.state, '', url.pathname + url.search);
      callback = { query, pending: this.#takePending() };
    }
    this.#claimed = claimTab(this.#page, this.#keys.tab, () => storage.removeItem(this.#keys.refresh));
    this.#booting = this.#claimed.then(() => (callback ? this.#finish(callback.query, callback.pending) : undefined));
    this.#booting.catch(() => {});
    return this.#booting;
  }

  /** The callback, and then a renewal if a session is kept. A second call tries a failed renewal again. */
  async ready(): Promise<User | undefined> {
    await this.boot();
    await this.token();
    return this.#user;
  }

  /** The access token to send, renewed if it is near its end; undefined when nobody is signed in. */
  async token(): Promise<string | undefined> {
    // A callback that failed is told by ready(); the calls go on with what there is.
    await this.boot().catch(() => {});
    if (this.#leaving) return undefined;
    const access = this.#access;
    if (access && this.#settings.timing.now() < access.renewAt) return access.value;
    if (!this.#renewing && !this.#stored()) {
      return access && this.#settings.timing.now() < access.expiresAt ? access.value : undefined;
    }
    try {
      return await this.#renew();
    } catch (error) {
      // The network failed: the token that is left still works.
      const left = this.#access;
      if (left && this.#settings.timing.now() < left.expiresAt) return left.value;
      throw error;
    }
  }

  /** After a 401: the token to try once more, or undefined. */
  async after401(used: string): Promise<string | undefined> {
    if (this.#leaving || !this.#access) return undefined;
    // Another call may have renewed since this one was sent.
    if (this.#access.value !== used) return this.#access.value;
    if (!this.#renewing && !this.#stored()) return undefined;
    return this.#renew();
  }

  /** The new token was refused as well. */
  refuse(used: string): void {
    if (this.#access?.value === used) this.#end();
  }

  signIn(returnTo?: string): Promise<void> {
    return (this.#signingIn ??= this.#begin(returnTo).finally(() => (this.#signingIn = undefined)));
  }

  async signOut(): Promise<void> {
    this.boot().catch(() => {});
    this.#generation++;
    this.#leaving = true;
    try {
      await this.#claimed;
      const storage = this.#page.sessionStorage;
      const stored = this.#stored();
      storage.removeItem(this.#keys.refresh);
      storage.removeItem(this.#keys.pending);
      this.#access = undefined;
      this.#setUser(undefined);
      // A renewal on its way brings the token that has to be revoked.
      const newer = await this.#renewing?.then(
        () => this.#last,
        () => undefined,
      );
      const token = newer ?? stored;
      if (token) await this.#revoke(token);
      const out = new URL(`${this.#authority}/logout`);
      out.searchParams.set('client_id', this.#settings.clientId);
      out.searchParams.set(
        'post_logout_redirect_uri',
        this.#settings.postLogoutRedirectUri ?? `${this.#page.location.origin}/`,
      );
      this.#page.location.assign(out.href);
    } finally {
      this.#leaving = false;
    }
  }

  // The refresh token of the last renewal, for a sign-out that waits for it.
  #last: string | undefined;

  #stored(): string | null {
    return this.#page.sessionStorage.getItem(this.#keys.refresh);
  }

  /** Read and removed in one step: state, nonce and verifier are used once. */
  #takePending(): Pending | undefined {
    const storage = this.#page.sessionStorage;
    const raw = storage.getItem(this.#keys.pending);
    storage.removeItem(this.#keys.pending);
    try {
      const value: unknown = JSON.parse(raw ?? 'null');
      if (!isObject(value)) return undefined;
      const { state, nonce, verifier, path } = value;
      if (!text(state) || !text(nonce) || !text(verifier)) return undefined;
      return { state: text(state), nonce: text(nonce), verifier: text(verifier), path: text(path) };
    } catch {
      return undefined;
    }
  }

  async #begin(returnTo: string | undefined): Promise<void> {
    await this.boot().catch(() => {});
    if (!crypto.subtle) throw new Error('Sign-in needs a secure context: https, or http://localhost');
    const { location, sessionStorage: storage } = this.#page;
    const pending: Pending = {
      state: random(),
      nonce: random(),
      verifier: random(),
      path: ownPath(returnTo ?? location.pathname + location.search + location.hash, location.origin, this.#redirect.pathname),
    };
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pending.verifier));
    storage.setItem(this.#keys.pending, JSON.stringify(pending));
    const url = new URL(`${this.#authority}/authorize`);
    url.search = new URLSearchParams({
      client_id: this.#settings.clientId,
      redirect_uri: this.#redirect.href,
      response_type: 'code',
      scope: scope(this.#settings.scopes),
      state: pending.state,
      nonce: pending.nonce,
      code_challenge: base64url(new Uint8Array(digest)),
      code_challenge_method: 'S256',
      // Heimdall's cookie would bring the user back at once, to be refused again without end.
      ...(this.#askPassword && { prompt: 'login' }),
    }).toString();
    location.assign(url.href);
  }

  async #finish(query: URLSearchParams, pending: Pending | undefined): Promise<void> {
    if (!pending || query.get('state') !== pending.state) {
      throw failed('No sign-in of this tab waits for this callback');
    }
    const error = query.get('error');
    if (error !== null) {
      const known = ['access_denied', 'invalid_request', 'login_required'].includes(error) ? error : '';
      throw failed('The sign-in was refused', 0, known);
    }
    const generation = this.#generation;
    const tokens = await this.#grant({
      grant_type: 'authorization_code',
      code: query.get('code') ?? '',
      redirect_uri: this.#redirect.href,
      code_verifier: pending.verifier,
    });
    let identity: Record<string, unknown>;
    try {
      this.#checkAudience(tokens);
      identity = this.#identity(tokens, pending.nonce);
    } catch (error) {
      await this.#revoke(tokens.refresh);
      throw error;
    }
    if (generation !== this.#generation) return this.#revoke(tokens.refresh);
    this.#askPassword = false;
    await this.#accept(tokens, generation, text(identity['name']));
    const { history, location } = this.#page;
    history.replaceState(history.state, '', ownPath(pending.path, location.origin, this.#redirect.pathname));
  }

  /**
   * OpenID Connect Core 3.1.3.7. The signature is not checked: the token comes straight from the
   * token endpoint, where item 6 lets the check of the TLS server stand in its place.
   */
  #identity(tokens: Tokens, nonce: string): Record<string, unknown> {
    const value = claims(tokens.identity ?? '');
    const { iss, aud, azp, exp, sub } = value;
    const audiences: unknown[] = Array.isArray(aud) ? aud : [aud];
    const { clientId, timing } = this.#settings;
    const wrong =
      iss !== this.#authority
        ? 'issuer'
        : audiences.length !== 1 || audiences[0] !== clientId || (azp !== undefined && azp !== clientId)
          ? 'audience'
          : typeof exp !== 'number' || exp + LEEWAY <= timing.now() / 1000
            ? 'expiry'
            : value['nonce'] !== nonce
              ? 'nonce'
              : !text(sub) || claims(tokens.access)['sub'] !== sub
                ? 'subject'
                : undefined;
    if (wrong) throw failed(`The identity token was refused: ${wrong}`);
    return value;
  }

  /**
   * An access token is for this application and the platform: `["odin", <client id>]`. `odin` alone says nothing,
   * because it is in the token of every application. The signature is the products' to check.
   */
  #checkAudience(tokens: Tokens): void {
    const { aud } = claims(tokens.access);
    const ours =
      Array.isArray(aud) &&
      aud.every((one) => typeof one === 'string') &&
      aud.includes('odin') &&
      aud.includes(this.#settings.clientId);
    if (!ours) throw failed('The access token was refused: audience');
  }

  /** One renewal at a time: every caller gets the same promise. */
  #renew(): Promise<string> {
    return (this.#renewing ??= this.#renewNow().finally(() => (this.#renewing = undefined)));
  }

  async #renewNow(): Promise<string> {
    const generation = this.#generation;
    const token = this.#stored();
    if (!token) throw refused();
    let tokens: Tokens;
    try {
      tokens = await this.#grant({ grant_type: 'refresh_token', refresh_token: token });
    } catch (error) {
      if (error instanceof OdinError && error.code === 'invalid_grant' && generation === this.#generation) this.#end();
      throw error;
    }
    try {
      this.#checkAudience(tokens);
    } catch (error) {
      // The old refresh token is used up, and the new one is not ours to keep.
      if (generation === this.#generation) this.#end();
      await this.#revoke(tokens.refresh);
      throw error;
    }
    this.#last = tokens.refresh;
    if (generation === this.#generation) await this.#accept(tokens, generation, undefined);
    return tokens.access;
  }

  #end(): void {
    this.#askPassword = true;
    this.#access = undefined;
    this.#page.sessionStorage.removeItem(this.#keys.refresh);
    this.#setUser(undefined);
  }

  async #accept(tokens: Tokens, generation: number, name: string | undefined): Promise<void> {
    const { timing } = this.#settings;
    const life = tokens.expiresIn * 1000;
    this.#page.sessionStorage.setItem(this.#keys.refresh, tokens.refresh);
    this.#access = {
      value: tokens.access,
      renewAt: timing.now() + life - Math.min(EARLY, life / 2),
      expiresAt: timing.now() + life,
    };
    const { sub, groups, attrs } = claims(tokens.access);
    const id = text(sub);
    // A renewal brings no identity token, and the access token holds no name.
    const known = name ?? (this.#user?.id === id ? this.#user.name : await this.#name(tokens.access));
    if (generation !== this.#generation) return;
    this.#setUser(
      Object.freeze({
        id,
        name: known,
        groups: Object.freeze(Array.isArray(groups) ? groups.filter((g): g is string => typeof g === 'string') : []),
        attributes: Object.freeze(isObject(attrs) ? { ...attrs } : {}),
      }),
    );
  }

  async #name(access: string): Promise<string> {
    try {
      const response = await this.#send('userinfo', { headers: { authorization: `Bearer ${access}` } });
      const body: unknown = await response.json();
      return response.ok && isObject(body) ? text(body['name']) : '';
    } catch {
      return '';
    }
  }

  #setUser(user: User | undefined): void {
    if (JSON.stringify(user) === JSON.stringify(this.#user)) return;
    this.#user = user;
    for (const listener of this.#listeners) {
      try {
        listener(user);
      } catch (error) {
        // A listener of the application must not break a renewal or a sign-out.
        globalThis.reportError?.(error);
      }
    }
  }

  /** Only to the installation, and no redirect is followed. */
  #send(route: string, init: RequestInit): Promise<Response> {
    return this.#settings.timing.fetch(new URL(`${this.#authority}/${route}`), {
      ...init,
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(TIMEOUT),
    });
  }

  #post(route: string, fields: Record<string, string>): Promise<Response> {
    return this.#send(route, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...fields, client_id: this.#settings.clientId }).toString(),
    });
  }

  /** The token endpoint, tried once: a second try would use the token twice. */
  async #grant(fields: Record<string, string>): Promise<Tokens> {
    let response: Response;
    let body: unknown;
    try {
      response = await this.#post('token', fields);
      body = await response.json().catch(() => undefined);
    } catch {
      throw failed('Heimdall did not answer');
    }
    const answer = isObject(body) ? body : {};
    if (!response.ok) {
      if (answer['error'] === 'invalid_grant') throw refused();
      throw failed(`Heimdall answered the token request with HTTP ${response.status}`, response.status);
    }
    const { access_token: access, refresh_token: refresh, expires_in: expiresIn, id_token: identity } = answer;
    if (!text(access) || !text(refresh) || typeof expiresIn !== 'number') {
      throw failed('Heimdall answered without tokens', response.status);
    }
    return { access: text(access), refresh: text(refresh), expiresIn, identity: text(identity) || undefined };
  }

  async #revoke(token: string): Promise<void> {
    try {
      await this.#post('revoke', { token });
    } catch {
      // The tab forgets the token whether or not Heimdall answers.
    }
  }
}

// One session for each client on each page: two would renew with the same token.
const sessions = new WeakMap<Window, Map<string, Session>>();

/** The name under which `http` reaches the tokens. Not part of the package. */
export const session: unique symbol = Symbol('odin.session');

/** `odin.auth`. Without a browser or without clientId there is nobody to sign in. */
export class Auth {
  readonly #session: Session | undefined;

  constructor(settings: AuthSettings | undefined) {
    // Wrong scopes are told at once, not at the first sign-in.
    if (settings) scope(settings.scopes);
    const page = (globalThis as { window?: Window }).window;
    if (!settings || !page?.location || !page.sessionStorage) return;
    let ofPage = sessions.get(page);
    if (!ofPage) sessions.set(page, (ofPage = new Map()));
    const key = `${settings.clientId}@${settings.baseUrl}`;
    let session = ofPage.get(key);
    if (!session) ofPage.set(key, (session = new Session(settings, page)));
    this.#session = session;
    // At once, so that the code and the state leave the address; ready() tells what went wrong.
    session.ready().catch(() => {});
  }

  /** Who is signed in; undefined when nobody is, and until ready() has finished. */
  get user(): User | undefined {
    return this.#session?.user;
  }

  /** Called when the user, their groups or their attributes change. Returns how to stop. */
  onChange(listener: (user: User | undefined) => void): () => void {
    return this.#session?.onChange(listener) ?? (() => {});
  }

  /** Waits for the callback or the renewal that the start of the page needs. */
  async ready(): Promise<User | undefined> {
    return this.#session?.ready();
  }

  /** Leaves the page for Heimdall's sign-in. `returnTo` is a path of this origin; default: this page. */
  async signIn(returnTo?: string): Promise<void> {
    return this.#need().signIn(returnTo);
  }

  /** Revokes the session, forgets it, and leaves the page for /heimdall/logout. */
  async signOut(): Promise<void> {
    return this.#need().signOut();
  }

  get [session](): Session | undefined {
    return this.#session;
  }

  #need(): Session {
    if (!this.#session) throw new Error('Signing a user in needs a browser and the option clientId, without a key');
    return this.#session;
  }
}
