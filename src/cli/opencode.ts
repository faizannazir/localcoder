import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadAgentConfig } from "../agent/config";
import { serverPort, serverRequest } from "./server-client";

interface ServerModelEntry {
  id: string;
  capabilities?: string[];
  owned_by?: string;
  context_window?: number;
  max_output_tokens?: number;
  supports_tools?: boolean;
  supports_reasoning?: boolean;
}

interface ModelBudget {
  context_window: number;
  max_output_tokens: number;
}

export interface OpenCodeModelSpec {
  id: string;
  input: number;
  output: number;
  context: number;
  toolCalling: boolean;
  reasoning: boolean;
}

export interface BuildOpenCodeConfigOptions {
  baseUrl: string;
  providerId: string;
  models: OpenCodeModelSpec[];
  hasToken: boolean;
  orchestrate: boolean;
  v1: boolean;
  roleModels?: Partial<Record<"planner" | "researcher" | "coder" | "reviewer" | "fast", string>>;
}

function pickRoleModel(models: OpenCodeModelSpec[], role: "planner" | "researcher" | "coder" | "reviewer" | "fast"): string | undefined {
  if (!models.length) return undefined;
  if (role === "fast" || role === "researcher") {
    return models[0].id;
  }
  const toolCapable = models.filter((m) => m.toolCalling);
  const pool = toolCapable.length ? toolCapable : models;
  return pool[pool.length - 1].id;
}

export function buildOpenCodeConfig(opts: BuildOpenCodeConfigOptions): Record<string, unknown> {
  const { baseUrl, providerId, models, hasToken, orchestrate, v1, roleModels } = opts;
  const maxCtx = Math.max(...models.map((m) => m.context), 4096);
  const maxOut = Math.max(...models.map((m) => m.output), 1024);
  const maxIn = Math.max(...models.map((m) => m.input), maxCtx - maxOut);

  const primaryId = orchestrate
    ? "localcoder-orchestrate"
    : (models.find((m) => m.toolCalling)?.id ?? models[0].id);

  if (v1) {
    const v1Models: Record<string, unknown> = {};
    for (const m of models) {
      v1Models[m.id] = {
        name: m.id,
        limit: { context: m.context, output: m.output },
        tool_call: m.toolCalling,
      };
    }
    if (orchestrate) {
      v1Models["localcoder-orchestrate"] = {
        name: "LocalCoder Orchestrate (multi-model)",
        limit: { context: maxCtx, output: maxOut },
        tool_call: true,
      };
    }
    return {
      $schema: "https://opencode.ai/config.json",
      model: `${providerId}/${primaryId}`,
      provider: {
        [providerId]: {
          npm: "@ai-sdk/openai-compatible",
          name: "LocalCoder",
          options: {
            baseURL: baseUrl,
            ...(hasToken ? { apiKey: "{env:LOCALCODER_API_TOKEN}" } : {}),
          },
          models: v1Models,
        },
      },
    };
  }

  const v2Models: Record<string, unknown> = {};
  for (const m of models) {
    v2Models[m.id] = {
      modelID: m.id,
      name: m.id,
      capabilities: {
        tools: m.toolCalling,
        ...(m.reasoning ? { reasoning: { supported: true } } : {}),
        input: ["text"],
        output: ["text"],
      },
      limit: { context: m.context, input: m.input, output: m.output },
    };
  }
  if (orchestrate) {
    v2Models["localcoder-orchestrate"] = {
      modelID: "localcoder-orchestrate",
      name: "LocalCoder Orchestrate (multi-model)",
      capabilities: {
        tools: true,
        reasoning: { supported: models.some((m) => m.reasoning) },
        input: ["text"],
        output: ["text"],
      },
      limit: { context: maxCtx, input: maxIn, output: maxOut },
    };
  }

  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    model: `${providerId}/${primaryId}`,
    providers: {
      [providerId]: {
        name: "LocalCoder",
        ...(hasToken ? { env: ["LOCALCODER_API_TOKEN"] } : {}),
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: baseUrl,
          ...(hasToken ? { apiKey: "{env:LOCALCODER_API_TOKEN}" } : {}),
        },
        compatibility: {
          streamUsage: true,
          maxTokensField: "max_completion_tokens",
          reasoningField: "reasoning_content",
        },
        models: v2Models,
      },
    },
  };

  if (orchestrate) {
    const pick = (role: "planner" | "researcher" | "coder" | "reviewer" | "fast") => {
      const configured = roleModels?.[role];
      if (configured) return `${providerId}/${configured}`;
      const auto = pickRoleModel(models, role);
      return auto ? `${providerId}/${auto}` : `${providerId}/${primaryId}`;
    };
    const readOnlyPerms = [
      { action: "edit", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "deny" },
    ];
    config.agents = {
      plan: {
        description: "Plans architecture and edits without modifying files",
        mode: "primary",
        model: pick("planner"),
        permissions: readOnlyPerms,
      },
      build: {
        description: "Primary coding agent using LocalCoder coder model",
        mode: "primary",
        model: pick("coder"),
      },
      review: {
        description: "Independent read-only code reviewer",
        mode: "subagent",
        model: pick("reviewer"),
        permissions: readOnlyPerms,
      },
      explore: {
        description: "Fast read-only repository search and exploration subagent",
        mode: "subagent",
        model: pick("researcher"),
        permissions: readOnlyPerms,
      },
    };
  }
  return config;
}

export function mergeAndWriteOpenCodeConfig(targetPath: string, generated: Record<string, unknown>, providerId: string, v1: boolean): void {
  let existing: Record<string, unknown> = {};
  if (existsSync(targetPath)) {
    const raw = JSON.parse(readFileSync(targetPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Existing OpenCode config at ${targetPath} must be a JSON object.`);
    }
    existing = raw as Record<string, unknown>;
  }
  const merged: Record<string, unknown> = {
    $schema: existing.$schema ?? generated.$schema,
    ...existing,
    model: generated.model,
  };
  if (v1) {
    const prevProviders = (existing.provider && typeof existing.provider === "object" && !Array.isArray(existing.provider))
      ? existing.provider as Record<string, unknown> : {};
    const newProviders = generated.provider as Record<string, unknown>;
    merged.provider = { ...prevProviders, [providerId]: newProviders[providerId] };
  } else {
    const prevProviders = (existing.providers && typeof existing.providers === "object" && !Array.isArray(existing.providers))
      ? existing.providers as Record<string, unknown> : {};
    const newProviders = generated.providers as Record<string, unknown>;
    merged.providers = { ...prevProviders, [providerId]: newProviders[providerId] };
  }
  if (generated.agents) {
    const prevAgents = (existing.agents && typeof existing.agents === "object" && !Array.isArray(existing.agents))
      ? existing.agents as Record<string, unknown> : {};
    merged.agents = { ...prevAgents, ...(generated.agents as Record<string, unknown>) };
  }

  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.lc-tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, targetPath);
}

export async function runOpencode(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      port: { type: "string" },
      tools: { type: "boolean" },
      orchestrate: { type: "boolean" },
      v1: { type: "boolean" },
      write: { type: "string" },
      global: { type: "boolean" },
      "provider-id": { type: "string" },
      "input-tokens": { type: "string" },
    },
  });

  // Allow `--write` without an explicit path to default to `./opencode.json`.
  const hasBareWrite = args.includes("--write") && (!values.write || values.write.startsWith("--"));
  const providerId = (values["provider-id"]?.trim() || "localcoder");
  if (!/^[a-zA-Z0-9._-]+$/.test(providerId)) {
    throw new Error("--provider-id may contain only letters, digits, '.', '_', and '-'.");
  }

  const port = await serverPort(values.port);
  const { data, foundry_error } = await serverRequest<{ data: ServerModelEntry[]; foundry_error?: string }>(port, "/v1/models");
  const { model_contexts } = await serverRequest<{ model_contexts: Record<string, ModelBudget> }>(port, "/v1/resource");

  const chosenIds = positionals.length
    ? [...new Set(positionals)]
    : data
        .filter((entry) => entry.owned_by !== "local" || Object.hasOwn(model_contexts, entry.id))
        .map((entry) => entry.id);

  if (!chosenIds.length) {
    throw new Error("No fitting models available on the server. Run `localcoder doctor` or specify model IDs.");
  }

  const selectedEntries = chosenIds.map((id) => {
    const model = data.find((candidate) => candidate.id === id);
    if (!model) {
      throw new Error((id.startsWith("foundry/") && foundry_error) || `Model "${id}" is unavailable. Check GET /v1/models.`);
    }
    return model;
  });

  if (values.tools && selectedEntries.length === 1) {
    const m = selectedEntries[0];
    const supportsTools = m.owned_by === "foundry-local" || m.supports_tools === true || m.capabilities?.includes("tool_calling") === true;
    if (!supportsTools) {
      throw new Error(`Model "${m.id}" has no registered tool-capable chat template.`);
    }
  }

  const models: OpenCodeModelSpec[] = selectedEntries.map((entry) => {
    const isLocal = entry.owned_by === "local" || entry.owned_by === undefined;
    const isFoundry = entry.owned_by === "foundry-local";
    const supportsTools = isFoundry || entry.supports_tools === true || entry.capabilities?.includes("tool_calling") === true;
    const supportsReasoning = entry.supports_reasoning === true || entry.capabilities?.includes("reasoning") === true;
    let context = entry.context_window ?? 8192;
    let output = Math.min(entry.max_output_tokens ?? 4096, 4096);
    let input = Math.max(1, context - output - 256);

    if (isLocal) {
      const budget = Object.hasOwn(model_contexts, entry.id) ? model_contexts[entry.id] : undefined;
      if (!budget) throw new Error(`Model "${entry.id}" does not fit the current memory budget. Run localcoder doctor.`);
      context = budget.context_window;
      output = Math.min(budget.max_output_tokens, Math.floor(budget.context_window / 4), 4096);
      input = budget.context_window - output - 256;
      if (input <= 0) throw new Error(`Model "${entry.id}" has insufficient context for OpenCode.`);
    }
    if (values["input-tokens"] !== undefined) {
      const override = Number(values["input-tokens"]);
      if (!Number.isSafeInteger(override) || override < 1 || (isLocal && override > input)) {
        throw new Error(isLocal ? `--input-tokens must be from 1 to ${input} for "${entry.id}".` : "--input-tokens requires a positive integer.");
      }
      input = override;
    }
    return {
      id: entry.id,
      context,
      input,
      output,
      toolCalling: values.tools === true ? supportsTools : (positionals.length === 0 ? supportsTools : false),
      reasoning: supportsReasoning,
    };
  });

  if (values.tools) {
    models.sort((a, b) => Number(b.toolCalling) - Number(a.toolCalling));
  }

  let roleModels: BuildOpenCodeConfigOptions["roleModels"];
  try {
    const cfg = loadAgentConfig(process.cwd());
    if (cfg.orchestrate?.models) roleModels = cfg.orchestrate.models;
    else if (cfg.models) roleModels = cfg.models;
  } catch { /* ignore invalid project agent.json */ }

  const config = buildOpenCodeConfig({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    providerId,
    models,
    hasToken: Boolean(process.env.LOCALCODER_API_TOKEN),
    orchestrate: values.orchestrate === true,
    v1: values.v1 === true,
    roleModels,
  });

  const targetPath = values.global
    ? path.join(os.homedir(), ".config", "opencode", "opencode.json")
    : values.write && !hasBareWrite
      ? path.resolve(values.write)
      : hasBareWrite
        ? path.resolve("opencode.json")
        : undefined;

  if (targetPath) {
    mergeAndWriteOpenCodeConfig(targetPath, config, providerId, values.v1 === true);
    console.log(`Updated ${targetPath} with provider "${providerId}" (${models.length} model(s)${values.orchestrate ? " + orchestrate agents" : ""}).`);
    return;
  }
  console.log(JSON.stringify(config, null, 2));
}
