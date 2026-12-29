// Run with: node --test lib/*.test.mjs
// The routes' view of the tree (lib/github.js wired to the tree index), with GitHub's API
// replaced by a fake built from a nested object, so these tests count exactly which GitHub
// calls each step makes. lib/treeIndex.test.mjs covers the index itself.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadRepo, loadRepoTree, loadTree, listFolder, hasFile } from "./github.js";
import { EAGER_TREE_MAX_KB } from "./treeIndex.js";
import { applyListing, dirForQuery } from "./client/tree.ts";
import { buildTree } from "./client/files.ts";

const sha = (s) => createHash("sha1").update(s).digest("hex");

// Builds git tree objects (keyed by sha) from { "name": size | { ...folder } }.
function fakeRepo(spec) {
  const trees = new Map();
  const build = (node, path) => {
    const entries = Object.entries(node).map(([name, value]) => {
      const p = path ? `${path}/${name}` : name;
      if (typeof value === "number") return { path: name, type: "blob", sha: sha(`blob:${p}`), size: value };
      return { path: name, type: "tree", sha: build(value, p) };
    });
    const id = sha(`tree:${path}:${JSON.stringify(entries)}`);
    trees.set(id, entries);
    return id;
  };
  const root = build(spec, "");
  return { trees, root };
}

function recursiveEntries(trees, id, prefix = "") {
  const out = [];
  for (const e of trees.get(id)) {
    const p = prefix ? `${prefix}/${e.path}` : e.path;
    out.push({ ...e, path: p });
    if (e.type === "tree") out.push(...recursiveEntries(trees, e.sha, p));
  }
  return out;
}

let repos;
let calls;
let remaining;
let reset;

beforeEach(() => {
  repos = new Map();
  calls = [];
  remaining = 4000;
  reset = 0;
});

// Each test registers its own owner/repo, since the module caches are shared.
function serve(name, spec, { sizeKb = 100, truncateAbove = Infinity } = {}) {
  const repo = fakeRepo(spec);
  const commit = sha(`commit:${name}`);
  repos.set(name, { ...repo, commit, sizeKb, truncateAbove });
  return commit;
}

globalThis.fetch = async (url) => {
  const u = new URL(url);
  calls.push(u.pathname + u.search);
  remaining -= 1;
  const json = (body, status = 200) => ({
    ok: status < 400,
    status,
    headers: new Map([
      ["x-ratelimit-remaining", String(remaining)],
      ["x-ratelimit-limit", "60"],
      ["x-ratelimit-reset", String(reset)],
    ]),
    json: async () => body,
  });
  const m = u.pathname.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
  const repo = m && repos.get(`${m[1]}/${m[2]}`);
  if (!repo) return json({}, 404);
  const rest = m[3] || "";
  if (rest === "") return json({ owner: { login: m[1] }, name: m[2], default_branch: "main", size: repo.sizeKb, topics: [] });
  if (rest === "/branches") return json([{ name: "main", commit: { sha: repo.commit } }]);
  const t = rest.match(/^\/git\/trees\/([0-9a-f]{40})$/);
  if (t) {
    const id = t[1] === repo.commit ? repo.root : t[1];
    if (!repo.trees.has(id)) return json({}, 404);
    if (u.searchParams.get("recursive")) {
      const all = recursiveEntries(repo.trees, id);
      const truncated = all.length > repo.truncateAbove;
      return json({ sha: id, tree: truncated ? all.slice(0, repo.truncateAbove) : all, truncated });
    }
    return json({ sha: id, tree: repo.trees.get(id), truncated: false });
  }
  return json({}, 404);
};

const treeCalls = () => calls.filter((c) => c.includes("/git/trees/"));
const paths = (files) => files.map((f) => f.path).sort();

const SPEC = {
  "README.md": 10,
  "package.json": 20,
  src: { "index.ts": 30, lib: { "util.ts": 5, deep: { "x.ts": 1 } } },
  docs: { "guide.md": 7 },
  node_modules: { pkg: { "index.js": 1 } },
  assets: { "logo.png": 100 },
};

test("a small repo still loads in one recursive call, complete", async () => {
  const commit = serve("o/small", SPEC);
  const meta = await loadRepo("o", "small");
  assert.equal(meta.sha, commit);
  const tree = await loadRepoTree(meta);
  assert.equal(tree.lazy, false);
  assert.equal(tree.complete, true);
  assert.deepEqual(tree.dirs, []);
  assert.deepEqual(paths(tree.files), ["README.md", "docs/guide.md", "package.json", "src/index.ts", "src/lib/deep/x.ts", "src/lib/util.ts"]);
  assert.deepEqual(treeCalls(), [`/repos/o/small/git/trees/${commit}?recursive=1`]);
});

test("a huge repo opens with its root folder in one non-recursive call", async () => {
  const commit = serve("o/huge", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const tree = await loadRepoTree(await loadRepo("o", "huge"));
  assert.equal(tree.lazy, true);
  assert.equal(tree.complete, false);
  assert.deepEqual(paths(tree.files), ["README.md", "package.json"]);
  // node_modules is never listed; assets is (it is a folder, its images are filtered).
  assert.deepEqual(tree.dirs.map((d) => d.path).sort(), ["assets", "docs", "src"]);
  assert.deepEqual(treeCalls(), [`/repos/o/huge/git/trees/${commit}`]);
  // The other routes see the same tree without new calls.
  calls = [];
  assert.equal((await loadTree("o", "huge", commit)).files.length, 2);
  assert.deepEqual(calls, []);
});

test("a repo whose recursive tree GitHub truncates falls back to lazy loading", async () => {
  const commit = serve("o/trunc", SPEC, { truncateAbove: 5 });
  const tree = await loadRepoTree(await loadRepo("o", "trunc"));
  assert.equal(tree.lazy, true);
  assert.deepEqual(paths(tree.files), ["README.md", "package.json"]);
  assert.deepEqual(treeCalls(), [`/repos/o/trunc/git/trees/${commit}?recursive=1`, `/repos/o/trunc/git/trees/${commit}`]);
});

test("a deep folder that is not known yet is reached by listing the folders above it", async () => {
  const commit = serve("o/walk", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  await loadRepoTree(await loadRepo("o", "walk"));
  calls = [];
  const listing = await listFolder("o", "walk", commit, "src/lib/deep");
  // src and src/lib are listed to find the folder, then the folder itself.
  assert.equal(treeCalls().length, 3);
  assert.deepEqual(paths(listing.files), ["src/lib/deep/x.ts"]);
  assert.ok(listing.indexId);
  // Listed once, the folder is served from the index.
  calls = [];
  await listFolder("o", "walk", commit, "src/lib/deep");
  assert.deepEqual(calls, []);
  await assert.rejects(listFolder("o", "walk", commit, "src/nope"), /not found/);
  await assert.rejects(listFolder("o", "walk", commit, "../etc"), /Invalid folder/);
  await assert.rejects(listFolder("o", "walk", commit, "node_modules/pkg"), /not found/);
});

test("hasFile finds files in folders that are not listed yet, and only real ones", async () => {
  const commit = serve("o/has", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  await loadRepoTree(await loadRepo("o", "has"));
  assert.equal(await hasFile("o", "has", commit, "src/lib/deep/x.ts"), true);
  assert.equal(await hasFile("o", "has", commit, "src/lib/deep/missing.ts"), false);
  assert.equal(await hasFile("o", "has", commit, "README.md"), true);
  assert.equal(await hasFile("o", "has", commit, "../README.md"), false);
  assert.equal(await hasFile("o", "has", commit, "node_modules/pkg/index.js"), false);
  assert.equal(await hasFile("o", "has", commit, "assets/logo.png"), false);
});

test("once GitHub says no calls are left, folders and files get the reset time without a call", async () => {
  const commit = serve("o/rate", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  // The repo, its branches and its root folder use the last 3 calls.
  remaining = 3;
  reset = Math.floor(Date.now() / 1000) + 900;
  await loadRepoTree(await loadRepo("o", "rate"));
  calls = [];
  await assert.rejects(listFolder("o", "rate", commit, "docs"), (err) => err.status === 429 && /resets at \d\d:\d\d UTC/.test(err.message));
  await assert.rejects(hasFile("o", "rate", commit, "src/index.ts"), (err) => err.status === 429);
  assert.deepEqual(calls, []);
  // What was listed before still opens: README.md is in the root listing.
  assert.equal(await hasFile("o", "rate", commit, "README.md"), true);
  // Once the reset time has passed, calls go out again.
  remaining = 4000;
  const realNow = Date.now;
  Date.now = () => (reset + 1) * 1000;
  try {
    assert.deepEqual(paths((await listFolder("o", "rate", commit, "docs")).files), ["docs/guide.md"]);
  } finally {
    Date.now = realNow;
  }
  assert.equal(treeCalls().length, 1);
});

// ---- Client helpers ---------------------------------------------------------

test("applyListing adds a folder's files and its subfolders, and settles the folder", () => {
  const start = { files: [{ path: "README.md", size: 1 }], dirs: [{ path: "src" }, { path: "docs" }] };
  const docs = applyListing(start, { path: "docs", files: [{ path: "docs/a.md", size: 1 }], dirs: [{ path: "docs/img" }] });
  assert.deepEqual(paths(docs.files), ["README.md", "docs/a.md"]);
  assert.deepEqual(docs.dirs.map((d) => d.path), ["src", "docs/img"]);
  // Re-applying the same listing changes nothing.
  assert.equal(applyListing(docs, { path: "docs", files: [{ path: "docs/a.md", size: 1 }], dirs: [{ path: "docs/img" }] }), docs);
});

test("a folder listed before its parent (a file opened from a link) isn't pending again", () => {
  let tree = { files: [], dirs: [{ path: "src" }] };
  tree = applyListing(tree, { path: "src/lib", files: [{ path: "src/lib/x.ts", size: 1 }], dirs: [] });
  tree = applyListing(tree, { path: "src", files: [{ path: "src/a.ts", size: 1 }], dirs: [{ path: "src/lib" }, { path: "src/gen" }] });
  assert.deepEqual(tree.dirs.map((d) => d.path), ["src/gen"]);
  assert.deepEqual(paths(tree.files), ["src/a.ts", "src/lib/x.ts"]);
});

test("a path typed in a search names the pending folder to list", () => {
  const dirs = [{ path: "drivers" }, { path: "arch/x86" }];
  assert.equal(dirForQuery("drivers/net/e1000", dirs), "drivers");
  assert.equal(dirForQuery("Arch/X86/", dirs), "arch/x86");
  assert.equal(dirForQuery("arch/x86/kernel/smp.c", dirs), "arch/x86");
  assert.equal(dirForQuery("e1000_main", dirs), null);
  assert.equal(dirForQuery("docs/x", dirs), null);
});

test("buildTree shows pending folders and builds the same tree as before for files", () => {
  const files = [
    { path: "b.ts", size: 1 },
    { path: "src/a.ts", size: 1 },
    { path: "src/lib/c.ts", size: 1 },
  ];
  const tree = buildTree(files, [{ path: "drivers" }, { path: "src/gen" }]);
  assert.deepEqual(
    tree.map((n) => [n.path, !!n.children, !!n.pending]),
    [["drivers", true, true], ["src", true, false], ["b.ts", false, false]],
  );
  const src = tree.find((n) => n.path === "src");
  assert.deepEqual(src.children.map((n) => n.path), ["src/gen", "src/lib", "src/a.ts"]);
  assert.deepEqual(buildTree(files).map((n) => n.path), ["src", "b.ts"]);
});
