import { readFileSync, openSync, readSync, closeSync, existsSync, statSync, readdirSync } from "fs";
import path from "path";
import type { ToolRuntime, ToolResult, SandboxContext, IndexStore } from "../types/index";
import type { IndexService } from "../index/index-service";
import { IgnoreRules } from "../index/ignore";
import { detectLanguage } from "../index/language";
import { Sandbox, redactSecrets } from "./sandbox";
import { runCommand } from "./command-runner";
import type { AgentConfig } from "./config";
import { applyUnifiedPatch, unifiedDiff, diffStats } from "./unified-diff";
import { agentDir, fileVersion, hashBytes, storeBackup, storeOutput, writeAtomic } from "./workdir";
import { decodeWorkspaceText, encodeWorkspaceText, lineEndings, matchLineEndings } from "../util/workspace-text";

const READ_LIMIT_BYTES = 16_000;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_READ_FILE = 2_000_000;
const KEY_FILE_NAMES = new Set([
  "package.json", "tsconfig.json", "cargo.toml", "go.mod", "pyproject.toml",
  "requirements.txt", "makefile", "dockerfile", "docker-compose.yml", "readme.md",
  "pom.xml", "build.gradle", "build.gradle.kts", "gemfile", "composer.json",
]);

function readSource(abs: string) {
  const bytes = readFileSync(abs);
  return { ...decodeWorkspaceText(bytes), bytes };
}

function isLikelyBinaryFile(abs: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(abs, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
      return false; // UTF-16 BOM
    }
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0x00) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function findNearestLineHint(cur: string, oldText: string): string {
  const firstLine = oldText.split(/\r\n|\n|\r/).map((l) => l.trim()).find((l) => l.length >= 3);
  if (!firstLine) return "";
  const needle = firstLine.toLowerCase();
  const tokens = needle.match(/[a-z0-9_$]{3,}/g) ?? [];
  const lines = cur.split(/\r\n|\n|\r/);
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (lower.includes(needle)) {
      bestIdx = i;
      bestScore = 1000;
      break;
    }
    if (tokens.length > 0) {
      let matched = 0;
      for (const tok of tokens) {
        if (lower.includes(tok)) matched++;
      }
      const score = matched / tokens.length;
      if (score >= 0.5 && score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
  }
  if (bestIdx === -1) return "";
  return ` (nearest match near line ${bestIdx + 1}: "${lines[bestIdx].trim().slice(0, 100)}")`;
}

function applySingleReplace(
  cur: string,
  oldText: string,
  newText: string,
  lineEnding: "\n" | "\r\n" | "\r" | null | undefined
): { ok: true; next: string } | { ok: false; error: string } {
  if (oldText === "") return { ok: false, error: "old_text must not be empty" };
  const old = matchLineEndings(oldText, lineEnding);
  const replacement = matchLineEndings(newText, lineEnding);
  const n = cur.split(old).length - 1;
  let next: string;
  if (n === 1) {
    next = cur.replace(old, () => replacement);
  } else if (n > 1) {
    return { ok: false, error: `old_text matches ${n} places; include more surrounding lines so it matches exactly once` };
  } else if (typeof lineEnding === "string" && old.includes("\n")) {
    // Fallback for multi-line snippets that differ only in trailing whitespace per line.
    const eol = lineEnding;
    const curLines = cur.split(eol);
    const oldLines = old.split(eol).map((l) => l.trimEnd());
    const matches: number[] = [];
    for (let i = 0; i + oldLines.length <= curLines.length; i++) {
      let okMatch = true;
      for (let j = 0; j < oldLines.length; j++) {
        if (curLines[i + j].trimEnd() !== oldLines[j]) { okMatch = false; break; }
      }
      if (okMatch) matches.push(i);
    }
    if (matches.length === 1) {
      const at = matches[0];
      const repLines = replacement.split(eol);
      next = [...curLines.slice(0, at), ...repLines, ...curLines.slice(at + oldLines.length)].join(eol);
    } else if (matches.length > 1) {
      return { ok: false, error: `old_text matches ${matches.length} places; include more surrounding lines so it matches exactly once` };
    } else {
      return { ok: false, error: `old_text was not found in the file${findNearestLineHint(cur, oldText)}` };
    }
  } else {
    return { ok: false, error: `old_text was not found in the file${findNearestLineHint(cur, oldText)}` };
  }
  if (lineEnding === null && lineEndings(cur).join("|") !== lineEndings(next).join("|")) {
    return { ok: false, error: "Replacement must keep the line breaks in a file with mixed line endings." };
  }
  return { ok: true, next };
}

function fallbackExtractDeclarations(lines: string[], maxSymbols: number): { name: string; kind: string; start_line: number; signature: string }[] {
  const declRe = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(class|interface|type|enum|function|def|fn|func|struct|impl|trait|const|let)\s+([A-Za-z_$][\w$]*)/;
  const out: { name: string; kind: string; start_line: number; signature: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(declRe);
    if (!m) continue;
    out.push({ name: m[2], kind: m[1], start_line: i + 1, signature: lines[i].trim().slice(0, 120) });
    if (out.length >= maxSymbols) break;
  }
  return out;
}

function compileGlob(glob: string): RegExp {
  return new RegExp("^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000DS\u0000").replace(/\*/g, "[^/]*").replace(/\u0000DS\u0000/g, ".*").replace(/\?/g, ".") + "$");
}

export interface ToolRuntimeOptions {
  root: string;
  index: IndexStore;
  indexService?: IndexService;
  config: AgentConfig;
}

const ok = (data: unknown, truncated = false): ToolResult => ({ ok: true, data, truncated, size_bytes: Buffer.byteLength(JSON.stringify(data)) });
const fail = (error: string, extra: Record<string, unknown> = {}): ToolResult => {
  const data = { error, ...extra };
  return { ok: false, data, truncated: false, size_bytes: Buffer.byteLength(JSON.stringify(data)), error };
};

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string") throw new Error(`argument "${key}" (string) is required`);
  return v;
}
const safeArg = (rel: string) => (rel.startsWith("-") ? `./${rel}` : rel);
const fill = (tpl: string[], file: string) => tpl.map((t) => t.replace("{file}", safeArg(file)));

/** Keeps the lines that matter (failures/errors) plus the tail, bounded. */
export function summarizeOutput(text: string, maxChars = 2500): string {
  const lines = text.split("\n");
  if (text.length <= maxChars) return text.trim();
  const key = lines.filter((l) => /(not ok|fail|error|assert|expected|actual|✖|traceback|exception|cannot find|syntaxerror)/i.test(l)).slice(0, 25);
  const tail = lines.slice(-8);
  const out = [...key, key.length ? "..." : "", ...tail].filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n");
  return (out.length > maxChars ? out.slice(0, maxChars) + "\n[truncated]" : out) + `\n(${lines.length} lines total, full output by output_ref)`;
}

export const TOOL_NAMES = ["read_file", "file_outline", "write_file", "apply_patch", "search", "find_symbol", "list_files", "repo_overview", "grep", "read_output", "run_tests", "run_linter", "run_formatter", "run_build", "git_status", "git_diff"] as const;

const SCHEMAS = [
  { name: "read_file", description: "Read a bounded window of a workspace file (supports line range, symbol jump, or around_line)", parameters: { path: "string", start_line: "number?", end_line: "number?", around_line: "number?", context_lines: "number?", symbol: "string?", numbered: "boolean?" } },
  { name: "file_outline", description: "Show imports and symbol outline with line ranges for a large file", parameters: { path: "string", max_symbols: "number?" } },
  { name: "write_file", description: "Create a file; overwriting an existing file is the last-resort edit and needs allow_overwrite", parameters: { path: "string", content: "string", allow_overwrite: "boolean?" } },
  { name: "apply_patch", description: "Targeted edit: unified diff, single old_text->new_text replace, or atomic multi-edit array", parameters: { path: "string", patch: "string?", old_text: "string?", new_text: "string?", edits: "array?", expected_hash: "string?" } },
  { name: "search", description: "Search the repository index (text or symbol, optional path_prefix/language)", parameters: { query: "string", kind: "text|symbol?", k: "number?", path_prefix: "string?", language: "string?" } },
  { name: "find_symbol", description: "Find symbol definitions by name", parameters: { name: "string" } },
  { name: "list_files", description: "List workspace files (ignore rules applied, supports depth/glob/dirs_only/offset)", parameters: { dir: "string?", max: "number?", depth: "number?", glob: "string?", dirs_only: "boolean?", offset: "number?" } },
  { name: "repo_overview", description: "Summarize top-level directories, languages, file counts, and key entrypoints", parameters: { dir: "string?", max_dirs: "number?" } },
  { name: "grep", description: "Search workspace files for literal text or regex pattern (respects ignore rules)", parameters: { pattern: "string", dir: "string?", glob: "string?", regex: "boolean?", max: "number?", files_only: "boolean?", context_lines: "number?", case_sensitive: "boolean?" } },
  { name: "read_output", description: "Read a bounded line range of stored command output by output_ref", parameters: { ref: "string", start_line: "number?", end_line: "number?" } },
  { name: "run_tests", description: "Run the configured test command (optionally for one test file)", parameters: { target: "string?" } },
  { name: "run_linter", description: "Run the configured linter / built-in syntax check on a file", parameters: { target: "string?" } },
  { name: "run_formatter", description: "Run the configured formatter on one file", parameters: { target: "string" } },
  { name: "run_build", description: "Run the configured build command", parameters: {} },
  { name: "git_status", description: "git status --porcelain", parameters: {} },
  { name: "git_diff", description: "git diff (optionally one path)", parameters: { path: "string?" } },
];

export class DefaultToolRuntime implements ToolRuntime {
  private sb: Sandbox;
  private maxResult: number;
  private timeout: number;

  constructor(private o: ToolRuntimeOptions) {
    this.sb = new Sandbox(o.root, new IgnoreRules(o.root));
    this.maxResult = o.config.max_result_bytes ?? 4000;
    this.timeout = o.config.timeout_ms ?? 120_000;
  }

  schemas(): unknown[] { return SCHEMAS; }

  async invoke(name: string, args: Record<string, unknown>, sandbox: SandboxContext): Promise<ToolResult> {
    try {
      let given: string;
      try { given = (await import("fs")).realpathSync(sandbox.workspaceRoot); } catch { return fail("sandbox workspace is not accessible"); }
      if (given !== this.sb.realRoot) return fail("sandbox workspace does not match this tool runtime's workspace");
      switch (name) {
        case "read_file": return await this.readFile(args);
        case "file_outline": return await this.fileOutline(args);
        case "write_file": return await this.writeFile(args);
        case "apply_patch": return await this.applyPatch(args);
        case "search": return await this.search(args);
        case "find_symbol": return await this.findSymbol(args);
        case "list_files": return this.listFiles(args);
        case "repo_overview": return this.repoOverview(args);
        case "grep": return this.grep(args);
        case "read_output": return this.readOutput(args);
        case "run_tests": return await this.runTests(args);
        case "run_linter": return await this.runLinter(args);
        case "run_formatter": return await this.runFormatter(args);
        case "run_build": return this.o.config.build ? await this.exec(this.o.config.build) : fail("no build command configured");
        case "git_status": return await this.exec(["git", "-c", "core.fsmonitor=false", "--no-pager", "status", "--porcelain"]);
        case "git_diff": return await this.gitDiff(args);
        default: return fail(`unknown tool "${name}" (not in the allowlist)`);
      }
    } catch (e) {
      return fail((e as Error).message);
    }
  }

  // --- files ---------------------------------------------------------------

  private async readFile(args: Record<string, unknown>): Promise<ToolResult> {
    const c = this.sb.resolve(args.path, false);
    if (!c.ok) return fail(c.reason);
    const stat = statSync(c.abs, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile()) return fail("file not found");
    if (stat.size > MAX_READ_FILE) return fail("file too large to read (>2MB)");
    const file = readSource(c.abs);
    const lines = file.text.split(/\r\n|\n|\r/);
    const endings = lineEndings(file.text);
    const total = lines.length;
    const numbered = args.numbered === true;

    let start = Math.min(total, Math.max(1, Math.floor(Number(args.start_line)) || 1));
    let end = Math.min(total, Math.max(start, Math.floor(Number(args.end_line)) || total));

    if (typeof args.symbol === "string" && args.symbol.trim()) {
      const symName = args.symbol.trim();
      const lowerSym = symName.toLowerCase();
      const symbols = await this.o.index.getSymbols(c.rel);
      const hit = symbols.find((s) => s.name === symName || s.qualified_name === symName)
        ?? symbols.find((s) => s.name.toLowerCase() === lowerSym || s.qualified_name.toLowerCase() === lowerSym);
      if (hit) {
        start = Math.max(1, hit.start_line - 2);
        end = Math.min(total, hit.end_line + 2);
      } else {
        const escaped = symName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const declRe = new RegExp(`\\b(?:function|class|interface|type|enum|def|fn|func|struct|const|let)\\s+${escaped}\\b`);
        const lineIdx = lines.findIndex((l) => declRe.test(l));
        if (lineIdx === -1) {
          return fail(`symbol "${symName}" not found in ${c.rel}`, {
            available_symbols: symbols.slice(0, 20).map((s) => s.qualified_name),
          });
        }
        start = Math.max(1, lineIdx + 1 - 2);
        end = Math.min(total, lineIdx + 1 + 40);
      }
    } else if (args.start_line === undefined && args.around_line !== undefined) {
      const around = Math.floor(Number(args.around_line));
      if (Number.isFinite(around) && around >= 1) {
        const ctxLines = Math.min(200, Math.max(1, Math.floor(Number(args.context_lines)) || 40));
        start = Math.min(total, Math.max(1, around - ctxLines));
        end = Math.min(total, Math.max(start, around + ctxLines));
      }
    }

    const out: string[] = [];
    let bytes = 0, last = start - 1;
    let clippedLine = false;
    for (let i = start - 1; i < end; i++) {
      const bodyLine = numbered ? `${i + 1}| ${lines[i]}` : lines[i];
      const part = (out.length ? endings[i - 1] : "") + bodyLine;
      const size = Buffer.byteLength(part);
      if (bytes + size > READ_LIMIT_BYTES) {
        if (out.length === 0) {
          const buffer = Buffer.from(part);
          let cut = READ_LIMIT_BYTES;
          while ((buffer[cut] & 0xc0) === 0x80) cut--; // Keep the final code point whole.
          out.push(buffer.subarray(0, cut).toString("utf8"));
          last = i + 1;
          clippedLine = true;
        }
        break;
      }
      out.push(part); bytes += size; last = i + 1;
    }
    const partial = clippedLine || start !== 1 || last !== total;
    const has_more = last < total;
    return ok({
      path: c.rel, start_line: start, end_line: last, total_lines: total,
      content: out.join(""), hash: hashBytes(file.bytes), version: fileVersion(stat),
      partial, has_more, next_start_line: has_more ? last + 1 : null,
    }, partial);
  }

  private async fileOutline(args: Record<string, unknown>): Promise<ToolResult> {
    const c = this.sb.resolve(args.path, false);
    if (!c.ok) return fail(c.reason);
    const stat = statSync(c.abs, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile()) return fail("file not found");
    if (stat.size > MAX_READ_FILE) return fail("file too large to outline (>2MB)");
    const file = readSource(c.abs);
    const lines = file.text.split(/\r\n|\n|\r/);
    const language = detectLanguage(c.rel);
    const maxSymbols = Math.min(200, Math.max(1, Math.floor(Number(args.max_symbols)) || 80));

    const imports: string[] = [];
    for (const line of lines) {
      const t = line.trim();
      if (/^(?:import\b|export\s+.*\bfrom\b|from\s+\S+\s+import\b|const\s+.*=\s*require\(|use\s+\S|#include\s+)/.test(t)) {
        imports.push(t.slice(0, 120));
        if (imports.length >= 20) break;
      }
    }

    const indexed = await this.o.index.getSymbols(c.rel);
    const allSymbols = indexed.length > 0
      ? indexed.map((s) => ({
          name: s.qualified_name,
          kind: s.kind,
          start_line: s.start_line,
          end_line: s.end_line,
          signature: s.signature?.slice(0, 120),
        }))
      : fallbackExtractDeclarations(lines, maxSymbols + 1);
    const truncated = allSymbols.length > maxSymbols;
    const symbols = allSymbols.slice(0, maxSymbols);

    return ok({
      path: c.rel,
      language,
      total_lines: lines.length,
      size_bytes: Number(stat.size),
      hash: hashBytes(file.bytes),
      imports,
      symbol_count: symbols.length,
      symbols,
    }, truncated);
  }

  private async commit(rel: string, abs: string, before: ReturnType<typeof readSource> | null, after: string, mode: string): Promise<ToolResult> {
    const encoded = encodeWorkspaceText(after, before ?? undefined);
    if (encoded.length > MAX_WRITE_BYTES) return fail("resulting file exceeds the 512KB write limit");
    const backup_ref = before === null ? null : storeBackup(this.o.root, before.bytes);
    writeAtomic(abs, encoded);
    const warning = await this.refreshAfterMutation(rel, before === null ? "created" : "modified");
    const stats = diffStats(unifiedDiff(matchLineEndings(before?.text ?? "", "\n"), matchLineEndings(after, "\n"), rel));
    return ok({ path: rel, mode, before_hash: before === null ? null : hashBytes(before.bytes), after_hash: hashBytes(encoded), backup_ref, lines_added: stats.added, lines_removed: stats.removed, ...(warning ? { warning } : {}) });
  }

  private async refreshAfterMutation(rel: string, type: "created" | "modified"): Promise<string | undefined> {
    try { await this.o.indexService?.handleEvent({ type, path: rel }); }
    catch (error) { return `Index refresh failed for ${rel}; the file change was saved: ${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 500)}`; }
  }

  private async writeFile(args: Record<string, unknown>): Promise<ToolResult> {
    const c = this.sb.resolve(args.path, true);
    if (!c.ok) return fail(c.reason);
    const content = str(args, "content");
    const exists = existsSync(c.abs);
    if (exists && !statSync(c.abs).isFile()) return fail("path is not a regular file");
    if (exists && args.allow_overwrite !== true) return fail("file already exists: use apply_patch for targeted edits (full-file overwrite is the last resort)");
    const before = exists ? readSource(c.abs) : null;
    if (before?.lineEnding === null) return fail("Whole-file overwrite refused for mixed line endings. Use a targeted replacement.");
    const next = matchLineEndings(content, before?.lineEnding);
    if (before?.text === next) return fail("write would not change the file");
    return this.commit(c.rel, c.abs, before, next, exists ? "overwrite" : "create");
  }

  private async applyPatch(args: Record<string, unknown>): Promise<ToolResult> {
    const c = this.sb.resolve(args.path, true);
    if (!c.ok) return fail(c.reason);
    if (!existsSync(c.abs) || !statSync(c.abs).isFile()) return fail("file does not exist (use write_file to create a new file)");
    const before = readSource(c.abs);
    const cur = before.text;
    if (typeof args.expected_hash === "string" && hashBytes(before.bytes) !== args.expected_hash) return fail("file changed on disk since it was read; re-read it before editing");
    let next: string, mode: string;
    if (Array.isArray(args.edits)) {
      if (args.edits.length < 1 || args.edits.length > 20) return fail("edits must contain between 1 and 20 items");
      let working = cur;
      for (let i = 0; i < args.edits.length; i++) {
        const item = args.edits[i] as { old_text?: unknown; new_text?: unknown };
        if (!item || typeof item.old_text !== "string" || typeof item.new_text !== "string") {
          return fail(`edit #${i + 1} failed: each edit requires string old_text and new_text`);
        }
        const r = applySingleReplace(working, item.old_text, item.new_text, before.lineEnding);
        if (!r.ok) return fail(`edit #${i + 1} failed: ${r.error}`);
        working = r.next;
      }
      next = working;
      mode = "multi_replace";
    } else if (typeof args.patch === "string") {
      if (before.lineEnding === null) return fail("Patch refused for mixed line endings. Use an exact targeted replacement.");
      const r = applyUnifiedPatch(cur, args.patch);
      if (!r.ok) return fail(r.error);
      next = r.content; mode = "patch";
    } else if (typeof args.old_text === "string" && typeof args.new_text === "string") {
      const r = applySingleReplace(cur, args.old_text, args.new_text, before.lineEnding);
      if (!r.ok) return fail(r.error);
      next = r.next; mode = "replace";
    } else return fail("provide either patch, old_text and new_text, or edits");
    if (next === cur) return fail("edit produces no change");
    return this.commit(c.rel, c.abs, before, next, mode);
  }

  // --- repository queries ---------------------------------------------------

  private compactHits(rs: Awaited<ReturnType<IndexStore["query"]>>) {
    return rs.map((r) => ({ path: r.path, line_start: r.line_start, line_end: r.line_end, symbol: r.symbol, score: Number(r.score.toFixed(2)), snippet: r.snippet?.slice(0, 240) }));
  }

  private async search(args: Record<string, unknown>): Promise<ToolResult> {
    const query = str(args, "query");
    const kind = args.kind === "symbol" ? "symbol" : "text";
    const k = Math.min(10, Math.max(1, Math.floor(Number(args.k)) || 5));
    const pathPrefix = typeof args.path_prefix === "string" && args.path_prefix.trim() ? args.path_prefix.trim() : undefined;
    const language = typeof args.language === "string" && args.language.trim() ? args.language.trim().toLowerCase() : undefined;

    const filterable = this.o.index as Partial<{
      queryFiltered(q: string, kind: "symbol" | "text", k: number, opts?: { pathPrefix?: string; language?: string }): Promise<Awaited<ReturnType<IndexStore["query"]>>>;
    }>;
    let raw: Awaited<ReturnType<IndexStore["query"]>>;
    if (typeof filterable.queryFiltered === "function") {
      raw = await filterable.queryFiltered(query, kind, k, { pathPrefix, language });
    } else {
      raw = await this.o.index.query(query, kind, pathPrefix || language ? Math.max(k * 5, 25) : k);
      if (pathPrefix || language) {
        const norm = pathPrefix?.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
        raw = raw.filter((h) => {
          if (norm && norm !== "." && h.path !== norm && !h.path.startsWith(norm + "/")) return false;
          if (language && detectLanguage(h.path).toLowerCase() !== language) return false;
          return true;
        }).slice(0, k);
      }
    }
    const hits = this.compactHits(raw);
    return ok({ query, kind, count: hits.length, hits });
  }

  private async findSymbol(args: Record<string, unknown>): Promise<ToolResult> {
    const hits = this.compactHits(await this.o.index.query(str(args, "name"), "symbol", 8));
    return ok({ name: args.name, count: hits.length, hits });
  }

  private grep(args: Record<string, unknown>): ToolResult {
    const pattern = str(args, "pattern");
    if (!pattern) return fail("pattern must not be empty");
    const isRegex = args.regex === true;
    const caseSensitive = args.case_sensitive === true;
    const filesOnly = args.files_only === true;
    const contextLines = filesOnly ? 0 : Math.min(3, Math.max(0, Math.floor(Number(args.context_lines)) || 0));
    let re: RegExp | null = null;
    if (isRegex) {
      try { re = new RegExp(pattern, caseSensitive ? "" : "i"); }
      catch (e) { return fail(`invalid regex pattern: ${(e as Error).message}`); }
    }
    const dirArg = typeof args.dir === "string" && args.dir !== "" && args.dir !== "." ? args.dir : null;
    const base = dirArg ? this.sb.resolve(dirArg, false) : this.sb.resolve(".", false, true);
    if (!base.ok) return fail(base.reason);
    if (!existsSync(base.abs) || !statSync(base.abs).isDirectory()) return fail("directory not found");
    const maxHits = Math.min(50, Math.max(1, Math.floor(Number(args.max)) || 20));
    const glob = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : null;
    const globRe = glob ? compileGlob(glob) : null;
    const ignore = new IgnoreRules(this.o.root);
    const hits: { path: string; line?: number; text?: string; matches?: number; context_before?: string[]; context_after?: string[] }[] = [];
    let bytes = 0;
    let cut = false;
    const needle = isRegex ? "" : (caseSensitive ? pattern : pattern.toLowerCase());
    const walk = (dir: string) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
      catch { return; }
      for (const e of entries) {
        if (cut) return;
        if (e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        const rel = path.relative(this.sb.realRoot, abs).split(path.sep).join("/");
        if (ignore.shouldIgnore(rel, e.isDirectory())) continue;
        if (e.isDirectory()) { walk(abs); continue; }
        if (!e.isFile()) continue;
        if (globRe && !globRe.test(rel) && !globRe.test(e.name)) continue;
        let text: string;
        try {
          const st = statSync(abs);
          if (st.size > MAX_READ_FILE) continue;
          if (isLikelyBinaryFile(abs)) continue;
          text = readSource(abs).text;
        } catch { continue; }
        if (!isRegex && !(caseSensitive ? text : text.toLowerCase()).includes(needle)) continue;
        const lines = text.split(/\r\n|\n|\r/);
        let fileMatchCount = 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const matched = re ? re.test(line) : (caseSensitive ? line : line.toLowerCase()).includes(needle);
          if (!matched) continue;
          fileMatchCount++;
          if (filesOnly) continue;
          const preview = redactSecrets(line).slice(0, 200);
          const item: { path: string; line: number; text: string; context_before?: string[]; context_after?: string[] } = { path: rel, line: i + 1, text: preview };
          if (contextLines > 0) {
            item.context_before = lines.slice(Math.max(0, i - contextLines), i).map((l) => redactSecrets(l).slice(0, 160));
            item.context_after = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map((l) => redactSecrets(l).slice(0, 160));
          }
          const itemSize = Buffer.byteLength(JSON.stringify(item)) + 2;
          if (hits.length >= maxHits || bytes + itemSize > this.maxResult) { cut = true; return; }
          hits.push(item);
          bytes += itemSize;
        }
        if (filesOnly && fileMatchCount > 0) {
          const item = { path: rel, matches: fileMatchCount };
          const itemSize = Buffer.byteLength(JSON.stringify(item)) + 2;
          if (hits.length >= maxHits || bytes + itemSize > this.maxResult) { cut = true; return; }
          hits.push(item);
          bytes += itemSize;
        }
      }
    };
    walk(base.abs);
    return ok({ pattern, count: hits.length, hits }, cut);
  }

  private readOutput(args: Record<string, unknown>): ToolResult {
    const ref = str(args, "ref");
    if (!/^[a-f0-9]+$/i.test(ref)) return fail("invalid output_ref format");
    const file = path.join(agentDir(this.o.root), "outputs", `${ref}.txt`);
    if (!existsSync(file) || !statSync(file).isFile()) return fail(`stored output "${ref}" not found`);
    const content = redactSecrets(readFileSync(file, "utf8"));
    const lines = content.split("\n");
    const total = lines.length;
    const start = Math.min(total, Math.max(1, Math.floor(Number(args.start_line)) || 1));
    const end = Math.min(total, Math.max(start, Math.floor(Number(args.end_line)) || Math.min(total, start + 199)));
    const slice = lines.slice(start - 1, end).join("\n");
    const limited = slice.length > this.maxResult ? slice.slice(0, this.maxResult) : slice;
    const truncated = limited.length < slice.length || start > 1 || end < total;
    return ok({ ref, start_line: start, end_line: end, total_lines: total, content: limited }, truncated);
  }

  private listFiles(args: Record<string, unknown>): ToolResult {
    const dirArg = typeof args.dir === "string" && args.dir !== "" && args.dir !== "." ? args.dir : null;
    const base = dirArg ? this.sb.resolve(dirArg, false) : this.sb.resolve(".", false, true);
    if (!base.ok) return fail(base.reason);
    if (!existsSync(base.abs) || !statSync(base.abs).isDirectory()) return fail("directory not found");
    const max = Math.min(200, Math.max(1, Math.floor(Number(args.max)) || 100));
    const maxDepth = typeof args.depth === "number" && Number.isFinite(args.depth) && args.depth >= 1 ? Math.floor(args.depth) : Infinity;
    const glob = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : null;
    const globRe = glob ? compileGlob(glob) : null;
    const dirsOnly = args.dirs_only === true;
    const offset = Math.max(0, Math.floor(Number(args.offset)) || 0);
    const ignore = new IgnoreRules(this.o.root);
    const files: string[] = [];
    let skipped = 0;
    let bytes = 0, cut = false;
    const walk = (dir: string, depth: number) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
      catch { return; }
      for (const e of entries) {
        if (cut) return;
        if (e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        const rel = path.relative(this.sb.realRoot, abs).split(path.sep).join("/");
        if (ignore.shouldIgnore(rel, e.isDirectory())) continue;
        if (e.isDirectory()) {
          if (dirsOnly && (!globRe || globRe.test(rel) || globRe.test(e.name))) {
            if (skipped < offset) { skipped++; }
            else {
              const label = rel + "/";
              bytes += label.length + 3;
              if (files.length >= max || bytes > this.maxResult) { cut = true; return; }
              files.push(label);
            }
          }
          if (depth < maxDepth) walk(abs, depth + 1);
        } else if (e.isFile() && !dirsOnly) {
          if (globRe && !globRe.test(rel) && !globRe.test(e.name)) continue;
          if (skipped < offset) { skipped++; continue; }
          bytes += rel.length + 3;
          if (files.length >= max || bytes > this.maxResult) { cut = true; return; }
          files.push(rel);
        }
      }
    };
    walk(base.abs, 1);
    const payload: Record<string, unknown> = { dir: base.rel || ".", count: files.length, files };
    if (offset > 0) payload.offset = offset;
    if (dirsOnly) payload.dirs_only = true;
    return ok(payload, cut);
  }

  private repoOverview(args: Record<string, unknown>): ToolResult {
    const dirArg = typeof args.dir === "string" && args.dir !== "" && args.dir !== "." ? args.dir : null;
    const base = dirArg ? this.sb.resolve(dirArg, false) : this.sb.resolve(".", false, true);
    if (!base.ok) return fail(base.reason);
    if (!existsSync(base.abs) || !statSync(base.abs).isDirectory()) return fail("directory not found");
    const maxDirs = Math.min(40, Math.max(1, Math.floor(Number(args.max_dirs)) || 20));
    const ignore = new IgnoreRules(this.o.root);
    const dirCounts = new Map<string, number>();
    const langCounts = new Map<string, number>();
    const keyFiles: string[] = [];
    let totalFiles = 0;

    const summaryStore = this.o.index as Partial<{
      getRepoSummary(maxDirs?: number): {
        total_files: number;
        total_symbols: number;
        by_directory: { dir: string; files: number }[];
        by_language: { language: string; files: number }[];
        largest_files: { path: string; size_bytes: number }[];
      };
    }>;

    const collectKeyFiles = (rel: string) => {
      if (keyFiles.length >= 20) return;
      const lower = rel.toLowerCase();
      const baseName = path.posix.basename(lower);
      if (
        (!rel.includes("/") && KEY_FILE_NAMES.has(baseName)) ||
        /^(?:src|app|lib)\/(?:index|main|app|server)\.[a-z0-9]+$/i.test(rel)
      ) {
        keyFiles.push(rel);
      }
    };

    const walkKeys = (dir: string, depth: number) => {
      if (depth > 2 || keyFiles.length >= 20) return;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
      catch { return; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        const rel = path.relative(this.sb.realRoot, abs).split(path.sep).join("/");
        if (ignore.shouldIgnore(rel, e.isDirectory())) continue;
        if (e.isFile()) collectKeyFiles(rel);
        else if (e.isDirectory() && depth < 2) walkKeys(abs, depth + 1);
      }
    };

    if (!dirArg && typeof summaryStore.getRepoSummary === "function") {
      const s = summaryStore.getRepoSummary(maxDirs);
      if (s.total_files > 0) {
        walkKeys(base.abs, 1);
        return ok({
          dir: ".",
          total_files: s.total_files,
          total_symbols: s.total_symbols,
          top_directories: s.by_directory,
          languages: s.by_language,
          key_files: keyFiles,
          largest_files: s.largest_files.slice(0, 5),
        });
      }
    }

    const walk = (dir: string) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
      catch { return; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        const rel = path.relative(this.sb.realRoot, abs).split(path.sep).join("/");
        if (ignore.shouldIgnore(rel, e.isDirectory())) continue;
        if (e.isDirectory()) { walk(abs); continue; }
        if (!e.isFile()) continue;
        totalFiles++;
        const subRel = dirArg ? path.posix.relative(base.rel, rel) : rel;
        const slash = subRel.indexOf("/");
        const topDir = slash === -1 ? "." : subRel.slice(0, slash);
        dirCounts.set(topDir, (dirCounts.get(topDir) ?? 0) + 1);
        const lang = detectLanguage(rel);
        langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
        collectKeyFiles(rel);
      }
    };
    walk(base.abs);

    const top_directories = [...dirCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxDirs)
      .map(([dir, files]) => ({ dir, files }));
    const languages = [...langCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 15)
      .map(([language, files]) => ({ language, files }));

    return ok({
      dir: base.rel || ".",
      total_files: totalFiles,
      top_directories,
      languages,
      key_files: keyFiles,
    });
  }

  // --- commands -------------------------------------------------------------

  private async exec(argv: string[], extra: Record<string, unknown> = {}): Promise<ToolResult> {
    const r = await runCommand(argv, this.o.root, { timeout_ms: this.timeout, max_bytes: 256 * 1024 });
    if (r.spawn_error) return fail(`could not start "${argv[0]}": ${r.spawn_error}`);
    const output = redactSecrets(r.output);
    const passed = r.exit_code === 0 && !r.timed_out;
    const data = {
      command: argv.join(" "), exit_code: r.exit_code, timed_out: r.timed_out, passed,
      summary: summarizeOutput(output), output_ref: storeOutput(this.o.root, output), output_truncated: r.truncated, duration_ms: r.duration_ms, ...extra,
    };
    const res = ok(data, r.truncated);
    if (!passed) res.ok = false, res.error = r.timed_out ? "timed out" : `exit code ${r.exit_code}`;
    return res;
  }

  private target(args: Record<string, unknown>): { rel: string } | ToolResult | null {
    if (args.target === undefined) return null;
    const c = this.sb.resolve(args.target, false);
    if (!c.ok) return fail(c.reason);
    if (!existsSync(c.abs) || !statSync(c.abs).isFile()) return fail("target file not found");
    return { rel: c.rel };
  }

  private async runTests(args: Record<string, unknown>): Promise<ToolResult> {
    const t = this.target(args);
    if (t && "ok" in t) return t;
    if (t) {
      if (!this.o.config.test_target) return fail("no targeted test command configured (test_target)");
      return this.exec(fill(this.o.config.test_target, t.rel));
    }
    return this.o.config.test ? this.exec(this.o.config.test) : fail("no test command configured");
  }

  private async runLinter(args: Record<string, unknown>): Promise<ToolResult> {
    const t = this.target(args);
    if (t && "ok" in t) return t;
    if (!t) return this.o.config.lint ? this.exec(this.o.config.lint) : fail("no linter configured");
    if (this.o.config.lint_target) return this.exec(fill(this.o.config.lint_target, t.rel));
    const ext = path.extname(t.rel).toLowerCase();
    if ([".js", ".mjs", ".cjs"].includes(ext)) return this.exec(["node", "--check", safeArg(t.rel)], { builtin: "syntax-check" });
    if (ext === ".py") return this.exec([process.platform === "win32" ? "python" : "python3", "-m", "py_compile", safeArg(t.rel)], { builtin: "syntax-check" });
    return fail("no linter or built-in syntax check for this file type");
  }

  private async runFormatter(args: Record<string, unknown>): Promise<ToolResult> {
    if (!this.o.config.format_target) return fail("no formatter configured (format_target)");
    const t = this.target(args);
    if (!t) return fail("run_formatter requires a target file");
    if ("ok" in t) return t;
    const c = this.sb.resolve(t.rel, true);
    if (!c.ok) return fail(c.reason);
    const before = readSource(c.abs);
    if (before.lineEnding === null) return fail("Formatter refused for mixed line endings.");
    const mode = statSync(c.abs).mode;
    const backup_ref = storeBackup(this.o.root, before.bytes);
    const res = await this.exec(fill(this.o.config.format_target, t.rel));
    const target = this.sb.resolve(t.rel, true);
    if (!target.ok || target.abs !== c.abs) return fail("Formatter changed the target path.");
    let after: Buffer;
    try {
      const formatted = readSource(c.abs);
      after = encodeWorkspaceText(matchLineEndings(formatted.text, before.lineEnding), before);
      if (!formatted.bytes.equals(after)) writeAtomic(c.abs, after, mode);
    } catch {
      writeAtomic(c.abs, before.bytes, mode);
      return fail("Formatter output was unreadable or invalid. Restored the original file.");
    }
    if (!after.equals(before.bytes)) {
      (res.data as any).edit = { path: c.rel, before_hash: hashBytes(before.bytes), after_hash: hashBytes(after), backup_ref };
      const warning = await this.refreshAfterMutation(c.rel, "modified");
      if (warning) (res.data as any).warning = warning;
    }
    return res;
  }

  private async gitDiff(args: Record<string, unknown>): Promise<ToolResult> {
    const base = ["git", "-c", "core.fsmonitor=false", "--no-pager", "diff", "--no-color", "--no-ext-diff", "--no-textconv"];
    if (args.path === undefined) return this.exec(base);
    const c = this.sb.resolve(args.path, false);
    if (!c.ok) return fail(c.reason);
    return this.exec([...base, "--", safeArg(c.rel)]);
  }
}

