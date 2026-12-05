// mcp-core: the part every server in this repository shares.
//
// It knows MCP (JSON-RPC over stateless Streamable HTTP, plain JSON answers),
// the Bearer check, the tool registry and the hosts a server can run on. It
// knows nothing about any application: a server hands it a table of tools.
//
// This file is the only place the core is edited. The region between the two
// marker lines below is copied, byte for byte, into every server file by
// `npm run sync` (scripts/sync-core.js), so that each server stays ONE file
// that can be pasted into a serverless function. `npm test` fails when a copy
// differs from this file.
//
// Rules for the region: Node built-ins only; no top-level name that a server
// file could also want (keep the list short: see the export at the bottom);
// nothing may run at import time.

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

export { CORE_VERSION, MCP_MODERN, MCP_LEGACY, clamp, errorText, isMain, RpcError, mcpServer };
