// Tests for the shared core, on a toy server with no upstream at all.
// The same contract every real server must pass is run against it first.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mcpServer, clamp, errorText, CORE_VERSION } from "./mcp-core.js";
import { coreCopies, coreRegion } from "../scripts/sync-core.js";
import { runContract } from "../test-kit/contract.js";

const KEY = "toy-key-0123456789";
const CAP = 1000;

const TOOLS = {
  echo_text: {
    title: "Echo",
    description: "Returns the text it was given, repeated `times` times.",
    props: {
      text: { type: "string", description: "Text to return" },
      times: { type: "integer", description: "How many times (default 1)" },
      tags: { type: "array", items: { type: "string" }, description: "Ignored" },
    },
    required: ["text"],
    run: async ({ text, times }) => text.repeat(clamp(times, 1, 1, 100000)),
  },
  save_text: {
    title: "Save",
    description: "Pretends to store the text it was given; returns a receipt.",
    props: { text: { type: "string", description: "Text to store" } },
    required: ["text"],
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: false },
    run: async () => "saved",
  },
  break_down: {
    title: "Break",
    description: "Always fails, to show what a broken tool looks like from outside.",
    props: {},
    run: async () => {
      throw new TypeError("boom");
    },
  },
};

const toy = (options = {}) => {
  const server = mcpServer({
    name: "toy-mcp",
    title: "Toy",
    version: "1.2.3",
    instructions: "A toy.",
    tools: TOOLS,
    apiKey: KEY,
    maxOutputChars: CAP,
    ...options,
  });
  return { handle: server.handle, default: { fetch: server.fetch } };
};

runContract({
  name: "core",
  load: async () => toy(),
  apiKey: KEY,
  secrets: [KEY],
  maxOutputChars: CAP,
  sampleCalls: [
    { name: "echo_text", arguments: { text: "hello" } },
    { name: "echo_text", arguments: { text: "x", times: 50000 } },
    { name: "save_text", arguments: { text: "hello" } },
  ],
  neverIdempotent: ["save_text"],
});

const auth = { authorization: "Bearer " + KEY };
const call = async (mod, name, args) => {
  const res = await mod.handle({
    httpMethod: "POST",
    headers: auth,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return JSON.parse(res.body).result;
};

test("core: a long result is cut, and says so", async () => {
  const out = await call(toy(), "echo_text", { text: "x", times: 50000 });
  assert.match(out.content[0].text, /\[Output cut at 1000 characters\]$/);
  assert.equal(out.isError, undefined);
});

test("core: arguments are checked against the schema", async () => {
  const mod = toy();
  const error = async (args) => (await call(mod, "echo_text", args)).content[0].text;
  assert.match(await error({}), /Missing required argument 'text'/);
  assert.match(await error({ text: 5 }), /'text' must be a string/);
  assert.match(await error({ text: "a", times: 1.5 }), /'times' must be an integer/);
  assert.match(await error({ text: "a", tags: "b" }), /'tags' must be an array of strings/);
  assert.match(await error({ text: "a", toString: 1 }), /Unknown argument 'toString'/);
  assert.equal((await call(mod, "echo_text", { text: "a", times: "3" })).content[0].text, "aaa");
  assert.equal((await call(mod, "echo_text", { text: "a", times: null })).content[0].text, "a");
});

test("core: a tool that throws becomes an error result, not a crash", async () => {
  const out = await call(toy(), "break_down", {});
  assert.equal(out.isError, true);
  assert.equal(out.content[0].text, "Error: boom");
});

test("core: read-only hides and refuses tools that write", async () => {
  const mod = toy({ readOnly: true, readOnlyMessage: "Read-only here" });
  const list = await mod.handle({
    httpMethod: "POST",
    headers: auth,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.deepEqual(JSON.parse(list.body).result.tools.map((t) => t.name), ["echo_text", "break_down"]);
  const out = await call(mod, "save_text", { text: "a" });
  assert.equal(out.isError, true);
  assert.equal(out.content[0].text, "Error: Read-only here");
});

test("core: a deployment that cannot work says why, but only to its owner", async () => {
  const mod = toy({ configError: "UPSTREAM_TOKEN is not set" });
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const stranger = await mod.handle({ httpMethod: "POST", headers: {}, body });
  assert.equal(stranger.statusCode, 401);
  assert.doesNotMatch(stranger.body, /UPSTREAM/);
  const owner = await mod.handle({ httpMethod: "POST", headers: auth, body });
  assert.equal(owner.statusCode, 500);
  assert.match(owner.body, /UPSTREAM_TOKEN is not set/);

  const original = console.error;
  console.error = () => {};
  try {
    const keyless = toy({ apiKey: "", configError: "MCP_API_KEY is not set" });
    const res = await keyless.handle({ httpMethod: "POST", headers: { authorization: "Bearer " }, body });
    assert.equal(res.statusCode, 500);
    assert.doesNotMatch(res.body, /MCP_API_KEY/);
  } finally {
    console.error = original;
  }
});

test("core: the event entry point takes every body shape a host may send", async () => {
  const mod = toy();
  const msg = { jsonrpc: "2.0", id: 1, method: "ping" };
  const send = (event) => mod.handle({ httpMethod: "POST", headers: auth, ...event });
  assert.equal((await send({ body: JSON.stringify(msg) })).statusCode, 200);
  assert.equal((await send({ body: msg })).statusCode, 200);
  const b64 = Buffer.from(JSON.stringify(msg)).toString("base64");
  assert.equal((await send({ body: b64, isBase64Encoded: true })).statusCode, 200);
  assert.equal(JSON.parse((await send({ body: "{nope" })).body).error.code, -32700);
  assert.equal(JSON.parse((await send({})).body).error.code, -32600);
  assert.equal((await send({ body: "[]" })).statusCode, 400);
  assert.equal((await send({ headers: { AUTHORIZATION: "bearer " + KEY }, body: msg })).statusCode, 200);
  assert.equal((await mod.handle(undefined)).statusCode, 401);
  const batch = await send({ body: [msg, { jsonrpc: "2.0", method: "notifications/initialized" }] });
  assert.equal(JSON.parse(batch.body).length, 1);
});

test("core: helpers", () => {
  assert.equal(clamp(undefined, 10, 1, 100), 10);
  assert.equal(clamp(0, 10, 1, 100), 1);
  assert.equal(clamp(500, 10, 1, 100), 100);
  assert.equal(errorText(new Error("x")), "x");
  assert.equal(errorText("y"), "y");
  assert.match(CORE_VERSION, /^\d+\.\d+\.\d+$/);
});

test("core: every server file carries the current copy", () => {
  const copies = coreCopies();
  assert.ok(copies.length >= 1);
  for (const copy of copies) {
    assert.equal(copy.region, coreRegion(), copy.file + " is stale: run `npm run sync`");
  }
});
