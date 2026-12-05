# Personal MCP servers

**Self-hosted bridges between your AI assistant and your own applications. One small file per application, zero dependencies, one deployment per person.**

Each server in this repository is a stateless [Model Context Protocol](https://modelcontextprotocol.io) server that you deploy yourself, as a serverless function or anywhere Node runs. Nobody else hosts it for you: your key, your upstream token and your data pass only through the function you own.

## Servers

| Server | Capability | Application behind it | Status |
|---|---|---|---|
| [`notes-forgejo`](servers/notes-forgejo/) | notes | Obsidian vault in a Forgejo / Gitea / Codeberg repository | in use |
| [`player-spotify`](servers/player-spotify/) | music player | Spotify (Premium) | tested against a fake only |

A *capability* is what the assistant sees (notes, tasks, calendar); the *application* is what you happen to use for it. Two servers of the same capability are meant to offer the same tools, so an assistant works the same way whichever application is behind them. With one server per capability so far, the tool list of `notes-forgejo` ([`tools.snapshot.json`](servers/notes-forgejo/tools.snapshot.json)) is the notes contract; a shared definition gets extracted when a second notes server is written, not before.

## How it fits together

```mermaid
graph LR
    A["Any MCP client<br/>(Claude, Mistral, ...)"] -->|"HTTPS + Bearer key"| B["One function per application<br/>shared core + application code"]
    B -->|"that application's API,<br/>scoped token"| C[("Your data")]
```

Three seams keep the pieces independent:

- **Assistant side**: MCP over stateless Streamable HTTP, both the current revision (2026-07-28) and the older handshake-based ones. Any client that can send an `Authorization: Bearer` header can connect. ChatGPT's connectors document only OAuth or no authentication, so they are not supported.
- **Application side**: each server holds one narrowly scoped token for one application and has a single function through which every outbound request goes.
- **Host side**: the core offers three entry points: `handle(event)` for Scaleway Serverless Functions, `node <file>` for any machine or container, and a default export `{ fetch(request) }` for hosts built on web-standard `Request`/`Response`.

## Layout

| Path | Purpose |
|---|---|
| `core/mcp-core.js` | The shared core: protocol, Bearer check, tool registry, hosts. Edited only here. |
| `servers/<name>/<file>.js` | One complete, deployable server. Contains a copy of the core. |
| `servers/<name>/<file>.test.js` | Its tests, against an in-memory fake of the application. |
| `servers/<name>/tools.snapshot.json` | Its tool contract, as clients see it. |
| `servers/<name>/README.md` | How to deploy and connect that server. |
| `test-kit/contract.js` | The rules every server must pass, as tests. |
| `scripts/sync-core.js` | Copies the core into every server file. |

Every server file is complete on its own: you can read it top to bottom and paste it into a function's inline editor. The core is copied into it between two marker lines by `npm run sync`, and the tests fail if any copy differs from `core/mcp-core.js`.

## Deploy one

Pick a server and follow its README. In short: create a function (Node.js 24), paste the one file, set its environment variables (a Bearer key you generate, plus the application's token), and add the URL to your assistant with the key as an `Authorization: Bearer` header. Use a different key for every server.

## Development

```sh
npm test         # every server, the core and the contract; no install step
npm run sync     # after editing core/mcp-core.js: copy it into the servers
```

Node 24 or newer. The rules for changing anything here, including how to add a server, are in [AGENTS.md](AGENTS.md).

## License

MIT - see [LICENSE](LICENSE).
