import { sharedCache } from "./cache.js";
import { isAnalyzableFile, analyzeRepoLanguages, isExcludedDir } from "./fileFilter.js";
import { createTreeRegistry, createGovernor, isSafePath } from "./treeIndex.js";

const repoCache = sharedCache("repo", { max: 50, ttl: 10 * 60 * 1000 });
const fileCache = sharedCache("file", { max: 3000, ttl: 60 * 60 * 1000 });

export { isSafePath };

function hasToken() {
  const token = process.env.GITHUB_TOKEN;
  return Boolean(token && !token.startsWith("your_github_token"));
}

function githubHeaders() {
  const headers = { Accept: "application/vnd.github+json" };
  if (hasToken()) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

// GitHub counts API calls per credential: this server's token, or this server's address
// without one. Every visitor's requests go out with that one credential.
const credential = () => (hasToken() ? "token" : "anonymous");

// Both live for the life of this server process, parked on globalThis so a dev-server hot
// reload keeps them. Nothing else holds tree state or rate-limit state.
const shared = (globalThis.__repoBrowserTree ??= {});
const governor = (shared.governor ??= createGovernor());

async function gh(path) {
  governor.check(credential());
  const res = await fetch(`https://api.github.com${path}`, { headers: githubHeaders() });
  governor.record(credential(), res.headers);
  if (!res.ok) {
    if (res.status === 404) throw Object.assign(new Error("Repository or ref not found (private repos need GITHUB_TOKEN)"), { status: 404 });
    if (res.status === 403 || res.status === 429) {
      throw Object.assign(new Error("GitHub rate limit reached. Add GITHUB_TOKEN to .env to raise it."), { status: 429 });
    }
    throw new Error(`GitHub API error ${res.status}`);
  }
  return res.json();
}

export function parseRepoUrl(input) {
  const trimmed = (input || "").trim().replace(/\.git$/, "");
  const match =
    trimmed.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)(?:\/tree\/(.+))?/) ||
    trimmed.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!match) return null;
  return { owner: match[1], repo: match[2], ref: match[3]?.replace(/\/$/, "") };
}

export function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

// Resolves a repo + optional ref to an immutable commit sha, along with
// metadata and branches. Everything downstream is keyed by that sha.
export async function loadRepo(owner, repo, ref) {
  const key = `${owner}/${repo}@${ref || ""}`.toLowerCase();
  return repoCache.wrap(key, async () => {
    const [info, branches] = await Promise.all([
      gh(`/repos/${owner}/${repo}`),
      gh(`/repos/${owner}/${repo}/branches?per_page=100`).catch(() => []),
    ]);
    const selectedRef = ref || info.default_branch;
    let sha = branches.find((b) => b.name === selectedRef)?.commit?.sha;
    if (!sha) {
      const commit = await gh(`/repos/${owner}/${repo}/commits/${encodeURIComponent(selectedRef)}`);
      sha = commit.sha;
    }
    return {
      owner: info.owner.login,
      repo: info.name,
      ref: selectedRef,
      sha,
      defaultBranch: info.default_branch,
      branches: branches.map((b) => b.name),
      description: info.description,
      stars: info.stargazers_count,
      forks: info.forks_count,
      openIssues: info.open_issues_count,
      license: info.license?.spdx_id || null,
      homepage: info.homepage || null,
      topics: info.topics || [],
      updatedAt: info.pushed_at || info.updated_at,
      sizeKb: info.size,
    };
  });
}

// ---- File tree -------------------------------------------------------------
// One index per repo@commit owns the tree (lib/treeIndex.js). A small repo is complete from
// one recursive call; a huge one starts with its root folder and lists folders as people open
// them. Analysis routes read what the index knows; opening a file lists its folder if needed.

const registry = (shared.registry ??= createTreeRegistry({
  api: {
    repoSize: async (owner, repo) => (await gh(`/repos/${owner}/${repo}`)).size,
    tree: async (owner, repo, treeSha, recursive) => {
      const res = await gh(`/repos/${owner}/${repo}/git/trees/${treeSha}${recursive ? "?recursive=1" : ""}`);
      return { tree: res.tree, truncated: Boolean(res.truncated) };
    },
  },
  isFile: isAnalyzableFile,
  isDir: (path) => !isExcludedDir(path),
}));

// sizeKb: GitHub's size for the repo when the caller has it, which saves a call.
export function treeIndex(owner, repo, sha, sizeKb) {
  return registry.open(owner, repo, sha, { sizeKb });
}

// The file tree of a commit: `{ files, truncated, complete, lazy, analysis }`. For a huge repo,
// `files` are the ones listed so far and `complete` is false. A truncated answer from GitHub
// is never kept (that repo is listed folder by folder instead), so `truncated` stays false.
export async function loadTree(owner, repo, sha) {
  const index = await treeIndex(owner, repo, sha);
  const { files, complete, fingerprint } = index.snapshot();
  return { files, truncated: false, complete, fingerprint, lazy: index.mode === "lazy", analysis: analyzeRepoLanguages(files) };
}

// The cache key for a result computed from a tree (scan, summary, graph). A complete tree uses
// the commit's key, shared by everyone. A partial one (a huge repo where only some folders are
// listed) gets a key of its own for exactly the files it holds, so a result from part of the
// tree is never served as the result for the whole commit, or for a different part.
export function analysisKey(owner, repo, sha, tree) {
  const key = `${owner}/${repo}@${sha}`;
  return tree.complete ? key : `${key}#partial:${tree.fingerprint}`;
}

// The tree for the repo route: all of it for a complete repo, or the root folder of a huge one
// with the folders still to list.
export async function loadRepoTree({ owner, repo, sha, sizeKb }) {
  const index = await treeIndex(owner, repo, sha, sizeKb);
  const tree = await loadTree(owner, repo, sha);
  if (index.mode === "complete") return { ...tree, indexId: index.id, dirs: [], listed: [] };
  await index.listFolder("");
  // Everything listed so far (by anyone), with which folders are listed and which are still to
  // list, so a browser never has to guess that from the files.
  const { listed, pending } = index.folderState();
  const { files, complete, fingerprint } = index.snapshot();
  return {
    ...tree,
    files,
    complete,
    fingerprint,
    analysis: analyzeRepoLanguages(files),
    indexId: index.id,
    listed,
    dirs: pending.map((path) => ({ path })),
  };
}

// One folder: { path, files, dirs, indexId }. Folders above it are listed first if needed.
export async function listFolder(owner, repo, sha, path) {
  const index = await treeIndex(owner, repo, sha);
  return { ...(await index.listFolder(path)), indexId: index.id };
}

// Whether `path` is a file the app serves in this commit. In a huge repo the file's folder
// (and the ones above it) are listed if they aren't yet, so a file shown in the browser opens
// even after this server forgot it or restarted.
export async function hasFile(owner, repo, sha, path) {
  if (!path || !isSafePath(path)) return false;
  return (await treeIndex(owner, repo, sha)).hasFile(path);
}

export async function loadFile(owner, repo, sha, path) {
  return fileCache.wrap(`${owner}/${repo}@${sha}:${path}`, async () => {
    const { Authorization } = githubHeaders();
    const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${encodePath(path)}`, {
      headers: Authorization ? { Authorization } : {},
    });
    if (!res.ok) throw new Error(`Could not fetch ${path} (${res.status})`);
    return res.text();
  });
}

// Fetches many files with bounded concurrency. Failed files are skipped.
export async function loadFiles(owner, repo, sha, paths, concurrency = 12) {
  const result = new Map();
  let index = 0;
  async function worker() {
    while (index < paths.length) {
      const path = paths[index++];
      try {
        result.set(path, await loadFile(owner, repo, sha, path));
      } catch {}
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, worker));
  return result;
}

const CODE_EXTENSIONS = new Set([
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "vue", "svelte", "py", "java", "kt", "kts", "scala",
  "go", "rs", "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "php", "rb", "swift", "dart", "lua",
  "sh", "bash", "sql", "ex", "exs", "erl", "hs", "ml", "clj", "r", "m", "zig",
]);

export function isCodeFile(path) {
  return CODE_EXTENSIONS.has(path.split(".").pop()?.toLowerCase());
}

export function withLineNumbers(content, maxChars = 120000) {
  const text = content.length > maxChars ? content.slice(0, maxChars) : content;
  return text
    .split("\n")
    .map((line, i) => `${i + 1}| ${line}`)
    .join("\n");
}

// Parses a request body of the shape { owner, repo, sha } and validates it.
export function repoParams(body) {
  const { owner, repo, sha } = body || {};
  const valid = /^[\w.-]+$/;
  if (!valid.test(owner || "") || !valid.test(repo || "") || !/^[0-9a-f]{40}$/i.test(sha || "")) {
    throw Object.assign(new Error("Missing or invalid owner/repo/sha"), { status: 400 });
  }
  return { owner, repo, sha };
}
