import type { ServerResponse } from "node:http";

export function chatError(res: ServerResponse, status: number, message: string, code?: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message, code } }));
}

/** Convert text-only parts and forward the standard tool protocol, without backend-specific options. */
export function nativeChatRequest(body: Record<string, unknown>, maxTokens?: number): Record<string, unknown> {
  const messages = (body.messages as Record<string, unknown>[]).map((message) => {
    const role = message.role === "developer" ? "system" : message.role;
    let content = Array.isArray(message.content)
      ? message.content.map((part) => (part as { text?: string }).text ?? "").join("")
      : message.content;
    if (role === "tool" && (content === null || content === undefined)) content = "";
    const reasoning = typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message.reasoning === "string"
        ? message.reasoning
        : undefined;
    const hasToolCalls = role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    return {
      role,
      content,
      ...(typeof message.name === "string" && message.name.trim() ? { name: message.name } : {}),
      ...(role === "assistant" && reasoning !== undefined ? { reasoning_content: reasoning } : {}),
      ...(hasToolCalls ? { tool_calls: message.tool_calls } : {}),
      ...(role === "tool" ? { tool_call_id: message.tool_call_id } : {}),
    };
  });
  const limit = Math.min(maxTokens ?? Infinity, (body.max_tokens as number | undefined) ?? Infinity,
    (body.max_completion_tokens as number | undefined) ?? Infinity);
  return {
    messages,
    stream: body.stream ?? true,
    ...(Number.isFinite(limit) ? { max_tokens: limit } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
    ...(body.presence_penalty !== undefined ? { presence_penalty: body.presence_penalty } : {}),
    ...(body.frequency_penalty !== undefined ? { frequency_penalty: body.frequency_penalty } : {}),
    ...(body.seed !== undefined ? { seed: body.seed } : {}),
    ...(body.stop !== undefined ? { stop: body.stop } : {}),
    ...(body.tools !== undefined ? { tools: body.tools } : {}),
    ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
    ...(body.stream_options !== undefined ? { stream_options: body.stream_options } : {}),
    ...(body.response_format !== undefined ? { response_format: body.response_format } : {}),
    ...(body.reasoning_effort !== undefined ? { reasoning_effort: body.reasoning_effort } : {}),
    ...(typeof body.parallel_tool_calls === "boolean" ? { parallel_tool_calls: body.parallel_tool_calls } : {}),
  };
}

function normalizeModelId(payload: Record<string, unknown>, modelId?: string): void {
  if (modelId && typeof payload.model === "string" && payload.model.startsWith("localcoder-")) {
    payload.model = modelId;
  }
}

function normalizeToolCallChunk(payload: Record<string, unknown>, seenToolIndices: Set<number>): void {
  const choices = payload.choices;
  if (!Array.isArray(choices)) return;
  for (const choice of choices) {
    const delta = (choice as Record<string, unknown> | null)?.delta as Record<string, unknown> | undefined;
    const toolCalls = delta?.tool_calls;
    if (!Array.isArray(toolCalls)) continue;
    for (const rawCall of toolCalls) {
      if (!rawCall || typeof rawCall !== "object") continue;
      const tc = rawCall as Record<string, unknown>;
      const idx = typeof tc.index === "number" ? tc.index : 0;
      const first = !seenToolIndices.has(idx);
      seenToolIndices.add(idx);
      if (tc.id === null) delete tc.id;
      if (first) {
        if (!tc.type) tc.type = "function";
        if (!tc.id) tc.id = `call_${idx}`;
      }
      if (tc.function && typeof tc.function === "object") {
        const fn = tc.function as Record<string, unknown>;
        if (!first && (fn.name === null || fn.name === "")) delete fn.name;
        if (first && fn.name === null) delete fn.name;
        if (fn.arguments === null) fn.arguments = "";
      }
    }
  }
}

function normalizeJsonResponse(payload: Record<string, unknown>, modelId?: string): void {
  normalizeModelId(payload, modelId);
  const choices = payload.choices;
  if (!Array.isArray(choices)) return;
  for (const choice of choices) {
    const msg = (choice as Record<string, unknown> | null)?.message as Record<string, unknown> | undefined;
    if (!Array.isArray(msg?.tool_calls)) continue;
    msg.tool_calls.forEach((rawCall, idx) => {
      if (!rawCall || typeof rawCall !== "object") return;
      const tc = rawCall as Record<string, unknown>;
      if (!tc.type) tc.type = "function";
      if (typeof tc.id !== "string" || !tc.id.trim()) tc.id = `call_${idx}`;
      if (tc.function && typeof tc.function === "object") {
        const fn = tc.function as Record<string, unknown>;
        if (typeof fn.arguments !== "string") fn.arguments = JSON.stringify(fn.arguments ?? {});
      }
    });
  }
}

export interface RelayNativeChatOptions {
  modelId?: string;
  headers?: Record<string, string>;
}

export async function relayNativeChat(
  upstream: Response,
  res: ServerResponse,
  signal?: AbortSignal,
  contextWindow?: number,
  opts?: RelayNativeChatOptions
): Promise<void> {
  const media = upstream.headers.get("content-type")?.split(";")[0].trim();
  if ((media !== "application/json" && media !== "text/event-stream") || !upstream.body) {
    await upstream.body?.cancel();
    chatError(res, 502, `The inference service returned an unexpected response (HTTP ${upstream.status}).`);
    return;
  }
  const extraHeaders = opts?.headers ?? {};
  if ((upstream.status === 400 || upstream.status === 413) && media === "application/json") {
    const payload = await upstream.json() as { error?: { code?: string; type?: string; message?: string } };
    const error = payload?.error;
    if (error?.code === "context_length_exceeded" || error?.type === "exceed_context_size_error" ||
        (typeof error?.message === "string" && /exceed.*context|context.*(?:length|window|size).*exceed/i.test(error.message))) {
      const limit = contextWindow === undefined ? "" : ` The current context budget is ${contextWindow} tokens.`;
      return chatError(res, 400, "The prompt, chat history, and tool definitions exceed the model context." + limit +
        " Start a fresh chat, remove attachments or unused tools, or select a model with a larger context.", "context_length_exceeded");
    }
    res.writeHead(upstream.status, { "Content-Type": media, "Cache-Control": "no-store", ...extraHeaders });
    res.end(JSON.stringify(payload));
    return;
  }
  if (media === "application/json") {
    const text = await upstream.text();
    if (signal?.aborted) return;
    res.writeHead(upstream.status, { "Content-Type": media, "Cache-Control": "no-store", ...extraHeaders });
    if (upstream.status >= 200 && upstream.status < 300) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        normalizeJsonResponse(parsed, opts?.modelId);
        res.end(JSON.stringify(parsed));
        return;
      } catch { /* forward raw body */ }
    }
    res.end(text);
    return;
  }

  // Stream SSE with zero-buffering line normalization to fix OpenCode/AI SDK tool-call deltas and rewrite aliases.
  res.writeHead(upstream.status, { "Content-Type": media, "Cache-Control": "no-store", ...extraHeaders });
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const seenToolIndices = new Set<number>();
  let lineBuffer = "";
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });

  const emitLine = (line: string) => {
    if (line.startsWith("data:")) {
      const raw = line.slice(5).trim();
      if (raw && raw !== "[DONE]") {
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          normalizeModelId(parsed, opts?.modelId);
          normalizeToolCallChunk(parsed, seenToolIndices);
          res.write(`data: ${JSON.stringify(parsed)}\n`);
          return;
        } catch { /* keep original line */ }
      }
    }
    res.write(line + "\n");
  };

  try {
    for (;;) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      lineBuffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = lineBuffer.indexOf("\n")) !== -1) {
        const line = lineBuffer.slice(0, nl).replace(/\r$/, "");
        lineBuffer = lineBuffer.slice(nl + 1);
        emitLine(line);
      }
    }
    lineBuffer += decoder.decode();
    if (!signal?.aborted && lineBuffer.length > 0) {
      emitLine(lineBuffer.replace(/\r$/, ""));
    }
    if (!signal?.aborted && !res.writableEnded) res.end();
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
