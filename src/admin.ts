// Management, for servers: users and groups (Heimdall), usage (Huginn). A key makes no key and changes no setting or
// ceiling, so those are not here: the console does them.
import type { Http } from './http.js';
import { paginate } from './list.js';
import * as heimdall from './raw/heimdall.js';
import * as huginn from './raw/huginn.js';

type Args<F extends (...args: never[]) => unknown> = Parameters<F>[1];
type Body<F extends (...args: never[]) => unknown> = Args<F> extends { body?: infer B } ? NonNullable<B> : never;
type Query<F extends (...args: never[]) => unknown> = Args<F> extends { query?: infer Q } ? Omit<NonNullable<Q>, 'cursor'> : never;

const users = (http: Http) => ({
  list: (query: Query<typeof heimdall.listUsers> = {} as Query<typeof heimdall.listUsers>) =>
    paginate((cursor) => heimdall.listUsers(http, { query: { ...query, cursor } } as Args<typeof heimdall.listUsers>), 'users'),
  get: (id: string) => heimdall.showUser(http, { path: { id } }),
  create: (user: Body<typeof heimdall.addUser>) => heimdall.addUser(http, { body: user }),
  change: (id: string, change: Body<typeof heimdall.changeUser>) => heimdall.changeUser(http, { path: { id }, body: change }),
  /** Keys of the installation that the user made are revoked in the console: no key may do that. */
  delete: async (id: string): Promise<void> => void (await heimdall.removeUser(http, { path: { id } } as Args<typeof heimdall.removeUser>)),
  sessions: async (id: string) => (await heimdall.listUserSessions(http, { path: { id } })).sessions,
  signOut: async (id: string): Promise<void> => void (await heimdall.endUserSessions(http, { path: { id } })),
  keys: async (id: string) => (await heimdall.listUserKeys(http, { path: { id } })).keys,
  revokeKey: async (id: string, key: string): Promise<void> => void (await heimdall.revokeUserKey(http, { path: { id, key } })),
});

const groups = (http: Http) => ({
  list: async () => (await heimdall.listGroups(http)).groups,
  create: (name: string) => heimdall.addGroup(http, { body: { name } }),
  rename: (id: string, name: string) => heimdall.renameGroup(http, { path: { id }, body: { name } }),
  delete: async (id: string): Promise<void> => void (await heimdall.removeGroup(http, { path: { id } })),
});

const usage = (http: Http) => ({
  get: (query: Query<typeof huginn.getUsage> = {} as Query<typeof huginn.getUsage>) =>
    huginn.getUsage(http, { query } as Args<typeof huginn.getUsage>),
  calls: (query: Query<typeof huginn.listUsageCalls> = {} as Query<typeof huginn.listUsageCalls>) =>
    paginate((cursor) => huginn.listUsageCalls(http, { query: { ...query, cursor } } as Args<typeof huginn.listUsageCalls>), 'rows'),
});

export const admin = (http: Http) => ({
  users: users(http),
  groups: groups(http),
  usage: usage(http),
});
export type Admin = ReturnType<typeof admin>;
