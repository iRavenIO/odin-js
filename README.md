# odin-js

The TypeScript and JavaScript library for [Odin](https://odin.iraven.io), the back end for AI agents: sign-in, model calls, traces, prompts and each user's own data. For servers and browsers.

- **Model calls** through Odin's gateway, with the vendor's own client library.
- **Traces** of your code, joined to the model calls it makes.
- **Prompts** with versions, kept for a minute and named on the calls that use them.
- **Data**: files with versions, SQL tables, vector collections and memory in each user's own space.
- **Sign-in** of a user in a browser, with PKCE.
- **Every route** of Odin as a typed function, under `raw`.

It runs on Node 20.16 or later, Deno, Bun and in browsers, and needs no other package.

## Install

You need the address of an Odin installation, version 0.6.1 or later for all that is here. The code of Odin itself is in [iRavenIO/odin](https://github.com/iRavenIO/odin) and the repositories beside it. [Install](https://odin.iraven.io/docs/install/) says how to install it. [odin.iraven.io](https://odin.iraven.io) says what works. The package is not on npm yet, so take it from the release:

```sh
npm install https://github.com/iRavenIO/odin-js/releases/download/0.6.1/iraven-odin-0.6.1.tgz
```

A version of the library has the number of the Odin release whose routes it knows. Below 1.0 a new version may change names, so pin an exact one.

## State

| Part | State |
|---|---|
| Model calls, traces, prompts, sign-in in a browser | Works; the tests run against servers on the same machine |
| Files, tables, collections, memory, management | Works in the same tests |
| Traces from a signed-in user's browser | The code is here; an installation accepts traces only from a key, so not yet |

## Models

Use the vendor's own library. Its requests go through the gateway of the installation.

```ts
const odin = new Odin(); // ODIN_BASE_URL and ODIN_KEY
const openai = new OpenAI(odin.huginn.openai());
const anthropic = new Anthropic(odin.huginn.anthropic());
```

- The options hold no key, only a placeholder. Their `fetch` adds the credential to each request, or in a browser the signed-in user's token, and sends it to the models of your installation only.
- For one call: `openai.responses.create(body, { headers: odin.huginn.headers({ tags: { feature: 'search' }, noCache: true }) })`.
- The vendor's library has retries of its own, two by default. Set its `maxRetries: 0` if a call must not be sent twice.

## Traces

```ts
await odin.trace('answer', { session: 'conversation-1', input: question }, async (t) => {
  const found = await odin.span('search', { kind: 'retrieval', input: question }, () => search(question));
  const reply = await openai.responses.create({ model: 'chat', input: prompt(question, found) }); // joined by itself
  t.output = reply.output_text;
  t.score('helpful', 1);
  return reply;
});
```

A model call that the function only returns is joined too, and its span lasts until the answer is there:

```ts
const reply = await odin.span('model', () => openai.responses.create({ model: 'chat', input }));
```

- A block gives back what its function returns, and throws what it throws. What goes wrong with a trace never changes that.
- A returned promise or stream keeps the block open until it settles or is read to its end, left or broken. If nobody uses it for a minute, or its end cannot be seen, the span ends with the meta `unfinished`.
- The object you get is the very one that the function returned. Only a plain `Promise` comes back as an equal new one, so that a failure you forget to handle is still reported.
- `odin.traced(fn, { kind: 'tool', input: true, output: true })` gives the same function, with each call recorded. It keeps the name, `this` and the kind of the function; async functions and generators work. A generator's block ends when it is read to its end or closed. A class is refused: wrap its methods.

**In a browser** nothing can tell which block runs once anything waits, so no call is joined by itself, not even one made at once. Use `t`, which always works, on Node too:

```ts
await odin.trace('answer', (t) => t.span('model', (s) => openai.responses.create({ model: 'chat', input }, { headers: s.headers() })));
```

### What is sent

Nothing is sent by itself but names, times and the kind of an error. Inputs and outputs are sent when you set `input` or `output`; the server masks them. They are written down when you set them, up to 1 MiB each. Values whose name looks like a secret (`password`, `apiKey`, `authorization`) are hidden, also in a pair such as `{ name: 'authorization', value }`, in a list such as `['Authorization:', value]` or `['--password=...']`, and in tags and meta, as is the client's own key. A name may be bytes; the value of a `Map` key that cannot be read, such as an object, is hidden. This goes by names: a secret inside any other text is not found. No getter and no `toJSON` of your objects is called. A `Proxy` is not touched on Node, Deno and Bun; a browser cannot tell one, so there its traps run. An object of a million fields costs your program about 0.2 seconds, because JavaScript lists all names before the first can be read; give a part of it. The files of a block have at most 64 MiB together; one that is too large is dropped before it is copied.

**`new Odin({ capture: 'facts' })` is the sure way to send no content.** It holds in every environment, for all traces, scores and model calls of that client and of its `forUser` clients. Nothing takes it back. Only a function of `raw` that writes to Saga still sends what you give it.

`odin.trace(name, { capture: 'facts' }, fn)` does it for one block, with limits:

| Where | It holds for | It does not hold for |
|---|---|---|
| Node 20.16 and later, Deno, Bun | all that runs inside the block, other clients and model calls too | a generator made inside and read after the block, unless made by `odin.traced`; a callback that something outside calls; a worker or another process |
| A browser, older Node | `t`, and what is made from it: `t.span`, `t.score`, `t.headers()` | other blocks, and model calls without `t.headers()` |

### How it is sent

In the background, every 2 seconds or 50 spans. At most 2,000 spans and scores wait, and 64 MiB of content and files. Beyond that the new one is dropped, or goes without its content. `odin.stats()` counts what was sent and dropped, with reasons; the log gets one line a minute, without content.

- Await `odin.flush()` before `process.exit()`, and at the end of a request on a platform that freezes your program between requests. It takes at most 10 seconds and never throws. `odin.close()` sends for at most 5 seconds and gives up the rest.
- When a Node program ends by itself, what waits is sent first, for at most 5 seconds. A request that is on its way can add 10. A program that is killed, or calls `process.exit()`, loses what waits.
- In a browser requests outlive the page (`keepalive`) as long as those on their way have at most 60,000 bytes together; when the page is hidden, the waiting spans go out in the same way. If the page then ends, these are lost: what did not fit, a request above that size, a second try, files and spans with files, scores that still wait, and blocks that are still open.
- Scores: `t.score('helpful', 1)`, or later `await odin.score(traceId, 'helpful', 1)`.

## Prompts, data, memory and management

```ts
const prompt = await odin.prompts.get('support-answer', { label: 'production' });
const messages = prompt.render({ customer_name, question }); // throws when a variable has no value

const space = odin.space(); // or odin.forUser(id).space()
await space.files.write('notes/today.md', text, { base: 0 });
await space.files.update('notes/today.md', (old) => old + line);
await space.table('health/records.db').query('select * from meds where active = ?', [true]);
await space.collection('docs').query({ text: 'what did I eat', k: 5 });
await space.memory.remember('Prefers short answers', { kind: 'preference' });
for await (const change of space.changes({ after })) { /* keep a copy in step */ }

await odin.admin.users.get(userId); // servers only: users, groups, usage
```

- A prompt is kept for 60 seconds. When Saga is away after that, the last version is given, with `stale: true`.
- Inside a traced block, a model call names the version of the prompt whose filled texts it sends. When you change the texts, when the call holds two prompts, or in a browser, send `prompt.headers` with the call. An embedding takes none.
- A server fetches prompts from its own client (`odin.prompts`), also while it acts for a user: a `forUser` client
  starts with none kept. The prompt still joins the user's trace.
- `update` reads again and runs your function again after a conflict, up to five times.
- A large file goes piece by piece: `write` takes the Blob of `fs.openAsBlob`, and `stream` gives the file back.
  A browser cannot check the SHA-256 of a stream; `read` checks it everywhere.
- Keys, ceilings and settings are managed in the console: a key may not change them.

## Sign-in in a browser

```ts
const odin = new Odin({ baseUrl, clientId: 'my-app' }); // takes the callback at `/callback`
odin.auth.onChange((user) => render(user));
if (!(await odin.auth.ready())) await odin.auth.signIn(); // signOut() ends it
```

The redirect address (`redirectUri`, default `/callback`) and the address after a sign-out (`postLogoutRedirectUri`, default `/`) must be registered for the client.

To call models as the signed-in user, ask for the scope too:

```ts
const odin = new Odin({ baseUrl, clientId: 'my-app', scopes: ['huginn.call'] });
```

An admin must allow `huginn.call` in the client's scopes, and the user agrees to it on the consent page. A user who signed in before the application asked for it has to sign in again.

## Streams and retries

A function of `raw` whose name ends in `_stream` gives an `EventStream`, to read with `for await`. A read, and a write that is safe to do twice, is sent again up to three times. Any other write is sent again only when it is certain that no connection was made: Node says so for a refused connection and a name that was not found, but not for a TLS handshake that failed, and a browser never says so. The client waits for a `Retry-After` of at most 10 seconds; a longer one is an `OdinError` at once.

## Development

| Command | What it does |
|---|---|
| `npm ci` | gets the tools |
| `npm run check` | checks the types, and that `src/raw` matches `api/` |
| `npm run build` | compiles the package into `dist` |
| `npm test` | runs the tests, against servers on the loopback address |
| `npm run e2e` | runs the tests of `e2e` in a browser |
| `npm run gen` | writes `src/raw` from `api/` |

GitHub runs the checks and the tests for each pull request. A tag such as `0.6.1` runs them again and makes the release.

`npm run e2e` needs `npm run build` and `npx playwright install` first. `e2e/trace.spec.ts` needs nothing else. `e2e/signin.spec.ts` needs a running Odin with its address in `ODIN_BASE_URL`, a public client in `ODIN_E2E_CLIENT_ID`, and a user in `ODIN_E2E_EMAIL` and `ODIN_E2E_PASSWORD`.

A change is welcome as a pull request with a test that fails without it. Run `npm run check`, `npm run build` and `npm test` before you open one. A person looks at it before it is merged. Report a security problem in private, under Security, Report a vulnerability.

## Licence

Apache License 2.0. See [LICENSE](LICENSE). Odin is made by [iRaven](https://iraven.io).
