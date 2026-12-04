// forgejo-vault-mcp v4.0.0
// A stateless MCP server that exposes an Obsidian vault stored in a
// Forgejo / Gitea / Codeberg git repository to any MCP client.
//
// Design goals:
//   - ONE file, plain JavaScript (ESM), ZERO npm dependencies, no build step.
//   - Stateless MCP Streamable HTTP (spec 2025-06-18): plain JSON responses,
//     POST-only, 202 for notifications -> runs on any scale-to-zero platform.
//   - Git-native: every write is a real commit; history is the audit log.
//
// The handler is shaped for Scaleway Serverless Functions (Node.js runtime).
// Event:  { httpMethod, headers, body, isBase64Encoded, path, ... }
// Result: { statusCode, body: string, headers }
// For other runtimes, wrap handle(event) in a fetch adapter (see README).
//
// Environment variables:
//   Required:
//     VAULT_REPO      "owner/repo" of the vault repository
//     FORGEJO_TOKEN   (secret) fine-grained token with read/write on that repo
//     MCP_API_KEY     (secret) Bearer key clients must present
//                     (generate with: openssl rand -hex 32)
//   Optional:
//     FORGEJO_URL       default "https://codeberg.org" (any Forgejo/Gitea)
//     VAULT_BRANCH      default: auto-detected from the repository
//     VAULT_TZ          default "Europe/Bucharest" (timezone for daily notes)
//     JOURNAL_TEMPLATE  default "Journal/{Y}/{M}/{Y}-{M}-{D}.md"
//                       daily-note path template; {Y} {M} {D} are placeholders
//     MCP_INSTRUCTIONS  default: generic guidance text sent to the client
//
// Security model: the endpoint must be reachable by MCP clients, so guard it
// with MCP_API_KEY. Every request without the exact Bearer key gets a 401
// before the code touches the git host. Scope the host token to one repo.

const REPO = process.env.VAULT_REPO || "";
const FORGEJO_URL = process.env.FORGEJO_URL || "https://codeberg.org";
const TOKEN = process.env.FORGEJO_TOKEN || "";
const API_KEY = process.env.MCP_API_KEY || "";
const TZ = process.env.VAULT_TZ || "Europe/Bucharest";
const JOURNAL_TEMPLATE =
  process.env.JOURNAL_TEMPLATE || "Journal/{Y}/{M}/{Y}-{M}-{D}.md";
const MCP_INSTRUCTIONS =
  process.env.MCP_INSTRUCTIONS ||
  "This is a personal Obsidian vault hosted on Forgejo. Read freely; confirm " +
  "any write, append, delete, move or folder creation with the owner before " +
  "acting. Journal entries are append-only: never rewrite or delete past entries.";

const MAX_LIST = 2000; // files returned by list_files
const DEFAULT_SEARCH_LIMIT = 200;
const MAX_SEARCH_LIMIT = 500;
const READ_MANY_MAX = 50; // notes per read_many call
const READ_TRUNCATE_CHARS = 100000; // per-file cap inside read_many
const CACHE_TTL_MS = 5 * 60 * 1000; // warm-instance file-list cache

// --- small utilities ---------------------------------------------------------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizePath(p) {
  return String(p || "").trim().replace(/^\/+|\/+$/g, "");
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function fmtSize(n) {
  return n == null ? "?" : n < 1024 ? n + "B" : (n / 1024).toFixed(1) + "KiB";
}

// Run fn over items with a fixed worker pool; preserves order in the result.
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

// --- daily-note template ------------------------------------------------------

// Fill the path template with a date, timezone-aware.
function dailyNotePath(y, m, d) {
  return JOURNAL_TEMPLATE.split("{Y}").join(y).split("{M}").join(m).split("{D}").join(d);
}

function todayDailyNotePath() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(new Date())
    .split("-"); // en-CA yields YYYY-MM-DD
  return dailyNotePath(parts[0], parts[1], parts[2]);
}

// Compile the template into a regex that matches daily notes, remembering
// which capture group is Y, M and D.
let JOURNAL_RE = null;
function journalRegex() {
  if (JOURNAL_RE) return JOURNAL_RE;
  const pieces = JOURNAL_TEMPLATE.split(/(\{[YMD]\})/);
  let pattern = "^";
  const order = [];
  for (const p of pieces) {
    if (p === "{Y}") { pattern += "(\\d{4})"; order.push("Y"); }
    else if (p === "{M}") { pattern += "(\\d{2})"; order.push("M"); }
    else if (p === "{D}") { pattern += "(\\d{2})"; order.push("D"); }
    else pattern += p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  JOURNAL_RE = { re: new RegExp(pattern + "$"), order: order };
  return JOURNAL_RE;
}

// If path matches the daily-note template, return "YYYY-MM-DD", else null.
function dailyNoteDate(path) {
  const { re, order } = journalRegex();
  const m = path.match(re);
  if (!m) return null;
  const d = {};
  order.forEach((k, i) => { d[k] = m[i + 1]; });
  return d.Y + "-" + d.M + "-" + d.D;
}

// --- Forgejo REST core --------------------------------------------------------

// Fetch with retries on 429/5xx/network errors (respects Retry-After).
// Returns the raw Response. Note: a 5xx retry on a write could theoretically
// double-apply; Forgejo create fails safely if the file exists, so the worst
// case is a clear error message, never silent corruption.
async function forgejoFetch(path, init) {
  init = init || {};
  const maxAttempts = 3;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res;
    try {
      res = await fetch(FORGEJO_URL + path, {
        ...init,
        headers: {
          Authorization: "token " + TOKEN,
          ...(init.headers || {}),
        },
      });
    } catch (e) {
      lastErr = new Error("Network error: " + String(e && e.message ? e.message : e));
      if (attempt < maxAttempts) {
        await sleep(400 * attempt);
        continue;
      }
      throw lastErr;
    }
    if (res.ok) return res;
    if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
      const ra = parseInt(res.headers.get("retry-after") || "0", 10);
      await sleep(ra > 0 && ra < 10 ? ra * 1000 : 400 * attempt);
      continue;
    }
    const text = await res.text();
    throw new Error("Forgejo " + res.status + " on " + path + ": " + text.slice(0, 300));
  }
  throw lastErr || new Error("unreachable");
}

async function forgejoJson(path, init) {
  const res = await forgejoFetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...((init && init.headers) || {}) },
  });
  return res.status === 204 ? null : res.json();
}

// Raw file read: plain text, no base64, no contents-API size ceiling.
async function forgejoRaw(path) {
  const res = await forgejoFetch(path);
  return res.text();
}

// Branch resolution: env override first, then repo default_branch, cached
// per warm instance.
let BRANCH_RESOLVED = null;
async function branch() {
  if (BRANCH_RESOLVED) return BRANCH_RESOLVED;
  if (process.env.VAULT_BRANCH) {
    BRANCH_RESOLVED = process.env.VAULT_BRANCH;
    return BRANCH_RESOLVED;
  }
  try {
    const repo = await forgejoJson("/api/v1/repos/" + REPO);
    BRANCH_RESOLVED = repo.default_branch || "main";
  } catch (e) {
    BRANCH_RESOLVED = "main";
  }
  return BRANCH_RESOLVED;
}

// --- file listing (cached, paginated, complete) --------------------------------

let FILE_CACHE = null;
let FILE_CACHE_TS = 0;

async function getAllFiles(force) {
  if (!force && FILE_CACHE && Date.now() - FILE_CACHE_TS < CACHE_TTL_MS) {
    return FILE_CACHE;
  }
  const files = await listAllFilesUncached();
  FILE_CACHE = files;
  FILE_CACHE_TS = Date.now();
  return files;
}

function invalidateCache() {
  FILE_CACHE = null;
  FILE_CACHE_TS = 0;
}

async function listAllFilesUncached() {
  const B = await branch();

  // Fast path: paginated recursive git tree (Gitea PR #5838). Large repos
  // truncate a single request; pagination gets the complete tree in a few
  // calls.
  const byPath = new Map();
  let truncatedSeen = false;
  let completed = false;
  try {
    const base =
      "/api/v1/repos/" + REPO + "/git/trees/" + encodeURIComponent(B) +
      "?recursive=true&per_page=1000";
    for (let page = 1; page <= 25; page++) {
      const t = await forgejoJson(base + "&page=" + page);
      const blobs = (t.tree || []).filter((e) => e.type === "blob");
      let added = 0;
      for (const e of blobs) {
        if (!byPath.has(e.path)) {
          byPath.set(e.path, { path: e.path, size: e.size });
          added++;
        }
      }
      truncatedSeen = !!t.truncated;
      if (!truncatedSeen) {
        completed = true;
        break;
      }
      if (added === 0) break; // pagination not advancing -> fall back to walk
    }
  } catch (e) {
    /* fall back to the directory walk */
  }

  if (completed && byPath.size > 0) {
    return Array.from(byPath.values());
  }

  // Fallback: parallel recursive directory walk via the contents API.
  // Correct on any repo; costs ~1 request per folder at concurrency 8.
  const files = [];
  const queue = [""];
  async function worker() {
    while (queue.length) {
      const dir = queue.shift();
      const entries = await forgejoJson(
        "/api/v1/repos/" + REPO +
          "/contents/" + (dir ? encodePath(dir) + "/" : "") +
          "?ref=" + encodeURIComponent(B)
      );
      if (!Array.isArray(entries)) continue;
      for (const e of entries) {
        const p = dir ? dir + "/" + e.name : e.name;
        if (e.type === "dir") queue.push(p);
        else if (e.type === "file") files.push({ path: p, size: e.size });
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  return files;
}

// --- file operations -----------------------------------------------------------

// Read text content (raw endpoint). Use this for reads.
async function readRawFile(path) {
  const B = await branch();
  return forgejoRaw(
    "/api/v1/repos/" + REPO + "/raw/" + encodePath(path) + "?ref=" + encodeURIComponent(B)
  );
}

// Read content + sha (contents API). Use this only when the sha is needed.
async function getFileWithSha(path) {
  const B = await branch();
  const data = await forgejoJson(
    "/api/v1/repos/" + REPO + "/contents/" + encodePath(path) + "?ref=" + encodeURIComponent(B)
  );
  if (Array.isArray(data)) {
    throw new Error(path + " is a folder, not a file");
  }
  if (data.encoding !== "base64") throw new Error("Unexpected encoding: " + data.encoding);
  return { content: Buffer.from(data.content, "base64").toString("utf8"), sha: data.sha };
}

// Create a NEW file (POST). Fails if the file already exists.
async function createContents(path, content, message) {
  const B = await branch();
  const result = await forgejoJson("/api/v1/repos/" + REPO + "/contents/" + encodePath(path), {
    method: "POST",
    body: JSON.stringify({
      message: message,
      branch: B,
      content: Buffer.from(content, "utf8").toString("base64"),
    }),
  });
  invalidateCache();
  return (result?.commit?.sha || result?.content?.commit?.sha || "?").slice(0, 7);
}

// Update an EXISTING file (PUT + sha required by Forgejo).
async function updateContents(path, content, sha, message) {
  const B = await branch();
  const result = await forgejoJson("/api/v1/repos/" + REPO + "/contents/" + encodePath(path), {
    method: "PUT",
    body: JSON.stringify({
      message: message,
      branch: B,
      content: Buffer.from(content, "utf8").toString("base64"),
      sha: sha,
    }),
  });
  invalidateCache();
  return (result?.commit?.sha || result?.content?.commit?.sha || "?").slice(0, 7);
}

// Delete a file (DELETE + sha required by Forgejo).
async function deleteContents(path, sha, message) {
  const B = await branch();
  const result = await forgejoJson("/api/v1/repos/" + REPO + "/contents/" + encodePath(path), {
    method: "DELETE",
    body: JSON.stringify({ message: message, branch: B, sha: sha }),
  });
  invalidateCache();
  return (result?.commit?.sha || "?").slice(0, 7);
}

// --- tool implementations -------------------------------------------------------

async function listFiles(prefix) {
  const p = normalizePath(prefix);
  const files = await getAllFiles();
  const entries = files
    .filter((f) => !p || f.path.startsWith(p + "/") || f.path === p)
    .map((f) => f.path + " (" + fmtSize(f.size) + ")");
  return entries.length
    ? entries.slice(0, MAX_LIST).join("\n")
    : "(no files under " + (p || "repo root") + ")";
}

async function readNote(path) {
  return readRawFile(normalizePath(path));
}

// Batch read: up to READ_MANY_MAX notes in one call, fetched in parallel.
// Individual files are capped at READ_TRUNCATE_CHARS to keep the result sane.
async function readMany(paths) {
  const list = (paths || []).map(normalizePath).filter(Boolean).slice(0, READ_MANY_MAX);
  if (!list.length) throw new Error("No paths given");
  const results = await mapPool(list, 10, async (p) => {
    try {
      const content = await readRawFile(p);
      const clipped =
        content.length > READ_TRUNCATE_CHARS
          ? content.slice(0, READ_TRUNCATE_CHARS) + "\n... (truncated at " + READ_TRUNCATE_CHARS + " chars)"
          : content;
      return { path: p, content: clipped };
    } catch (e) {
      return { path: p, error: String(e && e.message ? e.message : e) };
    }
  });
  return results
    .map((r) =>
      r.error
        ? "=== " + r.path + " ===\nERROR: " + r.error
        : "=== " + r.path + " ===\n" + r.content
    )
    .join("\n\n");
}

async function writeNote(path, content, message) {
  path = normalizePath(path);
  let sha;
  try {
    sha = (await getFileWithSha(path)).sha; // exists -> update
  } catch (e) {
    /* does not exist -> create */
  }
  const msg = message || "vault: update " + path;
  const sha7 = sha
    ? await updateContents(path, content, sha, msg)
    : await createContents(path, content, msg);
  return "Committed " + path + " (commit " + sha7 + ").";
}

async function appendNote(path, content, message) {
  path = normalizePath(path);
  let existing = "";
  let sha;
  try {
    const f = await getFileWithSha(path); // read-modify-write; sha makes it safe
    existing = f.content;
    sha = f.sha;
  } catch (e) {
    /* note does not exist -> create it */
  }
  const newContent =
    existing + (existing && !existing.endsWith("\n") ? "\n" : "") + content;
  const msg = message || "vault: append to " + path;
  const sha7 = sha
    ? await updateContents(path, newContent, sha, msg)
    : await createContents(path, newContent, msg);
  return (
    "Appended to " + path + " (commit " + sha7 + "). Note is now " + newContent.length + " characters."
  );
}

async function journalAppend(content, message) {
  const p = todayDailyNotePath();
  // appendNote creates the daily note if it does not exist yet.
  const result = await appendNote(p, content, message || "vault: journal entry");
  return result + "\n(path: " + p + ")";
}

async function deleteNote(path, message) {
  path = normalizePath(path);
  const sha = (await getFileWithSha(path)).sha;
  const sha7 = await deleteContents(path, sha, message || "vault: delete " + path);
  return "Deleted " + path + " (commit " + sha7 + ").";
}

// Forgejo's API has no atomic rename: move = create at new path + delete old.
// This produces TWO commits. Fails if the new path already exists.
async function moveNote(oldPath, newPath, message) {
  oldPath = normalizePath(oldPath);
  newPath = normalizePath(newPath);
  const f = await getFileWithSha(oldPath);
  const msg = message || "vault: move " + oldPath + " -> " + newPath;
  const sha7 = await createContents(newPath, f.content, msg);
  await deleteContents(oldPath, f.sha, msg);
  return (
    "Moved " + oldPath + " to " + newPath +
    " (two commits, latest " + sha7 + "). Folders are created implicitly."
  );
}

// Git has no empty folders; create a _folder.md placeholder inside the folder.
async function createFolder(path, title) {
  const p = normalizePath(path);
  if (!p) throw new Error("Folder path required");
  const folderFile = p + "/_folder.md";
  const body = title ? "# " + title + "\n" : "";
  const sha7 = await createContents(folderFile, body, "vault: create folder " + p);
  return "Created folder " + p + " via " + folderFile + " (commit " + sha7 + ").";
}

async function searchVault(query, limit) {
  const q = query.toLowerCase();
  const cap = Math.max(1, Math.min(Number(limit) || DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT));
  const files = (await getAllFiles()).filter((f) => f.path.endsWith(".md"));
  const targets = files.slice(0, cap);
  const results = await mapPool(targets, 10, async (f) => {
    try {
      return { path: f.path, content: await readRawFile(f.path) };
    } catch (e) {
      return { path: f.path, content: "" };
    }
  });
  const hits = [];
  for (const r of results) {
    r.content.split("\n").forEach((line, i) => {
      if (line.toLowerCase().includes(q)) {
        hits.push(r.path + ":" + (i + 1) + ": " + line.trim().slice(0, 120));
      }
    });
    if (hits.length > 50) break;
  }
  let trailer = "";
  if (files.length > cap) {
    trailer = "\n(searched first " + cap + " of " + files.length + " files; raise 'limit' for more)";
  }
  return (hits.length ? hits.join("\n") : 'No matches for "' + query + '".') + trailer;
}

// Commit history of one note: sha, date, first line of the message.
async function getNoteHistory(path, limit) {
  path = normalizePath(path);
  const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
  const B = await branch();
  const data = await forgejoJson(
    "/api/v1/repos/" + REPO + "/commits?path=" + encodePath(path) +
      "&limit=" + cap + "&sha=" + encodeURIComponent(B)
  );
  const lines = (Array.isArray(data) ? data : []).map((c) =>
    (c.sha || "?").slice(0, 7) + "  " +
    ((c.commit && c.commit.author && c.commit.author.date) || "?") + "  " +
    String((c.commit && c.commit.message) || "").split("\n")[0]
  );
  return lines.length ? lines.join("\n") : "No commits found for " + path + ".";
}

// Vault overview: totals, daily notes per year, top-level folders.
async function vaultStats() {
  const files = await getAllFiles();
  const md = files.filter((f) => f.path.endsWith(".md"));
  const { re, order } = journalRegex();
  const yIdx = order.indexOf("Y") + 1;
  const perYear = {};
  for (const f of files) {
    const m = f.path.match(re);
    if (m) perYear[m[yIdx]] = (perYear[m[yIdx]] || 0) + 1;
  }
  const folders = {};
  for (const f of files) {
    const top = f.path.split("/")[0] || "(root)";
    folders[top] = (folders[top] || 0) + 1;
  }
  const lines = [];
  lines.push("Files: " + files.length + " (markdown: " + md.length + ")");
  lines.push("");
  lines.push("Daily notes per year:");
  const years = Object.keys(perYear).sort();
  for (const y of years) lines.push("  " + y + ": " + perYear[y]);
  lines.push("");
  lines.push("Top-level folders:");
  for (const k of Object.keys(folders).sort()) lines.push("  " + k + ": " + folders[k] + " files");
  return lines.join("\n");
}

// Most recent daily notes, newest first.
async function recentJournal(limit) {
  const cap = Math.max(1, Math.min(Number(limit) || 10, 100));
  const files = await getAllFiles();
  const entries = [];
  for (const f of files) {
    const date = dailyNoteDate(f.path);
    if (date) entries.push({ path: f.path, date: date });
  }
  entries.sort((a, b) => b.date.localeCompare(a.date));
  const top = entries.slice(0, cap);
  return top.length
    ? top.map((e) => e.date + "  " + e.path).join("\n")
    : "No daily notes found (check JOURNAL_TEMPLATE).";
}

// --- tool registry (single source of truth) --------------------------------------
// Adding a tool = adding ONE entry here: {description, schema, run(args)}.

const TOOL_IMPLS = {
  list_files: {
    description: "List all files in the vault, optionally filtered by folder prefix.",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Folder prefix, e.g. 'Journal/'" },
      },
      required: [],
    },
    run: (a) => listFiles(a.path),
  },
  read_note: {
    description: "Read a note's full text from the vault.",
    schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    run: (a) => readNote(a.path),
  },
  read_many: {
    description: "Read up to 50 notes in one call (fetched in parallel).",
    schema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, description: "Note paths to read" },
      },
      required: ["paths"],
    },
    run: (a) => readMany(a.paths),
  },
  write_note: {
    description: "Create or fully replace a note in the vault (one git commit via the Forgejo API).",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        message: { type: "string", description: "Git commit message" },
      },
      required: ["path", "content"],
    },
    run: (a) => writeNote(a.path, a.content, a.message),
  },
  append_note: {
    description:
      "Append text to the end of a note (creates the note if missing). Ideal for append-only journal entries.",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string", description: "Text to append" },
        message: { type: "string", description: "Git commit message" },
      },
      required: ["path", "content"],
    },
    run: (a) => appendNote(a.path, a.content, a.message),
  },
  journal_append: {
    description:
      "Append to today's daily note (timezone-aware, path from JOURNAL_TEMPLATE, created if missing).",
    schema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Text to append" },
        message: { type: "string", description: "Git commit message" },
      },
      required: ["content"],
    },
    run: (a) => journalAppend(a.content, a.message),
  },
  delete_note: {
    description: "Delete a note from the vault (one git commit).",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        message: { type: "string", description: "Git commit message" },
      },
      required: ["path"],
    },
    run: (a) => deleteNote(a.path, a.message),
  },
  move_note: {
    description:
      "Move/rename a note. Forgejo has no atomic rename, so this creates two commits (copy, then delete). Fails if the target path already exists.",
    schema: {
      type: "object",
      properties: {
        old_path: { type: "string" },
        new_path: { type: "string" },
        message: { type: "string", description: "Git commit message" },
      },
      required: ["old_path", "new_path"],
    },
    run: (a) => moveNote(a.old_path, a.new_path, a.message),
  },
  create_folder: {
    description:
      "Create a folder by writing a _folder.md placeholder inside it (git folders only exist once they contain a file).",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Folder path" },
        title: { type: "string", description: "Optional title for the _folder.md" },
      },
      required: ["path"],
    },
    run: (a) => createFolder(a.path, a.title),
  },
  search_vault: {
    description:
      "Search all markdown notes in the vault for a term; returns path:line matches. Reads files in parallel; default 200 files, raise 'limit' up to 500 for wider coverage.",
    schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Max files to read (default 200, max 500)" },
      },
      required: ["query"],
    },
    run: (a) => searchVault(a.query, a.limit),
  },
  get_note_history: {
    description: "Commit history of a note: sha, date, message.",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        limit: { type: "number", description: "Max commits (default 20, max 100)" },
      },
      required: ["path"],
    },
    run: (a) => getNoteHistory(a.path, a.limit),
  },
  vault_stats: {
    description: "Vault overview: file counts, daily notes per year, top-level folder sizes.",
    schema: { type: "object", properties: {}, required: [] },
    run: () => vaultStats(),
  },
  recent_journal: {
    description: "List the most recent daily notes, newest first.",
    schema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many entries (default 10, max 100)" },
      },
      required: [],
    },
    run: (a) => recentJournal(a.limit),
  },
};

// --- JSON-RPC dispatch (stateless Streamable HTTP) -----------------------------

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

async function dispatch(msg) {
  switch (msg.method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(msg.params?.protocolVersion)
          ? msg.params.protocolVersion
          : "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "forgejo-vault-mcp", version: "4.0.0" },
        instructions: MCP_INSTRUCTIONS,
      };
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: Object.entries(TOOL_IMPLS).map(([name, t]) => ({
          name: name,
          description: t.description,
          inputSchema: t.schema,
        })),
      };
    case "tools/call": {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      const tool = TOOL_IMPLS[name];
      if (!tool) {
        return { content: [{ type: "text", text: "Unknown tool: " + name }], isError: true };
      }
      try {
        const text = await tool.run(args);
        return { content: [{ type: "text", text: text }] };
      } catch (e) {
        // Tool execution failure: report inside the result, per MCP spec.
        return {
          content: [{ type: "text", text: "Error: " + String(e?.message || e) }],
          isError: true,
        };
      }
    }
    default:
      throw new Error("Unknown method: " + msg.method);
  }
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id, error: { code: code, message: message } };
}

// Handle one JSON-RPC message; null for notifications (no response expected).
async function handleMessage(msg) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return jsonRpcError(msg?.id ?? null, -32600, "Invalid Request");
  }
  if (msg.id === undefined || msg.id === null) return null; // notification
  try {
    const result = await dispatch(msg);
    return { jsonrpc: "2.0", id: msg.id, result: result };
  } catch (e) {
    const known = String(e?.message || "").startsWith("Unknown method");
    return jsonRpcError(msg.id, known ? -32601 : -32603, String(e?.message || e));
  }
}

// --- Scaleway Serverless Function handler ---------------------------------------
// Event:  { httpMethod, headers, body, isBase64Encoded, path, ... }
// Result: { statusCode, body: string, headers }

export async function handle(event) {
  event = event || {};
  const headers = lowercaseKeys(event.headers || {});
  const proto = headers["mcp-protocol-version"] || "2025-06-18";
  const respond = (statusCode, obj) => ({
    statusCode: statusCode,
    body: obj === undefined ? "" : JSON.stringify(obj),
    headers: { "Content-Type": "application/json", "MCP-Protocol-Version": proto },
  });

  if (!REPO || !TOKEN || !API_KEY) {
    return respond(500, {
      error: "server misconfigured: missing VAULT_REPO, FORGEJO_TOKEN or MCP_API_KEY",
    });
  }

  // Stateless Streamable HTTP: only POST is meaningful.
  const method = (event.httpMethod || event.method || "POST").toUpperCase();
  if (method !== "POST") {
    return { statusCode: 405, body: "", headers: { Allow: "POST" } };
  }

  if (headers["authorization"] !== "Bearer " + API_KEY) {
    return respond(401, { error: "unauthorized" });
  }

  // Body: string, or object if the runtime pre-parsed it; decode if base64.
  let raw = typeof event.body === "string" ? event.body : JSON.stringify(event.body);
  if (event.isBase64Encoded) {
    raw = Buffer.from(raw, "base64").toString("utf8");
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    return respond(400, jsonRpcError(null, -32700, "Parse error"));
  }

  // Defensive batch tolerance (batching was removed in MCP 2025-06-18,
  // but accepting arrays costs nothing and helps older clients).
  if (Array.isArray(payload)) {
    const responses = [];
    for (const m of payload) {
      const r = await handleMessage(m);
      if (r) responses.push(r);
    }
    return responses.length
      ? respond(200, responses)
      : { statusCode: 202, body: "", headers: {} };
  }

  const response = await handleMessage(payload);
  return response ? respond(200, response) : { statusCode: 202, body: "", headers: {} };
}

function lowercaseKeys(h) {
  const out = {};
  for (const k of Object.keys(h)) out[k.toLowerCase()] = String(h[k]);
  return out;
}
