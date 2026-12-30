import path from "path";
import { buildContext } from "../server/index";
import { loadAgentConfig, type OrchestrateRole, type OrchestrateStrategy } from "../agent/config";
import { prepareAgentRun, SequentialModelWorkflow } from "../agent/model-workflow";
import { SmartModelWorkflow } from "../agent/orchestrator-workflow";
import { MultiModelOrchestrator } from "../agent/orchestrator";
import { openAgentSession, tryLockRepo, unlockRepo } from "../agent/session";
import { AgentStateStore } from "../agent/state";
import { DefaultToolRuntime } from "../agent/tool-runtime";
import { checkDeletionStorage, deletionPath } from "../agent/file-deletion";
import { Sandbox } from "../agent/sandbox";
import { IgnoreRules } from "../index/ignore";
import { SqliteIndexStore } from "../index/sqlite-store";
import { IndexService } from "../index/index-service";
import { indexDbPath } from "../index/open";
import { MemoryStore } from "../memory/memory-store";
import type { AgentEvent } from "../types/index";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
}

function stepGlyph(status: string): string {
  if (status === "done") return "✓";
  if (status === "in_progress") return "→";
  if (status === "failed") return "✗";
  if (status === "skipped") return "–";
  return " ";
}

function printAgentEvent(ev: AgentEvent): boolean {
  let failed = false;
  if (ev.type === "model") console.log(`model: ${ev.role} → ${ev.model_id}`);
  else if (ev.type === "plan") console.log(`plan:\n${ev.steps.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}`);
  else if (ev.type === "step_update") {
    console.log("steps:");
    for (const st of ev.steps) console.log(`  [${stepGlyph(st.status)}] ${st.title} (${st.role})`);
  }
  else if (ev.type === "thinking") console.log(`  thinking (${ev.role ?? ev.phase}): ${ev.content.replace(/\s+/g, " ").slice(0, 160)}`);
  else if (ev.type === "tool_call") console.log(`  → ${ev.name} ${JSON.stringify(ev.args).slice(0, 120)}`);
  else if (ev.type === "tool_result") {
    console.log(`  ← ${ev.name} ${ev.result.ok ? "ok" : "FAILED"} (${ev.result.size_bytes}B${ev.result.truncated ? ", truncated" : ""})`);
    const warning = (ev.result.data as { warning?: string } | undefined)?.warning;
    if (warning) console.warn(`  warning: ${warning}`);
  }
  else if (ev.type === "observation") console.log(`  observe: ${ev.content.split("\n")[0].slice(0, 140)}`);
  else if (ev.type === "diff") console.log(`\nfinal diff:\n${ev.patch}`);
  else if (ev.type === "telemetry") {
    const roles = Object.entries(ev.roles)
      .map(([role, t]) => `${role}:${t.model_id}(${t.calls} call${t.calls === 1 ? "" : "s"}, ${t.prompt_tokens} tok, ${t.latency_ms}ms)`)
      .join(" | ");
    if (roles) console.log(`\ntelemetry (${ev.duration_ms}ms): ${roles}`);
  }
  else if (ev.type === "done") { failed = !ev.success; console.log(`\n${ev.success ? "DONE" : "STOPPED"} (verification: ${ev.verification}, fix attempts: ${ev.fix_attempts}) task ${ev.task_id}\n${ev.summary}`); }
  else if (ev.type === "error") { failed = true; console.error(`\nerror in ${ev.phase}: ${ev.message}${ev.recoverable ? `\n(resumable: localcoder agent "continue" or --resume ${ev.task_id})` : ""}`); }
  return failed;
}

export async function runOrchestrate(args: string[]): Promise<void> {
  const task = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--") && args[i - 1] !== "--plan-only"));
  if (!task) {
    console.log('Usage: localcoder orchestrate "<task>" [--orchestrator <id>] [--planner <id>] [--researcher <id>] [--coder <id>] [--reviewer <id>] [--fast <id>] [--strategy auto|resident|sequential] [--plan-only] [--session <id>] [--backend llama|mock]');
    process.exitCode = 1;
    return;
  }
  const root = process.cwd();
  const config = loadAgentConfig(root);
  const roleModels: Partial<Record<OrchestrateRole, string>> = {
    ...(config.models ?? {}),
    ...(config.orchestrate?.models ?? {}),
  };
  for (const role of ["orchestrator", "planner", "researcher", "coder", "reviewer", "fast"] as const) {
    const override = flag(args, `--${role}`);
    if (override && !override.startsWith("--")) roleModels[role] = override;
  }
  const strategyRaw = flag(args, "--strategy") ?? config.orchestrate?.strategy ?? "auto";
  if (strategyRaw !== "auto" && strategyRaw !== "resident" && strategyRaw !== "sequential") {
    throw new Error('--strategy must be "auto", "resident", or "sequential".');
  }
  const strategy: OrchestrateStrategy = strategyRaw;
  const planOnly = args.includes("--plan-only") || flag(args, "--mode") === "plan" || config.orchestrate?.plan_only === true;
  const ctx = buildContext({ backend: flag(args, "--backend") as "llama" | "mock" | undefined, openWorkspaceIndex: false });
  if (!tryLockRepo(ctx.repoRoot)) { console.error("localcoder: an agent run is already active for this repository"); process.exitCode = 1; return; }

  const db = indexDbPath(ctx.repoRoot);
  const index = new SqliteIndexStore(db);
  const memory = new MemoryStore(db);
  const indexService = new IndexService(ctx.repoRoot, index, memory);
  const workflow = new SmartModelWorkflow(ctx, roleModels, strategy);
  try {
    if ((await index.stats()).files === 0) await indexService.indexAll();
    else await indexService.syncIndex();
    const orchestrator = new MultiModelOrchestrator({
      root: ctx.repoRoot,
      index,
      memory,
      indexService,
      tools: new DefaultToolRuntime({ root: ctx.repoRoot, index, indexService, config }),
      workflow,
      stateStore: new AgentStateStore(ctx.repoRoot),
      config,
      planOnly,
    });
    console.log(`mode: ${planOnly ? "plan (read-only)" : "orchestrate"}  strategy: ${strategy}  repo: ${ctx.repoRoot}`);
    let failed = false;
    for await (const ev of orchestrator.run({ task, session_id: flag(args, "--session") })) {
      if (printAgentEvent(ev)) failed = true;
    }
    if (failed) process.exitCode = 1;
  } catch (err) {
    console.error(`localcoder: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await workflow.dispose().catch(() => {});
    try { index.close(); } finally { memory.close(); }
    unlockRepo(ctx.repoRoot);
    await ctx.modelManager.unloadAll().catch(() => {});
  }
}

export async function runAgent(args: string[]): Promise<void> {
  const mode = flag(args, "--mode");
  if (mode === "orchestrate" || mode === "plan") {
    await runOrchestrate(mode === "plan" ? [...args, "--plan-only"] : args);
    return;
  }
  const modelId = flag(args, "--model");
  if (args.includes("--model") && (!modelId || modelId.startsWith("--"))) {
    console.error("localcoder: --model requires an installed model ID. Run localcoder models list.");
    process.exitCode = 1;
    return;
  }
  const file = flag(args, "--delete-file");
  if (args.includes("--delete-file") && (!file || file.startsWith("--") || args.lastIndexOf("--delete-file") !== args.indexOf("--delete-file"))) {
    throw new Error("--delete-file requires exactly one workspace file path.");
  }
  const task = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  if (!task) { console.log('Usage: localcoder agent "<task>" [--mode agent|orchestrate|plan] [--strategy auto|resident|sequential] [--model <id>] [--delete-file <path>] [--session <id>] [--resume <task_id>] [--backend llama|mock]'); process.exitCode = 1; return; }
  const root = process.cwd();
  const deletePath = file ? deletionPath(new Sandbox(root, new IgnoreRules(root)), file).rel : undefined;
  if (deletePath) checkDeletionStorage(root);
  const ctx = buildContext({ backend: flag(args, "--backend") as "llama" | "mock" | undefined, openWorkspaceIndex: false });
  let prepared;
  try { prepared = await prepareAgentRun(ctx.repoRoot, { task, session_id: flag(args, "--session"), resume_task_id: flag(args, "--resume") }, ctx, modelId); }
  catch (error) { console.error(`localcoder: ${(error as Error).message}`); process.exitCode = 1; return; }
  const pre = prepared.preflight;
  if (!pre.ok) { console.error(`localcoder: ${pre.message} (${pre.reason})`); process.exitCode = 1; return; }
  if (!tryLockRepo(ctx.repoRoot)) { console.error("localcoder: an agent run is already active for this repository"); process.exitCode = 1; return; }
  let session;
  try {
    let backend;
    if (!prepared.models) {
      const loaded = await ctx.modelManager.ensure(pre.decision, pre.policy, 8);
      backend = ctx.modelManager.getBackend(loaded.model_id)!;
    }
    session = await openAgentSession({ root: ctx.repoRoot, backend,
      modelWorkflow: prepared.models ? new SequentialModelWorkflow(ctx, prepared.models) : undefined,
      config: prepared.config, policy: pre.policy, decision: pre.decision, deletePath });
    console.log(`${prepared.models ? "workflow: planner → coder → reviewer" : `model: ${pre.decision.model_id}`}  power: ${pre.policy.power_mode}  repo: ${ctx.repoRoot}${session.indexedNow ? "  (indexed now, one-shot)" : ""}`);
    let failed = false;
    for await (const ev of session.agent.run(prepared.request)) {
      if (printAgentEvent(ev)) failed = true;
    }
    if (failed) process.exitCode = 1;
  } catch (e) {
    console.error(`localcoder: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    try { session?.close(); }
    finally {
      unlockRepo(ctx.repoRoot);
      await ctx.modelManager.unload(pre.decision.model_id).catch(() => {});
    }
  }
}

export async function runUndo(args: string[]): Promise<void> {
  const root = path.resolve(".");
  const store = new AgentStateStore(root);
  const taskId = args.find((a) => !a.startsWith("--")) ?? store.latestWithEdits()?.task_id;
  if (!taskId) { console.log("No agent task with edits to undo."); return; }
  const session = await openFileSession(root);
  try {
    const r = await session.agent.undo(taskId, { force: args.includes("--force") });
    if (r.already_undone) console.log(`Task ${taskId} was already undone.`);
    else {
      console.log(`Undo ${taskId}: restored ${r.restored.length}, deleted ${r.deleted.length}, conflicts ${r.conflicts.length}`);
      for (const c of r.conflicts) console.log(`  conflict ${c.path}: ${c.reason}`);
      if (r.conflicts.length) process.exitCode = 1;
    }
  } finally { session.close(); }
}

function openFileSession(root: string) {
  checkDeletionStorage(root);
  const backend = { load: async () => {}, generate: async function* () {}, unload: async () => {}, tokenize: async () => [], countTokens: async () => 0 };
  const policy = { power_mode: "balanced" as const, memory_budget_gb: 0, max_context_tokens: 0, max_gpu_offload_fraction: 0, max_agent_wall_seconds: 60, max_tool_calls: 1, allow_background_indexing: false };
  return openAgentSession({ root, backend, config: {}, indexIfEmpty: false, policy, decision: { model_id: "none", ctx_window: 0, kv_cache_budget_mb: 0, kv_cache_dtype: "f16", max_output_tokens: 0, gpu_offload_fraction: 0 } });
}

export async function runFiles(args: string[]): Promise<void> {
  if (args.length !== 2 || args[0] !== "delete") throw new Error("Usage: localcoder files delete <path>");
  const root = process.cwd();
  deletionPath(new Sandbox(root, new IgnoreRules(root)), args[1]);
  const session = await openFileSession(root);
  try {
    const result = await session.agent.deleteFile(args[1]);
    console.log(`Deleted ${result.path}. Restore with localcoder undo ${result.taskId}`);
    if (result.warning) console.warn(result.warning);
  } finally { session.close(); }
}
