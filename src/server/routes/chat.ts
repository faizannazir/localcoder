import { randomUUID } from "node:crypto";
import type { ServerResponse } from "http";
import type { AppContext } from "../context";
import { isRejection, type TaskClass } from "../../types/index";
import { generationValidationError } from "../validation";
import { FOUNDRY_MODEL_PREFIX } from "../../inference/foundry-local";
import { parseRemoteModelId, RemoteProviderBackend } from "../../inference/remote-provider";
import { loadAgentConfig, type OrchestrateRole } from "../../agent/config";
import { chatError, nativeChatRequest, relayNativeChat } from "./native-chat";

interface ChatRequestBody {
  messages: { role: "system" | "developer" | "user" | "assistant"; content: string | { type: "text"; text: string }[] | null }[];
  model?: string;
  stream?: boolean;
  max_completion_tokens?: number;
  max_tokens?: number;
  temperature?: number;
  stop?: string[];
  review?: boolean;
  stream_options?: { include_usage?: boolean };
  response_format?: Record<string, unknown>;
  reasoning_effort?: string;
}

export function classifyOrchestrateTurn(input: Record<string, unknown>, nativeTools: boolean): OrchestrateRole {
  if (input.review === true) return "reviewer";
  const messages = Array.isArray(input.messages) ? input.messages as Record<string, unknown>[] : [];
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  const text = typeof lastUser?.content === "string"
    ? lastUser.content
    : Array.isArray(lastUser?.content)
      ? lastUser.content.map((p) => (p as { text?: string })?.text ?? "").join("")
      : "";
  if (/\b(review|audit|check this diff|code review|find bugs)\b/i.test(text) && !nativeTools) return "reviewer";
  if (nativeTools) return "coder";
  if (/^\s*\/plan\b|\b(plan|architect|architecture|design|decompose|roadmap)\b/i.test(text)) return "planner";
  if (text.length <= 200 && !/[./\\]\w+/.test(text) && !/\b(fix|implement|refactor|debug|edit|write|create)\b/i.test(text)) return "fast";
  return "coder";
}

function taskClassForRole(role: OrchestrateRole, nativeTools: boolean): TaskClass {
  if (nativeTools) return "hard_agent";
  switch (role) {
    case "fast": return "chat_simple";
    case "reviewer": return "code_review";
    case "planner":
    case "orchestrator":
    case "coder": return "hard_agent";
    case "researcher": return "normal_coding";
  }
}

function extractMessagesText(messages: { content: string | { type: "text"; text: string }[] | null }[]): string {
  return messages.map((m) => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p) => p.text).join("") : "")).join("\n");
}

function safeRoleModelOverride(repoRoot: string, role: OrchestrateRole): string | undefined {
  try {
    const cfg = loadAgentConfig(repoRoot);
    const orch = cfg.orchestrate?.models;
    if (orch?.[role]) return orch[role];
    if (role === "orchestrator" && orch?.planner) return orch.planner;
    if (role === "researcher" && orch?.fast) return orch.fast;
    if (cfg.models) {
      if (role === "planner" || role === "orchestrator") return cfg.models.planner;
      if (role === "reviewer") return cfg.models.reviewer;
      if (role === "coder" || role === "researcher" || role === "fast") return cfg.models.coder;
    }
  } catch { /* invalid or unreadable agent.json: fall back to automatic routing */ }
  return undefined;
}

export async function handleChatCompletions(body: unknown, res: ServerResponse, ctx: AppContext, signal?: AbortSignal): Promise<void> {
  const input = body as Record<string, unknown> | null;
  const rawModel = typeof input?.model === "string" ? input.model.trim() : undefined;
  const isOrchestrate = rawModel === "localcoder-orchestrate" || rawModel === "orchestrate";
  const nativeTools = Boolean(input && (
    (input.tools !== undefined && (!Array.isArray(input.tools) || input.tools.length > 0)) ||
    (input.tool_choice !== undefined && input.tool_choice !== "auto" && input.tool_choice !== "none") ||
    (Array.isArray(input.messages) && input.messages.some((message) => message?.role === "tool" || (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0)))
  ));

  let routedRole: OrchestrateRole | undefined;
  let requestedModel = rawModel;
  if (isOrchestrate) {
    routedRole = classifyOrchestrateTurn(input ?? {}, nativeTools);
    requestedModel = safeRoleModelOverride(ctx.repoRoot, routedRole) ?? "localcoder-auto";
  }

  const foundryModel = requestedModel?.startsWith(FOUNDRY_MODEL_PREFIX)
    ? requestedModel.slice(FOUNDRY_MODEL_PREFIX.length) : undefined;
  const remoteMatch = requestedModel && ctx.providers
    ? parseRemoteModelId(requestedModel, ctx.providers)
    : null;
  const useNativeProtocol = nativeTools || foundryModel !== undefined || remoteMatch !== null;

  const validationError = generationValidationError(body, "chat", useNativeProtocol);
  if (validationError) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: validationError } }));
    return;
  }

  const routeHeaders = (modelId: string): Record<string, string> => ({
    "X-LocalCoder-Routed-Model": modelId,
    ...(routedRole ? { "X-LocalCoder-Routed-Role": routedRole } : {}),
  });

  if (foundryModel !== undefined) {
    if (!foundryModel || !ctx.foundry) {
      return chatError(res, 404, "Foundry Local models require a model ID and LOCALCODER_FOUNDRY_ENDPOINT on the server.");
    }
    try {
      const request = nativeChatRequest(input!);
      await relayNativeChat(
        await ctx.foundry.chatCompletion({ ...request, model: foundryModel }, signal),
        res, signal, undefined, { modelId: requestedModel, headers: routeHeaders(requestedModel!) }
      );
    } catch {
      if (!res.headersSent && !signal?.aborted) chatError(res, 502, "Unable to contact Foundry Local. Check the server endpoint and model.");
    }
    return;
  }

  if (remoteMatch !== null) {
    try {
      const backend = new RemoteProviderBackend(remoteMatch.provider, remoteMatch.modelName);
      const request = nativeChatRequest(input!);
      await relayNativeChat(
        await backend.chatCompletion(request, signal),
        res, signal, remoteMatch.provider.default_context_window, { modelId: requestedModel, headers: routeHeaders(requestedModel!) }
      );
    } catch (err) {
      if (!res.headersSent && !signal?.aborted) {
        chatError(res, 502, `Unable to contact provider "${remoteMatch.provider.id}": ${(err as Error).message}`);
      }
    }
    return;
  }

  const parsed = body as ChatRequestBody;
  const messages = nativeTools ? [] : parsed.messages.map(({ role, content }) => ({
    role: role === "developer" ? "system" as const : role,
    content: typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text).join("") : "",
  }));

  let registry = requestedModel && requestedModel !== "localcoder-auto"
    ? ctx.registry.filter((entry) => entry.model_id === requestedModel)
    : ctx.registry;
  if (requestedModel && requestedModel !== "localcoder-auto" && registry.length === 0) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Model "${requestedModel}" is not installed. See GET /v1/models.`, code: "model_not_found" } }));
    return;
  }
  if (nativeTools) {
    registry = registry.filter((entry) => entry.capabilities.includes("tool_calling"));
    if (!registry.length) return chatError(res, 400, "Tool calling requires a model registered with a tool-capable chat template.");
  }

  const task: TaskClass = routedRole
    ? taskClassForRole(routedRole, nativeTools)
    : nativeTools
      ? "hard_agent"
      : ctx.classifier.classify({ endpoint: "chat_completions", messages, review: parsed.review });
  const profile = await ctx.profiler.sample();
  const policy = ctx.policyEngine.derive(profile);
  const decision = ctx.router.route(task, policy, registry);

  if (isRejection(decision)) {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          message:
            ctx.registry.length === 0
              ? "No models are installed. Run `localcoder models add <file.gguf>`."
              : decision.reason === "no_model_fits_budget"
              ? "No registered model fits the current memory budget. Try closing other applications, switching to a lower power mode, or downloading a smaller model."
              : `No registered model supports task class "${task}".`,
          reason: decision.reason,
          attempted: decision.attempted,
        },
      })
    );
    return;
  }

  if (signal?.aborted) return;
  let lease;
  try {
    lease = await ctx.modelManager.acquire(decision, policy, task === "autocomplete" ? 10 : 5, signal);
  } catch (err) {
    if (signal?.aborted) return;
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Failed to load model "${decision.model_id}": ${(err as Error).message}` } }));
    return;
  }

  const selectedEntry = registry.find((entry) => entry.model_id === decision.model_id);
  const wantsNativeForward = nativeTools || Boolean(
    lease.backend.chatCompletion && (
      parsed.response_format !== undefined ||
      parsed.reasoning_effort !== undefined ||
      parsed.stream_options !== undefined ||
      selectedEntry?.capabilities.includes("reasoning")
    )
  );

  if (wantsNativeForward) {
    try {
      if (signal?.aborted) return;
      if (!lease.backend.chatCompletion) return chatError(res, 400, "This inference backend does not support native tool calling.");
      const request = nativeChatRequest(input!, lease.decision.max_output_tokens);
      await relayNativeChat(
        await lease.backend.chatCompletion(request, signal),
        res, signal, lease.decision.ctx_window, { modelId: decision.model_id, headers: routeHeaders(decision.model_id) }
      );
    } catch {
      if (!res.headersSent && !signal?.aborted) chatError(res, 502, "The inference engine could not complete the request.");
    } finally { lease.release(); }
    return;
  }

  const streaming = parsed.stream ?? true; // preserve the streaming default for existing LocalCoder clients
  const includeUsage = parsed.stream_options?.include_usage === true;
  const response = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model: decision.model_id };
  const extraHeaders = routeHeaders(decision.model_id);
  const chunk = (delta: object, finishReason: string | null, usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) => {
    res.write(`data: ${JSON.stringify({ ...response, object: "chat.completion.chunk",
      choices: usage && !Object.keys(delta).length && finishReason === null ? [] : [{ index: 0, delta, finish_reason: finishReason }],
      ...(usage ? { usage } : {}) })}\n\n`);
  };
  try {
    if (signal?.aborted) return;
    if (streaming) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...extraHeaders });
      chunk({ role: "assistant" }, null);
    }
    let content = "";
    let finishReason: string | null = null;
    let completionTokens = 0;
    const outputLimit = Math.min(parsed.max_completion_tokens ?? Infinity, parsed.max_tokens ?? Infinity, lease.decision.max_output_tokens);
    for await (const token of lease.backend.generate({ mode: "chat", messages }, {
      signal, max_tokens: outputLimit, temperature: parsed.temperature, stop: parsed.stop,
    })) {
      if (token.finish_reason) finishReason = token.finish_reason;
      if (token.token) completionTokens++;
      if (streaming) {
        if (token.token) chunk({ content: token.token }, null);
      } else {
        content += token.token;
      }
    }
    if (signal?.aborted) return;
    if (!finishReason) throw new Error("The inference engine closed before reporting completion.");
    const promptTokens = Math.max(1, Math.ceil(extractMessagesText(parsed.messages).length / 4));
    const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
    if (streaming) {
      chunk({}, finishReason);
      if (includeUsage) chunk({}, null, usage);
      res.end("data: [DONE]\n\n");
    } else {
      res.writeHead(200, { "Content-Type": "application/json", ...extraHeaders });
      res.end(JSON.stringify({ ...response, object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }], usage }));
    }
  } catch (err) {
    if (signal?.aborted) return;
    const error = { error: { message: (err as Error).message } };
    if (streaming) res.end(`data: ${JSON.stringify(error)}\n\ndata: [DONE]\n\n`);
    else {
      res.writeHead(502, { "Content-Type": "application/json", ...extraHeaders });
      res.end(JSON.stringify(error));
    }
  } finally { lease.release(); }
}
