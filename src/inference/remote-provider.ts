import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { GenParams, InferenceBackend, ModelRegistryEntry, PromptPayload, RoutingDecision, TokenEvent } from "../types/index";
import { userDataDir } from "../util/paths";
import type { FoundryLocal } from "./foundry-local";

export interface ProviderConfig {
  id: string;
  base_url: string;
  api_type?: "openai" | "anthropic";
  api_key_env?: string;
  models?: string[];
  default_context_window?: number;
  default_max_output_tokens?: number;
  supports_tools?: boolean;
  supports_reasoning?: boolean;
}

export interface RemoteModelCard {
  id: string;
  provider_id: string;
  model_name: string;
  api_type: "openai" | "anthropic";
  context_window: number;
  max_output_tokens: number;
  supports_tools: boolean;
  supports_reasoning: boolean;
}

function validateBaseUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Provider base_url must use http:// or https:// (got "${url.protocol}").`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Provider base_url must not contain credentials, query strings, or fragments.");
  }
  return url.toString().replace(/\/+$/, "");
}

export function parseProviderConfig(id: string, value: unknown): ProviderConfig {
  if (!/^[a-zA-Z0-9._-]+$/.test(id) || id === "foundry" || id === "local" || id === "localcoder") {
    throw new Error(`Invalid provider ID "${id}". Use alphanumeric/._- characters (not "foundry", "local", or "localcoder").`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Provider "${id}" must be an object.`);
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.base_url !== "string" || !obj.base_url.trim()) {
    throw new Error(`Provider "${id}" requires a non-empty "base_url".`);
  }
  const base_url = validateBaseUrl(obj.base_url.trim());
  const api_type = obj.api_type === undefined ? "openai" : obj.api_type;
  if (api_type !== "openai" && api_type !== "anthropic") {
    throw new Error(`Provider "${id}": api_type must be "openai" or "anthropic".`);
  }
  if (obj.api_key_env !== undefined && (typeof obj.api_key_env !== "string" || !/^[A-Z_][A-Z0-9_]*$/i.test(obj.api_key_env))) {
    throw new Error(`Provider "${id}": api_key_env must be a valid environment variable name.`);
  }
  let models: string[] | undefined;
  if (obj.models !== undefined) {
    if (!Array.isArray(obj.models) || !obj.models.every((m) => typeof m === "string" && m.trim().length > 0)) {
      throw new Error(`Provider "${id}": models must be an array of non-empty strings.`);
    }
    models = [...new Set(obj.models.map((m) => m.trim()))];
  }
  const posInt = (name: string, v: unknown): number | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) {
      throw new Error(`Provider "${id}": ${name} must be a positive integer.`);
    }
    return v;
  };
  if (obj.supports_tools !== undefined && typeof obj.supports_tools !== "boolean") {
    throw new Error(`Provider "${id}": supports_tools must be a boolean.`);
  }
  if (obj.supports_reasoning !== undefined && typeof obj.supports_reasoning !== "boolean") {
    throw new Error(`Provider "${id}": supports_reasoning must be a boolean.`);
  }
  return {
    id,
    base_url,
    api_type,
    ...(obj.api_key_env ? { api_key_env: obj.api_key_env as string } : {}),
    ...(models ? { models } : {}),
    ...(posInt("default_context_window", obj.default_context_window) !== undefined ? { default_context_window: obj.default_context_window as number } : {}),
    ...(posInt("default_max_output_tokens", obj.default_max_output_tokens) !== undefined ? { default_max_output_tokens: obj.default_max_output_tokens as number } : {}),
    ...(obj.supports_tools !== undefined ? { supports_tools: obj.supports_tools as boolean } : {}),
    ...(obj.supports_reasoning !== undefined ? { supports_reasoning: obj.supports_reasoning as boolean } : {}),
  };
}

export function parseProvidersMap(raw: unknown): Record<string, ProviderConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('"providers" must be a JSON object mapping provider IDs to provider configs.');
  }
  const out: Record<string, ProviderConfig> = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    out[id] = parseProviderConfig(id, entry);
  }
  return out;
}

/** Load user-scoped (~/.localcoder/providers.json), env (LOCALCODER_PROVIDERS), and project overrides. */
export function loadProviders(projectProviders?: Record<string, ProviderConfig>, env: NodeJS.ProcessEnv = process.env): Map<string, ProviderConfig> {
  const result = new Map<string, ProviderConfig>();
  const userFile = path.join(userDataDir(env), "providers.json");
  if (existsSync(userFile)) {
    try {
      const raw = JSON.parse(readFileSync(userFile, "utf8"));
      for (const [id, cfg] of Object.entries(parseProvidersMap(raw))) result.set(id, cfg);
    } catch { /* ignore unreadable user providers file; explicit project config still validates */ }
  }
  if (env.LOCALCODER_PROVIDERS?.trim()) {
    const raw = JSON.parse(env.LOCALCODER_PROVIDERS);
    for (const [id, cfg] of Object.entries(parseProvidersMap(raw))) result.set(id, cfg);
  }
  if (projectProviders) {
    for (const [id, cfg] of Object.entries(projectProviders)) result.set(id, parseProviderConfig(id, cfg));
  }
  return result;
}

export function parseRemoteModelId(
  modelId: string,
  providers: Map<string, ProviderConfig>
): { provider: ProviderConfig; modelName: string } | null {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return null;
  const providerId = modelId.slice(0, slash);
  const provider = providers.get(providerId);
  if (!provider) return null;
  return { provider, modelName: modelId.slice(slash + 1) };
}

function authHeaders(provider: ProviderConfig, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...extra };
  if (provider.api_key_env) {
    const key = process.env[provider.api_key_env];
    if (!key) throw new Error(`Provider "${provider.id}" requires environment variable ${provider.api_key_env}.`);
    if (provider.api_type === "anthropic") {
      headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      headers.Authorization = `Bearer ${key}`;
    }
  } else if (provider.api_type === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

function openAiEndpoint(baseUrl: string, suffix: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1")) return `${trimmed}${suffix}`;
  return `${trimmed}/v1${suffix}`;
}

export async function discoverProviderModels(provider: ProviderConfig, signal?: AbortSignal): Promise<RemoteModelCard[]> {
  const defaultCtx = provider.default_context_window ?? 32_768;
  const defaultOut = provider.default_max_output_tokens ?? 4096;
  const supportsTools = provider.supports_tools ?? true;
  const supportsReasoning = provider.supports_reasoning ?? false;
  const apiType = provider.api_type ?? "openai";
  const toCard = (modelName: string): RemoteModelCard => ({
    id: `${provider.id}/${modelName}`,
    provider_id: provider.id,
    model_name: modelName,
    api_type: apiType,
    context_window: defaultCtx,
    max_output_tokens: defaultOut,
    supports_tools: supportsTools,
    supports_reasoning: supportsReasoning,
  });

  if (provider.models?.length) {
    return provider.models.map(toCard);
  }
  if (apiType === "anthropic") {
    return [];
  }
  const timeout = AbortSignal.timeout(3000);
  const headers: Record<string, string> = {};
  if (provider.api_key_env && process.env[provider.api_key_env]) {
    headers.Authorization = `Bearer ${process.env[provider.api_key_env]}`;
  }
  const response = await fetch(openAiEndpoint(provider.base_url, "/models"), {
    headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Provider "${provider.id}" model discovery returned HTTP ${response.status}.`);
  }
  const payload = await response.json() as { data?: { id?: unknown }[] } | string[];
  const ids = Array.isArray(payload)
    ? payload.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : Array.isArray(payload?.data)
      ? payload.data.map((m) => m?.id).filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
  return [...new Set(ids)].map(toCard);
}

async function* parseOpenAiSse(body: ReadableStream<Uint8Array>): AsyncGenerator<TokenEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let index = 0;
  try {
    for (;;) {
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
        const data = line.slice(5).trim();
        if (data === "[DONE]") return;
        try {
          const obj = JSON.parse(data) as { choices?: { delta?: { content?: string }; finish_reason?: string | null }[] };
          const delta = obj.choices?.[0]?.delta?.content;
          const finish = obj.choices?.[0]?.finish_reason;
          const mapped = finish === "length" || finish === "stop" ? finish : finish === "tool_calls" ? "tool_call" : undefined;
          if (delta) yield { token: delta, index: index++, finish_reason: mapped };
          else if (mapped) yield { token: "", index: index++, finish_reason: mapped };
        } catch { /* skip malformed SSE event */ }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function openAiBodyToAnthropic(request: Record<string, unknown>, modelName: string): Record<string, unknown> {
  const messages = Array.isArray(request.messages) ? request.messages as Record<string, unknown>[] : [];
  const systemParts: string[] = [];
  const outMessages: Record<string, unknown>[] = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      if (typeof msg.content === "string" && msg.content) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "tool") {
      const content = typeof msg.content === "string" ? msg.content : "";
      const block = { type: "tool_result", tool_use_id: msg.tool_call_id, content };
      const last = outMessages.at(-1);
      if (last && last.role === "user" && Array.isArray(last.content)) {
        (last.content as unknown[]).push(block);
      } else {
        outMessages.push({ role: "user", content: [block] });
      }
      continue;
    }
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const blocks: unknown[] = [];
      if (typeof msg.content === "string" && msg.content) blocks.push({ type: "text", text: msg.content });
      for (const tc of msg.tool_calls as { id: string; function: { name: string; arguments: string } }[]) {
        let input: unknown = {};
        try { input = JSON.parse(tc.function.arguments || "{}"); } catch { input = {}; }
        blocks.push({ type: "tool_use", id: tc.id, name: tc.function.name, input });
      }
      outMessages.push({ role: "assistant", content: blocks });
      continue;
    }
    outMessages.push({ role: msg.role, content: typeof msg.content === "string" ? msg.content : "" });
  }
  const body: Record<string, unknown> = {
    model: modelName,
    messages: outMessages,
    max_tokens: typeof request.max_tokens === "number" ? request.max_tokens : 4096,
    stream: request.stream === true,
  };
  if (systemParts.length) body.system = systemParts.join("\n\n");
  if (typeof request.temperature === "number") body.temperature = request.temperature;
  if (Array.isArray(request.stop)) body.stop_sequences = request.stop;
  if (Array.isArray(request.tools)) {
    body.tools = (request.tools as { function: { name: string; description?: string; parameters?: unknown } }[]).map((t) => ({
      name: t.function.name,
      ...(t.function.description ? { description: t.function.description } : {}),
      input_schema: t.function.parameters ?? { type: "object", properties: {} },
    }));
  }
  if (request.tool_choice === "required") body.tool_choice = { type: "any" };
  else if (request.tool_choice === "auto") body.tool_choice = { type: "auto" };
  else if (request.tool_choice && typeof request.tool_choice === "object") {
    const name = (request.tool_choice as { function?: { name?: string } }).function?.name;
    if (name) body.tool_choice = { type: "tool", name };
  }
  return body;
}

function anthropicJsonToOpenAi(payload: Record<string, unknown>, modelId: string): Record<string, unknown> {
  const blocks = Array.isArray(payload.content) ? payload.content as Record<string, unknown>[] : [];
  let text = "";
  let reasoning = "";
  const toolCalls: Record<string, unknown>[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") text += block.text;
    else if (block.type === "thinking" && typeof block.thinking === "string") reasoning += block.thinking;
    else if (block.type === "tool_use") {
      toolCalls.push({
        id: String(block.id ?? `call_${toolCalls.length}`),
        type: "function",
        function: { name: String(block.name ?? ""), arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  const stop = payload.stop_reason;
  const finishReason = stop === "tool_use" ? "tool_calls" : stop === "max_tokens" ? "length" : "stop";
  const usage = payload.usage as { input_tokens?: number; output_tokens?: number } | undefined;
  return {
    id: String(payload.id ?? "chatcmpl-remote"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: toolCalls.length && !text ? null : text,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finishReason,
    }],
    ...(usage ? {
      usage: {
        prompt_tokens: usage.input_tokens ?? 0,
        completion_tokens: usage.output_tokens ?? 0,
        total_tokens: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
      },
    } : {}),
  };
}

function anthropicSseToOpenAiSse(upstream: Response, modelId: string): Response {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstream.body!.getReader();
      let buffer = "";
      let sentRole = false;
      let finishReason: string | null = null;
      let inputTokens = 0;
      let outputTokens = 0;
      let toolIndex = -1;
      const send = (chunk: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      };
      const base = () => ({ id: "chatcmpl-remote", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: modelId });
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sep;
          while ((sep = buffer.indexOf("\n\n")) !== -1) {
            const raw = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
            if (!dataLine) continue;
            let event: Record<string, any>;
            try { event = JSON.parse(dataLine.slice(5).trim()); } catch { continue; }
            if (event.type === "message_start") {
              inputTokens = event.message?.usage?.input_tokens ?? 0;
              if (!sentRole) {
                sentRole = true;
                send({ ...base(), choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
              }
            } else if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
              toolIndex++;
              send({
                ...base(),
                choices: [{
                  index: 0,
                  delta: { tool_calls: [{ index: toolIndex, id: event.content_block.id, type: "function", function: { name: event.content_block.name, arguments: "" } }] },
                  finish_reason: null,
                }],
              });
            } else if (event.type === "content_block_delta") {
              if (event.delta?.type === "text_delta") {
                send({ ...base(), choices: [{ index: 0, delta: { content: event.delta.text }, finish_reason: null }] });
              } else if (event.delta?.type === "thinking_delta") {
                send({ ...base(), choices: [{ index: 0, delta: { reasoning_content: event.delta.thinking }, finish_reason: null }] });
              } else if (event.delta?.type === "input_json_delta" && toolIndex >= 0) {
                send({
                  ...base(),
                  choices: [{
                    index: 0,
                    delta: { tool_calls: [{ index: toolIndex, function: { arguments: event.delta.partial_json } }] },
                    finish_reason: null,
                  }],
                });
              }
            } else if (event.type === "message_delta") {
              const sr = event.delta?.stop_reason;
              finishReason = sr === "tool_use" ? "tool_calls" : sr === "max_tokens" ? "length" : "stop";
              if (typeof event.usage?.output_tokens === "number") outputTokens = event.usage.output_tokens;
            }
          }
        }
        send({
          ...base(),
          choices: [{ index: 0, delta: {}, finish_reason: finishReason ?? "stop" }],
          usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
        });
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (err) {
        controller.error(err);
      } finally {
        reader.releaseLock();
      }
    },
  });
  return new Response(body, { status: upstream.status, headers: { "Content-Type": "text/event-stream" } });
}

export class RemoteProviderBackend implements InferenceBackend {
  constructor(private readonly provider: ProviderConfig, private readonly modelName: string) {}

  async load(_entry?: ModelRegistryEntry, _decision?: RoutingDecision): Promise<void> {}
  async unload(): Promise<void> {}

  async chatCompletion(request: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(300_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = authHeaders(this.provider);
    if (this.provider.api_type === "anthropic") {
      const url = `${this.provider.base_url.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/messages`;
      const upstream = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(openAiBodyToAnthropic(request, this.modelName)),
        signal: combined,
      });
      if (!upstream.ok) return upstream;
      const media = upstream.headers.get("content-type")?.split(";")[0].trim();
      const fullId = `${this.provider.id}/${this.modelName}`;
      if (media === "text/event-stream" && upstream.body) {
        return anthropicSseToOpenAiSse(upstream, fullId);
      }
      const payload = await upstream.json() as Record<string, unknown>;
      return Response.json(anthropicJsonToOpenAi(payload, fullId), { status: upstream.status });
    }
    return fetch(openAiEndpoint(this.provider.base_url, "/chat/completions"), {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify({ ...request, model: this.modelName }),
      signal: combined,
    });
  }

  async *generate(prompt: PromptPayload, params: GenParams): AsyncIterable<TokenEvent> {
    if (prompt.mode !== "chat") {
      throw new Error(`Remote provider "${this.provider.id}" does not support FIM completions.`);
    }
    const res = await this.chatCompletion({
      messages: prompt.messages,
      max_tokens: params.max_tokens,
      temperature: params.temperature ?? 0.2,
      stop: params.stop,
      stream: true,
    }, params.signal);
    if (!res.ok || !res.body) throw new Error(`Provider "${this.provider.id}" request failed: HTTP ${res.status}.`);
    yield* parseOpenAiSse(res.body);
  }

  async tokenize(text: string): Promise<number[]> {
    const count = Math.ceil(text.length / 4);
    return Array.from({ length: count }, (_, i) => i);
  }

  async countTokens(text: string): Promise<number> {
    return Math.ceil(text.length / 4);
  }
}

export class FoundryBackend implements InferenceBackend {
  constructor(private readonly foundry: FoundryLocal, private readonly modelName: string) {}

  async load(): Promise<void> {}
  async unload(): Promise<void> {}

  chatCompletion(request: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.foundry.chatCompletion({ ...request, model: this.modelName }, signal);
  }

  async *generate(prompt: PromptPayload, params: GenParams): AsyncIterable<TokenEvent> {
    if (prompt.mode !== "chat") throw new Error("Foundry Local does not support FIM completions.");
    const res = await this.chatCompletion({
      messages: prompt.messages,
      max_tokens: params.max_tokens,
      temperature: params.temperature ?? 0.2,
      stop: params.stop,
      stream: true,
    }, params.signal);
    if (!res.ok || !res.body) throw new Error(`Foundry Local request failed: HTTP ${res.status}.`);
    yield* parseOpenAiSse(res.body);
  }

  async tokenize(text: string): Promise<number[]> {
    const count = Math.ceil(text.length / 4);
    return Array.from({ length: count }, (_, i) => i);
  }

  async countTokens(text: string): Promise<number> {
    return Math.ceil(text.length / 4);
  }
}
