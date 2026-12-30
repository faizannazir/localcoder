import type {
  ContextManager as IContextManager,
  ContextRequest,
  ContextBundle,
  IndexStore,
  TokenCounter,
  SymbolRef,
} from "../types/index";

interface Candidate {
  path: string;
  snippet: string;
  why: string;
  range?: [number, number]; // [start_line, end_line]; absent means "whole file"
  symbol?: SymbolRef;
}

const TEST_PATH_PATTERNS = [/\.test\./, /\.spec\./, /(^|\/)tests?\//, /(^|\/)test_/, /_test\.\w+$/];

function snippetFromContent(content: string, startLine: number, endLine: number): string {
  const lines = content.split("\n");
  return lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine)).join("\n");
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "how", "does", "what", "from", "this", "that", "into", "are", "was", "were", "can", "not",
  "fix", "add", "update", "change", "error", "bug", "test", "file", "code",
  "please", "explain", "show", "tell", "help", "make", "find", "look", "need", "want", "work", "works", "working", "behaves", "using", "about", "where", "when", "why",
]);

function extractQueryTokens(query: string): string[] {
  const raw = query.match(/[\p{L}\p{N}_$]{3,}/gu) ?? [];
  const filtered = [...new Set(raw.filter((t) => !STOP_WORDS.has(t.toLowerCase())))];
  filtered.sort((a, b) => {
    const aCode = /[A-Z_]/.test(a) ? 1 : 0;
    const bCode = /[A-Z_]/.test(b) ? 1 : 0;
    return bCode - aCode || b.length - a.length;
  });
  return filtered.slice(0, 5);
}

function buildCompactOutline(content: string, symbols: SymbolRef[], queryTokens: string[]): string {
  const lines = content.split("\n");
  const head = lines.slice(0, Math.min(25, lines.length));
  const parts: string[] = [head.join("\n")];
  if (symbols.length > 0) {
    parts.push("// Symbols:");
    for (const s of symbols.slice(0, 20)) {
      parts.push(`// L${s.start_line}-${s.end_line}: ${(s.signature ?? s.qualified_name).slice(0, 100)}`);
    }
  }
  if (queryTokens.length > 0 && lines.length > 25) {
    const lowerTokens = queryTokens.map((t) => t.toLowerCase());
    const matches: string[] = [];
    for (let i = 25; i < lines.length && matches.length < 15; i++) {
      const lower = lines[i].toLowerCase();
      if (lowerTokens.some((t) => lower.includes(t))) {
        matches.push(`// L${i + 1}: ${lines[i].trim().slice(0, 100)}`);
      }
    }
    if (matches.length > 0) {
      parts.push("// Relevant lines:", ...matches);
    }
  }
  return parts.join("\n");
}

function extractImportPaths(content: string, language: string): string[] {
  const paths: string[] = [];
  if (language === "typescript" || language === "javascript") {
    for (const m of content.matchAll(/import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g)) paths.push(m[1]);
    for (const m of content.matchAll(/export\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g)) paths.push(m[1]);
    for (const m of content.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) paths.push(m[1]);
  } else if (language === "python") {
    for (const m of content.matchAll(/^\s*from\s+([\w.]+)\s+import/gm)) paths.push(m[1].replace(/\./g, "/"));
    for (const m of content.matchAll(/^\s*import\s+([\w.]+)/gm)) paths.push(m[1].replace(/\./g, "/"));
  } else if (language === "go") {
    for (const m of content.matchAll(/^\s*import\s+"([^"]+)"/gm)) paths.push(m[1]);
  } else if (language === "rust") {
    for (const m of content.matchAll(/^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm)) paths.push(`./${m[1]}`);
  }
  return paths.filter((p) => p.startsWith(".") || language === "python" || language === "go"); // only local/resolvable imports
}

export class DefaultContextManager implements IContextManager {
  constructor(private index: IndexStore, private tokenCounter: TokenCounter) {}

  async assemble(request: ContextRequest): Promise<ContextBundle> {
    const budgetMax = Math.max(
      0,
      Math.min(request.tokenBudget, request.contextWindow - request.reservedOutputTokens - request.reservedSystemTokens)
    );

    const bundle: ContextBundle = {
      files: [],
      symbols: [],
      budget_tokens_used: 0,
      budget_tokens_max: budgetMax,
      token_basis: "estimated",
      stage_reached: 1,
    };

    if (budgetMax <= 0) return bundle; // nothing to spend — stage_reached stays 1, files empty, honest about it

    const fullyIncludedFiles = new Set<string>();
    const includedRanges = new Map<string, Set<string>>();
    let basisSeenMeasured = false;
    let basisSeenEstimated = false;

    const tryAdd = async (c: Candidate): Promise<boolean> => {
      if (fullyIncludedFiles.has(c.path)) return false; // whole file already in — any narrower slice of it is redundant
      const rangeKey = c.range ? `${c.range[0]}-${c.range[1]}` : "*";
      const seen = includedRanges.get(c.path);
      if (seen?.has(rangeKey)) return false;

      const { count, basis } = await this.tokenCounter.count(c.snippet);
      if (basis === "measured") basisSeenMeasured = true;
      else basisSeenEstimated = true;

      if (bundle.budget_tokens_used + count > budgetMax) return false; // does not fit — caller decides whether to stop the stage

      bundle.budget_tokens_used += count;
      bundle.files.push({ path: c.path, snippet: c.snippet, why: c.why });
      if (c.symbol) bundle.symbols.push(c.symbol);

      if (!c.range) fullyIncludedFiles.add(c.path);
      else {
        if (!seen) includedRanges.set(c.path, new Set());
        includedRanges.get(c.path)!.add(rangeKey);
      }
      return true;
    };

    const remaining = () => budgetMax - bundle.budget_tokens_used;

    // --- Stage 1: current file -------------------------------------------------
    let currentFileRecord = request.currentFile ? await this.index.getFile(request.currentFile) : null;
    if (currentFileRecord) {
      await tryAdd({ path: currentFileRecord.path, snippet: currentFileRecord.content, why: "current file" });
    }
    bundle.stage_reached = 1;
    if (remaining() <= 0) return this.finish(bundle, basisSeenMeasured, basisSeenEstimated);

    // --- Stage 2: relevant function/class --------------------------------------
    let currentFileSymbols: SymbolRef[] = [];
    if (request.currentFile) {
      currentFileSymbols = await this.index.getSymbols(request.currentFile);
      const target =
        (request.currentSymbol && currentFileSymbols.find((s) => s.name === request.currentSymbol || s.qualified_name === request.currentSymbol)) ||
        null;
      if (target && currentFileRecord) {
        await tryAdd({
          path: target.file,
          snippet: snippetFromContent(currentFileRecord.content, target.start_line, target.end_line),
          why: `current symbol: ${target.qualified_name}`,
          range: [target.start_line, target.end_line],
          symbol: target,
        });
      }
    }
    bundle.stage_reached = 2;
    if (remaining() <= 0) return this.finish(bundle, basisSeenMeasured, basisSeenEstimated);

    // --- Stage 2b: large current file focused fallback -------------------------
    const queryTokens = extractQueryTokens(request.query);
    if (currentFileRecord && !fullyIncludedFiles.has(currentFileRecord.path) && remaining() > 40) {
      let addedSelected = false;
      if (request.selectedText && request.selectedText.trim()) {
        const idx = currentFileRecord.content.indexOf(request.selectedText);
        if (idx !== -1) {
          const startLine = currentFileRecord.content.slice(0, idx).split("\n").length;
          const endLine = startLine + request.selectedText.split("\n").length - 1;
          const winStart = Math.max(1, startLine - 25);
          const winEnd = endLine + 25;
          addedSelected = await tryAdd({
            path: currentFileRecord.path,
            snippet: snippetFromContent(currentFileRecord.content, winStart, winEnd),
            why: "current file (around selection)",
            range: [winStart, winEnd],
          });
        }
      }
      if (!addedSelected && remaining() > 40) {
        const capTokens = Math.floor(remaining() * 0.65);
        let outline = buildCompactOutline(currentFileRecord.content, currentFileSymbols, queryTokens);
        const outlineLines = outline.split("\n");
        if (outlineLines.length > 0 && outline.length / 4 > capTokens) {
          outline = outlineLines.slice(0, Math.max(8, Math.floor(capTokens / 10))).join("\n");
        }
        await tryAdd({
          path: currentFileRecord.path,
          snippet: outline,
          why: "current file (focused excerpt)",
          range: [1, Math.min(25, currentFileRecord.content.split("\n").length)],
        });
      }
    }
    if (remaining() <= 0) return this.finish(bundle, basisSeenMeasured, basisSeenEstimated);

    // --- Stage 3: related symbols (broader symbol search on the query) ---------
    let symbolHits = await this.index.query(request.query, "symbol", 8);
    if (symbolHits.length === 0 && /[\s/.,:;!?()-]/.test(request.query) && queryTokens.length > 0) {
      const seenSym = new Set<string>();
      const collected: typeof symbolHits = [];
      for (const tok of queryTokens) {
        const hits = await this.index.query(tok, "symbol", 4);
        for (const h of hits) {
          const key = `${h.path}:${h.line_start ?? 0}`;
          if (!seenSym.has(key)) {
            seenSym.add(key);
            collected.push(h);
          }
        }
      }
      symbolHits = collected;
    }
    for (const hit of symbolHits) {
      if (remaining() <= 0) break;
      if (!hit.path || hit.line_start === undefined || hit.line_end === undefined) continue;
      const file = await this.index.getFile(hit.path);
      if (!file) continue;
      await tryAdd({
        path: hit.path,
        snippet: snippetFromContent(file.content, hit.line_start, hit.line_end),
        why: `related symbol: ${hit.symbol ?? hit.reason ?? "match"}`,
        range: [hit.line_start, hit.line_end],
      });
    }
    bundle.stage_reached = 3;
    if (remaining() <= 0) return this.finish(bundle, basisSeenMeasured, basisSeenEstimated);

    // --- Stage 4: imports / dependencies + reverse callers ---------------------
    if (currentFileRecord) {
      const importPaths = extractImportPaths(currentFileRecord.content, currentFileRecord.language);
      for (const imp of importPaths) {
        if (remaining() <= 0) break;
        const resolved = await this.resolveImportToIndexedPath(imp, currentFileRecord.path);
        if (!resolved) continue;
        const file = await this.index.getFile(resolved);
        if (!file) continue;
        const addedWhole = await tryAdd({ path: file.path, snippet: file.content, why: `import of current file` });
        if (!addedWhole && remaining() > 60) {
          const syms = await this.index.getSymbols(file.path);
          const head = file.content.split("\n").slice(0, 30).join("\n");
          const sigs = syms.slice(0, 15).map((s) => `// ${s.signature ?? s.qualified_name}`).join("\n");
          await tryAdd({
            path: file.path,
            snippet: sigs ? `${head}\n${sigs}` : head,
            why: "import of current file (outline)",
            range: [1, Math.min(30, file.content.split("\n").length)],
          });
        }
      }
      const importerStore = this.index as Partial<{ findImporters(targetPath: string, limit?: number): string[] }>;
      if (typeof importerStore.findImporters === "function" && remaining() > 80) {
        const importers = importerStore.findImporters(currentFileRecord.path, 2);
        const targetStem = currentFileRecord.path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "";
        for (const impPath of importers) {
          if (remaining() <= 40) break;
          const file = await this.index.getFile(impPath);
          if (!file) continue;
          const lines = file.content.split("\n");
          const hitIdx = targetStem ? lines.findIndex((l) => l.includes(targetStem)) : 0;
          const start = Math.max(1, (hitIdx === -1 ? 0 : hitIdx) + 1 - 5);
          const end = Math.min(lines.length, start + 25);
          await tryAdd({
            path: file.path,
            snippet: snippetFromContent(file.content, start, end),
            why: "imports current file",
            range: [start, end],
          });
        }
      }
    }
    bundle.stage_reached = 4;
    if (remaining() <= 0) return this.finish(bundle, basisSeenMeasured, basisSeenEstimated);

    // --- Stage 5: relevant tests -------------------------------------------------
    const textHits = await this.index.query(request.query, "text", 15);
    for (const hit of textHits) {
      if (remaining() <= 0) break;
      if (!TEST_PATH_PATTERNS.some((re) => re.test(hit.path))) continue;
      if (!hit.snippet) continue;
      await tryAdd({ path: hit.path, snippet: hit.snippet, why: "relevant test", range: hit.line_start && hit.line_end ? [hit.line_start, hit.line_end] : undefined });
    }
    bundle.stage_reached = 5;
    if (remaining() <= 0) return this.finish(bundle, basisSeenMeasured, basisSeenEstimated);

    // --- Stage 6: other related repository files (broad text search) -----------
    for (const hit of textHits) {
      if (remaining() <= 0) break;
      if (!hit.snippet) continue;
      await tryAdd({ path: hit.path, snippet: hit.snippet, why: "related file (text match)", range: hit.line_start && hit.line_end ? [hit.line_start, hit.line_end] : undefined });
    }
    bundle.stage_reached = 6;

    return this.finish(bundle, basisSeenMeasured, basisSeenEstimated);
  }

  private finish(bundle: ContextBundle, sawMeasured: boolean, sawEstimated: boolean): ContextBundle {
    // Report "measured" only if every count that contributed was measured — mixing them
    // silently is exactly what the spec says not to do, so a mixed bundle is reported as
    // "estimated" overall (the more conservative, honest label) even if some counts were real.
    bundle.token_basis = sawEstimated ? "estimated" : sawMeasured ? "measured" : "estimated";
    return bundle;
  }

  private async resolveImportToIndexedPath(importSpecifier: string, fromFile: string): Promise<string | null> {
    const path = await import("path");
    const dir = path.dirname(fromFile);
    const stripped = importSpecifier.replace(/\.(js|mjs|cjs)$/i, "");
    const bases = stripped !== importSpecifier ? [importSpecifier, stripped] : [importSpecifier];
    const candidates: string[] = [];
    for (const b of bases) {
      candidates.push(
        b,
        `${b}.ts`,
        `${b}.tsx`,
        `${b}.mts`,
        `${b}.cts`,
        `${b}.js`,
        `${b}.jsx`,
        `${b}.mjs`,
        `${b}.cjs`,
        `${b}.py`,
        `${b}/index.ts`,
        `${b}/index.tsx`,
        `${b}/index.js`,
        `${b}/__init__.py`
      );
    }
    const seen = new Set<string>();
    for (const c of candidates) {
      const joined = path.normalize(path.join(dir, c)).split(path.sep).join("/");
      if (seen.has(joined)) continue;
      seen.add(joined);
      if (await this.index.getFile(joined)) return joined;
    }
    return null;
  }
}
