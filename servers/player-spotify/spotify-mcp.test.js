// Tests for spotify-mcp.js. Zero dependencies: node:test + an in-memory fake
// Spotify behind a stubbed globalThis.fetch.   Run: npm test  (or node --test)

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runContract } from "../../test-kit/contract.js";

const KEY = "test-key-spotify";
const SECRET = "client-secret-0123";
const REFRESH = "refresh-token-0123";
Object.assign(process.env, {
  SPOTIFY_CLIENT_ID: "clientid123",
  SPOTIFY_CLIENT_SECRET: SECRET,
  SPOTIFY_REFRESH_TOKEN: REFRESH,
  MCP_API_KEY: KEY,
});

// --- fake Spotify -----------------------------------------------------------------
// Modelled on the Web API reference as read on 2026-12-05: commands answer 204
// with no body; GET /me/player answers 204 when no device is active; a command
// without an active device answers 404 (reason NO_ACTIVE_DEVICE: seen in
// practice, not in the reference); errors are { error: { status, message } }.

const TRACK = {
  name: "Song One",
  uri: "spotify:track:1111111111111111111111",
  duration_ms: 200000,
  artists: [{ name: "Artist A" }, { name: "Artist B" }],
  album: { name: "Album X" },
};

const device = (id, name, extra = {}) => ({
  id,
  name,
  type: "Speaker",
  is_active: false,
  is_restricted: false,
  volume_percent: 40,
  supports_volume: true,
  ...extra,
});

function makeSpotify({ devices = [device("dev1", "Kitchen", { is_active: true })], playing = true } = {}) {
  const s = {
    devices,
    item: TRACK,
    isPlaying: playing,
    shuffle: false,
    repeat: "off",
    context: null,
    queue: [],
    commands: [], // "METHOD /path?query body"
    log: [], // every request: "METHOD host/path"
    hooks: [], // (method, url, init) => Response | undefined ; consumed when it answers
    tokens: new Set(),
    tokenRequests: 0,
    refreshTokens: [REFRESH], // accepted refresh tokens
    nextRefreshToken: null, // handed out with the next access token
    searchItems: null,
  };
  const json = (status, obj, headers) =>
    new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
  const fail = (status, message, extra) => json(status, { error: { status, message, ...extra } });
  const done = () => new Response(null, { status: 204 });
  const active = () => s.devices.find((d) => d.is_active);

  function token(init) {
    s.tokenRequests++;
    const basic = "Basic " + Buffer.from("clientid123:" + SECRET).toString("base64");
    if (init.headers.Authorization !== basic) return json(400, { error: "invalid_client", error_description: "Invalid client secret" });
    const form = new URLSearchParams(init.body);
    assert.equal(form.get("grant_type"), "refresh_token");
    if (!s.refreshTokens.includes(form.get("refresh_token"))) {
      return json(400, { error: "invalid_grant", error_description: "Refresh token revoked" });
    }
    const access = "access-token-" + s.tokenRequests + "-abcdef";
    s.tokens.add(access);
    const body = { access_token: access, token_type: "Bearer", expires_in: 3600, scope: "x" };
    if (s.nextRefreshToken) {
      body.refresh_token = s.nextRefreshToken;
      s.refreshTokens = [s.nextRefreshToken];
      s.nextRefreshToken = null;
    }
    return json(200, body);
  }

  function player(method, url, init) {
    const path = url.pathname.slice("/v1".length);
    const q = url.searchParams;
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (method === "GET" && path === "/me/player/devices") return json(200, { devices: s.devices });
    if (method === "GET" && path === "/me/player") {
      if (!active()) return done();
      return json(200, {
        device: active(),
        is_playing: s.isPlaying,
        progress_ms: 83000,
        shuffle_state: s.shuffle,
        repeat_state: s.repeat,
        item: s.item,
        context: s.context,
        currently_playing_type: "track",
      });
    }
    if (method === "GET" && path === "/search") {
      const kind = q.get("type");
      assert.ok(Number(q.get("limit")) <= 10, "Spotify refuses a limit over 10");
      const items = s.searchItems ?? [TRACK];
      return json(200, { [kind + "s"]: { items: items.slice(0, Number(q.get("limit"))), total: items.length } });
    }

    s.commands.push(method + " " + path + (url.search || "") + (init.body ? " " + init.body : ""));
    if (method === "PUT" && path === "/me/player") {
      const target = s.devices.find((d) => d.id === body.device_ids[0]);
      if (!target) return fail(404, "Device not found");
      for (const d of s.devices) d.is_active = d === target;
      return done();
    }
    const id = q.get("device_id");
    const target = id ? s.devices.find((d) => d.id === id) : active();
    if (!target) return fail(404, "Player command failed: No active device found", { reason: "NO_ACTIVE_DEVICE" });
    for (const d of s.devices) d.is_active = d === target;
    if (path === "/me/player/play") {
      s.isPlaying = true;
      if (body?.uris) s.item = { ...TRACK, uri: body.uris[0] };
      if (body?.context_uri) s.context = { uri: body.context_uri };
    } else if (path === "/me/player/pause") s.isPlaying = false;
    else if (path === "/me/player/volume") target.volume_percent = Number(q.get("volume_percent"));
    else if (path === "/me/player/queue") s.queue.push(q.get("uri"));
    else if (path === "/me/player/shuffle") s.shuffle = q.get("state") === "true";
    else if (path === "/me/player/repeat") s.repeat = q.get("state");
    else if (path !== "/me/player/next" && path !== "/me/player/previous") return fail(404, "unknown route");
    return done();
  }

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || "GET";
    s.log.push(method + " " + url.host + url.pathname);
    for (let i = 0; i < s.hooks.length; i++) {
      const answer = s.hooks[i](method, url, init);
      if (answer) {
        s.hooks.splice(i, 1);
        return answer;
      }
    }
    if (url.host === "accounts.spotify.com" && url.pathname === "/api/token") return token(init);
    assert.equal(url.host, "api.spotify.com", "only Spotify is ever contacted");
    const bearer = String(init.headers.Authorization || "").replace("Bearer ", "");
    if (!s.tokens.has(bearer)) return fail(401, "The access token expired");
    return player(method, url, init);
  };
  return s;
}

// --- helpers ----------------------------------------------------------------------

let copies = 0;
const load = () => import("./spotify-mcp.js?copy=" + ++copies); // fresh module state

const post = (mod, body, headers = { Authorization: "Bearer " + KEY }) =>
  mod.handle({ httpMethod: "POST", headers, body: JSON.stringify(body) });

// Call a tool; returns its text, or throws if the tool reported an error.
async function call(mod, name, args = {}) {
  const res = await post(mod, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const out = JSON.parse(res.body);
  assert.ok(out.result, res.body);
  const text = out.result.content[0].text;
  if (out.result.isError) throw new Error(text);
  return text;
}

const fails = (promise, pattern) => assert.rejects(promise, pattern);

// --- the contract every server in this repository passes --------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
let contractSpotify = null;
runContract({
  name: "spotify",
  setup: () => {
    contractSpotify = makeSpotify({
      devices: [device("dev1", "Kitchen", { is_active: true }), device("dev2", "Phone")],
    });
  },
  load,
  upstreamCalls: () => contractSpotify.log.length,
  apiKey: KEY,
  secrets: [KEY, SECRET, REFRESH, "access-token-"],
  maxOutputChars: 40000,
  file: join(HERE, "spotify-mcp.js"),
  snapshot: join(HERE, "tools.snapshot.json"),
  sampleCalls: [
    { name: "get_playback", arguments: {} },
    { name: "list_playback_devices", arguments: {} },
    { name: "search_music", arguments: { query: "song one" } },
    { name: "play_music", arguments: { uri: TRACK.uri } },
    { name: "play_music", arguments: {} },
    { name: "pause_playback", arguments: {} },
    { name: "skip_track", arguments: {} },
    { name: "set_volume", arguments: { percent: 30 } },
    { name: "queue_track", arguments: { uri: TRACK.uri } },
    { name: "transfer_playback", arguments: { device: "Phone" } },
    { name: "set_playback_mode", arguments: { shuffle: "on", repeat: "track" } },
  ],
  neverIdempotent: ["queue_track", "skip_track"],
});

// --- access token ------------------------------------------------------------------------

test("one access token is bought and reused, also by concurrent cold calls", async () => {
  const s = makeSpotify();
  const mod = await load();
  await Promise.all([call(mod, "get_playback"), call(mod, "list_playback_devices"), call(mod, "get_playback")]);
  await call(mod, "pause_playback");
  assert.equal(s.tokenRequests, 1);
});

test("an access token that died early is replaced and the request sent again, once", async () => {
  const s = makeSpotify();
  const mod = await load();
  await call(mod, "get_playback");
  s.tokens.clear(); // Spotify forgot it
  await call(mod, "set_volume", { percent: 10 });
  assert.equal(s.tokenRequests, 2);
  assert.equal(s.devices[0].volume_percent, 10);
  assert.equal(s.commands.length, 1, "the refused attempt never reached the player");
});

test("a refresh token Spotify no longer accepts is explained, without leaking it", async () => {
  const s = makeSpotify();
  s.refreshTokens = [];
  const mod = await load();
  const error = await call(mod, "get_playback").catch((e) => e.message);
  assert.match(error, /no longer accepts SPOTIFY_REFRESH_TOKEN/);
  assert.match(error, /authorize\.js/);
  assert.ok(!error.includes(REFRESH));
});

test("a refresh token handed out by Spotify replaces the old one for this instance", async () => {
  const s = makeSpotify();
  s.nextRefreshToken = "rotated-refresh-token";
  const mod = await load();
  await call(mod, "get_playback");
  s.tokens.clear();
  await call(mod, "get_playback"); // must refresh with the rotated token
  assert.equal(s.tokenRequests, 2);
});

test("wrong client credentials are named", async () => {
  makeSpotify();
  process.env.SPOTIFY_CLIENT_SECRET = "wrong-secret-0123";
  const mod = await load();
  process.env.SPOTIFY_CLIENT_SECRET = SECRET;
  await fails(call(mod, "get_playback"), /rejected SPOTIFY_CLIENT_ID \/ SPOTIFY_CLIENT_SECRET/);
});

test("misconfiguration is reported only to authenticated callers", async () => {
  makeSpotify();
  delete process.env.SPOTIFY_REFRESH_TOKEN;
  const mod = await load();
  process.env.SPOTIFY_REFRESH_TOKEN = REFRESH;
  assert.equal((await post(mod, {}, {})).statusCode, 401);
  const res = await post(mod, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(res.statusCode, 500);
  assert.match(res.body, /SPOTIFY_REFRESH_TOKEN is not set/);
});

// --- reading -------------------------------------------------------------------------------

test("get_playback describes the track, position, device and modes", async () => {
  const s = makeSpotify();
  s.context = { uri: "spotify:album:2222222222222222222222" };
  const mod = await load();
  assert.equal(
    await call(mod, "get_playback"),
    [
      "Playing: Song One by Artist A, Artist B (Album X) [spotify:track:1111111111111111111111]",
      "Position: 1:23 of 3:20",
      "Device: Kitchen (speaker), active, volume 40%, id dev1",
      "Shuffle: off, repeat: off",
      "Playing from: spotify:album:2222222222222222222222",
    ].join("\n")
  );
  s.isPlaying = false;
  s.item = null; // an advert
  assert.match(await call(mod, "get_playback"), /^Paused: \(nothing Spotify can name/);
});

test("get_playback says so when nothing is active, and names what could play", async () => {
  makeSpotify({ devices: [device("dev1", "Kitchen"), device("dev2", "Phone")] });
  const mod = await load();
  assert.equal(
    await call(mod, "get_playback"),
    "Nothing is playing and no device is active. Devices that could play: Kitchen, Phone."
  );
});

test("search_music lists uris, clamps the limit and survives holes in the result", async () => {
  const s = makeSpotify();
  const mod = await load();
  assert.equal(
    await call(mod, "search_music", { query: " song " }),
    "Song One by Artist A, Artist B (Album X) [spotify:track:1111111111111111111111]"
  );
  s.searchItems = [null, { name: "Mix", uri: "spotify:playlist:3333333333333333333333", owner: { display_name: "Ana" } }, { name: "no uri" }];
  assert.equal(
    await call(mod, "search_music", { query: "mix", type: "playlist", limit: 500 }),
    "Mix by Ana [spotify:playlist:3333333333333333333333]\n[1 of 3 shown; make the query more specific to see others]"
  );
  s.searchItems = [];
  assert.equal(await call(mod, "search_music", { query: "zzz" }), "No track found for 'zzz'.");
  await fails(call(mod, "search_music", { query: "  " }), /must not be empty/);
  await fails(call(mod, "search_music", { query: "x", type: "user" }), /type must be one of/);
  await fails(call(mod, "search_music", { query: "x".repeat(201) }), /at most 200/);
});

// --- commands -----------------------------------------------------------------------------

test("play_music plays single tracks and whole contexts, and resumes", async () => {
  const s = makeSpotify({ playing: false });
  const mod = await load();
  assert.equal(await call(mod, "play_music"), "Playback resumed.");
  assert.equal(s.isPlaying, true);
  await call(mod, "play_music", { uri: "spotify:track:4444444444444444444444" });
  await call(mod, "play_music", { uri: "https://open.spotify.com/album/5555555555555555555555?si=abc" });
  await call(mod, "play_music", { uri: "https://open.spotify.com/intl-de/track/6666666666666666666666" });
  assert.deepEqual(s.commands, [
    "PUT /me/player/play",
    'PUT /me/player/play {"uris":["spotify:track:4444444444444444444444"]}',
    'PUT /me/player/play {"context_uri":"spotify:album:5555555555555555555555"}',
    'PUT /me/player/play {"uris":["spotify:track:6666666666666666666666"]}',
  ]);
});

test("security: nothing but a well-formed Spotify id reaches a request", async () => {
  const s = makeSpotify();
  const mod = await load();
  const evil = [
    "spotify:track:../../v1/me",
    "spotify:track:abc?x=1",
    "spotify:user:someone",
    "https://evil.test/track/1111111111111111111111",
    "https://open.spotify.com.evil.test/track/1111111111111111111111",
    "track:1111111111111111111111",
    "",
  ];
  for (const uri of evil) {
    await fails(call(mod, "play_music", { uri }), /uri must be/);
    await fails(call(mod, "queue_track", { uri }), /uri must be/);
  }
  await fails(call(mod, "queue_track", { uri: "spotify:album:5555555555555555555555" }), /must be one of: track, episode/);
  await fails(call(mod, "pause_playback", { device: "../../../v1/me" }), /No Spotify device called/);
  assert.equal(s.commands.length, 0);
  for (const line of s.log) {
    assert.match(line, /^(POST accounts\.spotify\.com\/api\/token|GET api\.spotify\.com\/v1\/me\/player\/devices)$/);
  }
});

test("a device can be named; an unknown or restricted one is refused with the choices", async () => {
  const s = makeSpotify({
    devices: [device("dev1", "Kitchen", { is_active: true }), device("dev2", "Phone"), device("dev3", "Car", { is_restricted: true })],
  });
  const mod = await load();
  await call(mod, "set_volume", { percent: 70, device: "phone" });
  await call(mod, "pause_playback", { device: "dev2" });
  assert.deepEqual(s.commands, [
    "PUT /me/player/volume?volume_percent=70&device_id=dev2",
    "PUT /me/player/pause?device_id=dev2",
  ]);
  await fails(call(mod, "pause_playback", { device: "Bedroom" }), /No Spotify device called 'Bedroom'. Available: Kitchen, Phone, Car/);
  await fails(call(mod, "pause_playback", { device: "Car" }), /does not accept remote control/);
  assert.equal(await call(mod, "transfer_playback", { device: "Kitchen" }), "Playback moved to Kitchen.");
  assert.equal(s.commands.at(-1), 'PUT /me/player {"device_ids":["dev1"]}');
  await fails(call(mod, "set_volume", { percent: 101 }), /between 0 and 100/);
});

test("with no active device, play wakes the only one; otherwise the model is told the choices", async () => {
  const s = makeSpotify({ devices: [device("dev1", "Kitchen")] });
  const mod = await load();
  assert.equal(await call(mod, "play_music", { uri: TRACK.uri }), "Now playing " + TRACK.uri + " on Kitchen.");
  assert.equal(s.devices[0].is_active, true);

  const two = makeSpotify({ devices: [device("dev1", "Kitchen"), device("dev2", "Phone")] });
  const mod2 = await load();
  await fails(call(mod2, "play_music"), /No Spotify device is active. Pass `device` \(available: Kitchen, Phone\)/);
  await fails(call(mod2, "pause_playback"), /No Spotify device is active/);
  assert.equal(two.isPlaying, true, "nothing changed");

  makeSpotify({ devices: [] });
  const mod3 = await load();
  await fails(call(mod3, "play_music"), /No Spotify device is reachable/);
  assert.match(await call(mod3, "list_playback_devices"), /No Spotify device is reachable/);
});

test("skip_track and set_playback_mode send what was asked", async () => {
  const s = makeSpotify();
  const mod = await load();
  await call(mod, "skip_track");
  await call(mod, "skip_track", { direction: "previous" });
  assert.equal(await call(mod, "set_playback_mode", { shuffle: "on", repeat: "context" }), "Set shuffle on and repeat context.");
  assert.deepEqual(s.commands, [
    "POST /me/player/next",
    "POST /me/player/previous",
    "PUT /me/player/shuffle?state=true",
    "PUT /me/player/repeat?state=context",
  ]);
  await fails(call(mod, "skip_track", { direction: "sideways" }), /'next' or 'previous'/);
  await fails(call(mod, "set_playback_mode", {}), /Give shuffle, repeat, or both/);
  await fails(call(mod, "set_playback_mode", { shuffle: "yes" }), /'on' or 'off'/);
  await fails(call(mod, "set_playback_mode", { repeat: "all" }), /'off', 'track' or 'context'/);
});

// --- failures of the host --------------------------------------------------------------

test("a command Spotify did not confirm is not sent again", async () => {
  const s = makeSpotify();
  const mod = await load();
  await call(mod, "get_playback"); // token in hand
  let hits = 0;
  s.hooks.push((method, url) => {
    if (url.pathname !== "/v1/me/player/queue") return;
    hits++;
    return new Response(JSON.stringify({ error: { status: 502, message: "Bad gateway" } }), { status: 502 });
  });
  await fails(call(mod, "queue_track", { uri: TRACK.uri }), /did not confirm.*may or may not have taken effect.*get_playback/s);
  assert.equal(hits, 1);
  assert.equal(s.queue.length, 0);
  assert.equal(s.log.filter((l) => l.includes("/queue")).length, 1, "one send only");
});

test("a command refused for rate is sent again after the wait Spotify asked for", async () => {
  const s = makeSpotify();
  const mod = await load();
  await call(mod, "get_playback");
  s.hooks.push((method, url) =>
    url.pathname === "/v1/me/player/queue"
      ? new Response(JSON.stringify({ error: { status: 429, message: "Too many requests" } }), {
          status: 429,
          headers: { "retry-after": "1" },
        })
      : undefined
  );
  await call(mod, "queue_track", { uri: TRACK.uri });
  assert.deepEqual(s.queue, [TRACK.uri], "queued exactly once");

  s.hooks.push((method, url) =>
    url.pathname === "/v1/me/player/pause"
      ? new Response("{}", { status: 429, headers: { "retry-after": "3600" } })
      : undefined
  );
  await fails(call(mod, "pause_playback"), /rate-limiting this account; wait 3600 seconds/);
});

test("reads are retried through a passing failure; a refusal is passed on", async () => {
  const s = makeSpotify();
  const mod = await load();
  await call(mod, "get_playback");
  s.hooks.push((method, url) => (url.pathname === "/v1/me/player" ? new Response("oops", { status: 503 }) : undefined));
  assert.match(await call(mod, "get_playback"), /^Playing: Song One/);
  s.hooks.push((method, url) =>
    url.pathname === "/v1/me/player/pause"
      ? new Response(JSON.stringify({ error: { status: 403, message: "Player command failed: Premium required", reason: "PREMIUM_REQUIRED" } }), { status: 403 })
      : undefined
  );
  await fails(call(mod, "pause_playback"), /Premium required/);
});
