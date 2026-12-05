// The house rules of AGENTS.md as tests. Every server's test file calls
// runContract() once; what it checks is the same for every server, whatever
// application sits behind it.
//
//   runContract({
//     name,            label for the test names
//     load,            async () => a FRESH copy of the server module
//     setup,           () => install the fake upstream (called before load)
//     upstreamCalls,   () => how many requests the fake upstream has seen
//     apiKey,          the Bearer key the module was configured with
//     secrets,         every secret value in the environment (must never leak)
//     maxOutputChars,  the server's cap on one tool result
//     file,            path of the server file (version line, core copy)
//     snapshot,        path of the committed tools/list snapshot
//     sampleCalls,     [{ name, arguments }] calls that succeed against the fake
//     neverIdempotent, names of tools that append (must not be idempotent)
//   })
//
// To accept a deliberate change of the tool contract:
//   UPDATE_SNAPSHOTS=1 npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { MCP_LEGACY, MCP_MODERN } from "../core/mcp-core.js";
import { coreRegion, coreCopies } from "../scripts/sync-core.js";

const META = "io.modelcontextprotocol/";
const OUTPUT_SLACK = 2000; // a result may run this far over the cap before it is cut

export function runContract({
  name,
  load,
  setup = () => {},
  upstreamCalls = () => 0,
  apiKey,
  secrets = [],
  maxOutputChars,
  file,
  snapshot,
  sampleCalls = [],
  neverIdempotent = [],
}) {
  const auth = { authorization: "Bearer " + apiKey };
  const fresh = async () => {
    setup();
    return load();
  };

  const post = (mod, body, headers = auth) =>
    mod.handle({ httpMethod: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

  const legacy = async (mod, method, params, headers = auth) => {
    const res = await post(mod, { jsonrpc: "2.0", id: 1, method, params }, headers);
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };

  // A request as a 2026-07-28 client sends it. `headers` overrides the
  // mirrored headers (undefined removes one).
  const modern = async (mod, method, params = {}, { version = MCP_MODERN[0], headers = {} } = {}) => {
    const all = { ...auth, "mcp-protocol-version": version, "mcp-method": method };
    if (method === "tools/call") all["mcp-name"] = params.name;
    for (const [k, v] of Object.entries(headers)) v === undefined ? delete all[k] : (all[k] = v);
    const res = await post(
      mod,
      {
        jsonrpc: "2.0",
        id: 1,
        method,
        params: { ...params, _meta: { [META + "protocolVersion"]: version, [META + "clientCapabilities"]: {} } },
      },
      all
    );
    return { status: res.statusCode, ...(res.body ? JSON.parse(res.body) : {}) };
  };

  test(name + " contract: importing the module talks to nobody", async () => {
    await fresh();
    assert.equal(upstreamCalls(), 0);
  });

  test(name + " contract: the key is checked before anything else", async () => {
    const mod = await fresh();
    const ping = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const refused = [
      {},
      { authorization: "Bearer " + apiKey.slice(0, -1) },
      { authorization: "Bearer " + apiKey + "x" },
      { authorization: "Bearer" },
      { authorization: "Basic " + apiKey },
      { authorization: apiKey },
      { "x-api-key": apiKey },
    ];
    for (const headers of refused) {
      const res = await post(mod, ping, headers);
      assert.equal(res.statusCode, 401, JSON.stringify(headers));
      for (const secret of secrets) assert.ok(!res.body.includes(secret));
    }
    // A body that cannot be parsed, or a modern request with broken headers,
    // must not be looked at before the key.
    assert.equal((await post(mod, "{nope", {})).statusCode, 401);
    assert.equal((await post(mod, "{nope", { "mcp-protocol-version": "1900-01-01" })).statusCode, 401);
    assert.equal((await post(mod, ping)).statusCode, 200);
    for (const method of ["GET", "DELETE", "PUT"]) {
      const res = await mod.handle({ httpMethod: method, headers: auth });
      assert.equal(res.statusCode, 405, method);
      assert.equal(res.headers.Allow, "POST");
    }
    assert.equal(upstreamCalls(), 0, "nothing reached the upstream");
  });

  test(name + " contract: every tool is described well enough to register", async () => {
    const mod = await fresh();
    const { tools } = (await legacy(mod, "tools/list")).result;
    assert.ok(tools.length > 0);
    for (const tool of tools) {
      const at = "tool " + tool.name;
      assert.match(tool.name, /^[a-z][a-z0-9_]{0,63}$/, at + ": name");
      assert.ok(tool.title, at + ": title");
      assert.ok(tool.description?.length >= 20, at + ": description");
      const schema = tool.inputSchema;
      assert.equal(schema.type, "object", at);
      assert.equal(schema.additionalProperties, false, at);
      for (const [prop, spec] of Object.entries(schema.properties)) {
        assert.ok(spec.description, at + ": parameter " + prop + " has no description");
        assert.ok(["string", "integer", "array"].includes(spec.type), at + ": parameter " + prop);
      }
      for (const key of schema.required) assert.ok(key in schema.properties, at + ": required " + key);
      const a = tool.annotations;
      if (a.readOnlyHint !== true) {
        assert.equal(typeof a.destructiveHint, "boolean", at + ": destructiveHint");
        assert.equal(typeof a.idempotentHint, "boolean", at + ": idempotentHint");
      }
      if (neverIdempotent.includes(tool.name)) {
        assert.equal(a.idempotentHint, false, at + " appends: clients retry idempotent calls");
      }
    }
    for (const toolName of neverIdempotent) assert.ok(tools.some((t) => t.name === toolName), toolName);
  });

  test(name + " contract: the tool list is stable and matches its snapshot", async (t) => {
    if (!snapshot) return t.skip("no snapshot path given");
    const mod = await fresh();
    const first = (await legacy(mod, "tools/list")).result.tools;
    const second = (await legacy(mod, "tools/list")).result.tools;
    assert.deepEqual(first, second);
    const text = JSON.stringify(first, null, 2) + "\n";
    if (process.env.UPDATE_SNAPSHOTS || !existsSync(snapshot)) {
      writeFileSync(snapshot, text);
      return;
    }
    assert.equal(
      text,
      readFileSync(snapshot, "utf8"),
      "The tool contract changed. Clients register these names and schemas: if the change is " +
        "meant, follow the tool-contract rules in AGENTS.md and run UPDATE_SNAPSHOTS=1 npm test."
    );
  });

  test(name + " contract: legacy clients (initialize handshake) are served", async () => {
    const mod = await fresh();
    for (const version of MCP_LEGACY) {
      const init = await legacy(mod, "initialize", { protocolVersion: version }, { ...auth, "mcp-protocol-version": version });
      assert.equal(init.result.protocolVersion, version);
      assert.ok(init.result.serverInfo.name && init.result.serverInfo.version);
      assert.ok(init.result.capabilities.tools);
      assert.equal(typeof init.result.instructions, "string");
    }
    assert.equal((await legacy(mod, "initialize", { protocolVersion: "2099-01-01" })).result.protocolVersion, MCP_LEGACY[0]);
    assert.deepEqual((await legacy(mod, "ping")).result, {});
    assert.equal((await post(mod, { jsonrpc: "2.0", method: "notifications/initialized" })).statusCode, 202);
    const unknown = await legacy(mod, "nope/nope");
    assert.equal(unknown.status, 200);
    assert.equal(unknown.error.code, -32601);
    // A legacy result has none of the modern fields.
    assert.equal((await legacy(mod, "tools/list")).result.resultType, undefined);
    const badVersion = await legacy(mod, "tools/list", undefined, { ...auth, "mcp-protocol-version": "1900-01-01" });
    assert.equal(badVersion.status, 400);
    assert.equal(upstreamCalls(), 0);
  });

  test(name + " contract: modern clients (no handshake) are served", async () => {
    const mod = await fresh();
    const serverInfo = (r) => r.result._meta[META + "serverInfo"];

    const discover = await modern(mod, "server/discover");
    assert.equal(discover.status, 200);
    assert.equal(discover.result.resultType, "complete");
    for (const version of [...MCP_MODERN, ...MCP_LEGACY]) assert.ok(discover.result.supportedVersions.includes(version));
    assert.ok(discover.result.capabilities.tools);
    assert.equal(typeof discover.result.instructions, "string");
    assert.equal(typeof discover.result.ttlMs, "number");
    assert.ok(["public", "private"].includes(discover.result.cacheScope));
    assert.ok(serverInfo(discover).name && serverInfo(discover).version);

    const list = await modern(mod, "tools/list");
    assert.equal(list.result.resultType, "complete");
    assert.equal(typeof list.result.ttlMs, "number");
    assert.equal(list.result.cacheScope, "private", "the list sits behind a key");
    assert.deepEqual(list.result.tools, (await legacy(mod, "tools/list")).result.tools);
    assert.ok(serverInfo(list).version);

    const unknown = await modern(mod, "nope/nope");
    assert.equal(unknown.status, 404);
    assert.equal(unknown.error.code, -32601);
    assert.equal((await modern(mod, "initialize")).status, 404, "the handshake is gone in the modern era");

    const old = await modern(mod, "tools/list", {}, { version: "1900-01-01" });
    assert.equal(old.status, 400);
    assert.equal(old.error.code, -32022);
    assert.equal(old.error.data.requested, "1900-01-01");
    assert.ok(old.error.data.supported.includes(MCP_MODERN[0]));

    const mismatches = [
      ["tools/list", {}, { "mcp-protocol-version": undefined }],
      ["tools/list", {}, { "mcp-protocol-version": MCP_LEGACY[0] }],
      ["tools/list", {}, { "mcp-method": undefined }],
      ["tools/list", {}, { "mcp-method": "tools/call" }],
      ["tools/call", { name: "nope", arguments: {} }, { "mcp-name": undefined }],
      ["tools/call", { name: "nope", arguments: {} }, { "mcp-name": "other" }],
    ];
    for (const [method, params, headers] of mismatches) {
      const res = await modern(mod, method, params, { headers });
      assert.equal(res.status, 400, JSON.stringify(headers));
      assert.equal(res.error.code, -32020, JSON.stringify(headers));
    }
    // A modern version in the header with nothing in the body is a mismatch too.
    const bare = await legacy(mod, "tools/list", undefined, { ...auth, "mcp-protocol-version": MCP_MODERN[0] });
    assert.equal(bare.status, 400);
    assert.equal(bare.error.code, -32020);

    // Names outside ASCII travel base64-encoded in the header.
    const encoded = "=?base64?" + Buffer.from("nöpe").toString("base64") + "?=";
    const odd = await modern(mod, "tools/call", { name: "nöpe", arguments: {} }, { headers: { "mcp-name": encoded } });
    assert.equal(odd.error.code, -32602, "passed the header check, then: unknown tool");

    const note = await post(
      mod,
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { _meta: { [META + "protocolVersion"]: MCP_MODERN[0] } } },
      auth
    );
    assert.equal(note.statusCode, 202);
    assert.equal(upstreamCalls(), 0);
  });

  test(name + " contract: the web-standard entry point answers like handle()", async () => {
    const mod = await fresh();
    const request = (headers) =>
      new Request("https://mcp.test/", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const refused = await mod.default.fetch(request({}));
    assert.equal(refused.status, 401);
    const ok = await mod.default.fetch(request(auth));
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "application/json");
    assert.deepEqual((await ok.json()).result, (await legacy(mod, "tools/list")).result);
    assert.equal((await mod.default.fetch(new Request("https://mcp.test/", { headers: auth }))).status, 405);
    const note = await mod.default.fetch(
      new Request("https://mcp.test/", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      })
    );
    assert.equal(note.status, 202);
  });

  test(name + " contract: results are capped and no secret ever leaves", async () => {
    const mod = await fresh();
    const seen = []; // everything a client or a log reader could see
    const original = { log: console.log, error: console.error, warn: console.warn };
    for (const level of Object.keys(original)) {
      console[level] = (...args) => seen.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(" "));
    }
    try {
      const { tools } = (await legacy(mod, "tools/list")).result;
      const calls = [
        ...sampleCalls.map((call) => ({ ...call, mustWork: true })),
        // Failure paths: every tool with an argument it does not know, and a
        // tool that does not exist.
        ...tools.map((tool) => ({ name: tool.name, arguments: { no_such_argument: 1 } })),
        { name: "no_such_tool", arguments: {} },
      ];
      for (const call of calls) {
        const res = await post(mod, { jsonrpc: "2.0", id: 1, method: "tools/call", params: call });
        seen.push(res.body);
        const out = JSON.parse(res.body);
        if (!out.result) continue;
        const text = out.result.content[0].text;
        if (call.mustWork) assert.ok(!out.result.isError, call.name + " failed: " + text);
        assert.ok(
          text.length <= maxOutputChars + OUTPUT_SLACK + 100,
          call.name + " returned " + text.length + " characters"
        );
      }
      for (const sample of sampleCalls) {
        assert.ok(tools.some((tool) => tool.name === sample.name), "sample call for an unknown tool: " + sample.name);
      }
    } finally {
      Object.assign(console, original);
    }
    for (const secret of secrets) {
      assert.ok(secret.length >= 8, "a secret this short would match by accident");
      for (const text of seen) assert.ok(!text.includes(secret), "a secret leaked: ..." + text.slice(0, 80));
    }
  });

  test(name + " contract: version and core copy are in step", async (t) => {
    if (!file) return t.skip("no server file given");
    const mod = await fresh();
    const text = readFileSync(file, "utf8");
    const headerVersion = /^\/\/ \S+ v(\d+\.\d+\.\d+)\n/.exec(text)?.[1];
    assert.ok(headerVersion, 'the first line must read "// <name> v<major.minor.patch>"');
    const init = await legacy(mod, "initialize", { protocolVersion: MCP_LEGACY[0] });
    assert.equal(init.result.serverInfo.version, headerVersion, "header line and VERSION constant disagree");
    const copy = coreCopies().find((c) => file.endsWith(c.file));
    assert.ok(copy, "the server file carries no mcp-core region");
    assert.equal(copy.region, coreRegion(), "stale core copy: run `npm run sync`");
  });
}
