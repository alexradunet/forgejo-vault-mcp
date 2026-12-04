# AGENTS.md

Rules for anyone (human or AI agent) changing this repository. Read this before
editing. If a change needs to break a rule, change the rule here in the same
commit and say why.

## What this is

`vault-mcp.js` is a stateless MCP server (Streamable HTTP, plain JSON) that exposes
an Obsidian vault stored in a Forgejo / Gitea / Codeberg repository. It runs as a
Scaleway Serverless Function (`handle(event)`) or standalone (`node vault-mcp.js`).
The data it guards is someone's personal notes: a bug here loses or leaks them.

## Layout

| File | Purpose |
|---|---|
| `vault-mcp.js` | The whole server. The only file that is deployed. |
| `test/vault-mcp.test.js` | Tests: `node:test` + an in-memory fake Forgejo. |
| `README.md` | User documentation. |
| `package.json` | Only `"type": "module"` and scripts. No dependencies, ever. |

## Hard constraints

1. **One deployed file.** All server code stays in `vault-mcp.js`. It is pasted
   into an inline editor; there is no bundler.
2. **Zero npm dependencies, no build step.** Node built-ins (`node:*`) only. Plain
   JavaScript ESM, no TypeScript. Must run on Node 20.
3. **Stateless.** No sessions, no database, no files. Module-level memory may be
   used only as a cache that is safe to lose at any moment and safe to share
   between concurrent requests, or to put this instance's commits in order
   (`commitQueue`, which holds no data).
4. **Importing the module must have no side effects** beyond reading `process.env`:
   no network calls, no server start (the standalone server is guarded by the
   `process.argv[1]` check).

## Tool contract

Clients register tool names and schemas, so treat them as a public API.

- Never rename or remove a tool, rename a parameter, or make an optional parameter
  required without a major version bump and a README note.
- New parameters must be optional and must keep the old behaviour when absent.
- Adding a tool = one entry in `TOOLS`. Give it a `title`, a description that says
  what it returns, a description on every parameter, and `writes: true` plus
  `annotations` if it commits anything.
- `idempotentHint: true` only if repeating the call cannot change the vault a
  second time. Never on anything that appends: clients retry idempotent calls.
- Every tool returns a string of at most `MAX_OUTPUT_CHARS`. If it cuts
  something, it must say what was cut and how to get the rest. No silent
  truncation.
- Tool failures are thrown as `Error` with a message the model can act on; they
  reach the client as `isError` results. Messages must not contain the token, the
  API key, or internal URLs.

## Security rules

1. **Every path that comes from a client goes through `cleanPath()`** (or
   `cleanFolder()` for an optional folder) before it is used for anything. Never
   build a URL from a raw argument.
2. **Every request to the git host goes through `forgejo()`**, which refuses any
   URL outside the vault repository. Do not call `fetch` anywhere else.
3. **Auth comes first.** In `route()`, nothing that depends on the request body and
   nothing that talks to the git host may run before the Bearer check. Keep the
   comparison constant-time.
4. Never log or return `FORGEJO_TOKEN`, `MCP_API_KEY`, or the `Authorization`
   header. Do not log note content.
5. Do not add ways to reach other repositories, other branches chosen by the
   client, or arbitrary URLs.

## Write-safety rules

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
   unless the caller supplied one.
6. Call `markWritten()` after every write attempt (done in `commitFile`).

## Caching rules

- The file list is keyed by head commit (`snapshot()`); content is keyed by blob sha
  (`contentCache`). Both keys are immutable facts, which is why no cache entry can
  be stale. Do not add a cache keyed by path or by time alone.
- `read_note` and all writes read the branch directly; they must never serve
  cached content.
- Caches must stay bounded (`CACHE_MAX_CHARS`, `ARCHIVE_MAX_BYTES`): the function
  has 256 MB.

## Code style

- Match the file: sections with `// --- name ---` rulers, small named functions,
  constants at the top, comments that explain *why*.
- No duplicated logic: limits go through `clamp()`, error text through
  `errorText()`, commits through `commitFile()`.
- No new environment variable or constant without documenting it in the file
  header and the README table.
- Do not add features nobody asked for. Smaller is better here.

## Before you finish

1. `npm test` passes. A bug fix comes with a test that fails without the fix. New
   behaviour of the git host is modelled in the fake in the test file, and checked
   against the real API (the public swagger is at `<host>/swagger.v1.json`).
2. If a tool, parameter, environment variable or limit changed: update the header
   comment in `vault-mcp.js` and `README.md` in the same change.
3. Bump the version in **three** places together: the first line of `vault-mcp.js`,
   the `VERSION` constant, and `package.json`. Major for a breaking tool-contract
   change, minor for new tools or parameters, patch for fixes.
4. Smoke-test a deployed or local instance with the curl command in the README.
   Live write tests go only inside a `_mcp-test/` folder of the vault and are
   deleted afterwards.
5. Deployment is manual (paste into Scaleway). Changing the repository does not
   change what is running; say so when reporting.

## Git

- Commit or push only when the owner asks.
- Never commit secrets, real function URLs, or vault content.
- Commit messages: imperative, one line under 72 characters, body if the why is
  not obvious.
