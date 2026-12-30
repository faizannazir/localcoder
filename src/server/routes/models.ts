import type { ServerResponse } from "http";
import type { AppContext } from "../context";
import { FOUNDRY_MODEL_PREFIX } from "../../inference/foundry-local";
import { discoverProviderModels } from "../../inference/remote-provider";
import { isDownloaded } from "../../router/registry";
import { isRejection } from "../../types/index";

export async function handleModels(
  _body: unknown,
  res: ServerResponse,
  ctx: AppContext,
  signal?: AbortSignal,
  opts?: { includeVirtual?: boolean }
): Promise<void> {
  const residentIds = new Set(ctx.modelManager.resident().map((m) => m.model_id));
  const policy = ctx.policyEngine.derive(await ctx.profiler.sample());

  const models = ctx.registry.map((entry) => {
    const decision = ctx.router.route("hard_agent", policy, [entry]);
    const fallback = isRejection(decision) ? ctx.router.route("normal_coding", policy, [entry]) : decision;
    const routed = isRejection(fallback) ? undefined : fallback;
    const ctxWin = routed ? Math.min(routed.ctx_window, ctx.modelManager.residentContext(entry.model_id) ?? Infinity) : undefined;
    return {
      ...entry,
      id: entry.model_id,
      object: "model",
      created: 0,
      owned_by: "local",
      resident: residentIds.has(entry.model_id),
      downloaded: isDownloaded(entry, ctx.baseDir),
      supports_tools: entry.capabilities.includes("tool_calling"),
      supports_reasoning: entry.capabilities.includes("reasoning"),
      ...(ctxWin !== undefined ? { context_window: ctxWin, max_model_len: ctxWin } : {}),
      ...(routed ? { max_output_tokens: routed.max_output_tokens } : {}),
    };
  });

  let foundry: object[] = [];
  let foundry_error: string | undefined;
  if (ctx.foundry) {
    try {
      foundry = (await ctx.foundry.models(signal)).map((name) => {
        const id = FOUNDRY_MODEL_PREFIX + name;
        return { id, model_id: id, object: "model", created: 0, owned_by: "foundry-local", downloaded: true };
      });
    } catch {
      foundry_error = "Foundry Local model discovery failed. Check the configured endpoint.";
    }
  }

  const remote: object[] = [];
  const provider_errors: Record<string, string> = {};
  if (ctx.providers && ctx.providers.size > 0) {
    await Promise.all([...ctx.providers.values()].map(async (provider) => {
      try {
        for (const card of await discoverProviderModels(provider, signal)) {
          remote.push({
            id: card.id,
            model_id: card.id,
            object: "model",
            created: 0,
            owned_by: card.provider_id,
            downloaded: true,
            context_window: card.context_window,
            max_model_len: card.context_window,
            max_output_tokens: card.max_output_tokens,
            supports_tools: card.supports_tools,
            supports_reasoning: card.supports_reasoning,
          });
        }
      } catch (err) {
        provider_errors[provider.id] = (err as Error).message;
      }
    }));
  }

  const virtual: object[] = opts?.includeVirtual ? [
    { id: "localcoder-auto", model_id: "localcoder-auto", object: "model", created: 0, owned_by: "localcoder", downloaded: true, virtual: true },
    { id: "localcoder-orchestrate", model_id: "localcoder-orchestrate", object: "model", created: 0, owned_by: "localcoder", downloaded: true, virtual: true, supports_tools: true },
  ] : [];

  if (signal?.aborted) return;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    object: "list",
    data: [...models, ...foundry, ...remote, ...virtual],
    ...(foundry_error ? { foundry_error } : {}),
    ...(Object.keys(provider_errors).length ? { provider_errors } : {}),
  }));
}

export async function handleModelResidency(body: unknown, res: ServerResponse, ctx: AppContext, operation: "load" | "unload"): Promise<void> {
  const model = (body as { model?: unknown } | null)?.model;
  const reply = (status: number, payload: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  if (typeof model !== "string" || !model.trim()) {
    reply(400, { error: { message: "Provide a model ID." } });
    return;
  }
  const entry = ctx.registry.find((candidate) => candidate.model_id === model);
  if (!entry) {
    reply(404, { error: { message: `Model "${model}" is not installed on this server.` } });
    return;
  }
  if (operation === "unload") {
    await ctx.modelManager.unload(model);
    reply(200, { model, resident: false });
    return;
  }
  const policy = ctx.policyEngine.derive(await ctx.profiler.sample());
  let decision = ctx.router.route("hard_agent", policy, [entry]);
  if (isRejection(decision)) decision = ctx.router.route("normal_coding", policy, [entry]);
  if (isRejection(decision)) decision = ctx.router.route("chat_simple", policy, [entry]);
  if (isRejection(decision)) {
    reply(503, { error: { message: `Model "${model}" does not fit the current memory budget.`, attempted: decision.attempted } });
    return;
  }
  await ctx.modelManager.ensure(decision, policy, 5);
  reply(200, { model, resident: true });
}
