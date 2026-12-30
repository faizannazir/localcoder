import { readFileSync, statSync } from "fs";
import { createHash } from "crypto";
import path from "path";
import type { IndexStore, FileEvent, IndexStats } from "../types/index";
import { HeuristicParser } from "./heuristic-parser";
import { HeuristicSymbolExtractor } from "./heuristic-extractor";
import { detectLanguage } from "./language";
import { IgnoreRules } from "./ignore";
import { FsWatcher } from "./watcher";
import { resolveWithinRoot } from "./workspace-jail";
import type { MemoryStore } from "../memory/memory-store";
import { decodeWorkspaceText, matchLineEndings } from "../util/workspace-text";

function hashContent(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export const MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024;

function isBinaryBuffer(bytes: Buffer): boolean {
  if (bytes.length >= 2) {
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
      return false; // UTF-16 BOM
    }
  }
  const checkLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (bytes[i] === 0x00) return true;
  }
  return false;
}

export interface IndexRunResult {
  files: number;
  symbols: number;
  languages: string[];
  duration_ms: number;
}

export interface IndexSyncResult extends IndexRunResult {
  added: number;
  modified: number;
  removed: number;
  unchanged: number;
}

export class IndexService {
  private parser = new HeuristicParser();
  private extractor = new HeuristicSymbolExtractor();
  private ignore: IgnoreRules;
  private watcher: FsWatcher | null = null;

  constructor(private root: string, private store: IndexStore, private memory?: MemoryStore) {
    this.ignore = new IgnoreRules(root);
  }

  /** Full initial index — the only time Phase 1 walks the entire tree. Every later change is incremental. */
  async indexAll(): Promise<IndexRunResult> {
    const start = Date.now();
    await this.store.clear();

    const files = this.walk(this.root);
    let indexedCount = 0;
    let symbolCount = 0;
    const languages = new Set<string>();
    const batchStore = this.store as Partial<{
      beginBatch(): void;
      commitBatch(): void;
      rollbackBatch(): void;
    }>;
    const hasBatch = typeof batchStore.beginBatch === "function"
      && typeof batchStore.commitBatch === "function"
      && typeof batchStore.rollbackBatch === "function";

    if (hasBatch) batchStore.beginBatch!();
    try {
      for (const relativePath of files) {
        const count = await this.indexOneFile(relativePath, true);
        if (count !== null) {
          indexedCount++;
          symbolCount += count.symbols;
          languages.add(count.language);
        }
      }
      if (hasBatch) batchStore.commitBatch!();
    } catch (err) {
      if (hasBatch) batchStore.rollbackBatch!();
      throw err;
    }

    return { files: indexedCount, symbols: symbolCount, languages: [...languages], duration_ms: Date.now() - start };
  }

  /** Incremental sync using mtime + size comparison against stored file metadata. */
  async syncIndex(): Promise<IndexSyncResult> {
    const metaStore = this.store as Partial<{
      listFileMeta(): Map<string, { language: string; size_bytes: number; mtime: number; content_hash: string }>;
      beginBatch(): void;
      commitBatch(): void;
      rollbackBatch(): void;
    }>;
    if (typeof metaStore.listFileMeta !== "function") {
      const full = await this.indexAll();
      return { ...full, added: full.files, modified: 0, removed: 0, unchanged: 0 };
    }

    const start = Date.now();
    const existingMeta = metaStore.listFileMeta();
    const diskFiles = this.walk(this.root);
    const diskSet = new Set(diskFiles);
    let added = 0;
    let modified = 0;
    let removed = 0;
    let unchanged = 0;

    const hasBatch = typeof metaStore.beginBatch === "function"
      && typeof metaStore.commitBatch === "function"
      && typeof metaStore.rollbackBatch === "function";
    const stalePaths: string[] = [];

    if (hasBatch) metaStore.beginBatch!();
    try {
      for (const oldPath of existingMeta.keys()) {
        if (!diskSet.has(oldPath)) {
          await this.store.removeFile(oldPath);
          stalePaths.push(oldPath);
          removed++;
        }
      }

      for (const relativePath of diskFiles) {
        const existing = existingMeta.get(relativePath);
        if (existing) {
          const resolved = resolveWithinRoot(this.root, relativePath);
          if (resolved) {
            try {
              const st = statSync(resolved);
              if (st.isFile() && st.size <= MAX_INDEX_FILE_BYTES && existing.size_bytes === st.size && Math.abs(existing.mtime - st.mtimeMs) < 1) {
                unchanged++;
                continue;
              }
            } catch { /* fall through to indexOneFile */ }
          }
        }
        const res = await this.indexOneFile(relativePath, false, true);
        if (res === null) {
          if (existing) {
            stalePaths.push(relativePath);
            removed++;
          }
        } else if (!existing) {
          added++;
        } else if (res.changed) {
          stalePaths.push(relativePath);
          modified++;
        } else {
          unchanged++;
        }
      }
      if (hasBatch) metaStore.commitBatch!();
    } catch (err) {
      if (hasBatch) metaStore.rollbackBatch!();
      throw err;
    }

    for (const p of stalePaths) {
      this.memory?.markStaleByFile(p);
    }

    const st = await this.store.stats();
    return {
      files: st.files,
      symbols: st.symbols,
      languages: st.languages,
      duration_ms: Date.now() - start,
      added,
      modified,
      removed,
      unchanged,
    };
  }

  /** The incremental path — Phase 1's actual point. Never re-walks or re-parses the whole tree. */
  async handleEvent(event: FileEvent): Promise<void> {
    switch (event.type) {
      case "created":
        await this.indexOneFile(event.path);
        return;
      case "modified": {
        const result = await this.indexOneFile(event.path);
        if (result?.changed) this.memory?.markStaleByFile(event.path);
        return;
      }
      case "deleted":
        await this.store.removeFile(event.path);
        this.memory?.markStaleByFile(event.path);
        return;
      case "renamed":
        await this.store.removeFile(event.oldPath);
        this.memory?.markStaleByFile(event.oldPath);
        await this.indexOneFile(event.newPath);
        return;
    }
  }

  async startWatching(): Promise<void> {
    this.watcher = new FsWatcher();
    this.watcher.onEvent((e) => {
      this.handleEvent(e).catch((err) => {
        // A single bad file must never take down the watcher — log and keep indexing everything else.
        // eslint-disable-next-line no-console
        console.error(`localcoder: failed to index event ${JSON.stringify(e)}: ${(err as Error).message}`);
      });
    });
    await this.watcher.start(this.root);
  }

  async stopWatching(): Promise<void> {
    await this.watcher?.stop();
    this.watcher = null;
  }

  async stats(): Promise<IndexStats> {
    return this.store.stats();
  }

  /** Indexes exactly one file — reads, hashes, checks skip-if-unchanged, parses, extracts, upserts. Returns null if skipped (ignored/escapes workspace/unreadable/too-large/binary); otherwise reports whether content actually changed. */
  private async indexOneFile(relativePath: string, freshIndex = false, deferStaleMark = false): Promise<{ symbols: number; language: string; changed: boolean } | null> {
    if (this.ignore.shouldIgnore(relativePath)) return null;

    const resolved = resolveWithinRoot(this.root, relativePath);
    if (!resolved) return null; // workspace-escape attempt (e.g. via a symlink) — silently refused, not indexed

    let stat;
    try {
      stat = statSync(resolved);
    } catch {
      return null; // file vanished between the event firing and us reading it — not an error
    }
    if (!stat.isFile()) return null;
    if (stat.size > MAX_INDEX_FILE_BYTES) {
      if (!freshIndex) {
        await this.store.removeFile(relativePath);
        if (!deferStaleMark) this.memory?.markStaleByFile(relativePath);
      }
      return null;
    }

    let content: string;
    let content_hash: string;
    try {
      const bytes = readFileSync(resolved);
      if (isBinaryBuffer(bytes)) {
        if (!freshIndex) {
          await this.store.removeFile(relativePath);
          if (!deferStaleMark) this.memory?.markStaleByFile(relativePath);
        }
        return null;
      }
      content = matchLineEndings(decodeWorkspaceText(bytes).text, "\n");
      content_hash = hashContent(bytes);
    } catch {
      await this.store.removeFile(relativePath);
      if (!deferStaleMark) this.memory?.markStaleByFile(relativePath);
      return null;
    }

    const language = detectLanguage(relativePath);
    if (!freshIndex) {
      const existing = await this.store.getFile(relativePath);
      if (existing && existing.content_hash === content_hash && existing.content === content) {
        return { symbols: (await this.store.getSymbols(relativePath)).length, language, changed: false }; // unchanged — skip re-parse entirely
      }
    }

    await this.store.upsertFile({ path: relativePath, language, size_bytes: stat.size, mtime: stat.mtimeMs, content_hash, content });

    if (!this.parser.supports(language)) {
      await this.store.upsertSymbols(relativePath, []); // language detected but no extractor — indexed for text search only, symbols honestly empty
      return { symbols: 0, language, changed: true };
    }

    const parsed = await this.parser.parse(relativePath, content);
    const symbols = this.extractor.extract(parsed);
    await this.store.upsertSymbols(relativePath, symbols);
    return { symbols: symbols.length, language, changed: true };
  }

  private walk(dir: string, base = dir, out: string[] = []): string[] {
    let entries;
    try {
      entries = require("fs").readdirSync(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const relative = path.relative(base, abs).split(path.sep).join("/");
      if (entry.isSymbolicLink()) continue; // never follow symlinks while walking (security §)
      if (this.ignore.shouldIgnore(relative, entry.isDirectory())) continue;
      if (entry.isDirectory()) this.walk(abs, base, out);
      else if (entry.isFile()) out.push(relative);
    }
    return out;
  }
}
