import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { buildContext, createServer } from "../../src/server/index";
import { DefaultModelManager } from "../../src/manager/model-manager";
import { MockInferenceBackend } from "../../src/inference/mock-backend";
import { runOpencode, mergeAndWriteOpenCodeConfig, buildOpenCodeConfig } from "../../src/cli/opencode";
import type { ModelRegistryEntry, RoutingDecision } from "../../src/types/index";
import { FAKE_PROFILE } from "../agent/helpers";

const registry: ModelRegistryEntry[] = [
  {
    model_id: "small-chat",
    architecture: "dense",
    parameter_count: { total: 0.5 },
    quantization: "Q4_K_M",
    file_path: "small.gguf",
    context_limit: 4096,
    backend_requirements: ["cpu"],
    estimated_memory_gb: 0.3,
    capabilities: ["fim"],
  },
  {
    model_id: "large-tool-reasoner",
    architecture: "dense",
    parameter_count: { total: 7 },
    quantization: "Q4_K_M",
    file_path: "large.gguf",
    context_limit: 32768,
    backend_requirements: ["cpu"],
    estimated_memory_gb: 4.0,
    capabilities: ["tool_calling", "reasoning"],
  },
];

async function startServer(opts: {
  backendFactory?: () => MockInferenceBackend;
  origins?: string[];
} = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), "lc-opencode-"));
  mkdirSync(path.join(base, "registry"), { recursive: true });
  writeFileSync(path.join(base, "registry", "models.json"), JSON.stringify(registry));
  const ctx = buildContext({
    baseDir: base,
    repoRoot: base,
    backend: "mock",
    backendFactory: opts.backendFactory,
  });
  ctx.profiler = { sample: async () => ({ ...FAKE_PROFILE }), onChange: () => () => {} };
  const server = createServer(ctx, { allowedOrigins: opts.origins ?? [], extraHosts: [] });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    base,
    ctx,
    cleanup: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await ctx.modelManager.unloadAll();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test("localcoder opencode emits V2/V1/orchestrate configs, preserves existing providers, and avoids raw secrets", async (t) => {
  const { port, base, cleanup } = await startServer();
  const prevToken = process.env.LOCALCODER_API_TOKEN;
  process.env.LOCALCODER_API_TOKEN = "secret-test-value-xyz";
  const logs: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => logs.push(args.join(" ")));
  try {
    await runOpencode(["--port", String(port), "--tools", "--orchestrate"]);
    const v2 = JSON.parse(logs.at(-1)!);
    assert.equal(v2.$schema, "https://opencode.ai/config.json");
    assert.equal(v2.model, "localcoder/localcoder-orchestrate");
    assert.equal(v2.providers.localcoder.package, "@opencode/ai/providers/openai-compatible");
    assert.equal(v2.providers.localcoder.settings.baseURL, `http://127.0.0.1:${port}/v1`);
    assert.equal(v2.providers.localcoder.settings.apiKey, "{env:LOCALCODER_API_TOKEN}");
    assert.equal(v2.providers.localcoder.models["large-tool-reasoner"].capabilities.tools, true);
    assert.equal(v2.providers.localcoder.models["large-tool-reasoner"].capabilities.reasoning.supported, true);
    assert.ok(v2.providers.localcoder.models["large-tool-reasoner"].limit.output >= 2048);
    assert.ok(v2.agents.plan && v2.agents.build && v2.agents.review && v2.agents.explore);
    assert.doesNotMatch(JSON.stringify(v2), /secret-test-value-xyz/);

    await runOpencode(["large-tool-reasoner", "--port", String(port), "--tools", "--v1"]);
    const v1 = JSON.parse(logs.at(-1)!);
    assert.equal(v1.provider.localcoder.npm, "@ai-sdk/openai-compatible");
    assert.equal(v1.provider.localcoder.models["large-tool-reasoner"].tool_call, true);

    const target = path.join(base, "opencode.json");
    writeFileSync(target, JSON.stringify({ providers: { existing: { name: "Existing" } }, agents: { custom: { mode: "subagent" } } }));
    const generated = buildOpenCodeConfig({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      providerId: "localcoder",
      models: [{ id: "large-tool-reasoner", context: 16384, input: 12000, output: 4096, toolCalling: true, reasoning: true }],
      hasToken: false,
      orchestrate: true,
      v1: false,
    });
    mergeAndWriteOpenCodeConfig(target, generated, "localcoder", false);
    const merged = JSON.parse(readFileSync(target, "utf8"));
    assert.ok(merged.providers.existing, "existing provider must be preserved");
    assert.ok(merged.providers.localcoder, "new provider must be merged");
    assert.ok(merged.agents.custom, "existing agent must be preserved");
    assert.ok(merged.agents.build, "new orchestrate agent must be merged");
  } finally {
    if (prevToken === undefined) delete process.env.LOCALCODER_API_TOKEN;
    else process.env.LOCALCODER_API_TOKEN = prevToken;
    await cleanup();
  }
});

test("agent-mode /v1/chat/completions handles modern fields, normalizes tool_call deltas, rewrites aliases, and routes to hard_agent", async () => {
  const seen: Record<string, unknown>[] = [];
  const backendFactory = () => Object.assign(new MockInferenceBackend(), {
    async chatCompletion(request: Record<string, unknown>) {
      seen.push(request);
      if (request.stream) {
        const sse = [
          `data: ${JSON.stringify({ model: "localcoder-internal-uuid", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "thinking...", tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: "" } }] }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ model: "localcoder-internal-uuid", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: null, function: { name: null, arguments: '{"path":"a.ts"}' } }] }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ model: "localcoder-internal-uuid", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}`,
          "data: [DONE]",
        ].join("\n\n") + "\n\n";
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      }
      return Response.json({
        model: "localcoder-internal-uuid",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    },
  });
  const { port, cleanup } = await startServer({ backendFactory });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "localcoder-orchestrate",
        messages: [
          { role: "developer", content: [{ type: "input_text", text: "You are an agent." }] },
          { role: "user", content: [] },
          { role: "user", name: "alice", content: "Fix bug in src/index.ts" },
          { role: "assistant", content: null, reasoning_content: "let me check", tool_calls: [] },
        ],
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
        stream_options: { include_usage: true },
        reasoning_effort: "medium",
        top_p: 0.9,
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-localcoder-routed-role"), "coder");
    assert.equal(res.headers.get("x-localcoder-routed-model"), "large-tool-reasoner");
    const raw = await res.text();
    assert.doesNotMatch(raw, /localcoder-internal-uuid/);
    assert.match(raw, /"model":"large-tool-reasoner"/);
    const chunks = raw.split("\n\n").filter((b) => b.startsWith("data: {")).map((b) => JSON.parse(b.slice(6)));
    assert.equal(chunks[0].choices[0].delta.tool_calls[0].type, "function");
    assert.equal(chunks[1].choices[0].delta.tool_calls[0].id, undefined, "null id must be stripped on continuation delta");
    assert.equal(chunks[1].choices[0].delta.tool_calls[0].function.name, undefined, "null function.name must be stripped on continuation delta");
    assert.equal(chunks[2].usage.total_tokens, 15);
    assert.equal(seen[0].reasoning_effort, "medium");
    assert.equal(seen[0].top_p, 0.9);
    assert.ok((seen[0].max_tokens as number) >= 2048, "hard_agent routing should provide higher output token cap");
  } finally {
    await cleanup();
  }
});

test("POST /v1/messages translates Anthropic requests and streams thinking/text/tool_use events", async () => {
  const backendFactory = () => Object.assign(new MockInferenceBackend(), {
    async chatCompletion(request: Record<string, unknown>) {
      if (request.stream) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "hmm" }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tc_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 8, completion_tokens: 4 } })}`,
          "data: [DONE]",
        ].join("\n\n") + "\n\n";
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      }
      return Response.json({
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            reasoning_content: "plan first",
            content: "Calling tool",
            tool_calls: [{ id: "tc_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }],
          },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 12, completion_tokens: 6 },
      });
    },
  });
  const { port, cleanup } = await startServer({ backendFactory });
  try {
    const jsonRes = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "localcoder-orchestrate",
        max_tokens: 1024,
        system: "Be concise.",
        messages: [{ role: "user", content: "Read a.js" }],
        tools: [{ name: "read_file", input_schema: { type: "object" } }],
      }),
    });
    assert.equal(jsonRes.status, 200);
    const msg = await jsonRes.json() as any;
    assert.equal(msg.type, "message");
    assert.equal(msg.stop_reason, "tool_use");
    assert.equal(msg.content[0].type, "thinking");
    assert.equal(msg.content[1].type, "text");
    assert.equal(msg.content[2].type, "tool_use");
    assert.deepEqual(msg.content[2].input, { path: "a.js" });

    const streamRes = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "large-tool-reasoner",
        max_tokens: 1024,
        stream: true,
        messages: [{ role: "user", content: "Read a.js" }],
        tools: [{ name: "read_file", input_schema: { type: "object" } }],
      }),
    });
    assert.equal(streamRes.status, 200);
    const sse = await streamRes.text();
    assert.match(sse, /event: message_start/);
    assert.match(sse, /thinking_delta/);
    assert.match(sse, /text_delta/);
    assert.match(sse, /input_json_delta/);
    assert.match(sse, /event: message_stop/);
  } finally {
    await cleanup();
  }
});

test("/health, ?include_virtual=true, query-string routing, and CORS OPTIONS preflight", async () => {
  const { port, cleanup } = await startServer({ origins: ["http://localhost:5173"] });
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as any).status, "ok");

    const plainModels = await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json() as { data: { id: string }[] };
    assert.equal(plainModels.data.length, 2);
    const virtModels = await (await fetch(`http://127.0.0.1:${port}/v1/models?include_virtual=true`)).json() as { data: { id: string }[] };
    assert.ok(virtModels.data.some((m) => m.id === "localcoder-orchestrate"));

    const allowedOpt = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, method: "OPTIONS", path: "/v1/chat/completions",
        headers: { Host: `127.0.0.1:${port}`, Origin: "http://localhost:5173" },
      }, (res) => resolve(res.statusCode!));
      req.on("error", reject);
      req.end();
    });
    assert.equal(allowedOpt, 204);

    const deniedOpt = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, method: "OPTIONS", path: "/v1/chat/completions",
        headers: { Host: `127.0.0.1:${port}`, Origin: "http://evil.example" },
      }, (res) => resolve(res.statusCode!));
      req.on("error", reject);
      req.end();
    });
    assert.equal(deniedOpt, 403);
  } finally {
    await cleanup();
  }
});

test("DefaultModelManager.acquire upgrades resident model when a larger ctx_window is requested", async () => {
  const loadedCtxs: number[] = [];
  class RecordingBackend extends MockInferenceBackend {
    async load(entry: ModelRegistryEntry, decision: RoutingDecision) {
      loadedCtxs.push(decision.ctx_window);
      await super.load(entry, decision);
    }
  }
  const manager = new DefaultModelManager(registry, () => new RecordingBackend());
  const policy = {
    power_mode: "balanced" as const,
    memory_budget_gb: 20,
    max_context_tokens: 16384,
    max_gpu_offload_fraction: 0.8,
    max_agent_wall_seconds: 300,
    max_tool_calls: 40,
    allow_background_indexing: true,
  };
  const smallLease = await manager.acquire({ model_id: "large-tool-reasoner", ctx_window: 2048, kv_cache_budget_mb: 32, kv_cache_dtype: "f16", max_output_tokens: 512, gpu_offload_fraction: 0.8 }, policy);
  smallLease.release();
  const largeLease = await manager.acquire({ model_id: "large-tool-reasoner", ctx_window: 8192, kv_cache_budget_mb: 128, kv_cache_dtype: "f16", max_output_tokens: 2048, gpu_offload_fraction: 0.8 }, policy);
  assert.equal(largeLease.decision.ctx_window, 8192);
  largeLease.release();
  assert.deepEqual(loadedCtxs, [2048, 8192]);
  await manager.unloadAll();
});
