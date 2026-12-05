// spotify-player-mcp v1.0.0
// A stateless MCP server that lets an MCP client see and control what your
// Spotify account is playing, on whichever device is active.
//
// Design goals:
//   - ONE file, plain JavaScript (ESM), ZERO npm dependencies, no build step.
//   - Stateless MCP Streamable HTTP: plain JSON responses, POST-only.
//   - Player only: it cannot read your library, playlists or profile, and it
//     reaches nothing but Spotify's player and search endpoints.
//
// The file has two parts. Everything about Spotify is written here. The part
// marked "mcp-core" near the end (protocol, Bearer check, hosts) is the same
// in every server of the repository this file comes from: it is edited in
// core/mcp-core.js and copied in by `npm run sync`.
//
// Three ways to run it (Node >= 24):
//   1. Scaleway Serverless Functions (Node.js runtime): handler "<file>.handle".
//   2. Standalone:  node spotify-mcp.js   (HOST:PORT, default 127.0.0.1:8787;
//      put TLS in front of it before exposing it)
//   3. Hosts that take a web-standard handler: the default export is
//      { fetch(Request) -> Response }.
//
// Environment variables (all required unless noted):
//     SPOTIFY_CLIENT_ID      client id of your own app at developer.spotify.com
//     SPOTIFY_CLIENT_SECRET  (secret) its client secret
//     SPOTIFY_REFRESH_TOKEN  (secret) printed by `node authorize.js`; Spotify
//                            lets it live 6 months, then authorize again
//     MCP_API_KEY            (secret) Bearer key clients must present
//                            (generate with: openssl rand -hex 32)
//     MCP_INSTRUCTIONS       optional: guidance text sent to the client
//     PORT, HOST             only for `node spotify-mcp.js`
//
// Spotify's conditions: the account needs Spotify Premium (for the commands,
// and for an app in development mode to work at all).
//
// Smoke test:
//   curl -s "$URL" -H "Authorization: Bearer $MCP_API_KEY" \
//     -H "Content-Type: application/json" \
//     -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_playback","arguments":{}}}'
//
// Security model: the endpoint guards itself with MCP_API_KEY: a request
// without the exact Bearer key gets a 401 before the code touches Spotify.
// The Spotify token is asked for two scopes only, read and control playback
// (see authorize.js); every request goes through spotify(), which refuses
// any URL other than the token, player and search endpoints.

const VERSION = "1.0.0";

const env = process.env;
const CLIENT_ID = (env.SPOTIFY_CLIENT_ID || "").trim();
const CLIENT_SECRET = env.SPOTIFY_CLIENT_SECRET || "";
const REFRESH_TOKEN = env.SPOTIFY_REFRESH_TOKEN || "";
const API_KEY = env.MCP_API_KEY || "";
const MCP_INSTRUCTIONS =
  env.MCP_INSTRUCTIONS ||
  "This controls the owner's Spotify playback. Looking (get_playback, " +
    "list_playback_devices, search_music) is free. Every other tool acts at once on a real " +
    "speaker or phone, so use them only when the owner asks. To play something by name: " +
    "search_music first, then play_music with the uri it returned.";

const MAX_OUTPUT_CHARS = 40000; // per tool result; keeps results inside client limits
const SEARCH_DEFAULT = 5; // results per search_music call
const SEARCH_MAX = 10; // Spotify's own maximum since February 2026
const QUERY_MAX_CHARS = 200;
const REQUEST_TIMEOUT_MS = 10000;
const ATTEMPTS = 3; // sends of one request that keeps failing in a way that is safe to repeat
const RETRY_AFTER_MAX_S = 5; // a longer wait asked by Spotify is reported, not slept through
const TOKEN_MARGIN_S = 60; // stop using an access token this long before it expires

const API = "https://api.spotify.com/v1";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
// Every request must be the token endpoint or match this.
const API_ALLOWED = /^https:\/\/api\.spotify\.com\/v1\/(me\/player(\/[a-z]+)?|search)(\?|$)/;

const CONFIG_ERROR = configError();

function configError() {
  if (!API_KEY) return "MCP_API_KEY is not set";
  if (!/^[A-Za-z0-9]+$/.test(CLIENT_ID)) return "SPOTIFY_CLIENT_ID is not set";
  if (!CLIENT_SECRET) return "SPOTIFY_CLIENT_SECRET is not set";
  if (!REFRESH_TOKEN) return "SPOTIFY_REFRESH_TOKEN is not set (run authorize.js to get one)";
  return null;
}

// --- small utilities ---------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fmtTime(ms) {
  if (typeof ms !== "number") return "?";
  const s = Math.floor(ms / 1000);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

const KINDS = ["track", "episode", "album", "artist", "playlist", "show"];

// Validate something that names a thing on Spotify and return it as a URI.
// This is the security boundary for ids: only this shape reaches a request.
// A link copied from the app (https://open.spotify.com/track/<id>) is accepted.
function cleanUri(value, allowed, what = "uri") {
  if (typeof value !== "string") throw new Error(what + " must be a string");
  const text = value.trim();
  const link = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?([a-z]+)\/([A-Za-z0-9]+)(?:[?#].*)?$/.exec(text);
  const uri = link ? "spotify:" + link[1] + ":" + link[2] : text;
  const m = /^spotify:([a-z]+):([A-Za-z0-9]{1,64})$/.exec(uri);
  if (!m || !KINDS.includes(m[1])) {
    throw new Error(what + " must be a Spotify URI such as spotify:track:<id> (search_music returns them)");
  }
  if (!allowed.includes(m[1])) {
    throw new Error(what + " must be one of: " + allowed.join(", ") + " (got " + m[1] + ")");
  }
  return uri;
}

// --- Spotify REST core --------------------------------------------------------

// status 0 means no usable HTTP response (network failure, timeout).
class SpotifyError extends Error {
  constructor(status, message, { tokenError, waitS } = {}) {
    super(message);
    this.status = status;
    this.tokenError = tokenError; // "invalid_grant", ... (token endpoint only)
    this.waitS = waitS; // seconds Spotify asked us to wait (429)
  }
}

// Spotify answers failures in two shapes: { error: { status, message } } from
// the API and { error: "code", error_description } from the token endpoint.
async function failure(res) {
  const text = await res.text().catch(() => "");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const tokenError = typeof json?.error === "string" ? json.error : undefined;
  const message = String(json?.error?.message || json?.error_description || tokenError || res.statusText || "no details");
  const waitS = Number(res.headers.get("retry-after")) || 0;
  return new SpotifyError(res.status, "Spotify returned " + res.status + ": " + message.slice(0, 200), {
    tokenError,
    waitS,
  });
}

// One request to Spotify; the only place that calls fetch. A request is sent
// again only when that cannot do something twice: when Spotify refused it for
// rate (429, short wait), and, if `resend` is set, after a network error or a
// 5xx. Commands are not `resend`: after such a failure the command may have
// reached the player, so the caller is told instead.
async function spotify(url, { method = "GET", headers, body, resend = method === "GET" } = {}) {
  if (url !== TOKEN_URL && !API_ALLOWED.test(url)) {
    throw new Error("Refusing a request outside the Spotify player API");
  }
  for (let attempt = 1; ; attempt++) {
    let res = null;
    let problem = "";
    try {
      res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.ok) return res;
    } catch (e) {
      problem = e?.name === "TimeoutError" ? "timed out" : String(e?.cause?.code || errorText(e));
    }
    if (!res) {
      if (resend && attempt < ATTEMPTS) {
        await sleep(250 * 2 ** (attempt - 1) + Math.random() * 150);
        continue;
      }
      throw new SpotifyError(0, "Spotify unreachable (" + problem + ")");
    }
    const error = await failure(res);
    const refused = res.status === 429 && error.waitS <= RETRY_AFTER_MAX_S;
    if ((refused || (resend && res.status >= 500)) && attempt < ATTEMPTS) {
      await sleep(error.waitS * 1000 || 250 * 2 ** (attempt - 1) + Math.random() * 150);
      continue;
    }
    throw error;
  }
}

// --- access token ---------------------------------------------------------------
// The refresh token (from the environment) buys access tokens that last an
// hour. One is kept in memory: a cache that is safe to lose, a cold start
// simply buys another. The lookup is shared by concurrent callers.

let refreshToken = REFRESH_TOKEN;
let access = null; // { token, expiresAt }
let accessPromise = null;

function accessToken() {
  if (access && Date.now() < access.expiresAt) return Promise.resolve(access.token);
  accessPromise ||= buyAccessToken().finally(() => {
    accessPromise = null;
  });
  return accessPromise;
}

async function buyAccessToken() {
  let data;
  try {
    const res = await spotify(TOKEN_URL, {
      method: "POST",
      resend: true, // asking twice only yields two tokens
      headers: {
        Authorization: "Basic " + Buffer.from(CLIENT_ID + ":" + CLIENT_SECRET).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString(),
    });
    data = await res.json();
  } catch (e) {
    if (e.tokenError === "invalid_grant") {
      throw new Error(
        "Spotify no longer accepts SPOTIFY_REFRESH_TOKEN (it lasts 6 months, or access was " +
          "revoked). The owner has to run authorize.js again and update the variable."
      );
    }
    if (e.tokenError === "invalid_client") {
      throw new Error("Spotify rejected SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET");
    }
    throw new Error("Could not get a Spotify access token: " + errorText(e));
  }
  if (typeof data?.access_token !== "string") throw new Error("Spotify sent no access token");
  // Spotify may hand out a new refresh token. It can only be kept for the
  // life of this instance; the one in the environment stays the starting point.
  if (typeof data.refresh_token === "string" && data.refresh_token) refreshToken = data.refresh_token;
  access = {
    token: data.access_token,
    expiresAt: Date.now() + (clamp(data.expires_in, 3600, TOKEN_MARGIN_S, 86400) - TOKEN_MARGIN_S) * 1000,
  };
  return access.token;
}

// One API call: JSON in, JSON (or null for an empty answer) out. A 401 means
// the token died early and nothing happened: buy a new one and send again, once.
async function api(method, path, { query, body } = {}) {
  const url = API + path + (query ? "?" + new URLSearchParams(query).toString() : "");
  for (let again = false; ; again = true) {
    const headers = { Authorization: "Bearer " + (await accessToken()) };
    if (body) headers["Content-Type"] = "application/json";
    try {
      const res = await spotify(url, { method, headers, body: body && JSON.stringify(body) });
      const text = await res.text();
      try {
        return text ? JSON.parse(text) : null;
      } catch {
        return null; // some commands answer 2xx with a non-JSON body
      }
    } catch (e) {
      if (e.status !== 401 || again) throw e;
      access = null;
    }
  }
}

// --- devices -----------------------------------------------------------------------

async function devices() {
  const list = (await api("GET", "/me/player/devices"))?.devices;
  return (Array.isArray(list) ? list : []).filter((d) => d && typeof d.id === "string" && d.id);
}

const deviceNames = (list) => list.map((d) => d.name).join(", ") || "none";

// The id of the device the client named (by name or id), or undefined when it
// named none: Spotify then uses the active device. A raw argument never
// reaches a URL: only ids that Spotify itself listed do.
async function deviceId(wanted) {
  if (wanted == null || !wanted.trim()) return undefined;
  const list = await devices();
  const key = wanted.trim().toLowerCase();
  const matches = list.filter((d) => d.id === wanted.trim() || String(d.name).toLowerCase() === key);
  if (!matches.length) {
    throw new Error("No Spotify device called '" + wanted.trim().slice(0, 80) + "'. Available: " + deviceNames(list));
  }
  if (matches.length > 1) throw new Error("Several devices have that name; pass the id from list_playback_devices");
  if (matches[0].is_restricted) throw new Error(matches[0].name + " does not accept remote control");
  return matches[0].id;
}

// --- commands -----------------------------------------------------------------------

// Send one player command. Spotify answers 404 when no device is active:
// nothing happened, so with `wake` the command is sent again at the one
// device that could be meant; otherwise the model is told what to do.
async function command(method, path, { query = {}, body, device, wake = false } = {}) {
  const id = await deviceId(device);
  const send = (target) =>
    api(method, path, { query: target ? { ...query, device_id: target } : query, body });
  try {
    await send(id);
  } catch (e) {
    if (!(e instanceof SpotifyError)) throw e;
    if (e.status === 404 && !id) {
      const usable = (await devices()).filter((d) => !d.is_restricted);
      if (wake && usable.length === 1) {
        await send(usable[0].id);
        return " on " + usable[0].name;
      }
      throw new Error(
        usable.length
          ? "No Spotify device is active. Pass `device` (available: " + deviceNames(usable) + ")."
          : "No Spotify device is reachable. The owner has to open Spotify on a phone, computer or speaker."
      );
    }
    if (e.status === 0 || e.status >= 500) {
      throw new Error(
        "Spotify did not confirm the command (" + e.message + "). It may or may not have taken " +
          "effect: check with get_playback before repeating it."
      );
    }
    if (e.status === 429) {
      throw new Error("Spotify is rate-limiting this account; wait " + (e.waitS || "a few") + " seconds and try again.");
    }
    if (e.status === 403) {
      throw new Error(e.message + ". The command is not possible right now (Spotify Premium is required; some devices and some moments, such as an advert, refuse commands).");
    }
    throw e;
  }
  return "";
}

// --- tool implementations -------------------------------------------------------

function describeItem(item) {
  if (!item) return "(nothing Spotify can name: an advert or a local file)";
  const by = Array.isArray(item.artists) ? item.artists.map((a) => a?.name).filter(Boolean).join(", ") : item.show?.name;
  return [item.name, by && "by " + by, item.album?.name && "(" + item.album.name + ")", item.uri && "[" + item.uri + "]"]
    .filter(Boolean)
    .join(" ");
}

function describeDevice(d) {
  return [
    d.name + " (" + String(d.type || "device").toLowerCase() + ")",
    d.is_active && "active",
    d.is_restricted && "no remote control",
    typeof d.volume_percent === "number" && "volume " + d.volume_percent + "%",
    "id " + d.id,
  ]
    .filter(Boolean)
    .join(", ");
}

async function getPlayback() {
  const state = await api("GET", "/me/player");
  if (!state || !state.device) {
    const list = await devices();
    return "Nothing is playing and no device is active. Devices that could play: " + deviceNames(list) + ".";
  }
  const lines = [
    (state.is_playing ? "Playing: " : "Paused: ") + describeItem(state.item),
    "Position: " + fmtTime(state.progress_ms) + " of " + fmtTime(state.item?.duration_ms),
    "Device: " + describeDevice(state.device),
    "Shuffle: " + (state.shuffle_state ? "on" : "off") + ", repeat: " + (state.repeat_state || "off"),
  ];
  if (state.context?.uri) lines.push("Playing from: " + state.context.uri);
  return lines.join("\n");
}

async function listDevices() {
  const list = await devices();
  return list.length
    ? list.map(describeDevice).join("\n")
    : "No Spotify device is reachable. The owner has to open Spotify on a phone, computer or speaker.";
}

const SEARCH_TYPES = ["track", "album", "artist", "playlist"];

async function searchMusic({ query, type, limit }) {
  const q = query.trim();
  if (!q) throw new Error("query must not be empty");
  if (q.length > QUERY_MAX_CHARS) throw new Error("query must be at most " + QUERY_MAX_CHARS + " characters");
  const kind = type || "track";
  if (!SEARCH_TYPES.includes(kind)) throw new Error("type must be one of: " + SEARCH_TYPES.join(", "));
  const max = clamp(limit, SEARCH_DEFAULT, 1, SEARCH_MAX);
  const page = (await api("GET", "/search", { query: { q, type: kind, limit: String(max) } }))?.[kind + "s"];
  const items = (Array.isArray(page?.items) ? page.items : []).filter((i) => i && i.uri);
  if (!items.length) return "No " + kind + " found for '" + q + "'.";
  const lines = items.map((item) => {
    const by = Array.isArray(item.artists)
      ? item.artists.map((a) => a?.name).filter(Boolean).join(", ")
      : item.owner?.display_name;
    return [item.name, by && "by " + by, item.album?.name && "(" + item.album.name + ")", "[" + item.uri + "]"]
      .filter(Boolean)
      .join(" ");
  });
  const more = typeof page.total === "number" && page.total > items.length;
  return lines.join("\n") + (more ? "\n[" + items.length + " of " + page.total + " shown; make the query more specific to see others]" : "");
}

async function playMusic({ uri, device }) {
  if (uri == null) {
    return "Playback resumed" + (await command("PUT", "/me/player/play", { device, wake: true })) + ".";
  }
  const clean = cleanUri(uri, ["track", "episode", "album", "artist", "playlist", "show"]);
  const single = /^spotify:(track|episode):/.test(clean);
  const where = await command("PUT", "/me/player/play", {
    body: single ? { uris: [clean] } : { context_uri: clean },
    device,
    wake: true,
  });
  return "Now playing " + clean + where + ".";
}

async function pausePlayback({ device }) {
  await command("PUT", "/me/player/pause", { device });
  return "Playback paused.";
}

async function skipTrack({ direction, device }) {
  const way = direction || "next";
  if (way !== "next" && way !== "previous") throw new Error("direction must be 'next' or 'previous'");
  await command("POST", "/me/player/" + way, { device });
  return "Skipped to the " + way + " track.";
}

async function setVolume({ percent, device }) {
  if (percent < 0 || percent > 100) throw new Error("percent must be between 0 and 100");
  await command("PUT", "/me/player/volume", { query: { volume_percent: String(percent) }, device });
  return "Volume set to " + percent + "%.";
}

async function queueTrack({ uri, device }) {
  const clean = cleanUri(uri, ["track", "episode"]);
  await command("POST", "/me/player/queue", { query: { uri: clean }, device });
  return "Added " + clean + " to the queue.";
}

async function transferPlayback({ device }) {
  const id = await deviceId(device);
  if (!id) throw new Error("device must not be empty");
  // The device goes in the body here, so command() is given none to add.
  await command("PUT", "/me/player", { body: { device_ids: [id] } });
  return "Playback moved to " + device.trim() + ".";
}

async function setPlaybackMode({ shuffle, repeat, device }) {
  if (shuffle == null && repeat == null) throw new Error("Give shuffle, repeat, or both");
  if (shuffle != null && shuffle !== "on" && shuffle !== "off") throw new Error("shuffle must be 'on' or 'off'");
  if (repeat != null && !["off", "track", "context"].includes(repeat)) {
    throw new Error("repeat must be 'off', 'track' or 'context'");
  }
  const done = [];
  if (shuffle != null) {
    await command("PUT", "/me/player/shuffle", { query: { state: String(shuffle === "on") }, device });
    done.push("shuffle " + shuffle);
  }
  if (repeat != null) {
    await command("PUT", "/me/player/repeat", { query: { state: repeat }, device });
    done.push("repeat " + repeat);
  }
  return "Set " + done.join(" and ") + ".";
}

// --- tool registry (single source of truth) --------------------------------------
// Adding a tool = adding ONE entry here. `writes: true` marks a tool that
// changes what is playing. Arguments are checked against `props` / `required`
// before run() is called.

const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const DEVICE = str("Name or id of the device to act on (optional; default: the active device)");

const TOOLS = {
  get_playback: {
    title: "What is playing",
    description:
      "What the Spotify account is playing now: track, artist, album, position, device, " +
      "volume, shuffle and repeat. Says so when nothing is playing.",
    props: {},
    run: getPlayback,
  },
  list_playback_devices: {
    title: "List devices",
    description:
      "Devices Spotify can play on right now, one per line: name, type, whether it is active, " +
      "volume and id. A device appears only while Spotify is open on it.",
    props: {},
    run: listDevices,
  },
  search_music: {
    title: "Search Spotify",
    description:
      "Search Spotify's catalogue. Returns one result per line with its name, artist and the " +
      "uri to pass to play_music or queue_track.",
    props: {
      query: str("What to look for, e.g. a song title and artist"),
      type: str("What to search: track (default), album, artist or playlist"),
      limit: int("Maximum results (default 5, max 10)"),
    },
    required: ["query"],
    run: searchMusic,
  },
  play_music: {
    title: "Play or resume",
    description:
      "Start playing a track, album, artist or playlist (replaces what is playing), or resume " +
      "paused playback when no uri is given. Returns what was started and where.",
    props: {
      uri: str("Spotify URI or open.spotify.com link of what to play (optional; omit to resume)"),
      device: DEVICE,
    },
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: false },
    run: playMusic,
  },
  pause_playback: {
    title: "Pause",
    description: "Pause playback on the active device. Returns a confirmation.",
    props: { device: DEVICE },
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: true },
    run: pausePlayback,
  },
  skip_track: {
    title: "Skip track",
    description: "Skip to the next track, or back to the previous one. Returns a confirmation.",
    props: {
      direction: str("'next' (default) or 'previous'"),
      device: DEVICE,
    },
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: false },
    run: skipTrack,
  },
  set_volume: {
    title: "Set volume",
    description: "Set the playback volume of the active device. Returns the volume that was set.",
    props: {
      percent: int("Volume from 0 to 100"),
      device: DEVICE,
    },
    required: ["percent"],
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: true },
    run: setVolume,
  },
  queue_track: {
    title: "Add to queue",
    description:
      "Add one track or episode to the end of the play queue, without interrupting what is " +
      "playing. Returns a confirmation.",
    props: {
      uri: str("Spotify URI or open.spotify.com link of the track or episode"),
      device: DEVICE,
    },
    required: ["uri"],
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: false },
    run: queueTrack,
  },
  transfer_playback: {
    title: "Move playback to a device",
    description:
      "Move what is playing to another device (see list_playback_devices). Returns a confirmation.",
    props: { device: str("Name or id of the device to move playback to") },
    required: ["device"],
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: true },
    run: transferPlayback,
  },
  set_playback_mode: {
    title: "Shuffle and repeat",
    description: "Turn shuffle on or off and/or set the repeat mode. Returns what was set.",
    props: {
      shuffle: str("'on' or 'off' (optional)"),
      repeat: str("'off', 'track' (repeat this track) or 'context' (repeat the album or playlist) (optional)"),
      device: DEVICE,
    },
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: true },
    run: setPlaybackMode,
  },
};

// >>> mcp-core (copied from core/mcp-core.js by `npm run sync`; edit it there) >>>
// --- shared core: protocol, auth, hosts ---------------------------------------------

import { createHash, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

const CORE_VERSION = "1.0.0";

// Two protocol eras are served on the same endpoint. Modern requests carry
// their version in `_meta` and need no handshake; legacy clients open with
// `initialize`.
const MCP_MODERN = ["2026-07-28"];
const MCP_LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_META = "io.modelcontextprotocol/";
const LIST_TTL_MS = 300000; // how long a client may reuse the tool list
const BODY_MAX_BYTES = 16 * 1024 * 1024; // request body, where the host does not cap it

const clamp = (value, fallback, min, max) => Math.min(max, Math.max(min, value ?? fallback));

const errorText = (e) => String(e?.message || e);

// True when the file at `metaUrl` (pass import.meta.url) is the one node was
// started with, as opposed to being imported.
const isMain = (metaUrl) => !!process.argv[1] && metaUrl === pathToFileURL(process.argv[1]).href;

// A protocol-level failure. `status` is the HTTP status it travels with.
class RpcError extends Error {
  constructor(code, message, status = 200, data) {
    super(message);
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

// Build a server from a table of tools.
//   name, title, version   what the server calls itself
//   instructions           guidance text sent to the client
//   tools                  { tool_name: { title, description, props, required,
//                            writes, annotations, run(args) -> string } }
//   apiKey                 the Bearer key clients must present
//   configError            null, or why this deployment cannot work
//   maxOutputChars         cap on one tool result
//   readOnly               hide and refuse every tool marked `writes`
//   readOnlyMessage        what a refused write is told
// Returns { handle, fetch, listen }: one entry point per kind of host.
function mcpServer({
  name,
  title,
  version,
  instructions,
  tools,
  apiKey,
  configError = null,
  maxOutputChars,
  readOnly = false,
  readOnlyMessage = "This server is read-only",
}) {
  const serverInfo = { name, title, version };
  const capabilities = { tools: { listChanged: false } };
  const supported = [...MCP_MODERN, ...MCP_LEGACY];

  // --- tools ---

  const toolAvailable = (tool) => !(readOnly && tool.writes);

  function describeTool(toolName, tool) {
    return {
      name: toolName,
      title: tool.title,
      description: tool.description,
      inputSchema: {
        type: "object",
        properties: tool.props,
        required: tool.required || [],
        additionalProperties: false,
      },
      annotations: tool.writes ? tool.annotations : { readOnlyHint: true },
    };
  }

  const listTools = () => ({
    tools: Object.entries(tools)
      .filter(([, tool]) => toolAvailable(tool))
      .map(([toolName, tool]) => describeTool(toolName, tool)),
  });

  // Check arguments against a tool's schema. Returns a clean copy; throws a
  // message the model can act on.
  function checkArgs(tool, args) {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new Error("arguments must be an object");
    }
    const clean = {};
    for (const [key, value] of Object.entries(args)) {
      const spec = Object.hasOwn(tool.props, key) ? tool.props[key] : null;
      if (!spec) {
        const known = Object.keys(tool.props).join(", ") || "none";
        throw new Error("Unknown argument '" + key + "' (accepted: " + known + ")");
      }
      if (value == null) continue;
      if (spec.type === "string") {
        if (typeof value !== "string") throw new Error("'" + key + "' must be a string");
        clean[key] = value;
      } else if (spec.type === "integer") {
        const n = typeof value === "string" && value.trim() ? Number(value) : value;
        if (!Number.isInteger(n)) throw new Error("'" + key + "' must be an integer");
        clean[key] = n;
      } else {
        if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
          throw new Error("'" + key + "' must be an array of strings");
        }
        clean[key] = value;
      }
    }
    for (const key of tool.required || []) {
      if (clean[key] === undefined) throw new Error("Missing required argument '" + key + "'");
    }
    return clean;
  }

  async function callTool(params) {
    const toolName = params?.name;
    const tool = Object.hasOwn(tools, toolName) ? tools[toolName] : null;
    if (!tool) throw new RpcError(-32602, "Unknown tool: " + toolName);
    let text;
    let isError = false;
    try {
      if (!toolAvailable(tool)) throw new Error(readOnlyMessage);
      text = await tool.run(checkArgs(tool, params.arguments ?? {}));
      if (text.length > maxOutputChars + 2000) {
        text = text.slice(0, maxOutputChars) + "\n\n[Output cut at " + maxOutputChars + " characters]";
      }
    } catch (e) {
      // Tool failures go inside the result (per MCP) so the model can react.
      text = "Error: " + errorText(e);
      isError = true;
    }
    return isError ? { content: [{ type: "text", text }], isError } : { content: [{ type: "text", text }] };
  }

  // --- JSON-RPC ---

  const rpcError = (id, code, message, data) => ({
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  });

  async function dispatchLegacy(method, params) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: MCP_LEGACY.includes(params?.protocolVersion)
            ? params.protocolVersion
            : MCP_LEGACY[0],
          capabilities,
          serverInfo,
          instructions,
        };
      case "ping":
        return {};
      case "tools/list":
        return listTools();
      case "tools/call":
        return callTool(params);
      default:
        throw new RpcError(-32601, "Method not found: " + method);
    }
  }

  async function dispatchModern(method, params) {
    const cache = { ttlMs: LIST_TTL_MS, cacheScope: "private" };
    switch (method) {
      case "server/discover":
        return { supportedVersions: supported, capabilities, instructions, ...cache };
      case "tools/list":
        return { ...listTools(), ...cache };
      case "tools/call":
        return callTool(params);
      default:
        throw new RpcError(-32601, "Method not found: " + method, 404);
    }
  }

  // Handle one legacy JSON-RPC message. Returns null when no reply is due
  // (notifications, and responses sent by the client).
  async function handleLegacy(msg) {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
      return rpcError(null, -32600, "Invalid Request");
    }
    if (typeof msg.method !== "string") {
      return "result" in msg || "error" in msg ? null : rpcError(msg.id ?? null, -32600, "Invalid Request");
    }
    if (msg.id === undefined || msg.id === null) return null; // notification
    try {
      return { jsonrpc: "2.0", id: msg.id, result: await dispatchLegacy(msg.method, msg.params) };
    } catch (e) {
      if (e instanceof RpcError) return rpcError(msg.id, e.code, e.message, e.data);
      console.error(name + ": internal error:", e);
      return rpcError(msg.id, -32603, "Internal error");
    }
  }

  const unsupportedVersion = (requested) =>
    new RpcError(-32022, "Unsupported protocol version", 400, { supported, requested: String(requested) });

  const headerMismatch = (header) =>
    new RpcError(-32020, "Header mismatch: " + header + " header is missing or does not match the request body", 400);

  // Header values that are not plain ASCII arrive as "=?base64?...?=".
  function headerValue(raw) {
    const encoded = /^=\?base64\?(.*)\?=$/.exec(raw ?? "")?.[1];
    return encoded === undefined ? raw : Buffer.from(encoded, "base64").toString("utf8");
  }

  // A modern request states everything twice, in the body and in headers, so
  // that proxies can route without parsing. A copy that disagrees is refused.
  function checkModern(msg, headers, version) {
    if (headers["mcp-protocol-version"] !== version) throw headerMismatch("MCP-Protocol-Version");
    if (!MCP_MODERN.includes(version)) throw unsupportedVersion(version);
    if (headers["mcp-method"] !== msg.method) throw headerMismatch("Mcp-Method");
    if (msg.method === "tools/call" && headerValue(headers["mcp-name"]) !== msg.params?.name) {
      throw headerMismatch("Mcp-Name");
    }
  }

  // Handle one modern message: { status, body } with body undefined for 202.
  async function handleModern(msg, headers, version) {
    if (msg === null || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return { status: 400, body: rpcError(msg?.id ?? null, -32600, "Invalid Request") };
    }
    if (msg.id === undefined || msg.id === null) return { status: 202 }; // notification
    try {
      checkModern(msg, headers, version);
      const result = await dispatchModern(msg.method, msg.params);
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: msg.id,
          result: { resultType: "complete", ...result, _meta: { [MCP_META + "serverInfo"]: serverInfo } },
        },
      };
    } catch (e) {
      if (e instanceof RpcError) return { status: e.status, body: rpcError(msg.id, e.code, e.message, e.data) };
      console.error(name + ": internal error:", e);
      return { status: 200, body: rpcError(msg.id, -32603, "Internal error") };
    }
  }

  // --- HTTP ---

  const reply = (status, obj, headers) => ({
    status,
    body: obj === undefined ? "" : JSON.stringify(obj),
    headers: { "Content-Type": "application/json", ...headers },
  });
  const ACCEPTED = { status: 202, body: "", headers: {} };

  const digest = (text) => createHash("sha256").update(text).digest();

  function authorized(header) {
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(header || "")?.[1];
    return !!presented && timingSafeEqual(digest(presented), digest(apiKey));
  }

  // One HTTP request, whatever the host: { method, headers, body } in,
  // { status, headers, body } out. Header names are lower-case. `body` is a
  // string, an object the host already parsed, or a function that reads it
  // (so that nothing is read before the key is checked); the function returns
  // null for a body over BODY_MAX_BYTES.
  async function route(req) {
    // Stateless Streamable HTTP: only POST is meaningful.
    if (req.method !== "POST") return { status: 405, body: "", headers: { Allow: "POST" } };

    // Without a key nobody can authenticate, so say so (and nothing more).
    if (!apiKey) {
      console.error(name + ": " + configError);
      return reply(500, { error: "server misconfigured" });
    }
    if (!authorized(req.headers.authorization)) {
      return reply(401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
    }
    if (configError) return reply(500, { error: "server misconfigured: " + configError });

    let payload = typeof req.body === "function" ? await req.body() : req.body;
    if (payload === null) return reply(413, { error: "request body too large" });
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        return reply(400, rpcError(null, -32700, "Parse error"));
      }
    }

    // Batches were removed in MCP 2025-06-18, but accepting them costs nothing
    // and keeps older clients working. Messages run in order.
    if (Array.isArray(payload)) {
      if (!payload.length) return reply(400, rpcError(null, -32600, "Invalid Request"));
      const responses = [];
      for (const msg of payload) {
        const response = await handleLegacy(msg);
        if (response) responses.push(response);
      }
      return responses.length ? reply(200, responses) : ACCEPTED;
    }

    // Which era? A version in `_meta` (or a modern version in the header)
    // means modern; anything else is a legacy client.
    const headerVersion = req.headers["mcp-protocol-version"];
    const meta = payload?.params?._meta;
    const metaVersion = meta && typeof meta === "object" ? meta[MCP_META + "protocolVersion"] : undefined;
    if (metaVersion !== undefined || MCP_MODERN.includes(headerVersion)) {
      const out = await handleModern(payload, req.headers, metaVersion);
      return out.body ? reply(out.status, out.body) : ACCEPTED;
    }
    if (headerVersion !== undefined && !MCP_LEGACY.includes(headerVersion)) {
      const e = unsupportedVersion(headerVersion);
      return reply(400, rpcError(payload?.id ?? null, e.code, e.message, e.data));
    }
    const response = await handleLegacy(payload);
    return response ? reply(200, response) : ACCEPTED;
  }

  // --- hosts ---

  const internalError = (e) => {
    console.error(name + ": unhandled error:", e);
    return reply(500, rpcError(null, -32603, "Internal error"));
  };

  // Scaleway Serverless Functions, and any host with the same event shape:
  //   event:  { httpMethod, headers, body, isBase64Encoded }
  //   result: { statusCode, headers, body }
  async function handle(event) {
    const e = event || {};
    let out;
    try {
      const headers = {};
      for (const [k, v] of Object.entries(e.headers || {})) headers[k.toLowerCase()] = String(v);
      const body =
        typeof e.body === "string" && e.isBase64Encoded
          ? Buffer.from(e.body, "base64").toString("utf8")
          : e.body;
      out = await route({ method: String(e.httpMethod || e.method || "POST").toUpperCase(), headers, body });
    } catch (err) {
      out = internalError(err);
    }
    return { statusCode: out.status, body: out.body, headers: out.headers };
  }

  // Hosts that speak the web standard: (Request) -> Response.
  async function fetchHandler(request) {
    let out;
    try {
      const body = async () => {
        const text = await request.text();
        return Buffer.byteLength(text) > BODY_MAX_BYTES ? null : text;
      };
      out = await route({
        method: request.method.toUpperCase(),
        headers: Object.fromEntries(request.headers),
        body,
      });
    } catch (err) {
      out = internalError(err);
    }
    return new Response(out.body || null, { status: out.status, headers: out.headers });
  }

  // Plain HTTP server for `node <server file>`. Put TLS in front of it before
  // exposing it.
  async function listen() {
    const { createServer } = await import("node:http");
    const port = Number(process.env.PORT) || 8787;
    const host = process.env.HOST || "127.0.0.1";
    createServer(async (req, res) => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > BODY_MAX_BYTES) {
            res.writeHead(413).end();
            req.destroy();
            return;
          }
          chunks.push(chunk);
        }
        const out = await handle({
          httpMethod: req.method,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(out.statusCode, out.headers).end(out.body);
      } catch {
        res.destroy();
      }
    }).listen(port, host, () => {
      console.log(name + " " + version + " listening on http://" + host + ":" + port);
      if (configError) console.error("Configuration problem: " + configError);
    });
  }

  return { handle, fetch: fetchHandler, listen };
}
// <<< mcp-core <<<

// --- this server ----------------------------------------------------------------------

const server = mcpServer({
  name: "spotify-player-mcp",
  title: "Spotify player",
  version: VERSION,
  instructions: MCP_INSTRUCTIONS,
  tools: TOOLS,
  apiKey: API_KEY,
  configError: CONFIG_ERROR,
  maxOutputChars: MAX_OUTPUT_CHARS,
});

// Scaleway Serverless Functions: handler "spotify-mcp.handle".
export const handle = server.handle;

// Hosts that take a web-standard handler: (Request) -> Response.
export default { fetch: server.fetch };

// Standalone: `node spotify-mcp.js`.
if (isMain(import.meta.url)) server.listen();
