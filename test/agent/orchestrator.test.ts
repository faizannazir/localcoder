import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { extractJson } from "../../src/agent/json-extract";
import { MultiModelOrchestrator } from "../../src/agent/orchestrator";
import { SmartModelWorkflow } from "../../src/agent/orchestrator-workflow";
import { AgentStateStore } from "../../src/agent/state";
import { DefaultToolRuntime } from "../../src/agent/tool-runtime";
import { loadAgentConfig } from "../../src/agent/config";
import { DefaultModelManager } from "../../src/manager/model-manager";
import { DefaultModelRouter } from "../../src/router/router";
import { DefaultPolicyEngine } from "../../src/policy/engine";
import { MockInferenceBackend } from "../../src/inference/mock-backend";
import { buildContext, createServer } from "../../src/server/index";
import { compactHistory, expandFileMentions, parseSlashCommand, splitThinkContent } from "../../src/cli/chat-cmd";
import type { ModelRegistryEntry } from "../../src/types/index";
import { CALC_BUGGY, CALC_FIXED, collect, FAKE_PROFILE, makeRepo, ScriptedBackend } from "./helpers";

const models: ModelRegistryEntry[] = ["planner", "researcher", "coder", "reviewer", "fast"].map((name) => ({
  model_id: `${name}-m`,
  architecture: "dense",
  parameter_count: { total: name === "fast" ? 0.5 : 3 },
  quantization: "Q4_K_M",
  file_path: `${name}.gguf`,
  context_limit: 16384,
  backend_requirements: ["cpu"],
  estimated_memory_gb: 1.0,
  capabilities: ["tool_calling"],
}));

test("extractJson strips <think> blocks and prefers fenced JSON over prose braces", () => {
  const text = `<think>Consider {not: valid} first.</think>\nUse object {ignored} maybe.\n\`\`\`json\n{"plan":["fix calc"],"queries":["add"],"files":["calc.js"]}\n\`\`\``;
  assert.deepEqual(extractJson(text), { plan: ["fix calc"], queries: ["add"], files: ["calc.js"] });
});

test("grep and read_output tools respect sandbox rules and trailing-whitespace multi-line replace works", async () => {
  const repo = await makeRepo({ extra: { ".env": "SECRET_TOKEN=abc\n", "space.js": "function f() {   \n  return 1;\n}\n" } });
  try {
    const tools = new DefaultToolRuntime({ root: repo.root, index: repo.store, indexService: repo.indexService, config: loadAgentConfig(repo.root) });
    const g = await tools.invoke("grep", { pattern: "SECRET_TOKEN" }, { workspaceRoot: repo.root });
    assert.equal(g.ok, true);
    assert.equal((g.data as any).count, 0, "grep must skip protected .env files");
    const g2 = await tools.invoke("grep", { pattern: "return a - b" }, { workspaceRoot: repo.root });
    assert.equal((g2.data as any).hits[0].path, "calc.js");
    const badRef = await tools.invoke("read_output", { ref: "../../etc/passwd" }, { workspaceRoot: repo.root });
    assert.equal(badRef.ok, false);

    const testRun = await tools.invoke("run_tests", {}, { workspaceRoot: repo.root });
    const outRef = (testRun.data as any).output_ref as string;
    const readOut = await tools.invoke("read_output", { ref: outRef, start_line: 1, end_line: 10 }, { workspaceRoot: repo.root });
    assert.equal(readOut.ok, true);
    assert.ok((readOut.data as any).content.length > 0);

    const patch = await tools.invoke("apply_patch", {
      path: "space.js",
      old_text: "function f() {\n  return 1;\n}",
      new_text: "function f() {\n  return 2;\n}",
    }, { workspaceRoot: repo.root });
    assert.equal(patch.ok, true);
    assert.match(readFileSync(path.join(repo.root, "space.js"), "utf8"), /return 2;/);
  } finally { repo.cleanup(); }
});

test("MultiModelOrchestrator runs plan→research→execute→verify→review→repair→approve with telemetry and undo", async () => {
  const repo = await makeRepo();
  try {
    const seenRoles: string[] = [];
    let reviews = 0;
    const roleMap = {
      planner: "planner-m",
      researcher: "researcher-m",
      coder: "coder-m",
      reviewer: "reviewer-m",
      fast: "fast-m",
    };
    const mgr = new DefaultModelManager(models, () => new ScriptedBackend((_n, prompt) => {
      if (prompt.includes("lead software architect") || prompt.includes('"subtasks"')) {
        return JSON.stringify({
          strategy: "multi_step",
          plan: ["Inspect calc.js", "Fix subtraction bug"],
          queries: ["add"],
          files: ["calc.js"],
          subtasks: [{ id: "fix_add", title: "Fix add()", description: "Change subtraction to addition", target_files: ["calc.js"], queries: ["add"], role: "coder" }],
        });
      }
      if (prompt.includes("read-only code researcher") || prompt.includes('"key_symbols"')) {
        return JSON.stringify({ summary: "add() subtracts instead of adding", key_symbols: ["add"], recommended_edits: ["calc.js: return a + b"], risks: ["none"] });
      }
      if (prompt.includes('"approved"')) {
        reviews++;
        if (reviews === 1) {
          return JSON.stringify({ approved: false, summary: "Add brief comment", findings: [{ path: "calc.js", line: 1, message: "Add doc comment" }] });
        }
        return JSON.stringify({ approved: true, summary: "Looks good and tests pass", findings: [] });
      }
      if (prompt.includes("Add doc comment")) {
        return JSON.stringify({ reasoning: "Add doc comment", no_change_needed: false, edits: [{ op: "replace", path: "calc.js", old_text: "function add(a, b) {", new_text: "// Add two numbers.\nfunction add(a, b) {" }] });
      }
      return JSON.stringify({ reasoning: "Fix subtraction to addition", no_change_needed: false, edits: [{ op: "replace", path: "calc.js", old_text: "return a - b;", new_text: "return a + b;" }] });
    }));
    const wf = new SmartModelWorkflow({
      profiler: { sample: async () => FAKE_PROFILE, onChange: () => () => {} },
      policyEngine: new DefaultPolicyEngine(),
      router: new DefaultModelRouter(),
      registry: models,
      modelManager: mgr,
    }, roleMap, "auto");

    const origWithRole = wf.withRole.bind(wf);
    wf.withRole = async (role, op, sig) => { seenRoles.push(role); return origWithRole(role, op, sig); };
    const orch = new MultiModelOrchestrator({
      root: repo.root,
      index: repo.store,
      memory: repo.memory,
      indexService: repo.indexService,
      tools: new DefaultToolRuntime({ root: repo.root, index: repo.store, indexService: repo.indexService, config: loadAgentConfig(repo.root) }),
      workflow: wf,
      stateStore: new AgentStateStore(repo.root),
      config: loadAgentConfig(repo.root),
    });

    const events = await collect(orch.run({ task: "Fix add and document it" }));
    await wf.dispose();
    await mgr.unloadAll();

    const done = events.find((e) => e.type === "done") as any;
    assert.equal(done.success, true, JSON.stringify(events.at(-1)));
    assert.equal(done.verification, "full");
    assert.ok(events.some((e) => e.type === "step_update"));
    assert.ok(events.some((e) => e.type === "telemetry"));
    assert.deepEqual(seenRoles, ["orchestrator", "researcher", "coder", "reviewer", "coder", "reviewer"]);
    assert.match(readFileSync(path.join(repo.root, "calc.js"), "utf8"), /Add two numbers/);

    const undone = await orch.undo(done.task_id);
    assert.deepEqual(undone.conflicts, []);
    assert.equal(readFileSync(path.join(repo.root, "calc.js"), "utf8"), CALC_BUGGY);
  } finally { repo.cleanup(); }
});

test("MultiModelOrchestrator planOnly mode returns plan without modifying files", async () => {
  const repo = await makeRepo();
  try {
    const mgr = new DefaultModelManager(models, () => new ScriptedBackend((_n, prompt) => {
      if (prompt.includes('"subtasks"') || prompt.includes("goal")) {
        if (prompt.includes('"key_symbols"')) {
          return JSON.stringify({ summary: "Bug in calc.js", key_symbols: ["add"], recommended_edits: ["Change - to +"], risks: [] });
        }
        return JSON.stringify({ strategy: "direct", plan: ["Fix calc.js"], queries: ["add"], files: ["calc.js"], subtasks: [{ id: "s1", title: "Fix", description: "Fix add", target_files: ["calc.js"], queries: [], role: "coder" }] });
      }
      return JSON.stringify({ summary: "Bug in calc.js", key_symbols: ["add"], recommended_edits: ["Change - to +"], risks: [] });
    }));
    const wf = new SmartModelWorkflow({
      profiler: { sample: async () => FAKE_PROFILE, onChange: () => () => {} },
      policyEngine: new DefaultPolicyEngine(),
      router: new DefaultModelRouter(),
      registry: models,
      modelManager: mgr,
    }, { planner: "planner-m", researcher: "researcher-m", coder: "coder-m" }, "sequential");

    const orch = new MultiModelOrchestrator({
      root: repo.root, index: repo.store, memory: repo.memory, indexService: repo.indexService,
      tools: new DefaultToolRuntime({ root: repo.root, index: repo.store, indexService: repo.indexService, config: loadAgentConfig(repo.root) }),
      workflow: wf, stateStore: new AgentStateStore(repo.root), config: loadAgentConfig(repo.root), planOnly: true,
    });
    const events = await collect(orch.run({ task: "Plan fix for add" }));
    await wf.dispose();
    assert.equal((events.find((e) => e.type === "done") as any).success, true);
    assert.equal(readFileSync(path.join(repo.root, "calc.js"), "utf8"), CALC_BUGGY);
  } finally { repo.cleanup(); }
});

test("SmartModelWorkflow keeps multiple models hot on roomy RAM and reuses identical model on low RAM", async () => {
  let loads = 0;
  class CountingBackend extends MockInferenceBackend {
    async load(...args: Parameters<MockInferenceBackend["load"]>) { loads++; await super.load(...args); }
  }
  const roomyMgr = new DefaultModelManager(models, () => new CountingBackend());
  const roomyWf = new SmartModelWorkflow({
    profiler: { sample: async () => ({ ...FAKE_PROFILE, memory_budget_gb: 20 }), onChange: () => () => {} },
    policyEngine: new DefaultPolicyEngine(),
    router: new DefaultModelRouter(),
    registry: models,
    modelManager: roomyMgr,
  }, { planner: "planner-m", coder: "coder-m" }, "auto");
  await roomyWf.withRole("planner", async () => {});
  await roomyWf.withRole("coder", async () => {});
  assert.equal(roomyMgr.resident().length, 2, "roomy budget should keep both role models resident");
  await roomyWf.dispose();
  await roomyMgr.unloadAll();

  loads = 0;
  const tightMgr = new DefaultModelManager(models, () => new CountingBackend());
  const tightWf = new SmartModelWorkflow({
    profiler: { sample: async () => ({ ...FAKE_PROFILE, memory_budget_gb: 4 }), onChange: () => () => {} },
    policyEngine: new DefaultPolicyEngine(),
    router: new DefaultModelRouter(),
    registry: models,
    modelManager: tightMgr,
  }, { planner: "coder-m", coder: "coder-m" }, "sequential");
  await tightWf.withRole("planner", async () => {});
  await tightWf.withRole("coder", async () => {});
  assert.equal(loads, 1, "same model should be reused without reload even in sequential mode");
  await tightWf.dispose();
});

test("POST /v1/agent/orchestrate streams events end-to-end", async () => {
  const repo = await makeRepo();
  const base = mkdtempSync(path.join(os.tmpdir(), "lc-orch-http-"));
  mkdirSync(path.join(base, "registry"), { recursive: true });
  writeFileSync(path.join(base, "registry", "models.json"), JSON.stringify(models));
  const ctx = buildContext({
    baseDir: base, repoRoot: repo.root,
    backendFactory: () => new ScriptedBackend((_n, prompt) => {
      if (prompt.includes('"subtasks"')) return JSON.stringify({ strategy: "direct", plan: ["Fix add"], queries: ["add"], files: ["calc.js"], subtasks: [{ id: "s1", title: "Fix add", description: "Fix subtraction", target_files: ["calc.js"], queries: [], role: "coder" }] });
      if (prompt.includes('"approved"')) return JSON.stringify({ approved: true, summary: "Verified", findings: [] });
      if (prompt.includes('"key_symbols"')) return JSON.stringify({ summary: "Fix add", key_symbols: ["add"], recommended_edits: ["return a + b"], risks: [] });
      return JSON.stringify({ reasoning: "Fix subtraction", no_change_needed: false, edits: [{ op: "replace", path: "calc.js", old_text: "return a - b;", new_text: "return a + b;" }] });
    }),
  });
  ctx.profiler = { sample: async () => FAKE_PROFILE, onChange: () => () => {} };
  const server = createServer(ctx);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/agent/orchestrate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "Fix add" }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /event: step_update/);
    assert.match(body, /event: telemetry/);
    assert.match(body, /"success":true/);
    assert.equal(readFileSync(path.join(repo.root, "calc.js"), "utf8"), CALC_FIXED);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await ctx.modelManager.unloadAll();
    repo.cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test("chat CLI helpers handle @file sandbox checks, <think> splitting, compaction, and slash commands", async () => {
  const repo = await makeRepo({ extra: { ".env": "TOP_SECRET=1" } });
  try {
    const expanded = expandFileMentions("Check @calc.js and @.env and @../outside.txt", repo.root);
    assert.deepEqual(expanded.attached, ["calc.js"]);
    assert.equal(expanded.skipped.length, 2);
    assert.match(expanded.prompt, /return a - b/);
    assert.doesNotMatch(expanded.prompt, /TOP_SECRET/);
    assert.deepEqual(splitThinkContent("<think>step 1</think>Final answer"), { thinking: "step 1", answer: "Final answer" });
    assert.deepEqual(parseSlashCommand("/plan Fix parser"), { cmd: "plan", arg: "Fix parser" });
    assert.equal(parseSlashCommand("plain prompt"), null);
    assert.match(compactHistory([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]), /User: hi[\s\S]*Assistant: hello/);
  } finally { repo.cleanup(); }
});
