// One-time setup for spotify-mcp.js: get the refresh token.   Run on your own
// computer (never deployed):
//
//   SPOTIFY_CLIENT_ID=... SPOTIFY_CLIENT_SECRET=... node authorize.js
//
// It prints a link. Open it, approve, and the refresh token is printed in this
// terminal: store it as the SPOTIFY_REFRESH_TOKEN secret of the function.
// Spotify lets a refresh token live 6 months; run this again when the server
// says the token is no longer accepted.
//
// Before the first run, in your app at https://developer.spotify.com/dashboard
// add this exact Redirect URI:   http://127.0.0.1:8888/callback
//
// The token is asked for two permissions only: see what is playing, and
// control it. It cannot read your library, playlists or profile.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const PORT = 8888;
const REDIRECT = "http://127.0.0.1:" + PORT + "/callback";
const SCOPES = "user-read-playback-state user-modify-playback-state";

const id = (process.env.SPOTIFY_CLIENT_ID || "").trim();
const secret = process.env.SPOTIFY_CLIENT_SECRET || "";
if (!id || !secret) {
  console.error("Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET first (see the top of this file).");
  process.exit(1);
}

const state = randomBytes(16).toString("hex");
const link =
  "https://accounts.spotify.com/authorize?" +
  new URLSearchParams({ client_id: id, response_type: "code", redirect_uri: REDIRECT, scope: SCOPES, state });

async function exchange(code) {
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.refresh_token) {
    throw new Error("Spotify refused the exchange: " + (data.error_description || data.error || res.status));
  }
  return data.refresh_token;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT);
  if (url.pathname !== "/callback") return res.writeHead(404).end();
  const say = (status, text) => res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(text);
  // The state proves this callback answers the link printed below.
  if (url.searchParams.get("state") !== state) return say(400, "This is not the answer to the link that was printed.");
  try {
    if (url.searchParams.get("error")) throw new Error("Spotify said: " + url.searchParams.get("error"));
    const token = await exchange(url.searchParams.get("code") || "");
    say(200, "Done. The refresh token is in your terminal; you can close this tab.");
    console.log("\nSPOTIFY_REFRESH_TOKEN (a secret: it controls your player for 6 months):\n\n" + token + "\n");
  } catch (e) {
    say(500, "It did not work; see the terminal.");
    console.error("\n" + (e?.message || e));
    process.exitCode = 1;
  }
  server.close();
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("Open this link in your browser and approve:\n\n" + link + "\n\nWaiting on " + REDIRECT + " ...");
});
