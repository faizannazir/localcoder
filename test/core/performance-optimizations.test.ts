import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseAvailableMemory } from "../../src/hardware/linux";
import { HardwareProfiler } from "../../src/hardware/profiler";
import { BackendTokenCounter } from "../../src/context/token-counter";
import { DefaultContextManager } from "../../src/context/context-manager";
import { SqliteIndexStore } from "../../src/index/sqlite-store";
import { IndexService } from "../../src/index/index-service";
import { MockInferenceBackend } from "../../src/inference/mock-backend";
import type { IndexStore, SearchResult } from "../../src/types/index";

test("Linux parseAvailableMemory extracts MemAvailable in bytes and handles missing lines", () => {
  const sample = "MemTotal:       16384000 kB\nMemFree:         2000000 kB\nMemAvailable:    8192000 kB\n";
  assert.equal(parseAvailableMemory(sample), 8192000 * 1024);
  assert.equal(parseAvailableMemory("MemFree: 100 kB\n"), null);
});

test("HardwareProfiler TTL cache returns identical object until invalidated", async () => {
  const profiler = new HardwareProfiler();
  const a = await profiler.sample();
  const b = await profiler.sample();
  assert.equal(a, b);
  profiler.invalidateCache();
  const c = await profiler.sample();
  assert.notEqual(a, c);
});

test("BackendTokenCounter caches repeated calls per instance and respects AbortSignal", async () => {
  let calls = 0;
  const backend = new MockInferenceBackend();
  backend.countTokens = async (text: string) => {
    calls++;
    return text.length;
  };
  const counter = new BackendTokenCounter(backend);
  assert.deepEqual(await counter.count("hello world"), { count: 11, basis: "measured" });
  assert.deepEqual(await counter.count("hello world"), { count: 11, basis: "measured" });
  assert.equal(calls, 1);

  const aborted = new BackendTokenCounter(backend, AbortSignal.abort(new Error("cancelled")));
  await assert.rejects(aborted.count("hello world"), /cancelled/);
});

test("DefaultContextManager runs only one text query across stages 5 and 6", async () => {
  let textQueries = 0;
  const fakeIndex: IndexStore = {
    async query(_q, kind) {
      if (kind === "text") {
        textQueries++;
        const hit: SearchResult = { path: "foo.test.ts", kind: "text", score: 1, line_start: 1, line_end: 1, snippet: "test('ok', () => {})" };
        return [hit];
      }
      return [];
    },
    async upsertFile() {},
    async removeFile() {},
    async upsertSymbols() {},
    async getFile() { return null; },
    async getSymbols() { return []; },
    async clear() {},
    async stats() { return { files: 1, symbols: 0, languages: ["typescript"], last_indexed_at: null }; },
    close() {},
  };
  const cm = new DefaultContextManager(fakeIndex, new BackendTokenCounter({
    load: async () => {}, generate: async function* () {}, unload: async () => {},
    tokenize: async () => [], countTokens: async (t) => Math.ceil(t.length / 4),
  }));
  await cm.assemble({ query: "ok", tokenBudget: 1000, contextWindow: 4096, reservedOutputTokens: 256, reservedSystemTokens: 256 });
  assert.equal(textQueries, 1);
});

test("SqliteIndexStore batch indexing and Unicode pre-filtered queryText match expected results", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lc-perf-idx-"));
  try {
    writeFileSync(path.join(root, "miss.ts"), "nothing relevant here\n".repeat(50));
    writeFileSync(path.join(root, "hit.ts"), "const x = 1;\n// ÄBC marker\nconst y = 2;\n");
    const store = new SqliteIndexStore(path.join(root, ".localcoder", "index.sqlite"));
    const res = await new IndexService(root, store).indexAll();
    assert.equal(res.files, 2);
    const hits = await store.query("äbc", "text", 5);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].path, "hit.ts");
    assert.equal(hits[0].line_start, 2);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
