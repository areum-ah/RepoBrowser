// Run with: npm test (node --test "lib/*.test.mjs")
//
// The tree index is tested against a fake GitHub that serves git tree objects from a generated
// repository and counts every call, so each test knows exactly what reached GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createTreeRegistry, createGovernor, EAGER_TREE_MAX_KB } from "./treeIndex.js";

const hash = (s) => createHash("sha1").update(s).digest("hex");

// Builds git tree objects (keyed by sha) from { name: size | { ...folder } }.
function fakeRepo(spec) {
  const trees = new Map();
  const build = (node, path) => {
    const entries = Object.entries(node).map(([name, value]) => {
      const p = path ? `${path}/${name}` : name;
      if (typeof value === "number") return { path: name, type: "blob", sha: hash(`blob:${p}`), size: value };
      return { path: name, type: "tree", sha: build(value, p) };
    });
    const id = hash(`tree:${path}:${JSON.stringify(entries)}`);
    trees.set(id, entries);
    return id;
  };
  return { trees, root: build(spec, "") };
}

// A deterministic deep repository: `folders` folders spread over `depth` levels, each with a
// few files, so most files sit several folders down.
function generated(folders, depth = 6, filesPerFolder = 4) {
  let seed = folders * 31 + depth;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const root = {};
  const all = [root];
  const levels = [[root]];
  for (let i = 0; i < folders; i++) {
    const level = 1 + rand(depth);
    const parents = levels[level - 1] ?? levels[0];
    const parent = parents[rand(parents.length)];
    const folder = {};
    parent[`d${i}`] = folder;
    (levels[level] ??= []).push(folder);
    all.push(folder);
  }
  all.forEach((folder, i) => {
    for (let k = 0; k < filesPerFolder; k++) folder[`f${i}_${k}.ts`] = 10 + k;
  });
  return root;
}

// A fake GitHub API. `truncateAbove` makes recursive answers truncated like GitHub's.
function fakeGithub() {
  const repos = new Map();
  const calls = [];
  const api = {
    calls,
    serve(name, spec, { sizeKb = 100, truncateAbove = Infinity } = {}) {
      const repo = fakeRepo(spec);
      const commit = hash(`commit:${name}`);
      repos.set(name, { ...repo, commit, sizeKb, truncateAbove });
      return commit;
    },
    async repoSize(owner, repo) {
      calls.push(`size ${owner}/${repo}`);
      const r = repos.get(`${owner}/${repo}`);
      if (!r) throw Object.assign(new Error("Repository or ref not found"), { status: 404 });
      return r.sizeKb;
    },
    async tree(owner, repo, treeSha, recursive) {
      calls.push(`tree ${owner}/${repo} ${treeSha.slice(0, 7)}${recursive ? " recursive" : ""}`);
      const r = repos.get(`${owner}/${repo}`);
      const id = treeSha === r?.commit ? r.root : treeSha;
      if (!r || !r.trees.has(id)) throw Object.assign(new Error("Not found"), { status: 404 });
      if (!recursive) return { tree: r.trees.get(id), truncated: false };
      const all = [];
      const walk = (tid, prefix) => {
        for (const e of r.trees.get(tid)) {
          const p = prefix ? `${prefix}/${e.path}` : e.path;
          all.push({ ...e, path: p });
          if (e.type === "tree") walk(e.sha, p);
        }
      };
      walk(id, "");
      const truncated = all.length > r.truncateAbove;
      return { tree: truncated ? all.slice(0, r.truncateAbove) : all, truncated };
    },
  };
  return api;
}

// --- eviction and restarts: written first, since a visible file must never 404 ---------

test("a file the browser was shown always opens, across evictions and server restarts", async () => {
  const github = fakeGithub();
  const big = github.serve("o/big", generated(1500), { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const others = [1, 2, 3].map((i) => [`o/other${i}`, github.serve(`o/other${i}`, generated(800), { sizeKb: EAGER_TREE_MAX_KB + 1 })]);
  // Small enough that browsing the other repos evicts the big one again and again.
  const limits = { maxEntries: 2_500, maxIndexEntries: 1_500 };
  let registry = createTreeRegistry({ api: github, ...limits });

  // What one browser has been shown: folders it can open and files it can click.
  const shownFolders = [""];
  const shownFiles = [];
  const show = (listing) => {
    for (const d of listing.dirs) shownFolders.push(d.path);
    for (const f of listing.files) shownFiles.push(f.path);
  };
  let seed = 5;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };

  let evictions = 0;
  let restarts = 0;
  for (let step = 0; step < 600; step++) {
    const roll = rand(10);
    if (roll === 0) {
      // Server restart (or another instance): everything in memory is gone.
      evictions += registry.stats().evictions;
      registry = createTreeRegistry({ api: github, ...limits });
      restarts++;
    } else if (roll <= 2) {
      // Someone else browses other big repos, which pushes this one out.
      const [name, commit] = others[rand(others.length)];
      const [owner, repo] = name.split("/");
      const index = await registry.open(owner, repo, commit);
      for (let k = 0; k < 20; k++) {
        const known = index.knownFolders();
        await index.listFolder(known[rand(known.length)]);
      }
    } else if (roll <= 6 || shownFiles.length === 0) {
      // This browser opens a folder it was shown.
      const index = await registry.open("o", "big", big);
      show(await index.listFolder(shownFolders[rand(shownFolders.length)]));
    } else {
      // This browser opens a file it was shown, possibly long ago.
      const path = shownFiles[rand(shownFiles.length)];
      const index = await registry.open("o", "big", big);
      assert.ok(await index.hasFile(path), `step ${step}: ${path} was shown but did not open`);
    }
    // Memory stays bounded whatever happens.
    assert.ok(registry.stats().entries <= limits.maxEntries, `step ${step}: ${registry.stats().entries} entries`);
  }
  evictions += registry.stats().evictions;
  assert.ok(evictions > 10, `${evictions} evictions`);
  assert.ok(restarts > 10, `${restarts} restarts`);
  assert.ok(shownFiles.length > 200, `${shownFiles.length} files shown`);
  // And every file ever shown opens at the end too, from a cold server.
  const cold = await createTreeRegistry({ api: github, ...limits }).open("o", "big", big);
  for (const path of shownFiles) assert.ok(await cold.hasFile(path), path);
});

test("a file that does not exist is not found, and neither is one in a folder that does not exist", async () => {
  const github = fakeGithub();
  const commit = github.serve("o/big", { src: { "a.ts": 1 } }, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const index = await createTreeRegistry({ api: github }).open("o", "big", commit);
  assert.equal(await index.hasFile("src/a.ts"), true);
  assert.equal(await index.hasFile("src/b.ts"), false);
  assert.equal(await index.hasFile("nope/a.ts"), false);
  assert.equal(await index.hasFile("src/a.ts/x"), false);
  await assert.rejects(index.listFolder("nope"), /not found/i);
});

// --- one owner, fixed mode: small repos are never affected ------------------------------

test("a small repo loads complete in one call, and folder requests never make it partial", async () => {
  const github = fakeGithub();
  const commit = github.serve("o/small", { "README.md": 1, src: { lib: { "a.ts": 2 } }, docs: { "b.md": 3 } });
  const lazyRepo = github.serve("o/big", generated(200), { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const registry = createTreeRegistry({ api: github });
  const index = await registry.open("o", "small", commit);
  assert.equal(index.mode, "complete");
  const before = index.snapshot();
  assert.deepEqual(before.files.map((f) => f.path).sort(), ["README.md", "docs/b.md", "src/lib/a.ts"]);
  assert.equal(before.complete, true);
  // Folder requests and other people's lazy browsing don't touch it or call GitHub for it.
  const callsBefore = github.calls.filter((c) => c.includes("o/small")).length;
  await (await registry.open("o", "small", commit)).listFolder("src");
  await (await registry.open("o", "small", commit)).listFolder("src/lib");
  const big = await registry.open("o", "big", lazyRepo);
  await big.listFolder("");
  assert.equal(github.calls.filter((c) => c.includes("o/small")).length, callsBefore);
  assert.deepEqual(index.snapshot(), before);
  assert.equal((await registry.open("o", "small", commit)).mode, "complete");
});

test("a repo whose recursive tree comes back truncated is lazy from the start", async () => {
  const github = fakeGithub();
  const commit = github.serve("o/wide", generated(300), { truncateAbove: 100 });
  const index = await createTreeRegistry({ api: github }).open("o", "wide", commit);
  assert.equal(index.mode, "lazy");
  // Nothing from the truncated answer is kept: the root is listed one level, and the
  // snapshot says it is partial.
  const snap = index.snapshot();
  assert.equal(snap.complete, false);
  assert.ok(snap.files.every((f) => !f.path.includes("/")));
});

test("concurrent requests for one folder share one GitHub call", async () => {
  const github = fakeGithub();
  const commit = github.serve("o/big", generated(200), { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const registry = createTreeRegistry({ api: github });
  const index = await registry.open("o", "big", commit);
  const deep = index.knownFolders().find((p) => p !== "");
  const before = github.calls.length;
  await Promise.all(Array.from({ length: 10 }, () => index.listFolder(deep)));
  assert.equal(github.calls.length - before, 1);
  // Listed once, it is served from the index after that.
  await index.listFolder(deep);
  assert.equal(github.calls.length - before, 1);
});

test("opening a deep file lists only the folders on its path", async () => {
  const github = fakeGithub();
  const commit = github.serve("o/big", { a: { b: { c: { d: { "x.ts": 1 } } } }, other: { "y.ts": 2 } }, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const index = await createTreeRegistry({ api: github }).open("o", "big", commit);
  const before = github.calls.length;
  assert.equal(await index.hasFile("a/b/c/d/x.ts"), true);
  // a, a/b, a/b/c and a/b/c/d: one call each, nothing else.
  assert.equal(github.calls.length - before, 4);
});

test("an index at its cap starts over instead of growing, and every folder still lists", async () => {
  const github = fakeGithub();
  const commit = github.serve("o/big", generated(500), { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const small = github.serve("o/small", { "a.ts": 1 });
  const registry = createTreeRegistry({ api: github, maxEntries: 10_000, maxIndexEntries: 600 });
  const index = await registry.open("o", "big", commit);
  // Walk the whole tree breadth first; the index forgets older folders as it goes.
  const queue = [""];
  let listed = 0;
  while (queue.length) {
    const listing = await index.listFolder(queue.shift());
    listed++;
    queue.push(...listing.dirs.map((d) => d.path));
    assert.ok(index.size() <= 600, `${index.size()} entries`);
  }
  assert.equal(listed, 501);
  assert.equal((await registry.open("o", "small", small)).snapshot().complete, true);
});

test("a single folder bigger than the cap is refused with a clear error", async () => {
  const github = fakeGithub();
  const wide = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`f${i}.ts`, 1]));
  const commit = github.serve("o/wide", { src: wide }, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const index = await createTreeRegistry({ api: github, maxIndexEntries: 300 }).open("o", "wide", commit);
  await assert.rejects(index.listFolder("src"), (err) => err.status === 413 && /too many entries/.test(err.message));
});

test("memory stays under the registry's limit with twenty big repos open at once", async () => {
  const github = fakeGithub();
  const repos = Array.from({ length: 20 }, (_, i) => [`r${i}`, github.serve(`o/r${i}`, generated(400), { sizeKb: EAGER_TREE_MAX_KB + 1 })]);
  const registry = createTreeRegistry({ api: github, maxEntries: 5_000, maxIndexEntries: 2_000 });
  for (let round = 0; round < 3; round++) {
    for (const [name, commit] of repos) {
      const index = await registry.open("o", name, commit);
      for (const path of index.knownFolders().slice(0, 30)) await index.listFolder(path).catch(() => {});
      assert.ok(registry.stats().entries <= 5_000, `${registry.stats().entries} entries`);
    }
  }
});

// --- one quota governor on the server -------------------------------------------------

test("the governor stops calls once GitHub says none are left, and says when they come back", async () => {
  let now = 1_000_000;
  const governor = createGovernor({ now: () => now });
  const headers = (remaining, reset) =>
    new Map([
      ["x-ratelimit-remaining", String(remaining)],
      ["x-ratelimit-limit", "60"],
      ["x-ratelimit-reset", String(reset)],
    ]);
  const resetAt = Math.floor(now / 1000) + 600;
  governor.check("anonymous");
  governor.record("anonymous", headers(1, resetAt));
  governor.check("anonymous");
  governor.record("anonymous", headers(0, resetAt));
  assert.throws(() => governor.check("anonymous"), (err) => err.status === 429 && /resets at \d\d:\d\d UTC/.test(err.message));
  // Each credential has its own quota on GitHub, so the token's calls go on.
  governor.check("token");
  // After the reset time, calls go through again.
  now = (resetAt + 1) * 1000;
  governor.check("anonymous");
});

test("a GitHub call refused for the rate limit leaves the index as it was, and the folder lists once allowed", async () => {
  const github = fakeGithub();
  const commit = github.serve("o/big", generated(50), { sizeKb: EAGER_TREE_MAX_KB + 1 });
  let spent = false;
  const api = {
    repoSize: github.repoSize,
    tree: (...args) => {
      if (spent) throw Object.assign(new Error("GitHub API limit reached; resets at 12:00 UTC"), { status: 429 });
      return github.tree(...args);
    },
  };
  const index = await createTreeRegistry({ api }).open("o", "big", commit);
  spent = true;
  const folder = index.knownFolders().find((p) => p !== "");
  await assert.rejects(index.listFolder(folder), (err) => err.status === 429);
  // A refused listing leaves nothing half-written: once the quota is back, it lists.
  spent = false;
  const listing = await index.listFolder(folder);
  assert.equal(listing.path, folder);
});
