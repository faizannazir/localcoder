import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { AppContext } from "../context";
import { isRejection, type TaskClass } from "../../types/index";
import { FOUNDRY_MODEL_PREFIX } from "../../inference/foundry-local";
import { parseRemoteModelId, RemoteProviderBackend } from "../../inference/remote-provider";
import { loadAgentConfig, type OrchestrateRole } from "../../agent/config";
import { classifyOrchestrateTurn } from "./chat";

interface AnthropicBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string | AnthropicBlock[];
}

interface AnthropicRequest {
  model?: string;
  system?: string | AnthropicBlock[];
  messages?: { role: string; content: string | AnthropicBlock[] }[];
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  stream?: boolean;
  tools?: { name: string; description?: string; input_schema?: Record<string, unknown> }[];
  tool_choice?: { type: string; name?: string };
}

function anthropicError(res: ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

function textFromBlocks(content: string | AnthropicBlock[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text!).join("");
}

function translateRequest(body: AnthropicRequest, maxOutputLimit?: number): {
  openAiMessages: Record<string, unknown>[];
  openAiTools?: Record<string, unknown>[];
  openAiToolChoice?: unknown;
  maxTokens: number;
  hasTools: boolean;
} {
  const openAiMessages: Record<string, unknown>[] = [];
  if (body.system !== undefined) {
    const sysText = textFromBlocks(body.system);
    if (sysText) openAiMessages.push({ role: "system", content: sysText });
  }
  for (const msg of body.messages ?? []) {
    if (typeof msg.content === "string") {
      openAiMessages.push({ role: msg.role, content: msg.content });
      continue;
    }
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    if (msg.role === "assistant") {
      const texts: string[] = [];
      const thinking: string[] = [];
      const toolCalls: Record<string, unknown>[] = [];
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
        else if (block.type === "thinking" && typeof block.thinking === "string") thinking.push(block.thinking);
        else if (block.type === "tool_use" && typeof block.name === "string") {
          toolCalls.push({
            id: typeof block.id === "string" && block.id ? block.id : `call_${toolCalls.length}`,
            type: "function",
            function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
          });
        }
      }
      openAiMessages.push({
        role: "assistant",
        content: texts.length ? texts.join("") : toolCalls.length ? null : "",
        ...(thinking.length ? { reasoning_content: thinking.join("") } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    // User message may contain tool_result blocks plus text blocks.
    const textParts: string[] = [];
    for (const block of blocks) {
      if (block.type === "tool_result") {
        openAiMessages.push({
          role: "tool",
          tool_call_id: block.tool_use_id ?? "call_0",
          content: textFromBlocks(block.content),
        });
      } else if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      }
    }
    if (textParts.length) openAiMessages.push({ role: "user", content: textParts.join("") });
  }
  const hasTools = Boolean(body.tools && body.tools.length > 0) ||
    openAiMessages.some((m) => m.role === "tool" || Array.isArray(m.tool_calls));
  const openAiTools = body.tools?.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.input_schema ?? { type: "object", properties: {} },
    },
  }));
  let openAiToolChoice: unknown;
  if (body.tool_choice?.type === "any") openAiToolChoice = "required";
  else if (body.tool_choice?.type === "none") openAiToolChoice = "none";
  else if (body.tool_choice?.type === "auto") openAiToolChoice = "auto";
  else if (body.tool_choice?.type === "tool" && body.tool_choice.name) {
    openAiToolChoice = { type: "function", function: { name: body.tool_choice.name } };
  }
  const maxTokens = Math.min(body.max_tokens ?? 1024, maxOutputLimit ?? Infinity);
  return { openAiMessages, openAiTools, openAiToolChoice, maxTokens, hasTools };
}

function mapStopReason(finishReason: string | null | undefined, hasToolUse: boolean): "end_turn" | "tool_use" | "max_tokens" {
  if (hasToolUse || finishReason === "tool_calls" || finishReason === "tool_call") return "tool_use";
  if (finishReason === "length") return "max_tokens";
  return "end_turn";
}

function roleOverride(repoRoot: string, role: OrchestrateRole): string | undefined {
  try {
    const cfg = loadAgentConfig(repoRoot);
    const orch = cfg.orchestrate?.models;
    if (orch?.[role]) return orch[role];
    if (cfg.models) {
      if (role === "planner" || role === "orchestrator") return cfg.models.planner;
      if (role === "reviewer") return cfg.models.reviewer;
      return cfg.models.coder;
    }
  } catch { /* ignore unreadable config */ }
  return undefined;
}

function writeSse(res: ServerResponse, event: string, data: Record<string, unknown>): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function openAiJsonToAnthropic(payload: Record<string, any>, modelId: string): Record<string, unknown> {
  const choice = payload.choices?.[0];
  const msg = choice?.message ?? {};
  const content: Record<string, unknown>[] = [];
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
    content.push({ type: "thinking", thinking: msg.reasoning_content });
  }
  if (typeof msg.content === "string" && msg.content) {
    content.push({ type: "text", text: msg.content });
  }
  let hasToolUse = false;
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      hasToolUse = true;
      let input: unknown = {};
      try { input = JSON.parse(tc.function?.arguments || "{}"); } catch { input = {}; }
      content.push({
        type: "tool_use",
        id: tc.id ?? `toolu_${randomUUID().slice(0, 8)}`,
        name: tc.function?.name ?? "",
        input,
      });
    }
  }
  const usage = payload.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
  return {
    id: `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "message",
    role: "assistant",
    model: modelId,
    content,
    stop_reason: mapStopReason(choice?.finish_reason, hasToolUse),
    stop_sequence: null,
    usage: {
      input_tokens: usage?.prompt_tokens ?? 0,
      output_tokens: usage?.completion_tokens ?? 0,
    },
  };
}

async function streamOpenAiSseAsAnthropic(
  upstream: Response,
  res: ServerResponse,
  modelId: string,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<void> {
  if (!upstream.body) {
    return anthropicError(res, 502, "api_error", "Upstream returned empty stream.");
  }
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...headers });
  const msgId = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  writeSse(res, "message_start", {
    type: "message_start",
    message: {
      id: msgId, type: "message", role: "assistant", model: modelId,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });

  let buffer = "";
  let nextBlockIdx = 0;
  let openType: "thinking" | "text" | null = null;
  let openIdx = -1;
  const toolBlocks = new Map<number, number>();
  let hasToolUse = false;
  let finishReason: string | null = null;
  let outputTokens = 0;

  const closeOpenTextOrThinking = () => {
    if (openType !== null) {
      writeSse(res, "content_block_stop", { type: "content_block_stop", index: openIdx });
      openType = null;
      openIdx = -1;
    }
  };

  const handleChunk = (obj: Record<string, any>) => {
    if (typeof obj.usage?.completion_tokens === "number") outputTokens = obj.usage.completion_tokens;
    const choice = obj.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      if (openType !== "thinking") {
        closeOpenTextOrThinking();
        openIdx = nextBlockIdx++;
        openType = "thinking";
        writeSse(res, "content_block_start", { type: "content_block_start", index: openIdx, content_block: { type: "thinking", thinking: "" } });
      }
      writeSse(res, "content_block_delta", { type: "content_block_delta", index: openIdx, delta: { type: "thinking_delta", thinking: delta.reasoning_content } });
    }
    if (typeof delta.content === "string" && delta.content) {
      if (openType !== "text") {
        closeOpenTextOrThinking();
        openIdx = nextBlockIdx++;
        openType = "text";
        writeSse(res, "content_block_start", { type: "content_block_start", index: openIdx, content_block: { type: "text", text: "" } });
      }
      writeSse(res, "content_block_delta", { type: "content_block_delta", index: openIdx, delta: { type: "text_delta", text: delta.content } });
    }
    if (Array.isArray(delta.tool_calls)) {
      closeOpenTextOrThinking();
      for (const tc of delta.tool_calls) {
        const tcIdx = typeof tc.index === "number" ? tc.index : 0;
        let blockIdx = toolBlocks.get(tcIdx);
        if (blockIdx === undefined) {
          blockIdx = nextBlockIdx++;
          toolBlocks.set(tcIdx, blockIdx);
          hasToolUse = true;
          writeSse(res, "content_block_start", {
            type: "content_block_start",
            index: blockIdx,
            content_block: {
              type: "tool_use",
              id: typeof tc.id === "string" && tc.id ? tc.id : `toolu_${tcIdx}`,
              name: tc.function?.name ?? "",
              input: {},
            },
          });
        }
        if (typeof tc.function?.arguments === "string" && tc.function.arguments) {
          writeSse(res, "content_block_delta", {
            type: "content_block_delta",
            index: blockIdx,
            delta: { type: "input_json_delta", partial_json: tc.function.arguments },
          });
        }
      }
    }
  };

  try {
    for (;;) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const lf = buffer.indexOf("\n\n");
        const crlf = buffer.indexOf("\r\n\r\n");
        let sep = -1;
        let sepLen = 0;
        if (lf !== -1 && (crlf === -1 || lf < crlf)) { sep = lf; sepLen = 2; }
        else if (crlf !== -1) { sep = crlf; sepLen = 4; }
        if (sep === -1) break;
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + sepLen);
        const line = block.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const raw = line.slice(5).trim();
        if (raw === "[DONE]") break;
        try { handleChunk(JSON.parse(raw)); } catch { /* ignore malformed SSE chunk */ }
      }
    }
    if (signal?.aborted) return;
    closeOpenTextOrThinking();
    for (const blockIdx of toolBlocks.values()) {
      writeSse(res, "content_block_stop", { type: "content_block_stop", index: blockIdx });
    }
    writeSse(res, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: mapStopReason(finishReason, hasToolUse), stop_sequence: null },
      usage: { output_tokens: outputTokens },
    });
    writeSse(res, "message_stop", { type: "message_stop" });
    res.end();
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export async function handleAnthropicMessages(body: unknown, res: ServerResponse, ctx: AppContext, signal?: AbortSignal): Promise<void> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return anthropicError(res, 400, "invalid_request_error", "Request body must be a JSON object.");
  }
  const input = body as AnthropicRequest;
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    return anthropicError(res, 400, "invalid_request_error", '"messages" (non-empty array) is required.');
  }
  if (input.max_tokens === undefined || typeof input.max_tokens !== "number" || !Number.isInteger(input.max_tokens) || input.max_tokens <= 0) {
    return anthropicError(res, 400, "invalid_request_error", '"max_tokens" (positive integer) is required.');
  }

  const translated = translateRequest(input);
  const rawModel = typeof input.model === "string" && input.model.trim() ? input.model.trim() : "localcoder-auto";
  const isOrchestrate = rawModel === "localcoder-orchestrate" || rawModel === "orchestrate";
  let routedRole: OrchestrateRole | undefined;
  let requestedModel = rawModel;
  if (isOrchestrate) {
    routedRole = classifyOrchestrateTurn({ messages: translated.openAiMessages }, translated.hasTools);
    requestedModel = roleOverride(ctx.repoRoot, routedRole) ?? "localcoder-auto";
  }

  const routeHeaders = (modelId: string): Record<string, string> => ({
    "X-LocalCoder-Routed-Model": modelId,
    ...(routedRole ? { "X-LocalCoder-Routed-Role": routedRole } : {}),
  });

  const openAiBody: Record<string, unknown> = {
    messages: translated.openAiMessages,
    max_tokens: translated.maxTokens,
    stream: input.stream === true,
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.top_p !== undefined ? { top_p: input.top_p } : {}),
    ...(input.stop_sequences ? { stop: input.stop_sequences } : {}),
    ...(translated.openAiTools?.length ? { tools: translated.openAiTools } : {}),
    ...(translated.openAiToolChoice !== undefined ? { tool_choice: translated.openAiToolChoice } : {}),
  };

  const foundryModel = requestedModel.startsWith(FOUNDRY_MODEL_PREFIX)
    ? requestedModel.slice(FOUNDRY_MODEL_PREFIX.length) : undefined;
  const remoteMatch = ctx.providers ? parseRemoteModelId(requestedModel, ctx.providers) : null;

  if (foundryModel !== undefined || remoteMatch !== null) {
    try {
      let upstream: Response;
      if (foundryModel !== undefined) {
        if (!foundryModel || !ctx.foundry) {
          return anthropicError(res, 404, "not_found_error", "Foundry Local models require LOCALCODER_FOUNDRY_ENDPOINT.");
        }
        upstream = await ctx.foundry.chatCompletion({ ...openAiBody, model: foundryModel }, signal);
      } else {
        const backend = new RemoteProviderBackend(remoteMatch!.provider, remoteMatch!.modelName);
        upstream = await backend.chatCompletion(openAiBody, signal);
      }
      if (!upstream.ok) {
        const text = await upstream.text();
        return anthropicError(res, upstream.status, "api_error", text || `Upstream returned HTTP ${upstream.status}.`);
      }
      if (input.stream) {
        await streamOpenAiSseAsAnthropic(upstream, res, requestedModel, routeHeaders(requestedModel), signal);
      } else {
        const payload = await upstream.json() as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json", ...routeHeaders(requestedModel) });
        res.end(JSON.stringify(openAiJsonToAnthropic(payload, requestedModel)));
      }
    } catch (err) {
      if (!res.headersSent && !signal?.aborted) anthropicError(res, 502, "api_error", (err as Error).message);
    }
    return;
  }

  let registry = requestedModel !== "localcoder-auto"
    ? ctx.registry.filter((entry) => entry.model_id === requestedModel)
    : ctx.registry;
  if (requestedModel !== "localcoder-auto" && registry.length === 0) {
    return anthropicError(res, 404, "not_found_error", `Model "${requestedModel}" is not installed. See GET /v1/models.`);
  }
  if (translated.hasTools) {
    registry = registry.filter((entry) => entry.capabilities.includes("tool_calling"));
    if (!registry.length) {
      return anthropicError(res, 400, "invalid_request_error", "Tool calling requires a model registered with a tool-capable chat template.");
    }
  }
  const task: TaskClass = translated.hasTools ? "hard_agent" : routedRole === "fast" ? "chat_simple" : routedRole === "reviewer" ? "code_review" : "normal_coding";
  const policy = ctx.policyEngine.derive(await ctx.profiler.sample());
  const decision = ctx.router.route(task, policy, registry);
  if (isRejection(decision)) {
    return anthropicError(res, 503, "overloaded_error", `No model fits the current memory budget (${decision.reason}).`);
  }
  if (signal?.aborted) return;

  let lease;
  try {
    lease = await ctx.modelManager.acquire(decision, policy, 5, signal);
  } catch (err) {
    if (!signal?.aborted) anthropicError(res, 502, "api_error", `Failed to load model "${decision.model_id}": ${(err as Error).message}`);
    return;
  }

  try {
    if (signal?.aborted) return;
    openAiBody.max_tokens = Math.min(translated.maxTokens, lease.decision.max_output_tokens);
    const headers = routeHeaders(decision.model_id);
    if (lease.backend.chatCompletion) {
      const upstream = await lease.backend.chatCompletion(openAiBody, signal);
      if (!upstream.ok) {
        const text = await upstream.text();
        return anthropicError(res, upstream.status, "api_error", text || `Inference returned HTTP ${upstream.status}.`);
      }
      if (input.stream) {
        await streamOpenAiSseAsAnthropic(upstream, res, decision.model_id, headers, signal);
      } else {
        const payload = await upstream.json() as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json", ...headers });
        res.end(JSON.stringify(openAiJsonToAnthropic(payload, decision.model_id)));
      }
      return;
    }

    if (translated.hasTools) {
      return anthropicError(res, 400, "invalid_request_error", "This inference backend does not support native tool calling.");
    }

    const genMessages = translated.openAiMessages.map((m) => ({
      role: (m.role === "developer" ? "system" : m.role) as "system" | "user" | "assistant",
      content: typeof m.content === "string" ? m.content : "",
    }));
    const promptTokens = Math.max(1, Math.ceil(genMessages.map((m) => m.content).join("\n").length / 4));
    if (input.stream) {
      const msgId = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...headers });
      writeSse(res, "message_start", {
        type: "message_start",
        message: {
          id: msgId, type: "message", role: "assistant", model: decision.model_id,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: promptTokens, output_tokens: 0 },
        },
      });
      writeSse(res, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      let outTokens = 0;
      let finishReason: string | undefined;
      for await (const tok of lease.backend.generate({ mode: "chat", messages: genMessages }, {
        signal, max_tokens: openAiBody.max_tokens as number, temperature: input.temperature, stop: input.stop_sequences,
      })) {
        if (tok.finish_reason) finishReason = tok.finish_reason;
        if (tok.token) {
          outTokens++;
          writeSse(res, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: tok.token } });
        }
      }
      if (signal?.aborted) return;
      writeSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
      writeSse(res, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: mapStopReason(finishReason, false), stop_sequence: null },
        usage: { output_tokens: outTokens },
      });
      writeSse(res, "message_stop", { type: "message_stop" });
      res.end();
    } else {
      let content = "";
      let outTokens = 0;
      let finishReason: string | undefined;
      for await (const tok of lease.backend.generate({ mode: "chat", messages: genMessages }, {
        signal, max_tokens: openAiBody.max_tokens as number, temperature: input.temperature, stop: input.stop_sequences,
      })) {
        if (tok.finish_reason) finishReason = tok.finish_reason;
        if (tok.token) { outTokens++; content += tok.token; }
      }
      if (signal?.aborted) return;
      res.writeHead(200, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify({
        id: `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
        type: "message",
        role: "assistant",
        model: decision.model_id,
        content: [{ type: "text", text: content }],
        stop_reason: mapStopReason(finishReason, false),
        stop_sequence: null,
        usage: { input_tokens: promptTokens, output_tokens: outTokens },
      }));
    }
  } catch (err) {
    if (!signal?.aborted && !res.headersSent) {
      anthropicError(res, 502, "api_error", (err as Error).message);
    }
  } finally {
    lease.release();
  }
}
