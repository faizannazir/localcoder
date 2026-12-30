import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteIndexStore } from "../../src/index/sqlite-store";
import { IndexService, MAX_INDEX_FILE_BYTES } from "../../src/index/index-service";
import { MemoryStore } from "../../src/memory/memory-store";
import { getOrCreateSummary } from "../../src/memory/summarizer";
import { AdaptiveContextManager } from "../../src/memory/adaptive-context-manager";
import { DefaultContextManager } from "../../src/context/context-manager";
import { EstimatingTokenCounter } from "../../src/context/token-counter";
import { DefaultToolRuntime } from "../../src/agent/tool-runtime";
import { loadAgentConfig } from "../../src/agent/config";
import { extractLocationsFromFailure } from "../../src/agent/coding-agent";
import { makeRepo } from "../agent/helpers";

test("IndexService.syncIndex handles add, modify, delete, unchanged, >2MB, and binary files", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lc-sync-"));
  const db = path.join(root, ".localcoder", "index.sqlite");
  const store = new SqliteIndexStore(db);
  const memory = new MemoryStore(db);
  const svc = new IndexService(root, store, memory);
  try {
    mkdirSync(path.join(root, ".next"), { recursive: true });
    writeFileSync(path.join(root, ".next", "ignored.js"), "export function skip() {}\n");
    writeFileSync(path.join(root, "keep.ts"), "export function keepFn() { return 1; }\n");
    writeFileSync(path.join(root, "mod.ts"), "export function modFn() { return 1; }\n");
    writeFileSync(path.join(root, "del.ts"), "export function delFn() { return 1; }\n");
    writeFileSync(path.join(root, "blob.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01]));
    writeFileSync(path.join(root, "huge.txt"), "x".repeat(MAX_INDEX_FILE_BYTES + 16));

    const first = await svc.indexAll();
    assert.equal(first.files, 3);
    assert.equal(await store.getFile("blob.bin"), null);
    assert.equal(await store.getFile("huge.txt"), null);
    assert.equal(await store.getFile(".next/ignored.js"), null);

    await memory.addMemory("important_file", "del.ts handles deletion logic", ["del.ts"]);
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(path.join(root, "mod.ts"), "export function modFn() { return 2; }\nexport function addedFn() {}\n");
    writeFileSync(path.join(root, "new.ts"), "export function newFn() {}\n");
    unlinkSync(path.join(root, "del.ts"));

    const synced = await svc.syncIndex();
    assert.equal(synced.added, 1);
    assert.equal(synced.modified, 1);
    assert.equal(synced.removed, 1);
    assert.equal(synced.unchanged, 1);
    assert.equal(synced.files, 3);
    assert.equal(await store.getFile("del.ts"), null);
    assert.ok(await store.getFile("new.ts"));
    assert.equal((await store.getSymbols("mod.ts")).length, 2);
    assert.equal(memory.listMemory({ includeStale: true })[0].stale, true);
  } finally {
    store.close();
    memory.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("SqliteIndexStore supports multi-term fallback, queryFiltered, getRepoSummary, and findImporters", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lc-store-big-"));
  const store = new SqliteIndexStore(path.join(root, ".localcoder", "index.sqlite"));
  try {
    mkdirSync(path.join(root, "src/auth"), { recursive: true });
    mkdirSync(path.join(root, "src/billing"), { recursive: true });
    writeFileSync(path.join(root, "src/auth/token.ts"), "export function validateExpiry(token: string) {\n  return token.length > 0;\n}\n");
    writeFileSync(path.join(root, "src/auth/login.ts"), "import { validateExpiry } from './token.js';\nexport function login(t: string) { return validateExpiry(t); }\n");
    writeFileSync(path.join(root, "src/billing/invoice.py"), "def charge_card(amount):\n    return amount\n");
    await new IndexService(root, store).indexAll();

    // Multi-term fallback: exact phrase does not exist, terms span token.ts
    const multi = await store.query("token expiry validation", "text", 5);
    assert.ok(multi.length > 0);
    assert.equal(multi[0].path, "src/auth/token.ts");
    assert.match(multi[0].reason ?? "", /multi-term/);

    const filtered = await store.queryFiltered("validateExpiry", "text", 5, { pathPrefix: "src/auth", language: "typescript" });
    assert.ok(filtered.length >= 1 && filtered.every((h) => h.path.startsWith("src/auth/")));

    const summary = store.getRepoSummary(10);
    assert.equal(summary.total_files, 3);
    assert.ok(summary.by_directory.some((d) => d.dir === "src"));
    assert.ok(summary.by_language.some((l) => l.language === "python"));

    const importers = store.findImporters("src/auth/token.ts", 4);
    assert.deepEqual(importers, ["src/auth/login.ts"]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("DefaultToolRuntime big-project tools: file_outline, read_file modes, atomic multi_edit, list_files filters, repo_overview, grep modes", async () => {
  const bigLines = Array.from({ length: 220 }, (_, i) => `// padding line ${i + 1}`);
  bigLines[149] = "export function targetHandler(x) {";
  bigLines[150] = "  return x * 2;";
  bigLines[151] = "}";
  const repo = await makeRepo({
    extra: {
      ".env": "API_SECRET=do-not-leak\n",
      "package.json": JSON.stringify({ name: "demo" }),
      "src/big.ts": "import fs from 'node:fs';\n" + bigLines.join("\n") + "\n",
      "src/mod.py": "class Worker:\n    def run(self):\n        return 42\n",
      "src/main.go": "package main\nfunc StartServer() {}\n",
      "src/raw.bin": "",
    },
  });
  writeFileSync(path.join(repo.root, "src/raw.bin"), Buffer.from([0x01, 0x02, 0x00, 0x03]));
  try {
    const tools = new DefaultToolRuntime({ root: repo.root, index: repo.store, indexService: repo.indexService, config: loadAgentConfig(repo.root) });
    const call = (n: string, a: Record<string, unknown> = {}) => tools.invoke(n, a, { workspaceRoot: repo.root });

    // file_outline on TS, Python, Go
    const outlineTs = await call("file_outline", { path: "src/big.ts" });
    assert.ok(outlineTs.ok);
    assert.ok((outlineTs.data as any).imports.some((i: string) => i.includes("node:fs")));
    assert.ok((outlineTs.data as any).symbols.some((s: any) => s.name === "targetHandler"));

    const outlinePy = await call("file_outline", { path: "src/mod.py" });
    assert.ok(outlinePy.ok);
    assert.ok((outlinePy.data as any).symbols.some((s: any) => s.name.includes("Worker")));

    const outlineGo = await call("file_outline", { path: "src/main.go" });
    assert.ok(outlineGo.ok);
    assert.ok((outlineGo.data as any).symbols.some((s: any) => s.name === "StartServer"));

    // read_file by symbol, around_line, numbered, has_more/next_start_line
    const symRead = await call("read_file", { path: "src/big.ts", symbol: "targetHandler" });
    assert.ok(symRead.ok);
    assert.match((symRead.data as any).content, /return x \* 2;/);
    assert.equal((symRead.data as any).has_more, true);
    assert.ok(typeof (symRead.data as any).next_start_line === "number");

    const aroundRead = await call("read_file", { path: "src/big.ts", around_line: 151, context_lines: 3, numbered: true });
    assert.ok(aroundRead.ok);
    assert.match((aroundRead.data as any).content, /151\| export function targetHandler/);

    const badSym = await call("read_file", { path: "src/big.ts", symbol: "NoSuchSymbol" });
    assert.equal(badSym.ok, false);
    assert.ok((badSym.data as any).available_symbols.includes("targetHandler"));

    // apply_patch atomic multi_edit success & rollback on failure + nearest-line hint
    const failMulti = await call("apply_patch", {
      path: "calc.js",
      edits: [
        { old_text: "function add(a, b) {", new_text: "function sum(a, b) {" },
        { old_text: "return a - zzz_missing;", new_text: "return a + b;" },
      ],
    });
    assert.equal(failMulti.ok, false);
    assert.match(failMulti.error!, /edit #2 failed/);
    assert.match(failMulti.error!, /nearest match near line/i);
    assert.match(readFileSync(path.join(repo.root, "calc.js"), "utf8"), /function add/, "failed multi_edit must not touch disk");

    const okMulti = await call("apply_patch", {
      path: "src/big.ts",
      edits: [
        { old_text: "return x * 2;", new_text: "return x * 3;" },
        { old_text: "// padding line 201", new_text: "// header line 201" },
      ],
    });
    assert.ok(okMulti.ok, okMulti.error);
    assert.equal((okMulti.data as any).mode, "multi_replace");
    const updatedBig = readFileSync(path.join(repo.root, "src/big.ts"), "utf8");
    assert.match(updatedBig, /header line 201/);
    assert.match(updatedBig, /return x \* 3;/);

    // list_files filters
    const dirsOnly = await call("list_files", { dirs_only: true, depth: 1 });
    assert.ok((dirsOnly.data as any).files.includes("src/"));
    assert.ok(!(dirsOnly.data as any).files.includes("calc.js"));

    const globList = await call("list_files", { glob: "**/*.py" });
    assert.deepEqual((globList.data as any).files, ["src/mod.py"]);

    const offsetList = await call("list_files", { offset: 1, max: 2 });
    assert.equal((offsetList.data as any).offset, 1);
    assert.ok((offsetList.data as any).files.length <= 2);

    // repo_overview excludes secrets
    const overview = await call("repo_overview", {});
    assert.ok(overview.ok);
    assert.ok((overview.data as any).total_files >= 4);
    assert.ok((overview.data as any).key_files.includes("package.json"));
    assert.doesNotMatch(JSON.stringify(overview.data), /API_SECRET|\.env/);

    // grep files_only, context_lines, case_sensitive, skips binary
    const grepFiles = await call("grep", { pattern: "targetHandler", files_only: true });
    assert.equal((grepFiles.data as any).hits[0].path, "src/big.ts");
    assert.ok((grepFiles.data as any).hits[0].matches >= 1);

    const grepCtx = await call("grep", { pattern: "return x * 3", context_lines: 1, case_sensitive: true });
    assert.equal((grepCtx.data as any).hits.length, 1);
    assert.equal((grepCtx.data as any).hits[0].context_before.length, 1);
    assert.equal((grepCtx.data as any).hits[0].context_after.length, 1);

    const grepCaseMiss = await call("grep", { pattern: "TARGETHANDLER", case_sensitive: true });
    assert.equal((grepCaseMiss.data as any).count, 0);
  } finally {
    repo.cleanup();
  }
});

test("Context management: large currentFile fallback, multi-token symbol lookup, metadata cap, and file outline summarizer", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lc-ctx-big-"));
  const db = path.join(root, ".localcoder", "index.sqlite");
  const store = new SqliteIndexStore(db);
  const memory = new MemoryStore(db);
  try {
    const hugeBody = "import { helper } from './helper.js';\n"
      + Array.from({ length: 120 }, (_, i) => `export function fn${i}(x: number) {\n  // filler text line ${i} to make file large\n  return helper(x) + ${i};\n}`).join("\n");
    writeFileSync(path.join(root, "huge.ts"), hugeBody);
    writeFileSync(path.join(root, "helper.ts"), "export function helper(n: number) { return n + 1; }\n");
    writeFileSync(path.join(root, "caller.ts"), "import { fn5 } from './huge.js';\nexport const result = fn5(1);\n");
    await new IndexService(root, store, memory).indexAll();

    // Large currentFile fallback under moderate budget
    const cm = new DefaultContextManager(store, new EstimatingTokenCounter());
    const bundle = await cm.assemble({
      query: "how does fn5 work with helper",
      currentFile: "huge.ts",
      tokenBudget: 500,
      contextWindow: 4096,
      reservedOutputTokens: 256,
      reservedSystemTokens: 128,
    });
    assert.ok(bundle.files.some((f) => f.path === "huge.ts" && f.why.includes("focused excerpt")));
    assert.ok(bundle.files.some((f) => f.path === "helper.ts"));
    assert.ok(bundle.files.some((f) => f.path === "caller.ts" && f.why === "imports current file"));

    // Multi-token symbol lookup
    const symBundle = await cm.assemble({
      query: "please explain how helper behaves",
      tokenBudget: 500,
      contextWindow: 4096,
      reservedOutputTokens: 256,
      reservedSystemTokens: 128,
    });
    assert.ok(symBundle.files.some((f) => f.path === "helper.ts" && f.why.includes("related symbol")));

    // AdaptiveContextManager caps metadata layers so memories don't starve repo code
    for (let i = 0; i < 8; i++) {
      await memory.addMemory("architecture", `Unrelated architecture note ${i}: ` + "details ".repeat(60), []);
    }
    const adaptive = new AdaptiveContextManager(store, memory, new EstimatingTokenCounter());
    const ab = await adaptive.assemble({
      query: "helper",
      currentFile: "helper.ts",
      tokenBudget: 400,
      contextWindow: 4096,
      reservedOutputTokens: 256,
      reservedSystemTokens: 128,
    });
    assert.ok(ab.explanations.some((e) => e.reason_excluded === "over metadata layer cap"));
    assert.ok(ab.files.some((f) => f.path === "helper.ts"));
    assert.ok(ab.metrics.optimized_tokens_used <= ab.metrics.raw_tokens_estimate);

    // Structural outline in heuristic file summary
    const { entry } = getOrCreateSummary(memory, hugeBody, "file");
    assert.equal(entry.basis, "heuristic");
    assert.ok(entry.summary.includes("omitted"));
    assert.ok(entry.summary.includes("Outline of omitted section:"));
    assert.ok(entry.summary.length < hugeBody.length);
  } finally {
    store.close();
    memory.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("extractLocationsFromFailure extracts file paths and line numbers from JS and Python traces", () => {
  const trace = [
    "Error: boom",
    "    at parseToken (src/parser/token.ts:452:13)",
    '  File "scripts/check.py", line 88, in main',
    "    at node_modules/pkg/index.js:12:3",
  ].join("\n");
  assert.deepEqual(extractLocationsFromFailure(trace), [
    { path: "src/parser/token.ts", line: 452 },
    { path: "scripts/check.py", line: 88 },
  ]);
});
