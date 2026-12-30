import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "fs";
import path from "path";
import type { IndexStore, IndexedFile, SymbolRef, IndexStats, SearchResult, SymbolKind } from "../types/index";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  language TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  content TEXT NOT NULL,           -- extension beyond the spec's minimum column list: needed
                                    -- so text search and snippet extraction don't re-touch disk
                                    -- and reflect exactly what was indexed, not live disk state.
  indexed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  parent_id INTEGER,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  start_byte INTEGER NOT NULL,
  end_byte INTEGER NOT NULL,
  signature TEXT,
  content_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_symbols_file_id ON symbols(file_id);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_files_path ON files(path);
`;

export class SqliteIndexStore implements IndexStore {
  private db: DatabaseSync;
  private inBatch = false;
  private stmts: {
    upsertFile: ReturnType<DatabaseSync["prepare"]>;
    removeFile: ReturnType<DatabaseSync["prepare"]>;
    selectFileId: ReturnType<DatabaseSync["prepare"]>;
    deleteSymbolsByFile: ReturnType<DatabaseSync["prepare"]>;
    insertSymbol: ReturnType<DatabaseSync["prepare"]>;
    getFile: ReturnType<DatabaseSync["prepare"]>;
    getSymbols: ReturnType<DatabaseSync["prepare"]>;
    querySymbols: ReturnType<DatabaseSync["prepare"]>;
    iterateFiles: ReturnType<DatabaseSync["prepare"]>;
    listFileMeta: ReturnType<DatabaseSync["prepare"]>;
    countFiles: ReturnType<DatabaseSync["prepare"]>;
    countSymbols: ReturnType<DatabaseSync["prepare"]>;
    distinctLanguages: ReturnType<DatabaseSync["prepare"]>;
    maxIndexedAt: ReturnType<DatabaseSync["prepare"]>;
    repoFileSizes: ReturnType<DatabaseSync["prepare"]>;
  };

  constructor(dbPath: string) {
    const dir = path.dirname(dbPath);
    if (dir !== "." && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    // WAL + synchronous=NORMAL: the standard durable-enough setting for a rebuildable local
    // index (a crash can lose the last few transactions, never corrupt the DB; worst case is
    // a re-index). Added after measurement showed per-statement fsync dominated indexing time.
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -16000;");
    this.db.exec("PRAGMA mmap_size = 67108864;");
    this.db.exec(SCHEMA);
    this.stmts = {
      upsertFile: this.db.prepare(
        `INSERT INTO files (path, language, size_bytes, mtime, content_hash, content, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           language=excluded.language, size_bytes=excluded.size_bytes, mtime=excluded.mtime,
           content_hash=excluded.content_hash, content=excluded.content, indexed_at=excluded.indexed_at`
      ),
      removeFile: this.db.prepare(`DELETE FROM files WHERE path = ?`),
      selectFileId: this.db.prepare(`SELECT id FROM files WHERE path = ?`),
      deleteSymbolsByFile: this.db.prepare(`DELETE FROM symbols WHERE file_id = ?`),
      insertSymbol: this.db.prepare(
        `INSERT INTO symbols (file_id, name, kind, qualified_name, parent_id, start_line, end_line, start_byte, end_byte, signature, content_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      getFile: this.db.prepare(`SELECT * FROM files WHERE path = ?`),
      getSymbols: this.db.prepare(
        `SELECT s.* FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? ORDER BY s.start_line ASC`
      ),
      querySymbols: this.db.prepare(
        `SELECT s.*, f.path as file_path, f.language as file_language FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.name LIKE ? OR s.qualified_name LIKE ?
         ORDER BY (CASE WHEN s.name = ? THEN 0 WHEN s.name LIKE ? THEN 1 ELSE 2 END), s.name ASC
         LIMIT ?`
      ),
      iterateFiles: this.db.prepare(`SELECT path, language, content FROM files`),
      listFileMeta: this.db.prepare(`SELECT path, language, size_bytes, mtime, content_hash FROM files`),
      countFiles: this.db.prepare(`SELECT COUNT(*) as c FROM files`),
      countSymbols: this.db.prepare(`SELECT COUNT(*) as c FROM symbols`),
      distinctLanguages: this.db.prepare(`SELECT DISTINCT language FROM files`),
      maxIndexedAt: this.db.prepare(`SELECT MAX(indexed_at) as t FROM files`),
      repoFileSizes: this.db.prepare(`SELECT path, language, size_bytes FROM files`),
    };
  }

  beginBatch(): void {
    if (this.inBatch) return;
    this.db.exec("BEGIN");
    this.inBatch = true;
  }

  commitBatch(): void {
    if (!this.inBatch) return;
    this.db.exec("COMMIT");
    this.inBatch = false;
  }

  rollbackBatch(): void {
    if (!this.inBatch) return;
    try { this.db.exec("ROLLBACK"); } finally { this.inBatch = false; }
  }

  async upsertFile(file: IndexedFile): Promise<void> {
    this.stmts.upsertFile.run(
      file.path, file.language, file.size_bytes, file.mtime, file.content_hash, file.content, new Date().toISOString()
    );
  }

  async removeFile(filePath: string): Promise<void> {
    // ON DELETE CASCADE takes symbols with it.
    this.stmts.removeFile.run(filePath);
  }

  async upsertSymbols(filePath: string, symbols: SymbolRef[]): Promise<void> {
    const fileRow = this.stmts.selectFileId.get(filePath) as { id: number } | undefined;
    if (!fileRow) throw new Error(`upsertSymbols: file "${filePath}" is not indexed yet — call upsertFile() first.`);

    // Replace-all-for-file — Phase 1's incremental unit is "the whole file's symbol set",
    // matching the spec's "replace its symbols" step. Finer-grained per-symbol diffing is
    // future work, not required for the 500ms/single-file-change target.
    const ownTx = !this.inBatch;
    if (ownTx) this.db.exec("BEGIN");
    try {
      this.stmts.deleteSymbolsByFile.run(fileRow.id);
      for (const s of symbols) {
        this.stmts.insertSymbol.run(
          fileRow.id, s.name, s.kind, s.qualified_name, s.parent_id ?? null,
          s.start_line, s.end_line, s.start_byte, s.end_byte, s.signature ?? null, s.content_hash
        );
      }
      if (ownTx) this.db.exec("COMMIT");
    } catch (err) {
      if (ownTx) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async getFile(filePath: string): Promise<IndexedFile | null> {
    const row = this.stmts.getFile.get(filePath) as any;
    if (!row) return null;
    return { path: row.path, language: row.language, size_bytes: row.size_bytes, mtime: row.mtime, content_hash: row.content_hash, content: row.content };
  }

  async getSymbols(filePath: string): Promise<SymbolRef[]> {
    const rows = this.stmts.getSymbols.all(filePath) as any[];
    return rows.map(rowToSymbolRef(filePath));
  }

  listFileMeta(): Map<string, { language: string; size_bytes: number; mtime: number; content_hash: string }> {
    const map = new Map<string, { language: string; size_bytes: number; mtime: number; content_hash: string }>();
    const rows = this.stmts.listFileMeta.iterate() as Iterable<{ path: string; language: string; size_bytes: number; mtime: number; content_hash: string }>;
    for (const r of rows) {
      map.set(r.path, { language: r.language, size_bytes: r.size_bytes, mtime: r.mtime, content_hash: r.content_hash });
    }
    return map;
  }

  getRepoSummary(maxDirs = 20): {
    total_files: number;
    total_symbols: number;
    by_directory: { dir: string; files: number }[];
    by_language: { language: string; files: number }[];
    largest_files: { path: string; size_bytes: number }[];
  } {
    const total_symbols = (this.stmts.countSymbols.get() as any).c as number;
    const dirCounts = new Map<string, number>();
    const langCounts = new Map<string, number>();
    const largest: { path: string; size_bytes: number }[] = [];
    let total_files = 0;

    const rows = this.stmts.repoFileSizes.iterate() as Iterable<{ path: string; language: string; size_bytes: number }>;
    for (const r of rows) {
      total_files++;
      const slash = r.path.indexOf("/");
      const topDir = slash === -1 ? "." : r.path.slice(0, slash);
      dirCounts.set(topDir, (dirCounts.get(topDir) ?? 0) + 1);
      langCounts.set(r.language, (langCounts.get(r.language) ?? 0) + 1);
      if (largest.length < 10 || r.size_bytes > largest[largest.length - 1].size_bytes) {
        largest.push({ path: r.path, size_bytes: r.size_bytes });
        largest.sort((a, b) => b.size_bytes - a.size_bytes);
        if (largest.length > 10) largest.pop();
      }
    }

    const by_directory = [...dirCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxDirs)
      .map(([dir, files]) => ({ dir, files }));
    const by_language = [...langCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 15)
      .map(([language, files]) => ({ language, files }));

    return { total_files, total_symbols, by_directory, by_language, largest_files: largest };
  }

  findImporters(targetPath: string, limit = 4): string[] {
    if (limit <= 0) return [];
    const normalized = targetPath.replace(/\\/g, "/");
    const base = path.posix.basename(normalized);
    const ext = path.posix.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    if (!stem || stem === "index" && !normalized.includes("/")) return [];
    const needle = stem === "index" ? path.posix.basename(path.posix.dirname(normalized)) : stem;
    if (!needle || needle === ".") return [];
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const importRe = new RegExp(`(?:\\bfrom\\s+['"][^'"]*\\b${escaped}(?:\\.[A-Za-z0-9]+)?['"]|\\brequire\\(\\s*['"][^'"]*\\b${escaped}(?:\\.[A-Za-z0-9]+)?['"]\\s*\\)|\\bimport\\s+['"][^'"]*\\b${escaped}(?:\\.[A-Za-z0-9]+)?['"])`, "m");
    const found: string[] = [];
    const rows = this.stmts.iterateFiles.iterate() as Iterable<{ path: string; language: string; content: string }>;
    for (const row of rows) {
      if (row.path === normalized) continue;
      if (!row.content.includes(needle)) continue;
      if (importRe.test(row.content)) {
        found.push(row.path);
        if (found.length >= limit) break;
      }
    }
    return found;
  }

  async query(q: string, kind: "symbol" | "text" | "semantic", k: number): Promise<SearchResult[]> {
    if (kind === "semantic") {
      // Phase 1 explicitly does not implement semantic search or keep an embedding model
      // resident. An empty result is the honest answer, not a silent BM25 substitute.
      return [];
    }
    if (kind === "symbol") return this.querySymbols(q, k);
    return this.queryText(q, k);
  }

  async queryFiltered(
    q: string,
    kind: "symbol" | "text",
    k: number,
    opts?: { pathPrefix?: string; language?: string }
  ): Promise<SearchResult[]> {
    if (kind === "symbol") return this.querySymbols(q, k, opts);
    return this.queryText(q, k, opts);
  }

  private normalizePrefix(prefix?: string): string | null {
    if (!prefix) return null;
    const norm = prefix.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    return norm && norm !== "." ? norm : null;
  }

  private matchesFilter(filePath: string, fileLang: string, prefix: string | null, language: string | null): boolean {
    if (prefix && filePath !== prefix && !filePath.startsWith(prefix + "/")) return false;
    if (language && fileLang.toLowerCase() !== language) return false;
    return true;
  }

  private querySymbols(q: string, k: number, opts?: { pathPrefix?: string; language?: string }): SearchResult[] {
    const limit = Math.floor(k);
    if (!(limit > 0)) return [];
    const prefix = this.normalizePrefix(opts?.pathPrefix);
    const lang = opts?.language ? opts.language.toLowerCase() : null;
    const fetchLimit = prefix || lang ? Math.max(limit * 10, 50) : limit;
    const like = `%${q}%`;
    const rows = this.stmts.querySymbols.all(like, like, q, `${q}%`, fetchLimit) as any[];

    const out: SearchResult[] = [];
    for (const r of rows) {
      if (!this.matchesFilter(r.file_path, r.file_language ?? "", prefix, lang)) continue;
      out.push({
        path: r.file_path,
        kind: "symbol" as const,
        score: r.name === q ? 1.0 : r.name.startsWith(q) ? 0.7 : 0.4,
        line_start: r.start_line,
        line_end: r.end_line,
        symbol: r.qualified_name,
        reason: `symbol match: ${r.kind} "${r.name}"`,
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Search the indexed snapshot and retain only the best matches in stable rank order. */
  private queryText(q: string, k: number, opts?: { pathPrefix?: string; language?: string }): SearchResult[] {
    const limit = Math.floor(k);
    if (!(limit > 0)) return [];
    const prefix = this.normalizePrefix(opts?.pathPrefix);
    const lang = opts?.language ? opts.language.toLowerCase() : null;
    const needle = q.toLowerCase();
    const rows = this.stmts.iterateFiles.iterate() as Iterable<{ path: string; language: string; content: string }>;

    const insertResult = (results: SearchResult[], item: SearchResult) => {
      if (results.length === limit && item.score <= results[limit - 1].score) return;
      let low = 0;
      let high = results.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (results[mid].score < item.score) high = mid;
        else low = mid + 1;
      }
      results.splice(low, 0, item);
      if (results.length > limit) results.pop();
    };

    const results: SearchResult[] = [];
    for (const row of rows) {
      if (!this.matchesFilter(row.path, row.language ?? "", prefix, lang)) continue;
      const lower = row.content.toLowerCase();
      if (lower.indexOf(needle) === -1) continue;
      const lines = row.content.split("\n");
      const lowerLines = lower.split("\n");
      const lineCount = Math.min(lines.length, lowerLines.length);
      for (let i = 0; i < lineCount; i++) {
        if (!lowerLines[i].includes(needle)) continue;
        const line = lines[i];
        const score = line.trim().length > 0 ? 1 / (1 + Math.abs(line.length - q.length)) : 0.1;
        if (results.length === limit && score <= results[limit - 1].score) continue;
        insertResult(results, {
          path: row.path, kind: "text", score, line_start: i + 1, line_end: i + 1,
          snippet: lines.slice(Math.max(0, i - 2), i + 3).join("\n"),
          reason: "text match in the repository index",
        });
      }
    }

    if (results.length > 0) return results;

    // Pass 2: multi-token fallback when exact phrase yields 0 hits
    const stopWords = new Set(["the", "and", "for", "with", "how", "does", "what", "from", "this", "that", "into", "are", "was", "were", "can", "not"]);
    const rawTokens = needle.match(/[\p{L}\p{N}_$]{2,}/gu) ?? [];
    const tokens = [...new Set(rawTokens.filter((t) => !stopWords.has(t)))];
    if (tokens.length < 2) return [];

    const minMatch = Math.min(2, tokens.length);
    const rows2 = this.stmts.iterateFiles.iterate() as Iterable<{ path: string; language: string; content: string }>;
    for (const row of rows2) {
      if (!this.matchesFilter(row.path, row.language ?? "", prefix, lang)) continue;
      const lower = row.content.toLowerCase();
      const haystack = row.path.toLowerCase() + "\n" + lower;
      let matchedTokens = 0;
      for (const tok of tokens) {
        if (haystack.includes(tok)) matchedTokens++;
      }
      if (matchedTokens < minMatch) continue;
      const lines = row.content.split("\n");
      const lowerLines = lower.split("\n");
      const lineCount = Math.min(lines.length, lowerLines.length);
      let bestIdx = 0;
      let bestLineMatched = 0;
      let bestLineLen = Infinity;
      for (let i = 0; i < lineCount; i++) {
        const ll = lowerLines[i];
        let lineMatched = 0;
        for (const tok of tokens) {
          if (ll.includes(tok)) lineMatched++;
        }
        if (lineMatched > bestLineMatched || (lineMatched > 0 && lineMatched === bestLineMatched && lines[i].length < bestLineLen)) {
          bestLineMatched = lineMatched;
          bestLineLen = lines[i].length;
          bestIdx = i;
        }
      }
      const baseName = path.posix.basename(row.path).toLowerCase();
      let baseMatched = 0;
      for (const tok of tokens) {
        if (baseName.includes(tok)) baseMatched++;
      }
      const score = (matchedTokens / tokens.length) * (0.5 + 0.5 * (bestLineMatched / tokens.length)) + (baseMatched > 0 ? 0.1 * (baseMatched / tokens.length) : 0);
      if (results.length === limit && score <= results[limit - 1].score) continue;
      insertResult(results, {
        path: row.path,
        kind: "text",
        score,
        line_start: bestIdx + 1,
        line_end: bestIdx + 1,
        snippet: lines.slice(Math.max(0, bestIdx - 2), bestIdx + 3).join("\n"),
        reason: "multi-term match in the repository index",
      });
    }
    return results;
  }

  async clear(): Promise<void> {
    this.db.exec(`DELETE FROM symbols; DELETE FROM files;`);
  }

  async stats(): Promise<IndexStats> {
    const fileCount = (this.stmts.countFiles.get() as any).c as number;
    const symbolCount = (this.stmts.countSymbols.get() as any).c as number;
    const languages = (this.stmts.distinctLanguages.all() as any[]).map((r) => r.language);
    const last = (this.stmts.maxIndexedAt.get() as any).t as string | null;
    return { files: fileCount, symbols: symbolCount, languages, last_indexed_at: last };
  }

  close(): void {
    this.db.close();
  }
}

function rowToSymbolRef(filePath: string) {
  return (r: any): SymbolRef => ({
    file: filePath,
    name: r.name,
    kind: r.kind as SymbolKind,
    qualified_name: r.qualified_name,
    parent_id: r.parent_id ?? undefined,
    start_line: r.start_line,
    end_line: r.end_line,
    start_byte: r.start_byte,
    end_byte: r.end_byte,
    signature: r.signature ?? undefined,
    content_hash: r.content_hash,
  });
}
