// forgejo-vault-mcp v5.0.2
// A stateless MCP server that exposes an Obsidian vault stored in a
// Forgejo / Gitea / Codeberg git repository to any MCP client.
//
// Design goals:
//   - ONE file, plain JavaScript (ESM), ZERO npm dependencies, no build step.
//   - Stateless MCP Streamable HTTP: plain JSON responses, POST-only, 202 for
//     notifications -> runs on any scale-to-zero platform.
//   - Git-native: every write is a real commit; history is the audit log.
//
// Two ways to run it:
//   1. Scaleway Serverless Functions (Node.js runtime): handler "<file>.handle".
//      Event:  { httpMethod, headers, body, isBase64Encoded, ... }
//      Result: { statusCode, body: string, headers }
//   2. Anywhere Node >= 20 runs:  node vault-mcp.js
//      Starts a plain HTTP server on HOST:PORT (default 127.0.0.1:8787) around
//      the same handle(). Put TLS in front of it before exposing it.
//
// Environment variables:
//   Required:
//     VAULT_REPO      "owner/repo" of the vault repository
//     FORGEJO_TOKEN   (secret) token with read/write on that repo only
//     MCP_API_KEY     (secret) Bearer key clients must present
//                     (generate with: openssl rand -hex 32)
//   Optional:
//     FORGEJO_URL       default "https://codeberg.org" (any Forgejo/Gitea)
//     VAULT_BRANCH      default: the repository's default branch
//     VAULT_TZ          default "Europe/Bucharest" (timezone for daily notes)
//     JOURNAL_TEMPLATE  default "Journal/{Y}/{M}/{Y}-{M}-{D}.md"
//                       daily-note path; must contain {Y}, {M} and {D}
//     VAULT_READONLY    "1" hides and refuses every tool that writes
//     MCP_INSTRUCTIONS  default: generic guidance text sent to the client
//     PORT, HOST        only for `node vault-mcp.js`
//
// Smoke test:
//   curl -s "$URL" -H "Authorization: Bearer $MCP_API_KEY" \
//     -H "Content-Type: application/json" \
//     -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"vault_stats","arguments":{}}}'
//
// Security model: the endpoint must be reachable by MCP clients, so it guards
// itself with MCP_API_KEY: a request without the exact Bearer key gets a 401
// before the code touches the git host. Note paths are validated so that no
// tool call can address anything outside the vault repository.

import { createHash, timingSafeEqual } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

const VERSION = "5.0.2";

const env = process.env;
const REPO = (env.VAULT_REPO || "").trim();
const FORGEJO_URL = (env.FORGEJO_URL || "https://codeberg.org").trim().replace(/\/+$/, "");
const TOKEN = env.FORGEJO_TOKEN || "";
const API_KEY = env.MCP_API_KEY || "";
const TZ = env.VAULT_TZ || "Europe/Bucharest";
const JOURNAL_TEMPLATE = env.JOURNAL_TEMPLATE || "Journal/{Y}/{M}/{Y}-{M}-{D}.md";
const READONLY = /^(1|true|yes|on)$/i.test(env.VAULT_READONLY || "");
const MCP_INSTRUCTIONS =
  env.MCP_INSTRUCTIONS ||
  "This is a personal Obsidian vault hosted on Forgejo. Read freely; confirm " +
    "any write, append, delete, move or folder creation with the owner before " +
    "acting. Journal entries are append-only: never rewrite or delete past entries.";

const MAX_OUTPUT_CHARS = 40000; // per tool result; keeps results inside client limits
const READ_MANY_MAX = 50; // notes per read_many call
const LIST_DEFAULT = 1000; // files per list_files call
const SEARCH_DEFAULT = 50; // matches per search_vault call
const SEARCH_MAX = 200;
const SEARCH_BUDGET_MS = 20000; // time allowed for fetching uncached notes
const HEAD_TTL_MS = 15000; // how long the branch head is trusted without asking
const REQUEST_TIMEOUT_MS = 15000;
const ARCHIVE_TIMEOUT_MS = 30000;
const ARCHIVE_MAX_BYTES = 32 * 1024 * 1024; // skip the archive for bigger repos
const ARCHIVE_MIN_MISSING = 20; // fewer uncached notes than this: fetch them singly
const CACHE_MAX_CHARS = 32 * 1024 * 1024; // note-content cache
const CACHE_MAX_FILE_CHARS = 1024 * 1024;
const GET_ATTEMPTS = 3;
const WRITE_ATTEMPTS = 3;
const RACE_ATTEMPTS = 5; // sends of one commit that keeps losing the race for the branch

const REPO_API = "/api/v1/repos/" + REPO;
const CONFIG_ERROR = configError();
// Every request to the git host must stay under this URL path.
const API_ROOT = CONFIG_ERROR ? "" : new URL(FORGEJO_URL + REPO_API).pathname;

function configError() {
  if (!API_KEY) return "MCP_API_KEY is not set";
  if (!TOKEN) return "FORGEJO_TOKEN is not set";
  const repoParts = REPO.split("/");
  if (repoParts.length !== 2 || repoParts.some((s) => !/^[\w.-]+$/.test(s) || /^\.+$/.test(s))) {
    return 'VAULT_REPO must look like "owner/repo"';
  }
  try {
    new URL(FORGEJO_URL);
  } catch {
    return "FORGEJO_URL is not a valid URL";
  }
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: TZ });
  } catch {
    return "VAULT_TZ is not a valid IANA timezone: " + TZ;
  }
  if (!["{Y}", "{M}", "{D}"].every((k) => JOURNAL_TEMPLATE.includes(k))) {
    return "JOURNAL_TEMPLATE must contain {Y}, {M} and {D}";
  }
  try {
    cleanPath(dailyNotePath("2000", "01", "01"), "JOURNAL_TEMPLATE");
  } catch (e) {
    return e.message;
  }
  return null;
}

// --- small utilities ---------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const clamp = (value, fallback, min, max) => Math.min(max, Math.max(min, value ?? fallback));

const errorText = (e) => String(e?.message || e);

const isNote = (path) => path.toLowerCase().endsWith(".md");

const inFolder = (path, folder) => !folder || path === folder || path.startsWith(folder + "/");

const toBase64 = (text) => Buffer.from(text, "utf8").toString("base64");

// Validate a vault path. This is the security boundary: "." and ".." segments
// would be resolved by fetch() and let a tool call reach other API endpoints.
function cleanPath(value, what = "path") {
  if (typeof value !== "string") throw new Error(what + " must be a string");
  const path = value.trim().replace(/^\/+|\/+$/g, "");
  if (!path) throw new Error(what + " must not be empty");
  if (/[\\\u0000-\u001f\u007f]/.test(path)) {
    throw new Error(what + " must not contain backslashes or control characters");
  }
  if (path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(what + ' must not contain empty, "." or ".." segments');
  }
  return path;
}

// Optional folder argument: absent, "" or "/" all mean the vault root.
function cleanFolder(value) {
  return value == null || /^[\s/]*$/.test(String(value)) ? "" : cleanPath(value);
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function fmtSize(n) {
  if (typeof n !== "number") return "?";
  if (n < 1024) return n + "B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + "KiB";
  return (n / 1024 / 1024).toFixed(1) + "MiB";
}

// Run fn over items with a fixed worker pool; preserves order in the result.
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Split a character budget over texts: short ones are kept whole and what
// they leave unused goes to the longer ones.
function shareBudget(lengths, budget) {
  const allowance = new Array(lengths.length);
  const order = lengths.map((len, i) => [len, i]).sort((a, b) => a[0] - b[0]);
  let left = budget;
  order.forEach(([len, i], k) => {
    allowance[i] = Math.min(len, Math.floor(left / (order.length - k)));
    left -= allowance[i];
  });
  return allowance;
}

// --- daily notes ---------------------------------------------------------------

function dailyNotePath(y, m, d) {
  return JOURNAL_TEMPLATE.replace(/\{([YMD])\}/g, (_, k) => ({ Y: y, M: m, D: d })[k]);
}

function todayDailyNotePath() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return dailyNotePath(get("year"), get("month"), get("day"));
}

// The template compiled to a regex. A placeholder that occurs twice must hold
// the same value both times (back-reference).
const JOURNAL = (() => {
  const group = {};
  let count = 0;
  const pattern = JOURNAL_TEMPLATE.split(/(\{[YMD]\})/)
    .map((piece) => {
      const key = /^\{([YMD])\}$/.exec(piece)?.[1];
      if (!key) return piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (group[key]) return "(?:\\" + group[key] + ")";
      group[key] = ++count;
      return key === "Y" ? "(\\d{4})" : "(\\d{2})";
    })
    .join("");
  return { re: new RegExp("^" + pattern + "$"), group };
})();

// "YYYY-MM-DD" if path is a daily note, else null.
function dailyNoteDate(path) {
  const m = JOURNAL.re.exec(path);
  return m && [m[JOURNAL.group.Y], m[JOURNAL.group.M], m[JOURNAL.group.D]].join("-");
}

// --- Forgejo REST core --------------------------------------------------------

// status 0 means no usable HTTP response (network failure, timeout, bad body).
class ForgejoError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function failureText(res) {
  const text = await res.text().catch(() => "");
  let message;
  try {
    message = JSON.parse(text).message;
  } catch {
    /* not JSON */
  }
  // The host's own text can name where it stores the repository; drop any
  // absolute path before the message travels to a client.
  return String(message || text || res.statusText)
    .replace(/(^|\s)\/\S+/g, "$1[path]")
    .slice(0, 300);
}

// One request to the git host. GETs are retried on network errors, 429 and
// 5xx. Writes are retried only on 429 (the host refused, nothing happened):
// after any other failure the write may have landed, so the caller must look
// before sending it again.
async function forgejo(path, { method = "GET", body, timeoutMs = REQUEST_TIMEOUT_MS, attempts } = {}) {
  const url = new URL(FORGEJO_URL + path);
  if (url.pathname !== API_ROOT && !url.pathname.startsWith(API_ROOT + "/")) {
    throw new Error("Refusing a request outside the vault repository");
  }
  const safe = method === "GET";
  const maxAttempts = attempts || GET_ATTEMPTS;
  const headers = { Authorization: "token " + TOKEN };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 1; ; attempt++) {
    let res = null;
    let failure = "";
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return res;
    } catch (e) {
      failure = e?.name === "TimeoutError" ? "timed out" : String(e?.cause?.code || errorText(e));
    }
    const status = res ? res.status : 0;
    const transient = status === 429 || (safe && (status === 0 || status >= 500));
    if (transient && attempt < maxAttempts) {
      const retryAfterMs = Math.min((Number(res?.headers.get("retry-after")) || 0) * 1000, 5000);
      await res?.body?.cancel().catch(() => {});
      await sleep(retryAfterMs || 250 * 2 ** (attempt - 1) + Math.random() * 150);
      continue;
    }
    if (!res) throw new ForgejoError(0, "Git host unreachable (" + failure + ")");
    throw new ForgejoError(status, "Git host returned " + status + ": " + (await failureText(res)));
  }
}

async function api(path, options) {
  const res = await forgejo(path, options);
  if (res.status === 204) return null;
  try {
    return await res.json();
  } catch {
    throw new ForgejoError(0, "Git host sent an unreadable response");
  }
}

// Branch: env override, else the repository default. The lookup is shared by
// concurrent callers and a failure is never cached.
let branchPromise = null;
function branch() {
  if (env.VAULT_BRANCH) return Promise.resolve(env.VAULT_BRANCH);
  branchPromise ||= api(REPO_API)
    .then((repo) => repo.default_branch || "main")
    .catch((e) => {
      branchPromise = null;
      throw e;
    });
  return branchPromise;
}

// --- vault snapshot (file list at one commit) ----------------------------------
// The file list is cached per head commit. Asking the host for the branch head
// is one cheap request, so the list is never more than HEAD_TTL_MS behind a
// push from another device, and the full tree is only re-read when the head
// moved.

let snap = null; // { head, files: Map(path -> { size, sha }), totalSize, checkedAt }
let snapPromise = null;
let writeCount = 0;

function snapshot() {
  if (snap && Date.now() - snap.checkedAt < HEAD_TTL_MS) return Promise.resolve(snap);
  snapPromise ||= refreshSnapshot().finally(() => {
    snapPromise = null;
  });
  return snapPromise;
}

async function refreshSnapshot() {
  const writesBefore = writeCount;
  const info = await api(REPO_API + "/branches/" + encodePath(await branch()));
  const head = info?.commit?.id;
  if (!head) throw new Error("Could not resolve the head commit of the vault branch");
  if (!snap || snap.head !== head) {
    const entries = [...(await listFiles(head))].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const totalSize = entries.reduce((sum, [, f]) => sum + (f.size || 0), 0);
    snap = { head, files: new Map(entries), totalSize, checkedAt: -Infinity };
  }
  // A write that happened meanwhile moved the head again: do not trust this.
  snap.checkedAt = writesBefore === writeCount ? Date.now() : -Infinity;
  return snap;
}

// Called after every write attempt: the head has (probably) moved.
function markWritten() {
  writeCount++;
  if (snap) snap.checkedAt = -Infinity;
}

async function listFiles(head) {
  try {
    return await listViaTree(head);
  } catch {
    return listViaWalk(head);
  }
}

// Fast path: paginated recursive git tree, the whole vault in a few requests.
async function listViaTree(head) {
  const files = new Map();
  for (let page = 1; page <= 200; page++) {
    const t = await api(
      REPO_API + "/git/trees/" + head + "?recursive=true&per_page=1000&page=" + page
    );
    const before = files.size;
    for (const e of t.tree || []) {
      if (e.type === "blob") files.set(e.path, { size: e.size, sha: e.sha });
    }
    if (!t.truncated) return files;
    if (files.size === before) break; // host ignores paging
  }
  throw new Error("Tree listing is incomplete");
}

// Fallback: walk folders through the contents API, one level at a time.
async function listViaWalk(head) {
  const files = new Map();
  let level = [""];
  while (level.length) {
    const listings = await mapPool(level, 8, (dir) =>
      api(REPO_API + "/contents" + (dir ? "/" + encodePath(dir) : "") + "?ref=" + head)
    );
    level = [];
    for (const entries of listings) {
      for (const e of Array.isArray(entries) ? entries : []) {
        if (e.type === "dir") level.push(e.path);
        else if (e.type === "file") files.set(e.path, { size: e.size, sha: e.sha });
      }
    }
  }
  return files;
}

// --- note content ---------------------------------------------------------------
// Content is cached by git blob sha. A blob never changes, so the cache cannot
// go stale; it only has to be bounded.

const contentCache = new Map(); // blob sha -> text
let contentChars = 0;

function cachePut(sha, text) {
  if (!sha || contentCache.has(sha) || text.length > CACHE_MAX_FILE_CHARS) return;
  contentCache.set(sha, text);
  contentChars += text.length;
  for (const [oldSha, oldText] of contentCache) {
    if (contentChars <= CACHE_MAX_CHARS) break;
    contentCache.delete(oldSha);
    contentChars -= oldText.length;
  }
}

async function rawText(path, ref) {
  try {
    const res = await forgejo(
      REPO_API + "/raw/" + encodePath(path) + "?ref=" + encodeURIComponent(ref)
    );
    return await res.text();
  } catch (e) {
    if (e.status === 404) throw new Error("Note not found: " + path);
    if (e instanceof ForgejoError) throw e;
    throw new ForgejoError(0, "Git host unreachable (" + errorText(e) + ")");
  }
}

// Latest version of a note, straight from the branch.
async function readLatest(path) {
  return rawText(path, await branch());
}

// A file as it is in the snapshot `s`; served from the cache when possible.
async function readAt(s, path, file) {
  const cached = contentCache.get(file.sha);
  if (cached !== undefined) return cached;
  const text = await rawText(path, s.head);
  cachePut(file.sha, text);
  return text;
}

const isBinary = (text) => text.slice(0, 8192).includes("\u0000");

// Read a tar archive held in memory; calls onFile(name, data) per regular file.
// Handles the pax extended headers that git uses for long or non-ASCII paths.
function readTar(tar, onFile) {
  const field = (start, length) => {
    const raw = tar.subarray(start, start + length);
    const end = raw.indexOf(0);
    return raw.toString("utf8", 0, end < 0 ? length : end);
  };
  let longName = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    if (tar[at] === 0) break; // end-of-archive marker
    const size = parseInt(field(at + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(tar[at + 156] || 48);
    const data = tar.subarray(at + 512, at + 512 + size);
    const prefix = field(at + 345, 155);
    const shortName = (prefix ? prefix + "/" : "") + field(at, 100);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      longName = paxPath(data) ?? longName;
    } else if (type === "L") {
      longName = data.toString("utf8").replace(/\0+$/, "");
    } else if (type !== "g") {
      if (type === "0") onFile(longName ?? shortName, data);
      longName = null;
    }
  }
}

// The "path" record of a pax header ("<length> <key>=<value>\n" records).
function paxPath(data) {
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(32, at);
    const length = space < 0 ? NaN : parseInt(data.toString("latin1", at, space), 10);
    if (!(length > 0)) return null;
    const record = data.toString("utf8", space + 1, at + length - 1);
    if (record.startsWith("path=")) return record.slice(5);
    at += length;
  }
  return null;
}

// Fill the content cache with every note in one request (repository archive),
// instead of one request per note. Best effort: on any failure the caller's
// per-note reads still do the job.
let archiveTriedFor = null;
async function warmFromArchive(s, notes) {
  if (archiveTriedFor === s.head || s.totalSize > ARCHIVE_MAX_BYTES) return;
  const missing = notes.filter(([, f]) => !contentCache.has(f.sha)).length;
  if (missing < ARCHIVE_MIN_MISSING) return;
  archiveTriedFor = s.head;
  try {
    const res = await forgejo(REPO_API + "/archive/" + s.head + ".tar.gz", {
      timeoutMs: ARCHIVE_TIMEOUT_MS,
      attempts: 1,
    });
    const tar = gunzipSync(Buffer.from(await res.arrayBuffer()), {
      maxOutputLength: ARCHIVE_MAX_BYTES * 2 + s.files.size * 2048,
    });
    readTar(tar, (name, data) => {
      // git archive puts everything under one top-level folder.
      const path = s.files.has(name) ? name : name.slice(name.indexOf("/") + 1);
      const file = s.files.get(path);
      if (file && isNote(path)) cachePut(file.sha, data.toString("utf8"));
    });
  } catch {
    /* archive disabled, too slow or malformed */
  }
}

// --- writes ----------------------------------------------------------------------

const contentsUrl = (path) => REPO_API + "/contents/" + encodePath(path);

// A write that may or may not have been applied.
const isAmbiguous = (e) => e instanceof ForgejoError && (e.status === 0 || e.status >= 500);

// The file changed (or appeared, or vanished) since we looked at it.
const isConflict = (e) =>
  e instanceof ForgejoError &&
  (e.status === 409 || e.status === 404 || (e.status === 422 && /sha|exist/i.test(e.message)));

// Current state of a file on the branch: { sha, base64 }, or null if there is
// no such file. base64 is null when the host withholds the content (too large).
// Only a 404 means "missing"; any other failure is an error.
async function fileState(path) {
  let data;
  try {
    data = await api(contentsUrl(path) + "?ref=" + encodeURIComponent(await branch()));
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  if (Array.isArray(data)) throw new Error(path + " is a folder, not a note");
  if (data.type !== "file") throw new Error(path + " is a " + data.type + ", not a regular file");
  const hasContent = typeof data.content === "string" && data.encoding === "base64";
  return { sha: data.sha, base64: hasContent ? data.content.replace(/\s+/g, "") : null };
}

// Text of a file from fileState(); refuses anything that is not UTF-8 text so
// that a read-modify-write can never corrupt a binary file.
function stateText(state, path) {
  if (state.base64 === null) throw new Error(path + " is too large to edit through the API");
  const bytes = Buffer.from(state.base64, "base64");
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(path + " is not UTF-8 text");
  return text;
}

// Two commits were made at once and the other one moved the branch first. The
// host rejected our push, so nothing changed and sending it again is safe; if
// the other commit touched the same file, the resend fails on its blob sha.
// The host reports this as 403 or 500 depending on the moment and the method.
const isBranchRace = (e) =>
  e instanceof ForgejoError && /cannot lock ref|non-fast-forward|PushOutOfDate/i.test(e.message);

// Commits of this instance are made one at a time, so that parallel tool calls
// do not race each other for the branch. It orders calls and holds no data.
let commitQueue = Promise.resolve();
function inTurn(fn) {
  const run = commitQueue.then(fn);
  commitQueue = run.catch(() => {});
  return run;
}

// One commit touching one file. Returns the short commit sha ("" if unknown).
// A commit that lost the race for the branch (to another instance or device)
// is sent again after a growing, random wait.
function commitFile(method, path, message, fields) {
  return inTurn(async () => {
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          const out = await api(contentsUrl(path), {
            method,
            body: { branch: await branch(), message, ...fields },
          });
          return String(out?.commit?.sha || "").slice(0, 7);
        } catch (e) {
          if (!isBranchRace(e)) throw e;
          // A plain Error: the callers' own retry loops must not multiply this one.
          if (attempt >= RACE_ATTEMPTS) {
            throw new Error("The vault was busy with other writes and this one was not applied; send it again.");
          }
          await sleep(100 * 2 ** (attempt - 1) * (1 + Math.random()));
        }
      }
    } finally {
      markWritten();
    }
  });
}

const commitNote = (commit) => (commit ? " (commit " + commit + ")" : "");

// Create or update a note safely. compute(state) receives the current
// fileState (null if the note does not exist) and returns the new full text.
//  - The file changed under us  -> read again and recompute.
//  - The outcome is unknown     -> read again; if our content is there the
//    write did land, so report success instead of applying it twice.
async function putNote(path, message, compute) {
  let sent; // base64 of a write whose outcome is unknown
  let lastError;
  for (let attempt = 1; ; attempt++) {
    const state = await fileState(path);
    if (sent !== undefined && state?.base64 === sent) {
      return { status: "written", commit: "", text: Buffer.from(sent, "base64").toString("utf8") };
    }
    if (attempt > WRITE_ATTEMPTS) throw lastError;
    const text = compute(state);
    const base64 = toBase64(text);
    if (state?.base64 === base64) return { status: "unchanged", commit: "", text };
    try {
      const commit = state
        ? await commitFile("PUT", path, message, { content: base64, sha: state.sha })
        : await commitFile("POST", path, message, { content: base64 });
      return { status: state ? "updated" : "created", commit, text };
    } catch (e) {
      lastError = e;
      if (isAmbiguous(e)) sent = base64;
      else if (!isConflict(e)) throw e;
    }
  }
}

// --- tool implementations -------------------------------------------------------

async function listFilesTool({ path, offset, limit }) {
  const folder = cleanFolder(path);
  const s = await snapshot();
  const all = [...s.files].filter(([p]) => inFolder(p, folder));
  if (!all.length) return "(no files under " + (folder || "the vault root") + ")";
  const from = clamp(offset, 0, 0, Infinity);
  if (from >= all.length) throw new Error("offset " + from + " is past the end (" + all.length + " files)");
  const max = clamp(limit, LIST_DEFAULT, 1, 5000);
  const lines = [];
  let chars = 0;
  for (let i = from; i < all.length && lines.length < max; i++) {
    const line = all[i][0] + " (" + fmtSize(all[i][1].size) + ")";
    if (lines.length && chars + line.length > MAX_OUTPUT_CHARS - 200) break;
    lines.push(line);
    chars += line.length + 1;
  }
  const to = from + lines.length;
  if (from === 0 && to === all.length) return lines.join("\n");
  return (
    lines.join("\n") +
    "\n\n[Files " + (from + 1) + "-" + to + " of " + all.length + "." +
    (to < all.length ? " Continue with offset=" + to + "." : "") + "]"
  );
}

async function readNote({ path, start_line, max_lines }) {
  const p = cleanPath(path);
  const text = await readLatest(p);
  if (isBinary(text)) return "[" + p + " is a binary file; not shown]";
  if (!text) return "(empty note)";
  if (start_line == null && max_lines == null && text.length <= MAX_OUTPUT_CHARS) return text;

  const lines = text.split("\n");
  const start = clamp(start_line, 1, 1, Infinity);
  if (start > lines.length) {
    throw new Error("start_line " + start + " is past the end (" + lines.length + " lines)");
  }
  const maxLines = clamp(max_lines, Infinity, 1, Infinity);
  let end = start - 1; // exclusive, 0-based
  let chars = 0;
  while (end < lines.length && end - start + 1 < maxLines) {
    const add = lines[end].length + 1;
    if (end > start - 1 && chars + add > MAX_OUTPUT_CHARS) break;
    chars += add;
    end++;
  }
  let body = lines.slice(start - 1, end).join("\n");
  let cut = "";
  if (body.length > MAX_OUTPUT_CHARS) {
    cut = " Line " + start + " is " + body.length + " characters long and was cut.";
    body = body.slice(0, MAX_OUTPUT_CHARS);
  }
  if (start === 1 && end === lines.length && !cut) return body;
  return (
    body +
    "\n\n[Lines " + start + "-" + end + " of " + lines.length + "." + cut +
    (end < lines.length ? " Continue with start_line=" + (end + 1) + "." : "") + "]"
  );
}

// Batch read. Notes come from the snapshot (and its content cache); a path the
// snapshot does not know yet is read straight from the branch.
async function readMany({ paths }) {
  if (!paths.length) throw new Error("paths must not be empty");
  if (paths.length > READ_MANY_MAX) {
    throw new Error("At most " + READ_MANY_MAX + " paths per call (got " + paths.length + ")");
  }
  const s = await snapshot();
  const results = await mapPool(paths, 10, async (raw) => {
    try {
      const p = cleanPath(raw);
      const file = s.files.get(p);
      const text = file ? await readAt(s, p, file) : await readLatest(p);
      return { path: p, text: isBinary(text) ? "[binary file; not shown]" : text };
    } catch (e) {
      return { path: String(raw), text: "ERROR: " + errorText(e) };
    }
  });
  const budget = MAX_OUTPUT_CHARS - results.length * 160;
  const allowance = shareBudget(results.map((r) => r.text.length), budget);
  return results
    .map((r, i) => {
      const whole = r.text.length <= allowance[i];
      return (
        "=== " + r.path + " ===\n" +
        (whole
          ? r.text
          : r.text.slice(0, allowance[i]) +
            "\n[cut: " + allowance[i] + " of " + r.text.length +
            " characters shown; read the rest with read_note and start_line]")
      );
    })
    .join("\n\n");
}

async function writeNote({ path, content, message }) {
  const p = cleanPath(path);
  const r = await putNote(p, message || "vault: update " + p, () => content);
  if (r.status === "unchanged") return p + " already has exactly this content; nothing to commit.";
  const verb = r.status === "created" ? "Created " : r.status === "updated" ? "Updated " : "Wrote ";
  return verb + p + commitNote(r.commit) + ".";
}

async function appendNote({ path, content, message }) {
  const p = cleanPath(path);
  if (!content) throw new Error("content must not be empty");
  const r = await putNote(p, message || "vault: append to " + p, (state) => {
    const existing = state ? stateText(state, p) : "";
    return existing + (existing && !existing.endsWith("\n") ? "\n" : "") + content;
  });
  return (
    (r.status === "created" ? "Created " + p + " with the entry" : "Appended to " + p) +
    commitNote(r.commit) + ". Note is now " + r.text.length + " characters."
  );
}

async function journalAppend({ content, message }) {
  const path = todayDailyNotePath();
  return (
    (await appendNote({ path, content, message: message || "vault: journal entry" })) +
    "\n(path: " + path + ")"
  );
}

async function deleteNote({ path, message }) {
  const p = cleanPath(path);
  let unsure = false;
  let lastError;
  for (let attempt = 1; ; attempt++) {
    const state = await fileState(p);
    if (!state) {
      if (unsure) return "Deleted " + p + ".";
      throw new Error("Note not found: " + p);
    }
    if (attempt > WRITE_ATTEMPTS) throw lastError;
    try {
      const commit = await commitFile("DELETE", p, message || "vault: delete " + p, { sha: state.sha });
      return "Deleted " + p + commitNote(commit) + ".";
    } catch (e) {
      lastError = e;
      if (isAmbiguous(e)) unsure = true;
      else if (!isConflict(e)) throw e;
    }
  }
}

// Move/rename in ONE commit: PUT on the new path with from_path. The content
// travels as the original base64, so binary files survive untouched.
async function moveNote({ old_path, new_path, message }) {
  const from = cleanPath(old_path, "old_path");
  const to = cleanPath(new_path, "new_path");
  if (from === to) throw new Error("old_path and new_path are the same");
  const source = await fileState(from);
  if (!source) throw new Error("Note not found: " + from);
  if (source.base64 === null) throw new Error(from + " is too large to move through the API");
  if (await fileState(to)) throw new Error("Target already exists: " + to);
  const msg = message || "vault: move " + from + " -> " + to;
  const moved = async () => {
    const [src, dst] = await Promise.all([fileState(from), fileState(to)]);
    return !src && dst?.base64 === source.base64;
  };
  let commit;
  try {
    commit = await commitFile("PUT", to, msg, {
      from_path: from,
      sha: source.sha,
      content: source.base64,
    });
  } catch (e) {
    if (isAmbiguous(e) && (await moved())) {
      commit = "";
    } else if (e.status === 404) {
      // Host without from_path support: copy, then delete (two commits).
      await commitFile("POST", to, msg, { content: source.base64 });
      commit = await commitFile("DELETE", from, msg, { sha: source.sha });
    } else {
      throw e;
    }
  }
  return "Moved " + from + " to " + to + commitNote(commit) + ".";
}

// Git has no empty folders; a _folder.md placeholder makes the folder exist.
async function createFolder({ path, title }) {
  const p = cleanPath(path);
  const placeholder = p + "/_folder.md";
  const r = await putNote(placeholder, "vault: create folder " + p, (state) => {
    if (state) throw new Error("Folder already exists: " + placeholder + " is present");
    return title ? "# " + title + "\n" : "";
  });
  return "Created folder " + p + " via " + placeholder + commitNote(r.commit) + ".";
}

// One line of context around a match, at most ~200 characters.
function snippet(line, at, length) {
  const text = line.trim();
  if (text.length <= 200) return text;
  const shift = line.length - line.trimStart().length;
  const start = Math.max(0, at - shift - 80);
  const end = Math.min(text.length, at - shift + length + 80);
  return (start > 0 ? "..." : "") + text.slice(start, end) + (end < text.length ? "..." : "");
}

function matchLines(path, text, q) {
  if (!text.toLowerCase().includes(q)) return [];
  const hits = [];
  text.split("\n").forEach((line, i) => {
    const at = line.toLowerCase().indexOf(q);
    if (at >= 0) hits.push(path + ":" + (i + 1) + ": " + snippet(line, at, q.length));
  });
  return hits;
}

// Case-insensitive search over every markdown note (and every file name).
async function searchVault({ query, path, limit }) {
  const q = query.trim().toLowerCase();
  if (!q) throw new Error("query must not be empty");
  const max = clamp(limit, SEARCH_DEFAULT, 1, SEARCH_MAX);
  const folder = cleanFolder(path);
  const s = await snapshot();
  const scoped = [...s.files].filter(([p]) => inFolder(p, folder));
  const notes = scoped.filter(([p]) => isNote(p));

  await warmFromArchive(s, notes);
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  let failed = 0;
  let skipped = 0;
  const perNote = await mapPool(notes, 12, async ([p, file]) => {
    let text = contentCache.get(file.sha);
    if (text === undefined) {
      if (Date.now() > deadline) {
        skipped++;
        return [];
      }
      try {
        text = await readAt(s, p, file);
      } catch {
        failed++;
        return [];
      }
    }
    return matchLines(p, text, q);
  });

  // Names are matched below the searched folder, so that narrowing to a folder
  // does not turn the folder's own name into a match for every file in it.
  const below = (p) => (folder && p !== folder ? p.slice(folder.length + 1) : p);
  const nameHits = scoped
    .filter(([p]) => below(p).toLowerCase().includes(q))
    .map(([p]) => p + " (file name match)");
  const hits = nameHits.concat(perNote.flat());
  const out = [
    hits.length
      ? hits.slice(0, max).join("\n")
      : 'No matches for "' + query.trim() + '" in ' + notes.length + " notes" +
        (folder ? " under " + folder : "") + ".",
  ];
  if (hits.length > max) {
    out.push(
      "[" + (hits.length - max) + " more matches not shown; raise limit (max " +
        SEARCH_MAX + ") or narrow the search with path]"
    );
  }
  if (failed) out.push("[" + failed + " notes could not be read and were not searched]");
  if (skipped) {
    out.push(
      "[Time budget reached: " + skipped +
        " notes not searched yet. Run the same search again to cover them.]"
    );
  }
  return out.join("\n\n");
}

async function getNoteHistory({ path, limit }) {
  const p = cleanPath(path);
  let commits;
  try {
    commits = await api(
      REPO_API + "/commits?sha=" + encodeURIComponent(await branch()) +
        "&path=" + encodeURIComponent(p) +
        "&limit=" + clamp(limit, 20, 1, 100) +
        "&stat=false&verification=false&files=false"
    );
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  const lines = (Array.isArray(commits) ? commits : []).map(
    (c) =>
      String(c.sha || "?").slice(0, 7) + "  " +
      (c.commit?.author?.date || "?") + "  " +
      String(c.commit?.message || "").split("\n")[0]
  );
  return lines.length ? lines.join("\n") : "No commits found for " + p + ".";
}

async function vaultStats() {
  const s = await snapshot();
  const paths = [...s.files.keys()];
  const count = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  const perYear = new Map();
  const perFolder = new Map();
  for (const p of paths) {
    const date = dailyNoteDate(p);
    if (date) count(perYear, date.slice(0, 4));
    count(perFolder, p.includes("/") ? p.slice(0, p.indexOf("/")) : "(root)");
  }
  const sorted = (map) => [...map].sort(([a], [b]) => (a < b ? -1 : 1));
  return [
    "Files: " + paths.length + " (markdown: " + paths.filter(isNote).length + ")",
    "Total size: " + fmtSize(s.totalSize),
    "Head commit: " + s.head.slice(0, 7),
    "",
    "Daily notes per year:",
    ...sorted(perYear).map(([year, n]) => "  " + year + ": " + n),
    "",
    "Top-level folders:",
    ...sorted(perFolder).map(([name, n]) => "  " + name + ": " + n + " files"),
  ].join("\n");
}

async function recentJournal({ limit }) {
  const s = await snapshot();
  const entries = [];
  for (const p of s.files.keys()) {
    const date = dailyNoteDate(p);
    if (date) entries.push(date + "  " + p);
  }
  entries.sort().reverse();
  return entries.length
    ? entries.slice(0, clamp(limit, 10, 1, 100)).join("\n")
    : "No daily notes found (check JOURNAL_TEMPLATE).";
}

// --- tool registry (single source of truth) --------------------------------------
// Adding a tool = adding ONE entry here. `writes: true` marks a tool that
// commits (hidden and refused when VAULT_READONLY is set). Arguments are
// checked against `props` / `required` before run() is called.

const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const MESSAGE = str("Git commit message (optional; a default is used)");

const TOOLS = {
  list_files: {
    title: "List files",
    description:
      "List the files in the vault with their sizes, optionally only those under a folder. " +
      "Long lists are paged; the result says which offset continues.",
    props: {
      path: str("Folder to list, e.g. 'Journal/2025'. Omit for the whole vault."),
      offset: int("Number of files to skip (default 0)"),
      limit: int("Maximum files to return (default 1000)"),
    },
    run: listFilesTool,
  },
  read_note: {
    title: "Read note",
    description:
      "Read a note's text (always the latest version). A long note is returned in parts; " +
      "the result says which start_line continues.",
    props: {
      path: str("Path of the note, e.g. 'Projects/Plan.md'"),
      start_line: int("First line to return, 1-based (default 1)"),
      max_lines: int("Maximum number of lines to return (default: as many as fit)"),
    },
    required: ["path"],
    run: readNote,
  },
  read_many: {
    title: "Read several notes",
    description:
      "Read up to 50 notes in one call. The result has a shared size budget: long notes " +
      "are cut and marked, short ones are returned whole.",
    props: {
      paths: {
        type: "array",
        items: { type: "string" },
        maxItems: READ_MANY_MAX,
        description: "Paths of the notes to read",
      },
    },
    required: ["paths"],
    run: readMany,
  },
  write_note: {
    title: "Write note",
    description:
      "Create a note, or replace the whole content of an existing one (one git commit). " +
      "To add to a note without replacing it, use append_note.",
    props: {
      path: str("Path of the note; folders are created implicitly"),
      content: str("The complete new content of the note"),
      message: MESSAGE,
    },
    required: ["path", "content"],
    writes: true,
    annotations: { destructiveHint: true, idempotentHint: true },
    run: writeNote,
  },
  append_note: {
    title: "Append to note",
    description:
      "Append text to the end of a note (one git commit); creates the note if it is missing. " +
      "Existing content is never changed.",
    props: {
      path: str("Path of the note"),
      content: str("Text to append"),
      message: MESSAGE,
    },
    required: ["path", "content"],
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: false },
    run: appendNote,
  },
  journal_append: {
    title: "Append to today's journal",
    description:
      "Append text to today's daily note (date taken in the vault's timezone); creates the " +
      "note if it is missing. Returns the path that was written.",
    props: {
      content: str("Text to append"),
      message: MESSAGE,
    },
    required: ["content"],
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: false },
    run: journalAppend,
  },
  delete_note: {
    title: "Delete note",
    description: "Delete a note (one git commit; it stays recoverable from git history).",
    props: {
      path: str("Path of the note to delete"),
      message: MESSAGE,
    },
    required: ["path"],
    writes: true,
    annotations: { destructiveHint: true, idempotentHint: true },
    run: deleteNote,
  },
  move_note: {
    title: "Move or rename note",
    description:
      "Move or rename a note or attachment in one git commit. Fails if the target path " +
      "already exists. Links in other notes are not rewritten.",
    props: {
      old_path: str("Current path"),
      new_path: str("New path; folders are created implicitly"),
      message: MESSAGE,
    },
    required: ["old_path", "new_path"],
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: false },
    run: moveNote,
  },
  create_folder: {
    title: "Create folder",
    description:
      "Create a folder by committing a _folder.md placeholder inside it (git has no empty " +
      "folders). Writing a note into a new folder also creates it.",
    props: {
      path: str("Path of the folder"),
      title: str("Optional heading for the placeholder note"),
    },
    required: ["path"],
    writes: true,
    annotations: { destructiveHint: false, idempotentHint: false },
    run: createFolder,
  },
  search_vault: {
    title: "Search vault",
    description:
      "Case-insensitive text search over every markdown note in the vault, plus file " +
      "names. Returns 'path:line: text' matches.",
    props: {
      query: str("Text to look for (plain text, not a regular expression)"),
      path: str("Only search under this folder (optional)"),
      limit: int("Maximum matches to return (default 50, max 200)"),
    },
    required: ["query"],
    run: searchVault,
  },
  get_note_history: {
    title: "Note history",
    description: "Commit history of a note, newest first: short sha, date, message.",
    props: {
      path: str("Path of the note"),
      limit: int("Maximum commits to return (default 20, max 100)"),
    },
    required: ["path"],
    run: getNoteHistory,
  },
  vault_stats: {
    title: "Vault statistics",
    description: "Vault overview: file counts, total size, daily notes per year, top-level folders.",
    props: {},
    run: vaultStats,
  },
  recent_journal: {
    title: "Recent journal entries",
    description: "List the most recent daily notes (date and path), newest first.",
    props: {
      limit: int("How many entries (default 10, max 100)"),
    },
    run: recentJournal,
  },
};

const toolAvailable = (tool) => !(READONLY && tool.writes);

function describeTool(name, tool) {
  return {
    name,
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

// Check arguments against a tool's schema. Returns a clean copy; throws a
// message the model can act on.
function checkArgs(tool, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("arguments must be an object");
  }
  const clean = {};
  for (const [key, value] of Object.entries(args)) {
    const spec = tool.props[key];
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

// --- JSON-RPC dispatch (stateless Streamable HTTP) -----------------------------

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function callTool(params) {
  const name = params?.name;
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!tool) throw new RpcError(-32602, "Unknown tool: " + name);
  let text;
  let isError = false;
  try {
    if (!toolAvailable(tool)) throw new Error("The vault is read-only (VAULT_READONLY is set)");
    text = await tool.run(checkArgs(tool, params.arguments ?? {}));
    if (text.length > MAX_OUTPUT_CHARS + 2000) {
      text = text.slice(0, MAX_OUTPUT_CHARS) + "\n\n[Output cut at " + MAX_OUTPUT_CHARS + " characters]";
    }
  } catch (e) {
    // Tool failures go inside the result (per MCP) so the model can react.
    text = "Error: " + errorText(e);
    isError = true;
  }
  return isError ? { content: [{ type: "text", text }], isError } : { content: [{ type: "text", text }] };
}

async function dispatch(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion)
          ? params.protocolVersion
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "forgejo-vault-mcp", title: "Obsidian vault (Forgejo)", version: VERSION },
        instructions: MCP_INSTRUCTIONS,
      };
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: Object.entries(TOOLS)
          .filter(([, tool]) => toolAvailable(tool))
          .map(([name, tool]) => describeTool(name, tool)),
      };
    case "tools/call":
      return callTool(params);
    default:
      throw new RpcError(-32601, "Method not found: " + method);
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// Handle one JSON-RPC message. Returns null when no reply is due
// (notifications, and responses sent by the client).
async function handleMessage(msg) {
  if (msg === null || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
    return rpcError(null, -32600, "Invalid Request");
  }
  if (typeof msg.method !== "string") {
    return "result" in msg || "error" in msg ? null : rpcError(msg.id ?? null, -32600, "Invalid Request");
  }
  if (msg.id === undefined || msg.id === null) return null; // notification
  try {
    return { jsonrpc: "2.0", id: msg.id, result: await dispatch(msg.method, msg.params) };
  } catch (e) {
    if (e instanceof RpcError) return rpcError(msg.id, e.code, e.message);
    console.error("forgejo-vault-mcp: internal error:", e);
    return rpcError(msg.id, -32603, "Internal error");
  }
}

// --- HTTP handler ------------------------------------------------------------------

const JSON_HEADERS = { "Content-Type": "application/json" };
const reply = (statusCode, obj, headers) => ({
  statusCode,
  body: obj === undefined ? "" : JSON.stringify(obj),
  headers: { ...JSON_HEADERS, ...headers },
});
const ACCEPTED = { statusCode: 202, body: "", headers: {} };

const digest = (text) => createHash("sha256").update(text).digest();

function authorized(header) {
  const presented = /^Bearer\s+(\S+)\s*$/i.exec(header || "")?.[1];
  return !!presented && timingSafeEqual(digest(presented), digest(API_KEY));
}

// Scaleway Serverless Function entry point (see the header for the shapes).
export async function handle(event) {
  try {
    return await route(event || {});
  } catch (e) {
    console.error("forgejo-vault-mcp: unhandled error:", e);
    return reply(500, rpcError(null, -32603, "Internal error"));
  }
}

async function route(event) {
  const headers = {};
  for (const [k, v] of Object.entries(event.headers || {})) headers[k.toLowerCase()] = String(v);

  // Stateless Streamable HTTP: only POST is meaningful.
  const method = String(event.httpMethod || event.method || "POST").toUpperCase();
  if (method !== "POST") return { statusCode: 405, body: "", headers: { Allow: "POST" } };

  // Without a key nobody can authenticate, so say so (and nothing more).
  if (!API_KEY) {
    console.error("forgejo-vault-mcp: " + CONFIG_ERROR);
    return reply(500, { error: "server misconfigured" });
  }
  if (!authorized(headers.authorization)) {
    return reply(401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
  }
  if (CONFIG_ERROR) return reply(500, { error: "server misconfigured: " + CONFIG_ERROR });

  // Body: a string (base64 if flagged), or an object if the runtime parsed it.
  let payload = event.body;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(
        event.isBase64Encoded ? Buffer.from(payload, "base64").toString("utf8") : payload
      );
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
      const response = await handleMessage(msg);
      if (response) responses.push(response);
    }
    return responses.length ? reply(200, responses) : ACCEPTED;
  }

  const response = await handleMessage(payload);
  return response ? reply(200, response) : ACCEPTED;
}

// --- standalone server: `node vault-mcp.js` ------------------------------------------
// Not used on Scaleway (the platform imports this file and calls handle()).

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  import("node:http").then(({ createServer }) => {
    const port = Number(env.PORT) || 8787;
    const host = env.HOST || "127.0.0.1";
    createServer(async (req, res) => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 16 * 1024 * 1024) {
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
      console.log("forgejo-vault-mcp " + VERSION + " listening on http://" + host + ":" + port);
      if (CONFIG_ERROR) console.error("Configuration problem: " + CONFIG_ERROR);
    });
  });
}
