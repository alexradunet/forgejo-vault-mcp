# AGENTS.md

Rules for anyone (human or AI agent) changing this repository. Read this before
editing. If a change needs to break a rule, change the rule here in the same
commit and say why.

## What this is

A set of stateless MCP servers (Streamable HTTP, plain JSON), one per
application, that connect AI clients to one person's own applications. Each
person deploys their own copy: there is no shared service and no other user's
data. A server runs as a Scaleway Serverless Function (`handle(event)`),
standalone (`node <file>`), or behind a web-standard `fetch(request)` handler.
The data these servers guard is personal: a bug here loses or leaks it.

## Layout

| Path | Purpose |
|---|---|
| `core/mcp-core.js` | Shared core: protocol, Bearer check, tool registry, hosts. The only place it is edited. |
| `core/mcp-core.test.js` | Tests of the core on a toy server. |
| `servers/<name>/<file>.js` | One server. The only file of that server that is deployed. |
| `servers/<name>/<file>.test.js` | Its tests: `node:test` + an in-memory fake of the application. |
| `servers/<name>/tools.snapshot.json` | Its tool contract as clients see it. |
| `servers/<name>/README.md` | User documentation of that server. |
| `test-kit/contract.js` | The repo-wide rules below as tests; every server's test file calls it. |
| `scripts/sync-core.js` | Copies the core into every server file (`npm run sync`). |
| `package.json` | Only `"type": "module"` and scripts. No dependencies, ever. |

Servers are named `<capability>-<application>` (`notes-forgejo`). Servers of the
same capability should offer the same tool names and parameters, so that a
client works the same whichever application is behind them. Do not build an
abstraction for that ahead of time: extract what two servers share when the
second one exists.

## Hard constraints

1. **One deployed file per server.** All code of a server is in its one file,
   which is pasted into an inline editor; there is no bundler. The file contains
   a copy of the core between the `mcp-core` marker lines.
2. **The core is edited only in `core/mcp-core.js`**, then copied with
   `npm run sync`. Never edit a copy. The copy is the only generated code in the
   repository; the tests fail when a copy is stale.
3. **Zero npm dependencies, no build step.** Node built-ins (`node:*`) only. Plain
   JavaScript ESM, no TypeScript. Must run on Node 24. Tools run with `npx` on a
   developer's machine (the MCP conformance suite, the Inspector) are allowed;
   nothing is ever added to `package.json`.
4. **Stateless.** No sessions, no database, no files. Module-level memory may be
   used only as a cache that is safe to lose at any moment and safe to share
   between concurrent requests, or to put one instance's writes in order.
5. **Importing a module must have no side effects** beyond reading `process.env`:
   no network calls, no server start (`isMain()` guards the standalone server).
6. **One application, one token, one key per server.** A server never holds the
   credentials of two applications, and never forwards the client's key upstream.

## The core

- The core knows MCP and HTTP. It must not learn anything about an application.
  What a server needs from it goes through the options of `mcpServer()`.
- It serves two protocol eras on one URL: modern requests (version in `_meta`,
  mirrored headers, `server/discover`, no handshake) and legacy ones
  (`initialize`). A new revision is added in the core, with contract tests, and
  reaches every server through the sync.
- Its top-level names share a scope with every server file. Keep them few
  (`mcpServer`, `clamp`, `errorText`, `isMain`, `RpcError`, and the `MCP_*`,
  `CORE_VERSION`, `LIST_TTL_MS`, `BODY_MAX_BYTES` constants); everything else
  lives inside `mcpServer()`.
- Bump `CORE_VERSION` when its behaviour changes, and the patch version of every
  server whose file changed with it.

## Tool contract

Clients register tool names and schemas, so treat them as a public API.
`tools.snapshot.json` makes every change of it a visible diff.

- Never rename or remove a tool, rename a parameter, or make an optional parameter
  required without a major version bump and a README note.
- New parameters must be optional and must keep the old behaviour when absent.
- Adding a tool = one entry in the server's `TOOLS`. Give it a `title`, a
  description that says what it returns, a description on every parameter, and
  `writes: true` plus `annotations` if it changes anything.
- Tool names are lower-case `verb_noun`, and clear without knowing which server
  they belong to (`search_vault`, not `search`): several servers are connected
  to one client at the same time.
- `idempotentHint: true` only if repeating the call cannot change anything a
  second time. Never on anything that appends: clients retry idempotent calls.
- Every tool returns a string of at most `MAX_OUTPUT_CHARS` (40,000 unless there
  is a reason). If it cuts something, it must say what was cut and how to get
  the rest. No silent truncation.
- Return what the question needs, not everything there is: results become part
  of a conversation stored by the AI provider.
- Tool failures are thrown as `Error` with a message the model can act on; they
  reach the client as `isError` results. Messages must not contain a token, the
  API key, or internal URLs.
- After a deliberate change: `UPDATE_SNAPSHOTS=1 npm test`, and commit the snapshot.

## Security rules (every server)

1. **Auth comes first.** Nothing that depends on the request body and nothing
   that talks to the application may run before the Bearer check. The comparison
   is constant-time. This lives in the core's `route()`.
2. **One door out.** Every request to the application goes through one function
   of the server, which refuses any URL outside the one account, repository or
   workspace the server is for. Do not call `fetch` anywhere else.
3. **Every value from a client that ends up in a URL is validated first.**
   Never build a URL from a raw argument.
4. Never log or return a token, `MCP_API_KEY`, or the `Authorization` header. Do
   not log content, tool arguments, paths or search queries: in personal data
   they are sensitive too.
5. Do not add ways to reach other accounts, client-chosen endpoints, or
   arbitrary URLs. No general "fetch this URL" tool, in any server.
6. **No tool sends anything to other people by default.** A server whose
   application carries text written by outsiders (mail, invitations, shared
   documents) starts read-only; sending is replaced by drafting. Such text can
   carry instructions aimed at the model, and a send tool is how data leaves.
7. A static key answers a wrong key with a plain 401. Do not advertise OAuth
   metadata the server does not implement.

## Adding a server

1. `servers/<capability>-<application>/` with the server file, its test file and
   a README. Start from the shape of `notes-forgejo`: header comment (first line
   `// <name> v<version>`), constants, application code, `TOOLS`, the two
   `mcp-core` marker lines, then the `mcpServer({...})` wiring and exports.
2. `npm run sync` fills in the core.
3. Write the in-memory fake of the application in the test file, call
   `runContract()` with sample calls for every tool, then add the tests that are
   specific to the application (what a failed or repeated write does, above all).
4. Document every environment variable in the file header and the README table.
   Names: `MCP_API_KEY`, `MCP_INSTRUCTIONS`, `PORT`, `HOST` are shared; the rest
   carry the application's prefix.
5. Add the server to the table in the root README.
6. Do not add servers or tools nobody asked for. Smaller is better here.

## Code style

- Match the files: sections with `// --- name ---` rulers, small named functions,
  constants at the top, comments that explain *why*.
- No duplicated logic: limits go through `clamp()`, error text through
  `errorText()`; within a server, writes go through one function.
- No new environment variable or constant without documenting it in the file
  header and the README table.

## Before you finish

1. `npm test` passes. A bug fix comes with a test that fails without the fix. New
   behaviour of an application is modelled in the fake in the test file, and
   checked against the real API.
2. If a tool, parameter, environment variable or limit changed: update the header
   comment of the server file and its README in the same change.
3. Bump the server's version in **two** places together: the first line of its
   file and its `VERSION` constant (the contract tests compare them). Major for a
   breaking tool-contract change, minor for new tools or parameters, patch for
   fixes.
4. Smoke-test a deployed or local instance with the curl command in the server's
   README. Live write tests go only inside a dedicated test folder or account
   and are deleted afterwards.
5. Deployment is manual (paste into the function's editor). Changing the
   repository does not change what is running; say so when reporting.

## Git

- Commit or push only when the owner asks.
- Never commit secrets, real function URLs, or personal content.
- Commit messages: imperative, one line under 72 characters, body if the why is
  not obvious.

## notes-forgejo: rules of this server

`servers/notes-forgejo/vault-mcp.js` exposes an Obsidian vault stored in a
Forgejo / Gitea / Codeberg repository. The public swagger of the git host is at
`<host>/swagger.v1.json`. Live write tests go only inside a `_mcp-test/` folder
of the vault.

### Security

1. **Every path that comes from a client goes through `cleanPath()`** (or
   `cleanFolder()` for an optional folder) before it is used for anything.
2. **Every request to the git host goes through `forgejo()`**, which refuses any
   URL outside the vault repository.
3. Do not add ways to reach other repositories or other branches chosen by the
   client.

### Write safety

1. **Only a 404 means "the file does not exist."** Any other failure of the
   existence check is an error and must stop the write.
2. **Never blindly resend a write.** `forgejo()` retries writes only on 429, and
   `commitFile()` resends only a commit the host rejected because another commit
   moved the branch first (`isBranchRace`: the push was refused, nothing
   changed). After any other network error or 5xx the commit may have landed:
   read the file again and compare before deciding (see `putNote`,
   `deleteNote`, `moveNote`).
3. **All updates are read-modify-write with the blob sha.** On a conflict, read
   again and recompute; never overwrite with stale content.
4. **Never round-trip file content through a string unless it is proven UTF-8**
   (`stateText`). Binary content travels as the original base64.
5. One user action = one commit, with a commit message that starts with `vault:`
   unless the caller supplied one. Commits go through `commitFile()`.
6. Call `markWritten()` after every write attempt (done in `commitFile`).
7. `commitQueue` puts this instance's commits in order; it holds no data.

### Caching

- The file list is keyed by head commit (`snapshot()`); content is keyed by blob sha
  (`contentCache`). Both keys are immutable facts, which is why no cache entry can
  be stale. Do not add a cache keyed by path or by time alone.
- `read_note` and all writes read the branch directly; they must never serve
  cached content.
- Caches must stay bounded (`CACHE_MAX_CHARS`, `ARCHIVE_MAX_BYTES`): the function
  has 256 MB.
