// Tests for vault-mcp.js. Zero dependencies: node:test + an in-memory fake
// Forgejo behind a stubbed globalThis.fetch.   Run: npm test  (or node --test)

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runContract } from "../../test-kit/contract.js";

const KEY = "test-key";
const ROOT = "/api/v1/repos/o/r";
Object.assign(process.env, {
  VAULT_REPO: "o/r",
  FORGEJO_TOKEN: "host-token",
  MCP_API_KEY: KEY,
  FORGEJO_URL: "https://git.test",
  VAULT_TZ: "UTC",
});

// --- fake Forgejo ---------------------------------------------------------------

const blobSha = (buf) =>
  createHash("sha1").update("blob " + buf.length + "\0").update(buf).digest("hex");

// What Codeberg answers to the commit that loses when two are made at once:
// 403 "cannot lock ref" (seen on 2026-12-04), or 500 "PushOutOfDate" when the
// loser pushes a moment later and for DELETE (Forgejo's handlers, read in source).
const raceRejected = (status) =>
  new Response(
    JSON.stringify({
      message:
        status === 403
          ? "PushRejected Error: exit status 1 - remote: error: cannot lock ref 'refs/heads/main': " +
            "is at 6103be3 but expected 2b9dd40 To /mnt/storage/git/owner/vault.git"
          : "PushOutOfDate Error: exit status 1: To /mnt/storage/git/owner/vault.git " +
            "! [rejected] abc -> main (non-fast-forward)",
    }),
    { status, headers: { "content-type": "application/json" } }
  );

function makeVault(initial = {}, opts = {}) {
  const v = {
    files: new Map(Object.entries(initial).map(([p, c]) => [p, Buffer.from(c)])),
    commits: 0,
    races: 0, // commits rejected because the branch moved under them
    log: [], // "METHOD /decoded/path"
    hooks: [], // (method, path, body) => Response | undefined ; consumed when it answers
    opts,
    get head() {
      return String(this.commits).padStart(40, "c");
    },
    text(p) {
      return this.files.get(p)?.toString("utf8");
    },
    count(prefix) {
      return this.log.filter((l) => l.startsWith(prefix)).length;
    },
    // Change a file as another device would (a push that is not ours).
    push(p, content) {
      if (content === null) this.files.delete(p);
      else this.files.set(p, Buffer.from(content));
      this.commits++;
    },
  };
  const json = (status, obj) =>
    new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  const fail = (status, message) => json(status, { message });
  const fileJson = (p) => {
    const buf = v.files.get(p);
    return {
      type: "file",
      path: p,
      name: p.split("/").pop(),
      size: buf.length,
      sha: blobSha(buf),
      encoding: "base64",
      content: buf.toString("base64"),
    };
  };

  function write(method, p, body) {
    const existing = v.files.get(p);
    if (body.branch !== "main") return fail(404, "branch does not exist");
    if (method === "POST") {
      if (existing) return fail(422, "repository file already exists [path: " + p + "]");
      v.files.set(p, Buffer.from(body.content, "base64"));
    } else if (method === "PUT") {
      const from = body.from_path && !v.opts.noFromPath ? body.from_path : p;
      const source = v.files.get(from);
      if (!source) return fail(404, "file does not exist");
      if (blobSha(source) !== body.sha) return fail(422, "sha does not match");
      if (from !== p && existing) return fail(422, "repository file already exists");
      v.files.delete(from);
      v.files.set(p, Buffer.from(body.content, "base64"));
    } else {
      if (!existing) return fail(404, "file does not exist");
      if (blobSha(existing) !== body.sha) return fail(422, "sha does not match");
      v.files.delete(p);
    }
    v.commits++;
    return json(method === "POST" ? 201 : 200, { commit: { sha: v.head } });
  }

  function respond(method, path, url, body) {
    if (!path.startsWith(ROOT)) return fail(404, "outside");
    const rest = path.slice(ROOT.length);
    if (rest === "") return json(200, { default_branch: "main" });
    if (rest === "/branches/main") return json(200, { commit: { id: v.head } });
    if (rest.startsWith("/git/trees/")) {
      if (v.opts.noTree) return fail(404, "no tree api");
      const per = v.opts.treePage || 1000;
      const page = Number(url.searchParams.get("page")) || 1;
      const all = [...v.files].map(([p, buf]) => ({
        type: "blob",
        path: p,
        size: buf.length,
        sha: blobSha(buf),
      }));
      all.unshift({ type: "tree", path: "some-folder" });
      return json(200, {
        tree: all.slice((page - 1) * per, page * per),
        truncated: page * per < all.length,
      });
    }
    if (rest === "/contents" || rest.startsWith("/contents/")) {
      const p = rest.slice("/contents/".length);
      if (method !== "GET") return write(method, p, body);
      if (v.files.has(p)) return json(200, fileJson(p));
      const prefix = p ? p + "/" : "";
      const children = new Map();
      for (const f of v.files.keys()) {
        if (!f.startsWith(prefix)) continue;
        const name = f.slice(prefix.length).split("/")[0];
        const full = prefix + name;
        children.set(full, v.files.has(full) ? fileJson(full) : { type: "dir", path: full, name });
      }
      return children.size ? json(200, [...children.values()]) : fail(404, "not found");
    }
    if (rest.startsWith("/raw/")) {
      const buf = v.files.get(rest.slice(5));
      return buf ? new Response(buf, { status: 200 }) : fail(404, "not found");
    }
    if (rest.startsWith("/archive/")) {
      return v.opts.archive ? new Response(v.opts.archive(), { status: 200 }) : fail(404, "no archive");
    }
    if (rest === "/commits") {
      return json(200, [
        { sha: "abcdef1234567", commit: { author: { date: "2025-01-02T03:04:05Z" }, message: "first\nbody" } },
      ]);
    }
    return fail(404, "unknown route");
  }

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || "GET";
    const path = url.pathname.split("/").map(decodeURIComponent).join("/");
    const body = init.body ? JSON.parse(init.body) : undefined;
    v.log.push(method + " " + path);
    assert.equal(init.headers.Authorization, "token host-token");
    // A commit takes time on a real host; one that finds the branch moved when
    // it is ready to push is rejected and changes nothing.
    if (method !== "GET" && v.opts.commitMs) {
      const seen = v.commits;
      await new Promise((r) => setTimeout(r, v.opts.commitMs));
      if (v.commits !== seen) {
        v.races++;
        return raceRejected(403);
      }
    }
    for (let i = 0; i < v.hooks.length; i++) {
      const answer = v.hooks[i](method, path, body, (m = method, p = path, b = body) =>
        respond(m, p, url, b)
      );
      if (answer) {
        v.hooks.splice(i, 1);
        return answer;
      }
    }
    return respond(method, path, url, body);
  };
  return v;
}

// --- helpers ----------------------------------------------------------------------

let copies = 0;
const load = () => import("./vault-mcp.js?copy=" + ++copies); // fresh module state

const post = (mod, body, headers = { Authorization: "Bearer " + KEY }) =>
  mod.handle({ httpMethod: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

async function rpc(mod, method, params) {
  const res = await post(mod, { jsonrpc: "2.0", id: 1, method, params });
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body);
}

// Call a tool; returns its text, or throws if the tool reported an error.
async function call(mod, name, args = {}) {
  const out = await rpc(mod, "tools/call", { name, arguments: args });
  assert.ok(out.result, JSON.stringify(out));
  const text = out.result.content[0].text;
  if (out.result.isError) throw new Error(text);
  return text;
}

const fails = (promise, pattern) => assert.rejects(promise, pattern);

// --- the contract every server in this repository passes --------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
let contractVault = null;
runContract({
  name: "vault",
  setup: () => {
    contractVault = makeVault({
      "a.md": "alpha\n",
      "Projects/long.md": "line of text\n".repeat(20000),
      "Journal/2025/01/2025-01-02.md": "entry\n",
    });
  },
  load,
  upstreamCalls: () => contractVault.log.length,
  apiKey: KEY,
  secrets: [KEY, "host-token"],
  maxOutputChars: 40000,
  file: join(HERE, "vault-mcp.js"),
  snapshot: join(HERE, "tools.snapshot.json"),
  sampleCalls: [
    { name: "list_files", arguments: {} },
    { name: "read_note", arguments: { path: "Projects/long.md" } },
    { name: "read_many", arguments: { paths: ["a.md", "Projects/long.md", "missing.md"] } },
    { name: "search_vault", arguments: { query: "line", limit: 200 } },
    { name: "vault_stats", arguments: {} },
    { name: "recent_journal", arguments: {} },
    { name: "get_note_history", arguments: { path: "a.md" } },
    { name: "write_note", arguments: { path: "new.md", content: "x" } },
    { name: "append_note", arguments: { path: "a.md", content: "more" } },
    { name: "journal_append", arguments: { content: "today" } },
    { name: "move_note", arguments: { old_path: "new.md", new_path: "moved.md" } },
    { name: "create_folder", arguments: { path: "Inbox" } },
    { name: "delete_note", arguments: { path: "moved.md" } },
  ],
  neverIdempotent: ["append_note", "journal_append"],
});

// --- HTTP + protocol -----------------------------------------------------------------

test("auth: only the exact Bearer key gets in", async () => {
  const v = makeVault();
  const mod = await load();
  const init = { jsonrpc: "2.0", id: 1, method: "ping" };
  const none = await post(mod, init, {});
  assert.equal(none.statusCode, 401);
  assert.equal(none.headers["WWW-Authenticate"], "Bearer");
  assert.equal((await post(mod, init, { authorization: "Bearer nope" })).statusCode, 401);
  assert.equal((await post(mod, init, { authorization: "Bearer " + KEY + "x" })).statusCode, 401);
  assert.equal((await post(mod, init, { AUTHORIZATION: "bearer " + KEY })).statusCode, 200);
  assert.equal((await mod.handle({ httpMethod: "GET", headers: {} })).statusCode, 405);
  assert.equal(v.log.length, 0, "nothing reaches the git host");
});

test("protocol: initialize, tools/list, notifications, errors", async () => {
  makeVault();
  const mod = await load();
  const init = async (v) => (await rpc(mod, "initialize", { protocolVersion: v })).result.protocolVersion;
  assert.equal(await init("2025-06-18"), "2025-06-18");
  assert.equal(await init("2099-01-01"), "2025-11-25");

  const tools = (await rpc(mod, "tools/list")).result.tools;
  assert.equal(tools.length, 13);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(byName.read_note.annotations, { readOnlyHint: true });
  assert.equal(byName.append_note.annotations.idempotentHint, false);
  assert.equal(byName.journal_append.annotations.idempotentHint, false);
  for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false);

  const note = await post(mod, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.statusCode, 202);
  assert.equal((await post(mod, { jsonrpc: "2.0", id: 5, result: {} })).statusCode, 202);
  assert.equal((await post(mod, "[]")).statusCode, 400);
  assert.equal(JSON.parse((await post(mod, "{nope")).body).error.code, -32700);
  assert.equal((await rpc(mod, "nope/nope")).error.code, -32601);
  assert.equal((await rpc(mod, "tools/call", { name: "nope" })).error.code, -32602);
  assert.equal((await rpc(mod, "tools/call", { name: "constructor" })).error.code, -32602);

  const batch = await post(mod, [
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ]);
  assert.equal(JSON.parse(batch.body).length, 1);

  const b64 = await mod.handle({
    httpMethod: "POST",
    headers: { authorization: "Bearer " + KEY },
    isBase64Encoded: true,
    body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })).toString("base64"),
  });
  assert.equal(b64.statusCode, 200);
  const parsed = await mod.handle({
    httpMethod: "POST",
    headers: { authorization: "Bearer " + KEY },
    body: { jsonrpc: "2.0", id: 1, method: "ping" },
  });
  assert.equal(parsed.statusCode, 200);
  assert.equal((await mod.handle({ httpMethod: "POST", headers: { authorization: "Bearer " + KEY } })).statusCode, 200);
});

test("arguments are validated before anything runs", async () => {
  const v = makeVault({ "a.md": "x" });
  const mod = await load();
  await fails(call(mod, "read_note", {}), /Missing required argument 'path'/);
  await fails(call(mod, "read_note", { path: 5 }), /'path' must be a string/);
  await fails(call(mod, "read_note", { path: "a.md", nope: 1 }), /Unknown argument 'nope'/);
  await fails(call(mod, "write_note", { path: "a.md" }), /Missing required argument 'content'/);
  await fails(call(mod, "recent_journal", { limit: 1.5 }), /must be an integer/);
  await fails(call(mod, "read_many", { paths: "a.md" }), /array of strings/);
  assert.equal(v.log.length, 0);
});

test("security: no tool path can leave the vault repository", async () => {
  const v = makeVault({ "a.md": "x" });
  const mod = await load();
  const evil = ["../../../../user", "a/../../../../../user", "./a.md", "a//b.md", "a\\b.md", "a\u0000.md", "..", " "];
  for (const p of evil) {
    await fails(call(mod, "read_note", { path: p }), /path must not/);
    await fails(call(mod, "write_note", { path: p, content: "x" }), /path must not/);
    await fails(call(mod, "append_note", { path: p, content: "x" }), /path must not/);
    await fails(call(mod, "delete_note", { path: p }), /path must not/);
    await fails(call(mod, "get_note_history", { path: p }), /path must not/);
    await fails(call(mod, "create_folder", { path: p }), /path must not/);
    await fails(call(mod, "move_note", { old_path: p, new_path: "b.md" }), /old_path must not/);
    await fails(call(mod, "move_note", { old_path: "a.md", new_path: p }), /new_path must not/);
    assert.match(await call(mod, "read_many", { paths: [p] }), /ERROR: path must not/);
  }
  await fails(call(mod, "list_files", { path: "../.." }), /path must not/);
  await fails(call(mod, "search_vault", { query: "x", path: "../.." }), /path must not/);
  for (const line of v.log) assert.ok(line.includes(" " + ROOT), "stayed inside the repo: " + line);
  assert.equal(v.text("a.md"), "x");
  assert.equal(v.commits, 0);
});

test("misconfiguration is reported only to authenticated callers", async () => {
  makeVault();
  process.env.VAULT_REPO = "not-a-repo";
  const mod = await load();
  process.env.VAULT_REPO = "o/r";
  assert.equal((await post(mod, {}, {})).statusCode, 401);
  const res = await post(mod, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(res.statusCode, 500);
  assert.match(res.body, /VAULT_REPO/);
});

test("read-only mode hides and refuses the write tools", async () => {
  const v = makeVault({ "a.md": "x" });
  process.env.VAULT_READONLY = "1";
  const mod = await load();
  delete process.env.VAULT_READONLY;
  const names = (await rpc(mod, "tools/list")).result.tools.map((t) => t.name);
  assert.deepEqual(names.sort(), [
    "get_note_history", "list_files", "read_many", "read_note", "recent_journal", "search_vault", "vault_stats",
  ]);
  await fails(call(mod, "delete_note", { path: "a.md" }), /read-only/);
  assert.equal(await call(mod, "read_note", { path: "a.md" }), "x");
  assert.equal(v.commits, 0);
});

// --- writes --------------------------------------------------------------------------

test("write_note creates, updates and skips a no-op", async () => {
  const v = makeVault();
  const mod = await load();
  assert.match(await call(mod, "write_note", { path: "/New/a.md/", content: "one" }), /^Created New\/a\.md \(commit /);
  assert.match(await call(mod, "write_note", { path: "New/a.md", content: "two" }), /^Updated/);
  assert.match(await call(mod, "write_note", { path: "New/a.md", content: "two" }), /nothing to commit/);
  assert.equal(v.text("New/a.md"), "two");
  assert.equal(v.commits, 2);
});

test("write_note does not mistake a host failure for a missing note", async () => {
  const v = makeVault({ "a.md": "precious" });
  const mod = await load();
  v.hooks.push((m, p) => (m === "GET" && p.endsWith("/contents/a.md") ? new Response("no", { status: 403 }) : undefined));
  await fails(call(mod, "write_note", { path: "a.md", content: "new" }), /Git host returned 403/);
  assert.equal(v.count("POST"), 0);
  assert.equal(v.text("a.md"), "precious");
  await fails(call(mod, "append_note", { path: "", content: "x" }), /must not be empty/);
});

test("append_note creates, appends, and adds the missing newline", async () => {
  const v = makeVault({ "a.md": "first" });
  const mod = await load();
  assert.match(await call(mod, "append_note", { path: "a.md", content: "second\n" }), /^Appended to a\.md \(commit .*13 characters/);
  await call(mod, "append_note", { path: "a.md", content: "third" });
  assert.equal(v.text("a.md"), "first\nsecond\nthird");
  assert.match(await call(mod, "append_note", { path: "b.md", content: "new" }), /^Created b\.md with the entry/);
  await fails(call(mod, "append_note", { path: "a.md", content: "" }), /must not be empty/);
});

test("append_note re-applies on top of a concurrent change", async () => {
  const v = makeVault({ "a.md": "base\n" });
  const mod = await load();
  v.hooks.push((m, p, body, real) => {
    if (m !== "PUT") return undefined;
    v.push("a.md", "base\nfrom phone\n"); // another device wins the race
    return real();
  });
  await call(mod, "append_note", { path: "a.md", content: "from claude\n" });
  assert.equal(v.text("a.md"), "base\nfrom phone\nfrom claude\n");
});

test("append_note: a write that landed but looked failed is not applied twice", async () => {
  const v = makeVault({ "a.md": "base\n" });
  const mod = await load();
  v.hooks.push((m, p, body, real) => {
    if (m !== "PUT") return undefined;
    real(); // the commit happens ...
    return new Response("gateway timeout", { status: 504 }); // ... but the reply is lost
  });
  assert.match(await call(mod, "append_note", { path: "a.md", content: "entry\n" }), /^Appended to a\.md\. Note is now/);
  assert.equal(v.text("a.md"), "base\nentry\n");
  assert.equal(v.count("PUT"), 1);
});

test("append_note: a write that really failed is sent again, once", async () => {
  const v = makeVault({ "a.md": "base\n" });
  const mod = await load();
  v.hooks.push((m) => (m === "PUT" ? new Response("bad gateway", { status: 502 }) : undefined));
  await call(mod, "append_note", { path: "a.md", content: "entry\n" });
  assert.equal(v.text("a.md"), "base\nentry\n");
  assert.equal(v.count("PUT"), 2);
});

const loseRace = (status) => (m) => (m === "GET" ? undefined : raceRejected(status));

test("a commit that loses the race for the branch is sent again", async () => {
  const v = makeVault({ "a.md": "base\n", "b.md": "x", "d.md": "y" });
  const mod = await load();
  v.hooks.push(loseRace(403));
  assert.match(await call(mod, "write_note", { path: "a.md", content: "new\n" }), /^Updated a\.md \(commit/);
  assert.equal(v.text("a.md"), "new\n");
  assert.equal(v.count("PUT"), 2);

  v.hooks.push(loseRace(500)); // the later-push form of the same race
  await call(mod, "move_note", { old_path: "b.md", new_path: "c.md" });
  assert.equal(v.text("c.md"), "x");
  assert.ok(!v.files.has("b.md"));

  v.hooks.push(loseRace(500)); // DELETE always reports it as 500
  assert.match(await call(mod, "delete_note", { path: "d.md" }), /^Deleted d\.md \(commit/);
  assert.equal(v.count("DELETE"), 2);
});

test("append_note: the commit that won the race changed the same note", async () => {
  const v = makeVault({ "a.md": "base\n" });
  const mod = await load();
  v.hooks.push((m) => {
    if (m !== "PUT") return undefined;
    v.push("a.md", "base\nfrom phone\n");
    return raceRejected(403);
  });
  await call(mod, "append_note", { path: "a.md", content: "from claude\n" });
  assert.equal(v.text("a.md"), "base\nfrom phone\nfrom claude\n");
});

test("parallel writes to one instance are committed one at a time", async () => {
  const v = makeVault({}, { commitMs: 15 });
  const mod = await load();
  const names = ["a", "b", "c", "d", "e", "f"];
  await Promise.all(names.map((n) => call(mod, "write_note", { path: n + ".md", content: n })));
  assert.equal(v.races, 0);
  assert.equal(v.commits, names.length);
  for (const n of names) assert.equal(v.text(n + ".md"), n);
});

test("a branch that keeps moving ends in an error the model can act on", async () => {
  const v = makeVault({ "a.md": "base\n" });
  const mod = await load();
  for (let i = 0; i < 5; i++) v.hooks.push(loseRace(403));
  await fails(call(mod, "write_note", { path: "a.md", content: "new\n" }), /was not applied; send it again/);
  assert.equal(v.text("a.md"), "base\n");
  assert.equal(v.count("PUT"), 5);
});

test("a refused write is not resent, and the host's storage path is not passed on", async () => {
  const v = makeVault({ "a.md": "base\n" });
  const mod = await load();
  v.hooks.push((m) =>
    m === "PUT"
      ? new Response(JSON.stringify({ message: "pre-receive hook declined To /mnt/storage/git/owner/vault.git" }), {
          status: 403,
        })
      : undefined
  );
  const error = await call(mod, "write_note", { path: "a.md", content: "new\n" }).then(
    () => null,
    (e) => e
  );
  assert.match(error.message, /pre-receive hook declined To \[path\]/);
  assert.doesNotMatch(error.message, /\/mnt\//);
  assert.equal(v.count("PUT"), 1);
});

test("append_note refuses to touch a binary file", async () => {
  const v = makeVault();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]);
  v.files.set("img.png", png);
  const mod = await load();
  await fails(call(mod, "append_note", { path: "img.png", content: "x" }), /not UTF-8 text/);
  assert.ok(v.files.get("img.png").equals(png));
});

test("move_note is one commit and keeps binary content intact", async () => {
  const v = makeVault({ "a.md": "text", "taken.md": "x" });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]);
  v.files.set("img.png", png);
  const mod = await load();
  assert.match(await call(mod, "move_note", { old_path: "img.png", new_path: "Assets/img.png" }), /^Moved img\.png to Assets\/img\.png \(commit/);
  assert.equal(v.commits, 1);
  assert.ok(!v.files.has("img.png"));
  assert.ok(v.files.get("Assets/img.png").equals(png));
  await fails(call(mod, "move_note", { old_path: "a.md", new_path: "taken.md" }), /Target already exists/);
  await fails(call(mod, "move_note", { old_path: "gone.md", new_path: "b.md" }), /Note not found/);
  await fails(call(mod, "move_note", { old_path: "a.md", new_path: "a.md" }), /the same/);
  assert.equal(v.commits, 1);
});

test("move_note falls back to copy + delete on a host without from_path", async () => {
  const v = makeVault({ "a.md": "text" }, { noFromPath: true });
  const mod = await load();
  await call(mod, "move_note", { old_path: "a.md", new_path: "b.md" });
  assert.equal(v.text("b.md"), "text");
  assert.ok(!v.files.has("a.md"));
});

test("delete_note and create_folder", async () => {
  const v = makeVault({ "a.md": "x" });
  const mod = await load();
  assert.match(await call(mod, "delete_note", { path: "a.md" }), /^Deleted a\.md \(commit/);
  await fails(call(mod, "delete_note", { path: "a.md" }), /Note not found: a\.md/);
  assert.match(await call(mod, "create_folder", { path: "Projects", title: "Projects" }), /^Created folder Projects/);
  assert.equal(v.text("Projects/_folder.md"), "# Projects\n");
  await fails(call(mod, "create_folder", { path: "Projects" }), /already exists/);
});

// --- listing and caching -------------------------------------------------------------

test("list_files: folder filter, paging, and one tree read per head", async () => {
  const files = {};
  for (let i = 0; i < 30; i++) files["Notes/n" + String(i).padStart(2, "0") + ".md"] = "x".repeat(i);
  files["root.md"] = "r";
  const v = makeVault(files);
  const mod = await load();
  const all = await call(mod, "list_files");
  assert.equal(all.split("\n").length, 31);
  assert.match(all, /^Notes\/n00\.md \(0B\)/);
  assert.equal((await call(mod, "list_files", { path: "Notes/" })).split("\n").length, 30);
  assert.match(await call(mod, "list_files", { path: "Nope" }), /no files under Nope/);
  const page = await call(mod, "list_files", { offset: 10, limit: 5 });
  assert.match(page, /\[Files 11-15 of 31\. Continue with offset=15\.\]$/);
  await fails(call(mod, "list_files", { offset: 99 }), /past the end/);
  assert.equal(v.count("GET " + ROOT + "/git/trees/"), 1);
  assert.equal(v.count("GET " + ROOT + "/branches/"), 1);
});

test("the file list follows our own writes and pushes from other devices", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const v = makeVault({ "a.md": "x" });
  const mod = await load();
  assert.equal(await call(mod, "list_files"), "a.md (1B)");
  await call(mod, "write_note", { path: "b.md", content: "yy" });
  assert.equal(await call(mod, "list_files"), "a.md (1B)\nb.md (2B)"); // own write: at once
  v.push("c.md", "zzz");
  assert.equal(await call(mod, "list_files"), "a.md (1B)\nb.md (2B)"); // head trusted briefly
  t.mock.timers.tick(16000);
  assert.equal(await call(mod, "list_files"), "a.md (1B)\nb.md (2B)\nc.md (3B)");
  const trees = v.count("GET " + ROOT + "/git/trees/");
  t.mock.timers.tick(16000);
  await call(mod, "list_files");
  assert.equal(v.count("GET " + ROOT + "/git/trees/"), trees, "unchanged head: no tree read");
});

test("listing works with a paged tree and without the tree API", async () => {
  const files = { "a.md": "1", "A/b.md": "2", "A/B/c.md": "3", "A/B/C/d.md": "4", "Z/e.md": "5" };
  const expected = "A/B/C/d.md (1B)\nA/B/c.md (1B)\nA/b.md (1B)\nZ/e.md (1B)\na.md (1B)";
  makeVault(files, { treePage: 2 });
  assert.equal(await call(await load(), "list_files"), expected);
  const v = makeVault(files, { noTree: true });
  assert.equal(await call(await load(), "list_files"), expected);
  assert.ok(v.count("GET " + ROOT + "/contents") >= 5);
});

test("concurrent cold calls share one branch lookup and one tree read", async () => {
  const v = makeVault({ "a.md": "x" });
  const mod = await load();
  await Promise.all([call(mod, "list_files"), call(mod, "vault_stats"), call(mod, "recent_journal")]);
  assert.equal(v.count("GET " + ROOT + "/git/trees/"), 1);
  assert.equal(v.log.filter((l) => l === "GET " + ROOT).length, 1);
});

test("a failed branch lookup is not remembered", async () => {
  const v = makeVault({ "a.md": "x" });
  const mod = await load();
  v.hooks.push((m, p) => (p === ROOT ? new Response("denied", { status: 403 }) : undefined));
  await fails(call(mod, "read_note", { path: "a.md" }), /403/);
  assert.equal(await call(mod, "read_note", { path: "a.md" }), "x");
});

// --- reading -------------------------------------------------------------------------

test("read_note returns small notes verbatim and pages long ones", async () => {
  const long = Array.from({ length: 3000 }, (_, i) => "line " + (i + 1) + " " + "x".repeat(30)).join("\n");
  makeVault({ "s.md": "small\nnote\n", "long.md": long, "empty.md": "", "bin.dat": "a\u0000b" });
  const mod = await load();
  assert.equal(await call(mod, "read_note", { path: "s.md" }), "small\nnote\n");
  assert.equal(await call(mod, "read_note", { path: "empty.md" }), "(empty note)");
  assert.match(await call(mod, "read_note", { path: "bin.dat" }), /binary file/);
  await fails(call(mod, "read_note", { path: "nope.md" }), /Note not found: nope\.md/);
  assert.match(await call(mod, "read_note", { path: "s.md", start_line: 2, max_lines: 1 }), /^note\n\n\[Lines 2-2 of 3\. Continue with start_line=3\.\]$/);

  const seen = [];
  let start = 1;
  for (let guard = 0; guard < 20 && start; guard++) {
    const part = await call(mod, "read_note", { path: "long.md", start_line: start });
    assert.ok(part.length < 41000);
    const m = /\n\n\[Lines (\d+)-(\d+) of 3000\.(?: Continue with start_line=(\d+)\.)?\]$/.exec(part);
    assert.ok(m, part.slice(-120));
    seen.push(part.slice(0, m.index));
    start = m[3] ? Number(m[3]) : 0;
  }
  assert.equal(seen.join("\n"), long);
  await fails(call(mod, "read_note", { path: "s.md", start_line: 9 }), /past the end/);
});

test("read_many shares one size budget and reports problems per note", async () => {
  const v = makeVault({ "a.md": "short", "big1.md": "1".repeat(60000), "big2.md": "2".repeat(60000) });
  const mod = await load();
  const out = await call(mod, "read_many", { paths: ["a.md", "big1.md", "nope.md", "big2.md"] });
  assert.ok(out.length <= 40000, String(out.length));
  assert.match(out, /=== a\.md ===\nshort\n/);
  assert.match(out, /=== nope\.md ===\nERROR: Note not found/);
  assert.match(out, /\[cut: \d+ of 60000 characters shown/);
  const raws = v.count("GET " + ROOT + "/raw/");
  await call(mod, "read_many", { paths: ["a.md", "big1.md"] });
  assert.equal(v.count("GET " + ROOT + "/raw/"), raws, "second read is served from the cache");
  await fails(call(mod, "read_many", { paths: [] }), /must not be empty/);
  await fails(call(mod, "read_many", { paths: Array(51).fill("a.md") }), /At most 50/);
});

// --- search ----------------------------------------------------------------------------

const LONG_NAME = "Arhivă/" + "foarte-lung-".repeat(10) + "notiță șțîâă.md";

function searchFixture() {
  const files = { "img.png": "needle in a binary, never searched", [LONG_NAME]: "aici este Needle-ul\n" };
  for (let i = 0; i < 30; i++) {
    files["Notes/n" + String(i).padStart(2, "0") + ".md"] = "intro " + i + "\n" + (i % 10 === 0 ? "a NEEDLE here\n" : "hay\n");
  }
  files["Other/needle-in-name.md"] = "nothing";
  return files;
}

// A real `git archive` of the fixture, so the tar reader meets real pax headers.
function gitArchive(files) {
  const dir = mkdtempSync(join(tmpdir(), "vault-mcp-test-"));
  try {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], {
        cwd: dir,
        maxBuffer: 64 * 1024 * 1024,
      });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");
    return git("archive", "--format=tar.gz", "--prefix=r/", "HEAD");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const EXPECTED_HITS = [
  "Other/needle-in-name.md (file name match)",
  LONG_NAME + ":1: aici este Needle-ul",
  "Notes/n00.md:2: a NEEDLE here",
  "Notes/n10.md:2: a NEEDLE here",
  "Notes/n20.md:2: a NEEDLE here",
].join("\n");

test("search_vault covers the whole vault with one archive download", async () => {
  const files = searchFixture();
  const archive = gitArchive(files);
  const v = makeVault(files, { archive: () => archive });
  const mod = await load();
  assert.equal(await call(mod, "search_vault", { query: " Needle " }), EXPECTED_HITS);
  assert.equal(v.count("GET " + ROOT + "/archive/"), 1);
  assert.equal(v.count("GET " + ROOT + "/raw/"), 0);
  const requests = v.log.length;
  assert.match(await call(mod, "search_vault", { query: "hay", limit: 5 }), /\[22 more matches not shown/);
  assert.equal(v.log.length, requests, "a second search costs no requests at all");
});

test("search_vault gives the same answer without the archive", async () => {
  const v = makeVault(searchFixture());
  const mod = await load();
  assert.equal(await call(mod, "search_vault", { query: "needle" }), EXPECTED_HITS);
  assert.equal(v.count("GET " + ROOT + "/raw/"), 32);
  assert.equal(
    await call(mod, "search_vault", { query: "needle", path: "Notes" }),
    "Notes/n00.md:2: a NEEDLE here\nNotes/n10.md:2: a NEEDLE here\nNotes/n20.md:2: a NEEDLE here"
  );
  assert.equal(await call(mod, "search_vault", { query: "zzz" }), 'No matches for "zzz" in 32 notes.');
  // File names are matched below the searched folder, not on the folder's own name.
  assert.equal(await call(mod, "search_vault", { query: "notes", path: "Notes" }), 'No matches for "notes" in 30 notes under Notes.');
  assert.equal(await call(mod, "search_vault", { query: "N07", path: "Notes" }), "Notes/n07.md (file name match)");
  assert.equal(await call(mod, "search_vault", { query: "name", path: "Other/needle-in-name.md" }), "Other/needle-in-name.md (file name match)");
  assert.match(await call(mod, "search_vault", { query: "other/needle" }), /^Other\/needle-in-name\.md \(file name match\)/);
  await fails(call(mod, "search_vault", { query: "  " }), /must not be empty/);
  assert.equal(v.count("GET " + ROOT + "/raw/"), 32, "later searches reuse the cache");
});

test("search_vault says so when notes could not be read", async () => {
  const v = makeVault({ "a.md": "needle", "b.md": "needle" });
  const mod = await load();
  v.hooks.push((m, p) => (p.endsWith("/raw/b.md") ? new Response("denied", { status: 403 }) : undefined));
  assert.equal(
    await call(mod, "search_vault", { query: "needle" }),
    "a.md:1: needle\n\n[1 notes could not be read and were not searched]"
  );
});

test("search_vault sees a note changed on another device", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const v = makeVault({ "a.md": "old text" });
  const mod = await load();
  assert.match(await call(mod, "search_vault", { query: "fresh" }), /No matches/);
  v.push("a.md", "fresh text");
  t.mock.timers.tick(16000);
  assert.equal(await call(mod, "search_vault", { query: "fresh" }), "a.md:1: fresh text");
});

// --- journal, history, stats -----------------------------------------------------------

test("journal_append writes today's note; recent_journal and vault_stats read the layout", async () => {
  const v = makeVault({
    "Journal/2024/12/2024-12-31.md": "a",
    "Journal/2025/01/2025-01-02.md": "b",
    "Journal/2025/01/2024-01-03.md": "folder and file disagree: not a daily note",
    "root.md": "r",
  });
  const mod = await load();
  const [y, m, d] = new Date().toISOString().slice(0, 10).split("-");
  const today = `Journal/${y}/${m}/${y}-${m}-${d}.md`;
  const out = await call(mod, "journal_append", { content: "entry" });
  assert.ok(out.endsWith("(path: " + today + ")"), out);
  assert.equal(v.text(today), "entry");

  const recent = (await call(mod, "recent_journal", { limit: 2 })).split("\n");
  assert.deepEqual(recent, [`${y}-${m}-${d}  ${today}`, "2025-01-02  Journal/2025/01/2025-01-02.md"]);

  const stats = await call(mod, "vault_stats");
  assert.match(stats, /^Files: 5 \(markdown: 5\)/);
  assert.match(stats, /  2024: 1\n/);
  assert.match(stats, /  \(root\): 1 files/);
  assert.match(stats, /  Journal: 4 files/);

  assert.equal(await call(mod, "get_note_history", { path: "root.md" }), "abcdef1  2025-01-02T03:04:05Z  first");
});
