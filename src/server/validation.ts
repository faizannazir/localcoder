/** Validate client input before routing or allocating a model. */
export function generationValidationError(body: unknown, mode: "chat" | "fim", nativeTools = false): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Request body must be a JSON object.";
  const parsed = body as Record<string, unknown>;
  if (mode === "chat") {
    if (parsed.model !== undefined && (typeof parsed.model !== "string" || !parsed.model.trim())) return '"model" must be a non-empty string.';
    if (parsed.stream !== undefined && typeof parsed.stream !== "boolean") return '"stream" must be a boolean.';
    if (parsed.max_completion_tokens !== undefined && (typeof parsed.max_completion_tokens !== "number" ||
      !Number.isInteger(parsed.max_completion_tokens) || parsed.max_completion_tokens <= 0)) return '"max_completion_tokens" must be a positive integer.';
    if (!nativeTools && (parsed.tools !== undefined && (!Array.isArray(parsed.tools) || parsed.tools.length > 0) ||
        parsed.tool_choice !== undefined && parsed.tool_choice !== "none" && parsed.tool_choice !== "auto")) {
      return "Native tool calls are unsupported on this chat endpoint. Use text chat or the LocalCoder agent endpoint.";
    }
    if (nativeTools) {
      if (parsed.tools !== undefined && (!Array.isArray(parsed.tools) || !parsed.tools.every((tool) => functionSpec(tool, false)))) {
        return '"tools" must contain function definitions.';
      }
      const choice = parsed.tool_choice;
      if (choice !== undefined && choice !== "auto" && choice !== "none" && choice !== "required" && !functionSpec(choice, false)) {
        return '"tool_choice" must be auto, none, required, or a named function.';
      }
    }
    if (!Array.isArray(parsed.messages) || parsed.messages.length === 0) return '"messages" (non-empty array) is required.';
    for (const message of parsed.messages) {
      if (!message || typeof message !== "object" || Array.isArray(message)) return "Each message must be an object with a role and string content.";
      const { role, content, tool_calls, tool_call_id, function_call, name, reasoning_content, reasoning } = message as Record<string, unknown>;
      if (role !== "system" && role !== "developer" && role !== "user" && role !== "assistant" && !(nativeTools && role === "tool")) return "Unsupported chat message role.";
      if (function_call !== undefined || (!nativeTools && tool_calls !== undefined)) return "Unsupported chat tool history.";
      if (name !== undefined && (typeof name !== "string" || !name.trim())) return '"name" must be a non-empty string.';
      if (reasoning_content !== undefined && reasoning_content !== null && typeof reasoning_content !== "string") return '"reasoning_content" must be a string or null.';
      if (reasoning !== undefined && reasoning !== null && typeof reasoning !== "string") return '"reasoning" must be a string or null.';
      if (tool_calls !== undefined && (role !== "assistant" || !Array.isArray(tool_calls) ||
          !tool_calls.every((call) => functionSpec(call, true)))) return '"tool_calls" must contain assistant function calls.';
      if (role === "tool" && (typeof tool_call_id !== "string" || !tool_call_id.trim())) return '"tool_call_id" is required for a tool result.';
      if (role === "assistant" && (content === null || content === undefined)) continue;
      if (nativeTools && role === "tool" && (content === null || content === undefined)) continue;
      if (typeof content !== "string" && !(Array.isArray(content) && content.every(isTextPart))) {
        return "Message content must be text or an array of text parts.";
      }
    }
    if (parsed.review !== undefined && typeof parsed.review !== "boolean") return '"review" must be a boolean.';
    if (parsed.parallel_tool_calls !== undefined && typeof parsed.parallel_tool_calls !== "boolean") return '"parallel_tool_calls" must be a boolean.';
    if (parsed.top_p !== undefined && (typeof parsed.top_p !== "number" || !Number.isFinite(parsed.top_p) || parsed.top_p < 0 || parsed.top_p > 1)) {
      return '"top_p" must be a finite number between 0 and 1.';
    }
    if (parsed.presence_penalty !== undefined && (typeof parsed.presence_penalty !== "number" || !Number.isFinite(parsed.presence_penalty) || parsed.presence_penalty < -2 || parsed.presence_penalty > 2)) {
      return '"presence_penalty" must be a finite number between -2 and 2.';
    }
    if (parsed.frequency_penalty !== undefined && (typeof parsed.frequency_penalty !== "number" || !Number.isFinite(parsed.frequency_penalty) || parsed.frequency_penalty < -2 || parsed.frequency_penalty > 2)) {
      return '"frequency_penalty" must be a finite number between -2 and 2.';
    }
    if (parsed.seed !== undefined && (typeof parsed.seed !== "number" || !Number.isInteger(parsed.seed))) {
      return '"seed" must be an integer.';
    }
    if (parsed.stream_options !== undefined) {
      if (!parsed.stream_options || typeof parsed.stream_options !== "object" || Array.isArray(parsed.stream_options)) {
        return '"stream_options" must be an object.';
      }
      const so = parsed.stream_options as Record<string, unknown>;
      if (so.include_usage !== undefined && typeof so.include_usage !== "boolean") {
        return '"stream_options.include_usage" must be a boolean.';
      }
    }
    if (parsed.response_format !== undefined) {
      if (!parsed.response_format || typeof parsed.response_format !== "object" || Array.isArray(parsed.response_format)) {
        return '"response_format" must be an object.';
      }
      const rf = parsed.response_format as Record<string, unknown>;
      if (rf.type !== "text" && rf.type !== "json_object" && rf.type !== "json_schema") {
        return '"response_format.type" must be text, json_object, or json_schema.';
      }
    }
    if (parsed.reasoning_effort !== undefined &&
        (typeof parsed.reasoning_effort !== "string" || !["none", "minimal", "low", "medium", "high", "xhigh"].includes(parsed.reasoning_effort))) {
      return '"reasoning_effort" must be one of none, minimal, low, medium, high, xhigh.';
    }
  } else {
    if (typeof parsed.prefix !== "string") return '"prefix" (string) is required.';
    if (parsed.suffix !== undefined && typeof parsed.suffix !== "string") return '"suffix" must be a string.';
  }
  if (parsed.max_tokens !== undefined && (typeof parsed.max_tokens !== "number" || !Number.isFinite(parsed.max_tokens) || !Number.isInteger(parsed.max_tokens) || parsed.max_tokens <= 0)) {
    return '"max_tokens" must be a positive finite integer.';
  }
  if (parsed.temperature !== undefined && (typeof parsed.temperature !== "number" || !Number.isFinite(parsed.temperature) || parsed.temperature < 0 || parsed.temperature > 2)) {
    return '"temperature" must be a finite number between 0 and 2.';
  }
  if (parsed.stop !== undefined && (!Array.isArray(parsed.stop) || !parsed.stop.every((value) => typeof value === "string"))) return '"stop" must be an array of strings.';
  return null;
}

function isTextPart(part: unknown): boolean {
  if (!part || typeof part !== "object" || Array.isArray(part)) return false;
  const p = part as { type?: unknown; text?: unknown };
  return (p.type === "text" || p.type === "input_text" || p.type === "output_text") && typeof p.text === "string";
}

function functionSpec(value: unknown, call: boolean): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as { type?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } };
  return item.type === "function" && typeof item.function?.name === "string" && !!item.function.name.trim() &&
    (!call || (typeof item.id === "string" && !!item.id.trim() && typeof item.function.arguments === "string"));
}
