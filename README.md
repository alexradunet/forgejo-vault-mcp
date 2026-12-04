# forgejo-vault-mcp

**A stateless MCP bridge for Obsidian vaults stored on Forgejo / Gitea / Codeberg. One file, zero dependencies, ~0 EUR/month on serverless.**

If your Obsidian vault lives in a git repository, this project turns it into a [Model Context Protocol](https://modelcontextprotocol.io) server your AI assistant can read and (with your approval) write. Deploy it as a serverless function, register it as a custom connector, and your assistant can list, read, search and append to your vault from anywhere. Your notes stay in git the entire time; every write is a real commit.

## How it works

```mermaid
graph LR
    A["MCP client<br/>(Vibe, Claude, ...)"] -->|"HTTPS + Bearer key"| B["Serverless function<br/>forgejo-vault-mcp"]
    B -->|"Forgejo REST API"| C[("Obsidian vault<br/>(git repository)")]
```

- **Stateless**: speaks MCP Streamable HTTP (2025-06-18) with plain JSON responses, so it runs on any scale-to-zero platform.
- **No dependencies**: one JavaScript file, no npm packages, no build step.
- **Git-native**: every write is a commit; history is your audit log.
- **Host-agnostic**: defaults to Codeberg, works with any Forgejo or Gitea instance.

## Tools

| Tool | What it does |
|---|---|
| `list_files` | List vault files, optionally filtered by folder prefix |
| `read_note` / `read_many` | Read one note / batch-read up to 50 in parallel |
| `write_note` | Create or fully replace a note (one commit) |
| `append_note` | Append to a note, creating it if missing |
| `journal_append` | Append to today's daily note (timezone-aware, path template configurable) |
| `search_vault` | Full-text search across markdown notes (parallel, capped) |
| `delete_note` / `move_note` / `create_folder` | Structure operations (move = two commits; folders via `_folder.md` placeholder) |
| `get_note_history` | Commit history of a note |
| `vault_stats` / `recent_journal` | Vault overview and latest daily notes |

## Deploy on Scaleway (about 10 minutes)

1. Serverless -> Functions -> Create: **Node.js** runtime, 256 MB, min scale 0, timeout 300 s.
2. **Privacy: Public** (the function guards itself with your Bearer key), **HTTPS-only: Enabled**, **POST**.
3. Paste `vault-mcp.js` into the inline editor; handler string `<filename>.handle`.
4. Set the environment variables below (mark secrets as Secrets).
5. Deploy, then verify with the curl examples in the file header.

### Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `VAULT_REPO` | yes | - | `owner/repo` of the vault repository |
| `FORGEJO_TOKEN` | yes (secret) | - | fine-grained token with read/write on that repo |
| `MCP_API_KEY` | yes (secret) | - | Bearer key clients must present (`openssl rand -hex 32`) |
| `FORGEJO_URL` | no | `https://codeberg.org` | any Forgejo/Gitea instance |
| `VAULT_BRANCH` | no | auto-detected | branch to read and write |
| `VAULT_TZ` | no | `Europe/Bucharest` | timezone for daily notes |
| `JOURNAL_TEMPLATE` | no | `Journal/{Y}/{M}/{Y}-{M}-{D}.md` | daily-note path template |
| `MCP_INSTRUCTIONS` | no | generic guidance | instructions sent to the MCP client |

## Register with your MCP client

Any client that supports remote Streamable HTTP MCP servers works. In Vibe: Connectors -> Add Connector -> Custom MCP Connector -> function URL + Bearer key. Recommended permissions: pre-authorize the read-only tools, keep write tools on manual approval.

## Security model

- The function URL is reachable by necessity; **every request must carry `Authorization: Bearer <MCP_API_KEY>`** or it receives a 401 before the code touches the git host.
- The Forgejo token is scoped to a single repository.
- Rotate `MCP_API_KEY` on the platform and in your client to revoke access instantly.

## Limitations (honest ones)

- `search_vault` reads files through the API (Forgejo has no repo-scoped code search); default cap 200 files per call, max 500.
- `move_note` creates two commits; the Forgejo API has no atomic rename.
- The handler is shaped for Scaleway's event format; for other runtimes, wrap `handle(event)` in a small `fetch` adapter (the event shape is documented in the file header).

## License

MIT - see [LICENSE](LICENSE).
