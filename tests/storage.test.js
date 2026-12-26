import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TTLCache } from "../lib/cache.js";
import { getStorage } from "../lib/storage.js";

const directory = mkdtempSync(join(tmpdir(), "repobrowser-test-"));

process.env.STORAGE_BACKEND = "sqlite";
process.env.SQLITE_PATH = join(directory, "test.sqlite");

const store = getStorage();

test("SQLite stores and retrieves values", async () => {
  await store.set("test-key", { message: "hello" });

  assert.deepEqual(
    await store.get("test-key"),
    { message: "hello" }
  );
});

test("SQLite deletes values", async () => {
  await store.set("delete-key", "value");
  await store.delete("delete-key");

  assert.equal(await store.get("delete-key"), undefined);
});

test("SQLite enforces LRU eviction", async () => {
  const cache = new TTLCache({
    name: "lru-test",
    max: 2,
    ttl: 60000,
  });

  await cache.set("a", "A");
  await cache.set("b", "B");
  await cache.get("a");
  await cache.set("c", "C");

  assert.equal(await cache.get("a"), "A");
  assert.equal(await cache.get("b"), undefined);
  assert.equal(await cache.get("c"), "C");
});

test("SQLite quota increments are atomic", async () => {
  const day = "test-day";
  const visitor = "test-visitor";

  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      store.consumeQuota(day, visitor, 5, 10)
    )
  );

  assert.equal(
    results.filter(result => result.allowed).length,
    5
  );

  assert.deepEqual(
    await store.getQuota(day, visitor),
    { visitorUsed: 5, totalUsed: 5 }
  );
});

test("wrap deduplicates concurrent requests", async () => {
  const cache = new TTLCache({
    name: "dedupe-test",
    max: 10,
    ttl: 60000,
  });

  let calls = 0;

  const fetchData = async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 100));
    return "result";
  };

  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      cache.wrap("same-key", fetchData)
    )
  );

  assert.equal(calls, 1);
  assert.deepEqual(results, Array(10).fill("result"));
});

test.after(() => {
  store.db.close();
  rmSync(directory, { recursive: true, force: true });
});
