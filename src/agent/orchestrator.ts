import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { AgentEvent, AgentRequest, IndexStore, ToolResult, ToolRuntime, UndoResult, Verification } from "../types/index";
import type { IndexService } from "../index/index-service";
import { IgnoreRules } from "../index/ignore";
import { AdaptiveContextManager } from "../memory/adaptive-context-manager";
import type { MemoryStore } from "../memory/memory-store";
import { EstimatingTokenCounter } from "../context/token-counter";
import { decodeWorkspaceText, matchLineEndings } from "../util/workspace-text";
import { extractLocationsFromFailure } from "./coding-agent";
import type { AgentConfig, OrchestrateRole } from "./config";
import { extractJson } from "./json-extract";
import { BudgetError, fitPrompt, type PromptSection } from "./prompt";
import { Sandbox } from "./sandbox";
import { AgentStateStore, newState, type AgentState, type ProposedEdit, type ReviewResult } from "./state";
import { unifiedDiff } from "./unified-diff";
import { fileVersion, hashBytes, loadBackup, loadBackupBytes, writeAtomic } from "./workdir";
import { unlinkSync } from "node:fs";
import type { SmartModelWorkflow } from "./orchestrator-workflow";
import type { RoleModel } from "./model-workflow";

const PROMPT_OVERHEAD = 64;

const ORCHESTRATE_PLAN_SYS = `You are a lead software architect orchestrating a multi-model coding workflow. Return ONLY a JSON object with:
- "strategy": "direct" or "multi_step"
- "plan": array of 1-6 concise steps
- "queries": array of 0-4 literal search terms (not questions)
- "files": array of up to 8 relevant relative file paths from the repository context (or new paths when creating files)
- "subtasks": array of 1-6 objects, each with "id" (string), "title" (short imperative title), "description" (specific task), "target_files" (relative paths array), "queries" (optional string array), and "role" ("coder" or "researcher").
Use real repository paths only. Never copy placeholders.`;

const RESEARCH_BRIEF_SYS = `You are a read-only code researcher. Analyze the goal, search results, and file excerpts, and return ONLY a JSON object with:
- "summary": concise technical brief (<= 800 chars)
- "key_symbols": array of important symbol names
- "recommended_edits": array of concise edit instructions
- "risks": array of edge cases or test risks to watch for.`;

const ORCHESTRATE_EDIT_SYS = `You are an expert coding agent working on a subtask. Return ONLY a JSON object with:
- "reasoning": brief actual diagnosis
- "no_change_needed": boolean
- "edits": array of at most 6 operations ("op":"replace" with exact "old_text"/"new_text", "op":"multi_replace" with "edits":[{old_text,new_text}], "op":"patch" with unified "patch", or "op":"write" with "content" for new files only)
- "read_files": optional array of up to 4 relative file paths or objects { "path", "start_line"?, "end_line"?, "around_line"?, "symbol"? } if you need to read more context before editing
- "search_queries": optional array of up to 3 literal search terms if you need to search before editing.
Prefer minimal targeted "replace" or "multi_replace" edits. Never touch secrets or .env.`;

const ORCHESTRATE_REVIEW_SYS = `You are an independent read-only code reviewer. Inspect the goal, diff, file excerpts, and validation evidence. Return ONLY a JSON object with:
- "approved": boolean (true ONLY if goal is satisfied and evidence supports it; requires empty findings)
- "summary": short assessment
- "findings": array of at most 12 objects with "path", optional positive integer "line", and "message".
Rejections require at least one actionable finding. Never claim tests ran unless shown in validation evidence.`;

interface Subtask {
  id: string;
  title: string;
  description: string;
  target_files: string[];
  queries: string[];
  role: "coder" | "researcher";
  status: "pending" | "in_progress" | "done" | "failed" | "skipped";
}

interface View {
  path: string;
  content: string;
  start: number;
  end: number;
  total: number;
  hash: string;
  version?: string;
  partial: boolean;
}

export interface OrchestratorDeps {
  root: string;
  index: IndexStore;
  memory: MemoryStore;
  indexService?: IndexService;
  tools: ToolRuntime;
  workflow: SmartModelWorkflow;
  stateStore: AgentStateStore;
  config: AgentConfig;
  planOnly?: boolean;
  maxSubtasks?: number;
  maxViewFiles?: number;
  maxFixAttempts?: number;
  now?: () => number;
  aborted?: () => boolean;
  signal?: AbortSignal;
}

function splitThinking(text: string): { thinking: string; rest: string } {
  const parts: string[] = [];
  const rest = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) parts.push(trimmed);
    return "";
  });
  return { thinking: parts.join("\n\n"), rest };
}

export class MultiModelOrchestrator {
  private sandbox: Sandbox;
  private views = new Map<string, View>();
  private state!: AgentState;
  private subtasks: Subtask[] = [];
  private researchBrief = "";
  private deadline = 0;
  private startedAt = 0;
  private now: () => number;
  private maxSubtasks: number;
  private maxViewFiles: number;
  private maxFixAttempts: number;
  private maxWallSeconds = 600;
  private maxToolCalls = 80;

  constructor(private d: OrchestratorDeps) {
    this.sandbox = new Sandbox(d.root, new IgnoreRules(d.root));
    this.now = d.now ?? Date.now;
    this.maxSubtasks = d.maxSubtasks ?? d.config.orchestrate?.max_subtasks ?? 6;
    this.maxViewFiles = d.maxViewFiles ?? d.config.orchestrate?.max_view_files ?? 8;
    this.maxFixAttempts = d.maxFixAttempts ?? 3;
  }

  get currentState(): AgentState { return this.state; }
  get currentResearchBrief(): string { return this.researchBrief; }

  private guard(): void {
    if (this.d.signal?.aborted || this.d.aborted?.()) throw new Error("run aborted (client disconnected)");
    if (this.now() > this.deadline) throw new Error(`wall-clock limit reached (${this.maxWallSeconds}s)`);
  }

  private save(): void {
    this.d.stateStore.save(this.state);
  }

  private checklistEvent(): AgentEvent {
    return {
      type: "step_update",
      task_id: this.state.task_id,
      steps: this.subtasks.map((s) => ({ id: s.id, title: s.title, role: s.role, status: s.status })),
    };
  }

  private async *callTool(name: string, args: Record<string, unknown>, phase: string): AsyncGenerator<AgentEvent, ToolResult> {
    this.guard();
    if (this.state.tool_calls >= this.maxToolCalls) throw new Error(`tool call limit reached (${this.maxToolCalls})`);
    const id = ++this.state.tool_calls;
    const preview: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      preview[k] = typeof v === "string" && v.length > 300 ? v.slice(0, 300) + `…(${v.length} chars)` : v;
    }
    yield { type: "tool_call", task_id: this.state.task_id, phase, id, name, args: preview };
    this.guard();
    const result = await this.d.tools.invoke(name, args, { workspaceRoot: this.d.root });
    yield { type: "tool_result", task_id: this.state.task_id, phase, id, name, result };
    return result;
  }

  private async *observe(phase: string, tool: string, ok: boolean, summary: string, ref?: string): AsyncGenerator<AgentEvent> {
    const id = this.state.observations.length + 1;
    this.state.observations.push({ id, tool, ok, summary: summary.slice(0, 3000), ref });
    if (this.state.observations.length > 60) this.state.observations.splice(0, this.state.observations.length - 60);
    yield { type: "observation", task_id: this.state.task_id, phase, content: summary, ref };
  }

  private async *ensureView(
    p: string,
    phase: string,
    opts?: { start_line?: number; end_line?: number; around_line?: number; context_lines?: number; symbol?: string }
  ): AsyncGenerator<AgentEvent, View | null> {
    const targeted = Boolean(opts && (opts.start_line !== undefined || opts.end_line !== undefined || opts.around_line !== undefined || opts.symbol !== undefined));
    if (!targeted) {
      const cached = this.views.get(p);
      if (cached?.version) {
        const checked = this.sandbox.resolve(p, false);
        if (checked.ok && checked.rel === cached.path) {
          const stat = statSync(checked.abs, { bigint: true, throwIfNoEntry: false });
          if (stat?.isFile() && fileVersion(stat) === cached.version) return cached;
        }
      }
      this.views.delete(p);
    }
    const args: Record<string, unknown> = { path: p };
    if (opts?.start_line !== undefined) args.start_line = opts.start_line;
    if (opts?.end_line !== undefined) args.end_line = opts.end_line;
    if (opts?.around_line !== undefined) args.around_line = opts.around_line;
    if (opts?.context_lines !== undefined) args.context_lines = opts.context_lines;
    if (opts?.symbol !== undefined) args.symbol = opts.symbol;
    const res = yield* this.callTool("read_file", args, phase);
    if (!res.ok) {
      yield* this.observe(phase, "read_file", false, `could not read ${p}: ${res.error}`);
      return null;
    }
    const dd = res.data as any;
    const view: View = {
      path: dd.path, content: dd.content, start: dd.start_line, end: dd.end_line,
      total: dd.total_lines, hash: dd.hash, version: dd.version, partial: dd.partial,
    };
    if (!targeted) this.views.set(p, view);
    this.state.files_read[dd.path] = dd.hash;
    return view;
  }

  private renderViews(views: View[]): string {
    return views.map((v) => `=== ${v.path} (lines ${v.start}-${v.end} of ${v.total}${v.partial ? ", PARTIAL" : ""}${v.partial && v.end < v.total ? `, has_more: next_start_line=${v.end + 1}` : ""}, hash ${v.hash.slice(0, 8)}) ===\n${v.content}`).join("\n\n");
  }

  private changedPaths(): string[] {
    return [...new Set(this.state.edits.map((e) => e.path))];
  }

  private readWhole(p: string): string {
    const c = this.sandbox.resolve(p, false);
    return c.ok && existsSync(c.abs) ? decodeWorkspaceText(readFileSync(c.abs)).text : "";
  }

  private originalOf(p: string): string {
    const first = this.state.edits.find((e) => e.path === p);
    return !first || first.backup_ref === null ? "" : loadBackup(this.d.root, first.backup_ref);
  }

  private finalDiff(files: string[]): string {
    return files.map((p) => {
      const original = matchLineEndings(this.originalOf(p), "\n");
      const current = matchLineEndings(this.readWhole(p), "\n");
      return unifiedDiff(original, current, p);
    }).filter(Boolean).join("\n");
  }

  private async *askRole<T>(
    role: OrchestrateRole,
    phase: string,
    system: string,
    buildSections: (budget: number, adaptive: AdaptiveContextManager) => Promise<PromptSection[]>,
    validate: (obj: unknown) => T,
    purpose: string
  ): AsyncGenerator<AgentEvent, T> {
    this.guard();
    const modelId = await this.d.workflow.resolveModelId(role);
    yield { type: "model", task_id: this.state.task_id, phase, role, model_id: modelId };
    const signal = AbortSignal.any([
      ...(this.d.signal ? [this.d.signal] : []),
      AbortSignal.timeout(Math.max(1, Math.ceil(this.deadline - this.now()))),
    ]);
    let capturedThinking = "";
    let tokensUsed = 0;

    const result = await this.d.workflow.withRole(role, async (model: RoleModel) => {
      this.maxWallSeconds = Math.max(this.maxWallSeconds, model.policy.max_agent_wall_seconds);
      this.maxToolCalls = Math.max(this.maxToolCalls, model.policy.max_tool_calls);
      const budget = Math.min(model.policy.max_context_tokens, model.decision.ctx_window) - model.decision.max_output_tokens - PROMPT_OVERHEAD;
      if (budget <= 0) throw new Error(`token budget too small for role "${role}"`);
      const adaptive = new AdaptiveContextManager(this.d.index, this.d.memory, model.tokenCounter);
      const built = await buildSections(budget, adaptive);
      let nudge = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        this.guard();
        let fit;
        try {
          fit = await fitPrompt(system, nudge ? [...built, { id: "format", text: nudge, priority: 99 }] : built, budget, model.tokenCounter);
        } catch (e) {
          if (e instanceof BudgetError) throw new Error(e.message);
          throw e;
        }
        let text = "";
        for await (const tok of model.backend.generate({ mode: "chat", messages: fit.messages }, {
          signal, max_tokens: model.decision.max_output_tokens, temperature: 0.2,
        })) {
          this.guard();
          text += tok.token;
        }
        this.state.model_calls++;
        this.state.prompt_tokens_total += fit.tokens;
        tokensUsed += fit.tokens;
        if (fit.basis === "estimated") this.state.token_basis = "estimated";
        const { thinking, rest } = splitThinking(text);
        if (thinking) capturedThinking = thinking;
        const parsed = extractJson(rest || text);
        if (parsed) {
          try { return validate(parsed); }
          catch (err) { nudge = `Invalid JSON response: ${(err as Error).message}. Reply with ONLY the JSON object.`; }
        } else {
          nudge = "Your previous reply contained no valid JSON object. Reply with ONLY the JSON object.";
        }
      }
      throw new Error(`model (${modelId}) did not return valid JSON for ${purpose}`);
    }, signal);

    if (tokensUsed > 0) {
      this.d.workflow.addTokens(role, modelId, tokensUsed);
    }
    if (capturedThinking) {
      yield { type: "thinking", task_id: this.state.task_id, phase, role, content: capturedThinking.slice(0, 2000) };
    }
    return result;
  }

  private async *applyProposedEdits(edits: ProposedEdit[], phase: string): AsyncGenerator<AgentEvent, number> {
    let applied = 0;
    for (const e of edits) {
      if (e.status !== "pending") continue;
      let name: string;
      let args: Record<string, unknown>;
      if (e.op === "write") {
        name = "write_file";
        args = { path: e.path, content: e.content, allow_overwrite: this.state.failed_targeted_edit_paths.includes(e.path) };
      } else {
        name = "apply_patch";
        args = e.op === "patch"
          ? { path: e.path, patch: e.patch }
          : e.op === "multi_replace"
            ? { path: e.path, edits: e.edits }
            : { path: e.path, old_text: e.old_text, new_text: e.new_text };
        if (this.state.files_read[e.path]) args.expected_hash = this.state.files_read[e.path];
      }
      const res = yield* this.callTool(name, args, phase);
      if (res.ok) {
        const dd = res.data as any;
        e.status = "applied";
        this.state.edits.push({
          path: dd.path, op: e.op, before_hash: dd.before_hash, after_hash: dd.after_hash,
          backup_ref: dd.backup_ref, step: this.state.tool_calls,
        });
        this.state.files_read[dd.path] = dd.after_hash;
        this.views.delete(dd.path);
        applied++;
        yield* this.observe(phase, name, true, `edited ${dd.path} via ${dd.mode} (+${dd.lines_added} -${dd.lines_removed})`);
        this.save();
      } else {
        e.status = "failed";
        e.error = res.error ?? "failed";
        if ((e.op === "patch" || e.op === "replace" || e.op === "multi_replace") && !this.state.failed_targeted_edit_paths.includes(e.path)) {
          this.state.failed_targeted_edit_paths.push(e.path);
        }
        yield* this.observe(phase, name, false, `edit rejected for ${e.path}: ${e.error}`);
      }
    }
    return applied;
  }

  private async *formatChanged(phase: string): AsyncGenerator<AgentEvent> {
    if (!this.d.config.format_target) return;
    for (const p of this.changedPaths().slice(0, 5)) {
      const r = yield* this.callTool("run_formatter", { target: p }, phase);
      const edit = (r.data as any)?.edit;
      if (edit) {
        this.state.edits.push({
          path: edit.path, op: "format", before_hash: edit.before_hash, after_hash: edit.after_hash,
          backup_ref: edit.backup_ref, step: this.state.tool_calls,
        });
        this.state.files_read[edit.path] = edit.after_hash;
        this.views.delete(edit.path);
      }
    }
  }

  private async targetedTests(changed: string[]): Promise<string[]> {
    const found: string[] = [];
    const isTest = (p: string) => /\.(test|spec)\.[^/]+$/.test(p) || /(^|\/)test_[^/]+$/.test(p) || /_test\.[^/]+$/.test(p);
    for (const p of changed) {
      if (isTest(p)) { found.push(p); continue; }
      const dir = path.posix.dirname(p), base = path.posix.basename(p), ext = path.posix.extname(base);
      const stem = base.slice(0, base.length - ext.length);
      const at = (d: string, n: string) => (d === "." ? n : `${d}/${n}`);
      const cands = [
        at(dir, `${stem}.test${ext}`), at(dir, `${stem}.spec${ext}`),
        `test/${stem}.test${ext}`, `tests/${stem}.test${ext}`,
        at(dir, `test_${stem}${ext}`), at(dir, `${stem}_test${ext}`),
        `tests/test_${stem}${ext}`, `test/test_${stem}${ext}`,
      ];
      for (const c of cands) {
        if (await this.d.index.getFile(c)) { found.push(c); break; }
      }
    }
    return [...new Set(found)];
  }

  private async *runVerification(): AsyncGenerator<AgentEvent, { ok: boolean; verification: Verification; summary: string }> {
    const changed = this.changedPaths();
    let lintOk = false;
    let targetedOk = false;

    for (const p of changed.slice(0, 8)) {
      const r = yield* this.callTool("run_linter", { target: p }, "TEST");
      const ran = (r.data as any)?.exit_code !== undefined;
      if (!ran) continue;
      if (r.ok) lintOk = true;
      else {
        const summary = `syntax/lint check failed for ${p}:\n${(r.data as any).summary}`;
        yield* this.observe("TEST", "run_linter", false, summary, (r.data as any).output_ref);
        return { ok: false, verification: "none", summary };
      }
    }

    for (const t of (await this.targetedTests(changed)).slice(0, 4)) {
      const r = yield* this.callTool("run_tests", { target: t }, "TEST");
      const ran = (r.data as any)?.exit_code !== undefined;
      if (!ran) break;
      if (r.ok) targetedOk = true;
      else {
        const summary = `targeted test failed (${t}):\n${(r.data as any).summary}`;
        yield* this.observe("TEST", "run_tests", false, summary, (r.data as any).output_ref);
        return { ok: false, verification: "none", summary };
      }
    }

    if (this.d.config.build) {
      const r = yield* this.callTool("run_build", {}, "VERIFY");
      const ran = (r.data as any)?.exit_code !== undefined;
      if (ran && !r.ok) {
        const summary = `build failed:\n${(r.data as any).summary}`;
        yield* this.observe("VERIFY", "run_build", false, summary, (r.data as any).output_ref);
        return { ok: false, verification: "none", summary };
      }
      if (ran && r.ok) yield* this.observe("VERIFY", "run_build", true, "build passed");
    }

    if (this.d.config.test) {
      const r = yield* this.callTool("run_tests", {}, "VERIFY");
      if (r.ok) {
        yield* this.observe("VERIFY", "run_tests", true, `full test run passed:\n${(r.data as any)?.summary ?? ""}`, (r.data as any)?.output_ref);
        return { ok: true, verification: "full", summary: "full test suite passed" };
      }
      const dd = r.data as any;
      if (dd?.exit_code === undefined) throw new Error(`configured full test run could not start: ${r.error}`);
      const summary = `full test run failed:\n${dd.summary}`;
      yield* this.observe("VERIFY", "run_tests", false, summary, dd.output_ref);
      return { ok: false, verification: "none", summary };
    }

    const verification: Verification = targetedOk ? "targeted" : lintOk ? "syntax_only" : "none";
    yield* this.observe("VERIFY", "verify", true, `verification: ${verification}`);
    return { ok: true, verification, summary: `verification: ${verification}` };
  }

  private parseEditPayload = (o: unknown) => {
    const x = o as any;
    const raw = Array.isArray(x.edits) ? x.edits : [];
    if (raw.length > 6) throw new Error("too many edits (max 6)");
    const edits: ProposedEdit[] = raw.map((e: any, i: number) => {
      if (!e || !["replace", "multi_replace", "patch", "write"].includes(e.op)) throw new Error(`edit ${i + 1}: unsupported op`);
      if (typeof e.path !== "string" || !e.path) throw new Error(`edit ${i + 1}: path required`);
      if (e.op === "replace" && (typeof e.old_text !== "string" || typeof e.new_text !== "string")) throw new Error(`edit ${i + 1}: replace needs old_text and new_text`);
      if (e.op === "multi_replace") {
        if (!Array.isArray(e.edits) || e.edits.length === 0 || e.edits.some((sub: any) => !sub || typeof sub.old_text !== "string" || typeof sub.new_text !== "string")) {
          throw new Error(`edit ${i + 1}: multi_replace needs non-empty edits array`);
        }
      }
      if (e.op === "patch" && typeof e.patch !== "string") throw new Error(`edit ${i + 1}: patch needs patch`);
      if (e.op === "write" && typeof e.content !== "string") throw new Error(`edit ${i + 1}: write needs content`);
      return { op: e.op, path: e.path, old_text: e.old_text, new_text: e.new_text, edits: e.edits, patch: e.patch, content: e.content, status: "pending" } as ProposedEdit;
    });
    const readFiles: { path: string; start_line?: number; end_line?: number; around_line?: number; context_lines?: number; symbol?: string }[] = [];
    if (Array.isArray(x.read_files)) {
      const seen = new Set<string>();
      for (const item of x.read_files) {
        if (readFiles.length >= 4) break;
        if (typeof item === "string" && item.trim()) {
          const p = item.trim();
          if (!seen.has(p)) { seen.add(p); readFiles.push({ path: p }); }
        } else if (item && typeof item.path === "string" && item.path.trim()) {
          const entry: { path: string; start_line?: number; end_line?: number; around_line?: number; context_lines?: number; symbol?: string } = { path: item.path.trim() };
          if (typeof item.start_line === "number") entry.start_line = item.start_line;
          if (typeof item.end_line === "number") entry.end_line = item.end_line;
          if (typeof item.around_line === "number") entry.around_line = item.around_line;
          if (typeof item.context_lines === "number") entry.context_lines = item.context_lines;
          if (typeof item.symbol === "string" && item.symbol.trim()) entry.symbol = item.symbol.trim();
          const key = JSON.stringify(entry);
          if (!seen.has(key)) { seen.add(key); readFiles.push(entry); }
        }
      }
    }
    const searchQueries = Array.isArray(x.search_queries)
      ? [...new Set<string>(x.search_queries.filter((q: unknown): q is string => typeof q === "string" && q.trim().length > 0).map((q: string) => q.trim()))].slice(0, 3)
      : [];
    return { reasoning: String(x.reasoning ?? "").slice(0, 500), noChange: x.no_change_needed === true, edits, readFiles, searchQueries };
  };

  private parseReview = (value: unknown): ReviewResult => {
    if (!value || typeof value !== "object") throw new Error("review must be an object");
    const x = value as any;
    if (typeof x.approved !== "boolean" || typeof x.summary !== "string" || !x.summary.trim() || !Array.isArray(x.findings) || x.findings.length > 12) {
      throw new Error("review needs approved, summary, and findings");
    }
    if (x.approved !== (x.findings.length === 0)) {
      throw new Error("approval requires empty findings; rejection requires at least one finding");
    }
    const findings = x.findings.map((f: any) => {
      if (!f || typeof f.path !== "string" || typeof f.message !== "string" || !f.message.trim()) {
        throw new Error("each finding needs path and message");
      }
      const checked = this.sandbox.resolve(f.path, false);
      if (!checked.ok) throw new Error(`review finding path refused: ${checked.reason}`);
      return { path: checked.rel, ...(typeof f.line === "number" && Number.isSafeInteger(f.line) && f.line > 0 ? { line: f.line } : {}), message: f.message.trim() };
    });
    return { approved: x.approved, summary: x.summary.trim(), findings };
  };

  private async *discoverAndRead(
    queries: string[],
    files: (string | { path: string; start_line?: number; end_line?: number; around_line?: number; context_lines?: number; symbol?: string })[],
    phase: string
  ): AsyncGenerator<AgentEvent, View[]> {
    const cleanQueries = [...new Set(queries.map((q) => q.trim()).filter(Boolean))].slice(0, 6);
    const hitTargets: { path: string; around_line?: number; context_lines?: number }[] = [];
    if (cleanQueries.length) {
      const results = await Promise.all(cleanQueries.map((q) => this.d.index.query(q, "text", 5)));
      const symResults = await Promise.all(cleanQueries.filter((q) => /^[A-Za-z_][\w.]*$/.test(q)).map((q) => this.d.index.query(q, "symbol", 5)));
      for (const list of [...results, ...symResults]) {
        for (const h of list) {
          if (!hitTargets.some((t) => t.path === h.path)) {
            hitTargets.push(h.line_start && h.line_start > 100 ? { path: h.path, around_line: h.line_start, context_lines: 40 } : { path: h.path });
          }
          if (!this.state.search_hits.some((s) => s.path === h.path)) {
            this.state.search_hits.push({ path: h.path, line: h.line_start, symbol: h.symbol });
          }
        }
      }
      yield* this.observe(phase, "search", true, `parallel search found ${hitTargets.length} file(s): ${hitTargets.slice(0, 8).map((h) => h.path).join(", ") || "none"}`);
    }

    const candidates: { path: string; start_line?: number; end_line?: number; around_line?: number; context_lines?: number; symbol?: string }[] = [];
    const seenKeys = new Set<string>();
    for (const f of files) {
      const norm = typeof f === "string" ? { path: f } : f;
      const key = JSON.stringify(norm);
      if (!seenKeys.has(key)) { seenKeys.add(key); candidates.push(norm); }
    }
    for (const ht of hitTargets) {
      if (!candidates.some((c) => c.path === ht.path)) candidates.push(ht);
    }

    const views: View[] = [];
    for (const cand of candidates.slice(0, this.maxViewFiles)) {
      const v = yield* this.ensureView(cand.path, phase, cand);
      if (v) views.push(v);
    }
    return views;
  }

  private async *loadFocusWithTrace(failure: string): AsyncGenerator<AgentEvent, View[]> {
    const changed = this.changedPaths();
    const discovered: string[] = [];
    const traceOpts = new Map<string, { around_line?: number; context_lines?: number }>();
    for (const loc of extractLocationsFromFailure(failure)) {
      if (discovered.length >= 2) break;
      const checked = this.sandbox.resolve(loc.path, false);
      if (checked.ok && existsSync(checked.abs) && statSync(checked.abs).isFile() && !changed.includes(checked.rel) && !discovered.includes(checked.rel)) {
        discovered.push(checked.rel);
        if (loc.line && loc.line > 100) traceOpts.set(checked.rel, { around_line: loc.line, context_lines: 60 });
      }
    }
    const paths = [...new Set([...changed, ...discovered, ...Object.keys(this.state.files_read)])].slice(0, this.maxViewFiles);
    const views: View[] = [];
    for (const p of paths) {
      const v = yield* this.ensureView(p, "FIX", traceOpts.get(p));
      if (v) views.push(v);
    }
    return views;
  }

  async *run(req: AgentRequest): AsyncGenerator<AgentEvent> {
    this.startedAt = this.now();
    this.deadline = this.startedAt + this.maxWallSeconds * 1000;
    this.state = newState(req.task, req.session_id ?? `orch_${Date.now().toString(36)}`);
    try {
      this.state.memory_task_id = this.d.memory.createTask(req.task.slice(0, 80), req.task.slice(0, 500), [], []).id;
    } catch (e) {
      this.state.warnings.push(`project memory task not created: ${(e as Error).message}`);
    }
    this.save();

    try {
      // Phase 1: Plan & Decompose
      const layout = yield* this.callTool("list_files", { max: 150 }, "PLAN");
      const overview = layout.truncated ? yield* this.callTool("repo_overview", { max_dirs: 20 }, "PLAN") : null;
      const gs = yield* this.callTool("git_status", {}, "PLAN");
      const dirty = gs.ok && String((gs.data as any).summary ?? "").trim() ? `uncommitted changes:\n${(gs.data as any).summary}` : "";
      const planOut = yield* this.askRole("orchestrator", "PLAN", ORCHESTRATE_PLAN_SYS, async (budget, adaptive) => {
        const bundle = await adaptive.assemble({
          query: this.state.goal, tokenBudget: Math.floor(budget * 0.25), contextWindow: budget,
          reservedOutputTokens: 0, reservedSystemTokens: 0, sessionId: this.state.session_id,
        });
        const out: PromptSection[] = [
          { id: "goal", text: this.state.goal, priority: 100, required: true },
          { id: "files", text: layout.ok ? ((layout.data as any).files as string[]).join("\n") : "", priority: 60, shrinkable: true },
          { id: "workspace_state", text: dirty, priority: 50, shrinkable: true },
          { id: "project_context", text: bundle.files.map((f) => `- ${f.path}: ${f.snippet}`).join("\n"), priority: 30, shrinkable: true },
        ];
        if (overview?.ok) {
          out.splice(2, 0, { id: "repo_overview", text: JSON.stringify(overview.data), priority: 55, shrinkable: true });
        }
        return out;
      }, (o) => {
        const x = o as any;
        const strs = (v: unknown) => Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean))] : [];
        const plan = strs(x.plan).slice(0, 6);
        if (!plan.length) throw new Error('"plan" must be a non-empty array');
        const strategy = x.strategy === "multi_step" ? "multi_step" : "direct";
        const rawTasks = Array.isArray(x.subtasks) ? x.subtasks : [];
        const subtasks: Subtask[] = rawTasks.slice(0, this.maxSubtasks).map((st: any, idx: number) => ({
          id: typeof st?.id === "string" && st.id.trim() ? st.id.trim() : `step_${idx + 1}`,
          title: typeof st?.title === "string" && st.title.trim() ? st.title.trim() : `Step ${idx + 1}`,
          description: typeof st?.description === "string" && st.description.trim() ? st.description.trim() : (plan[idx] ?? this.state.goal),
          target_files: strs(st?.target_files).slice(0, 6),
          queries: strs(st?.queries).slice(0, 4),
          role: st?.role === "researcher" ? "researcher" : "coder",
          status: "pending",
        }));
        if (!subtasks.length) {
          subtasks.push({
            id: "step_1", title: plan[0], description: this.state.goal,
            target_files: strs(x.files).slice(0, 6), queries: strs(x.queries).slice(0, 4),
            role: "coder", status: "pending",
          });
        }
        return { strategy, plan, queries: strs(x.queries).slice(0, 4), files: strs(x.files).slice(0, 8), subtasks };
      }, "orchestration plan");

      this.state.plan = planOut.plan;
      this.state.queries = planOut.queries;
      this.state.candidate_files = planOut.files;
      this.subtasks = planOut.subtasks;
      yield { type: "plan", task_id: this.state.task_id, phase: "PLAN", steps: planOut.plan };
      yield this.checklistEvent();

      // Phase 2: Parallel Read-Only Research
      const views = yield* this.discoverAndRead(planOut.queries, planOut.files, "SEARCH");
      const researcherId = await this.d.workflow.resolveModelId("researcher");
      const coderId = await this.d.workflow.resolveModelId("coder");
      if (this.d.planOnly || planOut.strategy === "multi_step" || researcherId !== coderId) {
        const brief = yield* this.askRole("researcher", "READ", RESEARCH_BRIEF_SYS, async () => [
          { id: "goal", text: this.state.goal, priority: 100, required: true },
          { id: "plan", text: planOut.plan.join("\n"), priority: 80 },
          { id: "files", text: this.renderViews(views), priority: 70, shrinkable: true },
        ], (o) => {
          const x = o as any;
          return {
            summary: typeof x.summary === "string" ? x.summary.trim() : "",
            key_symbols: Array.isArray(x.key_symbols) ? x.key_symbols.filter((s: unknown): s is string => typeof s === "string") : [],
            recommended_edits: Array.isArray(x.recommended_edits) ? x.recommended_edits.filter((s: unknown): s is string => typeof s === "string") : [],
            risks: Array.isArray(x.risks) ? x.risks.filter((s: unknown): s is string => typeof s === "string") : [],
          };
        }, "research brief");
        this.researchBrief = [
          brief.summary,
          brief.key_symbols.length ? `Symbols: ${brief.key_symbols.join(", ")}` : "",
          brief.recommended_edits.length ? `Edits:\n- ${brief.recommended_edits.join("\n- ")}` : "",
          brief.risks.length ? `Risks:\n- ${brief.risks.join("\n- ")}` : "",
        ].filter(Boolean).join("\n");
        yield* this.observe("READ", "research_brief", true, brief.summary || "Research brief ready.");
      }

      if (this.d.planOnly) {
        this.state.phase = "DONE";
        this.state.status = "done";
        this.state.summary = `Plan complete (read-only). ${planOut.plan.length} step(s).${this.researchBrief ? `\n${this.researchBrief}` : ""}`;
        this.save();
        yield { type: "telemetry", task_id: this.state.task_id, duration_ms: this.now() - this.startedAt, roles: this.d.workflow.getTelemetry() };
        yield { type: "done", task_id: this.state.task_id, success: true, verification: "none", summary: this.state.summary, iterations: this.state.iteration, fix_attempts: 0 };
        return;
      }

      // Phase 3: Subtask Execution
      for (const subtask of this.subtasks) {
        subtask.status = "in_progress";
        yield this.checklistEvent();
        this.state.iteration++;

        if (subtask.role === "researcher") {
          yield* this.discoverAndRead(subtask.queries, subtask.target_files, "READ");
          subtask.status = "done";
          yield this.checklistEvent();
          continue;
        }

        const stepViews: View[] = [];
        const focusList = [...new Set([...subtask.target_files, ...Object.keys(this.state.files_read)])].slice(0, this.maxViewFiles);
        for (const p of focusList) {
          const v = yield* this.ensureView(p, "READ");
          if (v) stepViews.push(v);
        }

        let stepApplied = 0;
        let stepNoChange = false;
        for (let explore = 0; explore < 3; explore++) {
          const out = yield* this.askRole("coder", "EDIT", ORCHESTRATE_EDIT_SYS, async () => [
            { id: "goal", text: this.state.goal, priority: 100, required: true },
            { id: "subtask", text: `${subtask.title}\n${subtask.description}`, priority: 95, required: true },
            { id: "research_brief", text: this.researchBrief, priority: 85, shrinkable: true },
            { id: "files", text: this.renderViews(stepViews), priority: 80, shrinkable: true },
            { id: "changes_so_far", text: this.finalDiff(this.changedPaths()), priority: 70, shrinkable: true },
            { id: "recent_observations", text: this.state.observations.slice(-6).map((o) => `#${o.id} ${o.tool}: ${o.summary.slice(0, 200)}`).join("\n"), priority: 50, shrinkable: true },
          ], this.parseEditPayload, `subtask edit (${subtask.id})`);
          this.state.reasoning = out.reasoning || this.state.reasoning;
          if (out.noChange) { stepNoChange = true; break; }
          if (out.edits.length === 0 && (out.readFiles.length > 0 || out.searchQueries.length > 0)) {
            const extra = yield* this.discoverAndRead(out.searchQueries, out.readFiles, "READ");
            for (const v of extra) if (!stepViews.some((sv) => sv.path === v.path)) stepViews.push(v);
            continue;
          }
          if (out.edits.length === 0) break;
          this.state.proposed_edits = out.edits;
          stepApplied += yield* this.applyProposedEdits(out.edits, "EDIT");
          if (stepApplied > 0) {
            yield* this.formatChanged("EDIT");
            break;
          }
          // Refresh stepViews after failed edits before retrying once
          if (explore === 1) break;
        }
        subtask.status = stepApplied > 0 || stepNoChange ? "done" : "failed";
        yield this.checklistEvent();
        if (subtask.status === "failed") {
          this.state.warnings.push(`subtask "${subtask.title}" applied no edits`);
        }
      }

      // Phase 4 & 5: Multi-Stage Verification + Independent Review + Bounded Repair Loop
      let verified: { ok: boolean; verification: Verification; summary: string } = { ok: false, verification: "none", summary: "" };
      let approved = false;
      for (;;) {
        verified = yield* this.runVerification();
        this.state.verification = verified.verification;
        if (!verified.ok) {
          if (this.state.fix_attempts >= this.maxFixAttempts) {
            this.state.error = `fix attempts exhausted (${this.maxFixAttempts}): ${verified.summary}`;
            break;
          }
          this.state.fix_attempts++;
          const fixViews = yield* this.loadFocusWithTrace(verified.summary);
          const out = yield* this.askRole("coder", "FIX", ORCHESTRATE_EDIT_SYS, async () => [
            { id: "goal", text: this.state.goal, priority: 100, required: true },
            { id: "validation_failure", text: verified.summary, priority: 95, shrinkable: true },
            { id: "files", text: this.renderViews(fixViews), priority: 80, shrinkable: true },
            { id: "changes_so_far", text: this.finalDiff(this.changedPaths()), priority: 75, shrinkable: true },
          ], this.parseEditPayload, "repair edit");
          this.state.reasoning = out.reasoning || this.state.reasoning;
          this.state.proposed_edits = out.edits;
          const applied = out.edits.length ? yield* this.applyProposedEdits(out.edits, "FIX") : 0;
          if (applied > 0) yield* this.formatChanged("FIX");
          continue;
        }

        const changed = this.changedPaths();
        const reviewPaths = [...new Set([...changed, ...Object.keys(this.state.files_read)])].slice(0, this.maxViewFiles);
        const reviewViews: View[] = [];
        for (const p of reviewPaths) {
          const v = yield* this.ensureView(p, "REVIEW");
          if (v) reviewViews.push(v);
        }
        const review = yield* this.askRole("reviewer", "REVIEW", ORCHESTRATE_REVIEW_SYS, async () => [
          { id: "goal", text: this.state.goal, priority: 100, required: true },
          { id: "validation", text: `Verification: ${verified.verification}.\n${verified.summary}`, priority: 95, required: true },
          { id: "actual_diff", text: this.finalDiff(changed) || "No files changed.", priority: 90, required: true },
          { id: "files", text: this.renderViews(reviewViews), priority: 80, shrinkable: true },
          { id: "plan", text: this.state.plan.join("\n"), priority: 70, shrinkable: true },
        ], this.parseReview, "review");

        this.state.review = review;
        if (review.approved) {
          yield* this.observe("REVIEW", "review", true, review.summary);
          approved = true;
          break;
        }
        const findingsSummary = `review rejected: ${review.summary}\n${review.findings.map((f) => `${f.path}${f.line ? ":" + f.line : ""}: ${f.message}`).join("\n")}`;
        yield* this.observe("REVIEW", "review", false, findingsSummary);
        if (this.state.fix_attempts >= this.maxFixAttempts) {
          this.state.error = `fix attempts exhausted (${this.maxFixAttempts}): ${findingsSummary}`;
          break;
        }
        this.state.fix_attempts++;
        const fixViews = yield* this.loadFocusWithTrace(findingsSummary);
        const out = yield* this.askRole("coder", "FIX", ORCHESTRATE_EDIT_SYS, async () => [
          { id: "goal", text: this.state.goal, priority: 100, required: true },
          { id: "validation_failure", text: findingsSummary, priority: 95, shrinkable: true },
          { id: "files", text: this.renderViews(fixViews), priority: 80, shrinkable: true },
          { id: "changes_so_far", text: this.finalDiff(this.changedPaths()), priority: 75, shrinkable: true },
        ], this.parseEditPayload, "review repair");
        this.state.reasoning = out.reasoning || this.state.reasoning;
        this.state.proposed_edits = out.edits;
        const applied = out.edits.length ? yield* this.applyProposedEdits(out.edits, "FIX") : 0;
        if (applied > 0) yield* this.formatChanged("FIX");
      }

      // Phase 6: Conclude & Telemetry
      const files = this.changedPaths();
      if (files.length) yield { type: "diff", task_id: this.state.task_id, patch: this.finalDiff(files), files };
      const success = approved && verified.ok;
      this.state.phase = success ? "DONE" : "FAILED";
      this.state.status = success ? "done" : "failed";
      const changedLine = files.length ? ` Changed: ${files.join(", ")}.` : "";
      this.state.summary = success
        ? `${this.state.reasoning || "Orchestrated task complete."}${changedLine} Verification: ${verified.verification}.`
        : `Stopped: ${this.state.error ?? "task incomplete"}.${files.length ? ` ${files.length} file(s) remain modified; run undo to revert.` : ""}`;
      this.save();
      await this.persistMemory(success, files);
      yield { type: "telemetry", task_id: this.state.task_id, duration_ms: this.now() - this.startedAt, roles: this.d.workflow.getTelemetry() };
      yield {
        type: "done",
        task_id: this.state.task_id,
        success,
        verification: verified.verification,
        summary: this.state.summary,
        iterations: this.state.iteration,
        fix_attempts: this.state.fix_attempts,
      };
    } catch (err) {
      this.state.status = "interrupted";
      this.state.error = (err as Error).message;
      this.save();
      yield { type: "error", task_id: this.state.task_id, phase: this.state.phase, message: this.state.error, recoverable: true };
    } finally {
      this.views.clear();
    }
  }

  private async persistMemory(success: boolean, files: string[]): Promise<void> {
    try {
      const touched = [...new Set([...files, ...Object.keys(this.state.files_read)])].slice(0, 12);
      if (this.state.memory_task_id) {
        this.d.memory.updateTaskRelations(this.state.memory_task_id, touched, []);
        this.d.memory.appendTaskDecision(this.state.memory_task_id, `${success ? "completed" : "stopped"}: ${this.state.summary.slice(0, 300)}`);
        this.d.memory.updateTaskStatus(this.state.memory_task_id, success ? "done" : "abandoned");
      }
      const line = `[orchestrate:${success ? "done" : "failed"}] ${this.state.goal.slice(0, 160)} — ${this.state.summary.slice(0, 300)}`;
      const prev = this.d.memory.getChatSummary(this.state.session_id)?.summary ?? "";
      const combined = (prev ? prev.slice(-700) + "\n" : "") + line;
      await this.d.memory.upsertChatSummary(this.state.session_id, combined.slice(-1200), this.state.memory_task_id, touched, []);
    } catch (e) {
      this.state.warnings.push(`memory not persisted: ${(e as Error).message}`);
    }
  }

  async undo(taskId: string, opts: { force?: boolean } = {}): Promise<UndoResult> {
    const st = this.d.stateStore.load(taskId);
    const res: UndoResult = { task_id: taskId, restored: [], deleted: [], conflicts: [], already_undone: false };
    if (st.undone) { res.already_undone = true; return res; }
    const blocked = new Set<string>();
    for (const e of [...st.edits].reverse()) {
      if (e.undo_status === "done" || blocked.has(e.path)) continue;
      const c = this.sandbox.resolve(e.path, true);
      if (!c.ok) { res.conflicts.push({ path: e.path, reason: c.reason }); blocked.add(e.path); continue; }
      try {
        const cur = existsSync(c.abs) && statSync(c.abs).isFile() ? readFileSync(c.abs) : null;
        const currentHash = cur === null ? null : hashBytes(cur);
        if (!opts.force && currentHash !== e.after_hash && !(e.undo_status === "pending" && currentHash === e.before_hash)) {
          res.conflicts.push({ path: e.path, reason: "file changed since the agent edited it; use force to override" });
          blocked.add(e.path);
          continue;
        }
        e.undo_status = "pending";
        this.d.stateStore.save(st);
        if (e.backup_ref === null) {
          if (existsSync(c.abs)) unlinkSync(c.abs);
          if (!res.deleted.includes(e.path)) res.deleted.push(e.path);
          await this.d.indexService?.handleEvent({ type: "deleted", path: e.path });
        } else {
          writeAtomic(c.abs, loadBackupBytes(this.d.root, e.backup_ref), e.before_mode);
          if (!res.restored.includes(e.path)) res.restored.push(e.path);
          await this.d.indexService?.handleEvent({ type: "modified", path: e.path });
        }
        e.undo_status = "done";
        this.d.stateStore.save(st);
      } catch (err) {
        res.conflicts.push({ path: e.path, reason: (err as Error).message });
        blocked.add(e.path);
      }
    }
    if (res.conflicts.length === 0) {
      st.undone = true;
      this.d.stateStore.save(st);
    }
    return res;
  }
}
