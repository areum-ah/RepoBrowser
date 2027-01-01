// One owner for the file tree of each repo@commit.
//
// A TreeIndex holds everything this server knows about one commit's tree: which folders are
// listed and what is in them. It is the only place tree state lives, so nothing can expire
// on its own and leave the tree half-known.
//
// - Its mode is fixed when it is created: "complete" (the recursive tree came back whole, so
//   every folder is listed up front and nothing ever calls GitHub for it again) or "lazy" (a
//   huge repo: folders are listed one level at a time, when someone opens them).
// - A commit never changes, so whatever the index knows stays true. Losing it (eviction, a
//   restart, another server instance) only costs GitHub calls: any folder or file is found
//   again by listing the folders on its path. A file the browser was shown can only be
//   missing if GitHub itself says so.
// - Memory is bounded by entries (files and folders), not by objects: each index has a cap,
//   and the registry evicts the least recently used indexes past a total.
//
// GitHub is reached through `api`, so tests can count every call:
//   api.repoSize(owner, repo) -> GitHub's `size` in KB
//   api.tree(owner, repo, treeSha, recursive) -> { tree: [{ path, type, sha, size }], truncated }

import { createHash, randomUUID } from "node:crypto";

// Above this size (GitHub's `size`, in KB) a repo is lazy without trying the recursive tree,
// which is slow for huge repos and truncated past 100,000 entries anyway.
export const EAGER_TREE_MAX_KB = 500_000;

// About 15 trees the size of torvalds/linux (100,000 entries each) in total, and at most 3
// per index. An entry is a file or folder name with a size or sha, around 100 bytes.
const MAX_ENTRIES = 1_500_000;
const MAX_INDEX_ENTRIES = 300_000;

const notFound = (what) => Object.assign(new Error(`${what} not found in this commit`), { status: 404 });

function dirname(path) {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function basename(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function isSafePath(path) {
  return typeof path === "string" && !path.startsWith("/") && !path.endsWith("/") && !path.split("/").some((p) => p === "" || p === "." || p === "..");
}

// One folder's entries, as GitHub lists them, minus what the app never shows.
function toListing(path, entries, isFile, isDir) {
  const files = new Map();
  const dirs = new Map();
  for (const e of entries) {
    const full = path ? `${path}/${e.path}` : e.path;
    if (e.type === "blob" && isFile(full, e.size)) files.set(e.path, e.size);
    else if (e.type === "tree" && isDir(full)) dirs.set(e.path, e.sha);
  }
  return { files, dirs };
}

const listingSize = (listing) => listing.files.size + listing.dirs.size;

class TreeIndex {
  constructor({ owner, repo, sha, api, isFile, isDir, maxEntries, onGrow }) {
    Object.assign(this, { owner, repo, sha, api, isFile, isDir, maxEntries, onGrow });
    this.id = randomUUID();
    this.mode = "lazy";
    // path -> { sha, listing: { files: Map(name -> size), dirs: Map(name -> sha) } | null }
    this.folders = new Map([["", { sha, listing: null }]]);
    this.entries = 1;
    this.pending = new Map();
    this.cached = null;
  }

  size() {
    return this.entries;
  }

  // Fills every folder from one recursive answer. Returns false (and keeps nothing) when the
  // answer was truncated or is bigger than the cap.
  loadComplete(answer) {
    if (answer.truncated || answer.tree.length + 1 > this.maxEntries) return false;
    const byFolder = new Map([["", []]]);
    for (const e of answer.tree) {
      const parent = dirname(e.path);
      if (!byFolder.has(parent)) byFolder.set(parent, []);
      byFolder.get(parent).push({ ...e, path: basename(e.path) });
      if (e.type === "tree" && !byFolder.has(e.path)) byFolder.set(e.path, []);
    }
    const shas = new Map([["", this.sha]]);
    for (const e of answer.tree) if (e.type === "tree") shas.set(e.path, e.sha);
    this.folders = new Map();
    this.entries = 0;
    for (const [path, entries] of byFolder) {
      if (!shas.has(path) || (path !== "" && !this.isDir(path))) continue;
      const listing = toListing(path, entries, this.isFile, this.isDir);
      this.folders.set(path, { sha: shas.get(path), listing });
      this.entries += 1 + listingSize(listing);
    }
    this.mode = "complete";
    return true;
  }

  // The record of a folder, finding its sha in the parent's listing when needed.
  async record(path) {
    const known = this.folders.get(path);
    if (known) return known;
    if (path === "") {
      // Only after a reset dropped the root; its sha is the commit itself.
      const root = { sha: this.sha, listing: null };
      this.folders.set("", root);
      return root;
    }
    if (this.mode === "complete") throw notFound(`Folder ${path}`);
    const parent = await this.listed(dirname(path));
    const sha = parent.listing.dirs.get(basename(path));
    if (!sha) throw notFound(`Folder ${path}`);
    const rec = this.folders.get(path) ?? { sha, listing: null };
    if (!this.folders.has(path)) {
      this.folders.set(path, rec);
      this.entries += 1;
    }
    return rec;
  }

  // The folder's record with its listing, listing it (and the folders above it) if needed.
  // Concurrent calls for one folder share one GitHub call.
  async listed(path) {
    const rec = await this.record(path);
    if (rec.listing) return rec;
    if (!this.pending.has(path)) {
      const job = (async () => {
        const answer = await this.api.tree(this.owner, this.repo, rec.sha, false);
        const listing = toListing(path, answer.tree, this.isFile, this.isDir);
        const size = listingSize(listing);
        if (size + 1 > this.maxEntries) {
          throw Object.assign(new Error(`Folder ${path || "/"} has too many entries to list (${size})`), { status: 413 });
        }
        // Past the cap, forget what was listed before (it can always be listed again) rather
        // than grow. The folder being listed keeps its record.
        if (this.entries + size > this.maxEntries) this.reset();
        rec.listing = listing;
        if (this.folders.get(path) !== rec) {
          this.folders.set(path, rec);
          this.entries += 1;
        }
        this.entries += size;
        this.cached = null;
        this.onGrow(this);
        return rec;
      })();
      this.pending.set(path, job);
      job.then(
        () => this.pending.delete(path),
        () => this.pending.delete(path),
      );
    }
    return this.pending.get(path);
  }

  reset() {
    this.folders = new Map();
    this.entries = 0;
    this.cached = null;
  }

  // One folder's files and subfolders: { path, files: [{ path, size }], dirs: [{ path }] }.
  async listFolder(path) {
    if (path !== "" && !isSafePath(path)) throw Object.assign(new Error("Invalid folder"), { status: 400 });
    const { listing } = await this.listed(path);
    const full = (name) => (path ? `${path}/${name}` : name);
    return {
      path,
      files: [...listing.files].map(([name, size]) => ({ path: full(name), size })),
      dirs: [...listing.dirs.keys()].map((name) => ({ path: full(name) })),
    };
  }

  // Whether `path` is a file this app serves in this commit, listing its folder if needed.
  async hasFile(path) {
    if (!isSafePath(path)) return false;
    try {
      const { listing } = await this.listed(dirname(path));
      return listing.files.has(basename(path));
    } catch (err) {
      if (err.status === 404) return false;
      throw err;
    }
  }

  // Folders whose own entries are listed, and the folders found inside them that are not
  // listed yet. A browser needs both: a folder that holds files is not necessarily listed
  // (a file may have been reached through a deeper folder), so it can't be guessed.
  folderState() {
    const listed = [];
    const pending = [];
    for (const [path, rec] of this.folders) {
      if (!rec.listing) continue;
      listed.push(path);
      for (const name of rec.listing.dirs.keys()) {
        const child = path ? `${path}/${name}` : name;
        if (!this.folders.get(child)?.listing) pending.push(child);
      }
    }
    return { listed: listed.sort(), pending: [...new Set(pending)].sort() };
  }

  // Folders this index knows of (listed or not), for tests and tools.
  knownFolders() {
    const out = new Set();
    for (const [path, rec] of this.folders) {
      out.add(path);
      if (rec.listing) for (const name of rec.listing.dirs.keys()) out.add(path ? `${path}/${name}` : name);
    }
    return [...out];
  }

  // What analysis routes (graph, scan, chat) read: every file of a complete tree, or the files
  // listed so far in a lazy one, with `complete: false` so the UI can say it is partial.
  snapshot() {
    if (this.cached) return this.cached;
    const files = [];
    let unlisted = 0;
    for (const [path, rec] of this.folders) {
      if (!rec.listing) {
        unlisted++;
        continue;
      }
      for (const [name, size] of rec.listing.files) files.push({ path: path ? `${path}/${name}` : name, size });
      for (const name of rec.listing.dirs.keys()) {
        const child = path ? `${path}/${name}` : name;
        if (!this.folders.get(child)?.listing) unlisted++;
      }
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const complete = this.mode === "complete" || unlisted === 0;
    // For a partial tree, a fingerprint of exactly which files it holds, so results computed
    // from it (scan, summary, graph) can be cached for that view and never for the full tree.
    const fingerprint = complete ? null : createHash("sha1").update(files.map((f) => f.path).join("\n")).digest("hex").slice(0, 16);
    this.cached = { files, complete, fingerprint };
    return this.cached;
  }
}

// All indexes of this server process. options: api (above), isFile(path, size) and
// isDir(path) to leave out what the app never shows, maxEntries for all indexes together
// and maxIndexEntries for one.
export function createTreeRegistry({
  api,
  isFile = () => true,
  isDir = () => true,
  maxEntries = MAX_ENTRIES,
  maxIndexEntries = Math.min(MAX_INDEX_ENTRIES, maxEntries),
} = {}) {
  // key -> index, least recently used first.
  const indexes = new Map();
  const creating = new Map();
  let evictions = 0;

  const total = () => {
    let n = 0;
    for (const index of indexes.values()) n += index.size();
    return n;
  };

  // Evicts the least recently used indexes, never the one in use, until the total fits.
  const enforce = (inUse) => {
    let n = total();
    for (const [key, index] of indexes) {
      if (n <= maxEntries) break;
      if (index === inUse) continue;
      indexes.delete(key);
      n -= index.size();
      evictions++;
    }
  };

  const touch = (key, index) => {
    indexes.delete(key);
    indexes.set(key, index);
  };

  async function create(owner, repo, sha, hint) {
    const index = new TreeIndex({ owner, repo, sha, api, isFile, isDir, maxEntries: maxIndexEntries, onGrow: enforce });
    const sizeKb = typeof hint === "number" ? hint : await api.repoSize(owner, repo);
    if (!(sizeKb > EAGER_TREE_MAX_KB) && index.loadComplete(await api.tree(owner, repo, sha, true))) return index;
    // Huge, or truncated: start from the root folder alone.
    await index.listed("");
    return index;
  }

  return {
    // The index for owner/repo@sha, created on first use. Concurrent first uses share one.
    // sizeKb (optional): GitHub's size for the repo, when the caller already has it.
    async open(owner, repo, sha, { sizeKb } = {}) {
      const key = `${owner}/${repo}@${sha}`.toLowerCase();
      const existing = indexes.get(key);
      if (existing) {
        touch(key, existing);
        return existing;
      }
      if (!creating.has(key)) {
        const job = create(owner, repo, sha, sizeKb).then((index) => {
          touch(key, index);
          enforce(index);
          return index;
        });
        creating.set(key, job);
        job.then(
          () => creating.delete(key),
          () => creating.delete(key),
        );
      }
      return creating.get(key);
    },
    stats() {
      return { indexes: indexes.size, entries: total(), evictions };
    },
  };
}

// --- GitHub's rate limit, per credential ------------------------------------------------

// GitHub counts calls per credential (the server's token, or the server's IP without one),
// and every answer says how many are left and when the count resets. The governor keeps the
// latest answer per credential and refuses to call GitHub once none are left, with the time
// they come back, instead of spending a call to learn the same thing.
export function createGovernor({ now = () => Date.now() } = {}) {
  const state = new Map();
  return {
    record(credential, headers) {
      const remaining = headers?.get?.("x-ratelimit-remaining");
      if (remaining == null || remaining === "") return;
      state.set(credential, { remaining: Number(remaining), reset: Number(headers.get("x-ratelimit-reset")) || 0 });
    },
    check(credential) {
      const s = state.get(credential);
      if (!s || s.remaining > 0) return;
      if (now() >= s.reset * 1000) {
        state.delete(credential);
        return;
      }
      const at = new Date(s.reset * 1000).toISOString().slice(11, 16);
      throw Object.assign(new Error(`GitHub API limit reached; it resets at ${at} UTC. Adding GITHUB_TOKEN raises it.`), { status: 429 });
    },
    state(credential) {
      return state.get(credential) ?? null;
    },
  };
}
