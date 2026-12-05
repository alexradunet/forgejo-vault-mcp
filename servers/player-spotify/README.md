# player-spotify (spotify-player-mcp)

**A stateless MCP bridge to your Spotify player. One file, zero dependencies.**

Lets your AI assistant see what your Spotify account is playing and control it on whichever device is active: play, pause, skip, queue, volume, shuffle, repeat, and moving playback between devices. It can search Spotify's catalogue to find what to play. It cannot read your library, playlists or profile.

```mermaid
graph LR
    A["MCP client<br/>(Claude, Mistral, ...)"] -->|"HTTPS + Bearer key"| B["Serverless function<br/>spotify-player-mcp"]
    B -->|"Spotify Web API<br/>player + search only"| C[("Your Spotify<br/>devices")]
```

## Tools

| Tool | What it does |
|---|---|
| `get_playback` | What is playing: track, artist, album, position, device, volume, shuffle, repeat |
| `list_playback_devices` | Devices Spotify can play on right now |
| `search_music` | Search tracks, albums, artists or playlists; returns the uri to play (max 10 results, Spotify's limit) |
| `play_music` | Play a track, album, artist or playlist, or resume when no uri is given |
| `pause_playback` | Pause |
| `skip_track` | Next or previous track |
| `set_volume` | Volume 0 to 100 |
| `queue_track` | Add a track or episode to the queue |
| `transfer_playback` | Move playback to another device |
| `set_playback_mode` | Shuffle on/off, repeat off/track/context |

Every command acts on the active device unless you name one (`device`: its name or id). If no device is active and exactly one is available, `play_music` starts on that one; in every other case the assistant is told which devices it can choose from. A device shows up only while Spotify is open on it.

## What you need

- **Spotify Premium.** Spotify requires it for player commands, and for an app in development mode to work at all.
- Your own app at [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) (free, stays in development mode). You are its only user.
- Node.js 24 or newer on your computer, for the one-time authorization.

## Set up (about 15 minutes)

1. **Create the Spotify app.** Dashboard -> Create app. Any name; select **Web API**; add the Redirect URI `http://127.0.0.1:8888/callback` exactly. Note the Client ID and Client secret.
2. **Get a refresh token**, on your own computer:

   ```sh
   SPOTIFY_CLIENT_ID=... SPOTIFY_CLIENT_SECRET=... node authorize.js
   ```

   Open the printed link, approve, and copy the token from the terminal. It asks for two permissions only: see what is playing, and control it.
3. **Create the function.** Scaleway: Serverless -> Functions -> Create: **Node.js 24** runtime, 128 MB, min scale 0, timeout 60 s. **Privacy: Public** (the function guards itself with your Bearer key), **HTTPS-only: Enabled**.
4. Paste [`spotify-mcp.js`](spotify-mcp.js) into the inline editor; handler string `<filename>.handle`.
5. Set the environment variables below (mark secrets as Secrets), deploy, run the smoke test.

### Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `SPOTIFY_CLIENT_ID` | yes | Client ID of your Spotify app |
| `SPOTIFY_CLIENT_SECRET` | yes (secret) | its Client secret |
| `SPOTIFY_REFRESH_TOKEN` | yes (secret) | printed by `authorize.js` |
| `MCP_API_KEY` | yes (secret) | Bearer key clients must present (`openssl rand -hex 32`); use a different one for every server |
| `MCP_INSTRUCTIONS` | no | instructions sent to the MCP client (default: generic guidance) |

### Smoke test

```sh
curl -s "$URL" -H "Authorization: Bearer $MCP_API_KEY" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_playback","arguments":{}}}'
```

You should get what is playing, or "Nothing is playing". Without the header you get a 401.

## Use with Claude

**Claude Code**

```sh
claude mcp add --transport http spotify https://<your-function-url> \
  --header "Authorization: Bearer <MCP_API_KEY>"
```

**claude.ai / Claude Desktop**: Settings -> Connectors -> Add custom connector. Enter the function URL, choose **No sign-in**, and add a request header named `authorization` with the value `Bearer <MCP_API_KEY>`.

The three read tools are marked read-only, so clients can pre-approve them and keep the commands on manual approval if you prefer.

## Run it anywhere else

`spotify-mcp.js` is also a standalone server (`node spotify-mcp.js`, listens on `127.0.0.1:8787`; put TLS in front before exposing it), and its default export is a web-standard `{ fetch(request) }` handler. See the [root README](../../README.md).

## Security model

- Every request must carry `Authorization: Bearer <MCP_API_KEY>` or it receives a 401 before the code touches Spotify.
- The Spotify token has two scopes: `user-read-playback-state` and `user-modify-playback-state`. The worst a leaked function key can do is play music you did not ask for.
- The server reaches three things only: Spotify's token endpoint, `/v1/me/player...` and `/v1/search`. Ids from a client are validated before they are used; device names are matched against the list Spotify returns and never put in a URL.
- To revoke access: rotate `MCP_API_KEY` (the client), or remove the app under spotify.com -> Account -> Manage apps (the Spotify token).

## Limitations (honest ones)

- **Re-authorize every 6 months.** Spotify limits a refresh token's life to 6 months. When it runs out, every tool answers that the token is no longer accepted: run `authorize.js` again and update `SPOTIFY_REFRESH_TOKEN`.
- Spotify may hand out a replacement refresh token along the way. A stateless function can keep it only in memory, so if Spotify ever stops accepting the original before the 6 months are over, the fix is the same: authorize again. Spotify's documentation does not say whether that happens.
- A command Spotify did not confirm (network error, 5xx) is not repeated automatically, because it may already have reached the player. The assistant is told to check before trying again.
- Spotify does not guarantee the order of commands sent close together, and its player state can lag a second behind a command.
- No library or playlist management, no seeking within a track. Ask if you need them.

## Development

```sh
npm test    # from the repository root: zero dependencies, in-memory fake Spotify
```

Rules for changing this project are in [AGENTS.md](../../AGENTS.md).

## License

MIT - see [LICENSE](../../LICENSE).
