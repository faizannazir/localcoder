import { existsSync, readFileSync } from "fs";
import path from "path";
import type { PowerMode } from "../types/index";
import { parseProvidersMap, type ProviderConfig } from "../inference/remote-provider";

export const MODEL_ROLES = ["planner", "coder", "reviewer"] as const;
export type ModelRole = typeof MODEL_ROLES[number];
export type AgentModels = Record<ModelRole, string>;

export const ORCHESTRATE_ROLES = ["orchestrator", "planner", "researcher", "coder", "reviewer", "fast"] as const;
export type OrchestrateRole = typeof ORCHESTRATE_ROLES[number];
export type OrchestrateStrategy = "auto" | "resident" | "sequential";

export interface OrchestrateConfig {
  models?: Partial<Record<OrchestrateRole, string>>;
  strategy?: OrchestrateStrategy;
  max_subtasks?: number;
  max_view_files?: number;
  plan_only?: boolean;
}

export function parseAgentModels(value: unknown): AgentModels {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== MODEL_ROLES.length
    || !MODEL_ROLES.every((role) => typeof (value as any)[role] === "string" && (value as any)[role].trim())) {
    throw new Error('.localcoder/agent.json: "models" must contain non-empty planner, coder, and reviewer model IDs only');
  }
  return Object.fromEntries(MODEL_ROLES.map((role) => [role, (value as AgentModels)[role].trim()])) as AgentModels;
}

export function parseOrchestrateConfig(value: unknown): OrchestrateConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error('.localcoder/agent.json: "orchestrate" must be a JSON object');
  }
  const raw = value as Record<string, unknown>;
  const out: OrchestrateConfig = {};
  if (raw.models !== undefined) {
    if (!raw.models || typeof raw.models !== "object" || Array.isArray(raw.models)) {
      throw new Error('.localcoder/agent.json: "orchestrate.models" must be a JSON object');
    }
    const models: Partial<Record<OrchestrateRole, string>> = {};
    for (const [k, v] of Object.entries(raw.models as Record<string, unknown>)) {
      if (!ORCHESTRATE_ROLES.includes(k as OrchestrateRole)) {
        throw new Error(`.localcoder/agent.json: unknown orchestrate role "${k}" (expected one of ${ORCHESTRATE_ROLES.join(", ")})`);
      }
      if (typeof v !== "string" || !v.trim()) {
        throw new Error(`.localcoder/agent.json: "orchestrate.models.${k}" must be a non-empty string`);
      }
      models[k as OrchestrateRole] = v.trim();
    }
    out.models = models;
  }
  if (raw.strategy !== undefined) {
    if (raw.strategy !== "auto" && raw.strategy !== "resident" && raw.strategy !== "sequential") {
      throw new Error('.localcoder/agent.json: "orchestrate.strategy" must be "auto", "resident", or "sequential"');
    }
    out.strategy = raw.strategy;
  }
  for (const key of ["max_subtasks", "max_view_files"] as const) {
    if (raw[key] === undefined) continue;
    const v = raw[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 16) {
      throw new Error(`.localcoder/agent.json: "orchestrate.${key}" must be an integer from 1 to 16`);
    }
    out[key] = v;
  }
  if (raw.plan_only !== undefined) {
    if (typeof raw.plan_only !== "boolean") {
      throw new Error('.localcoder/agent.json: "orchestrate.plan_only" must be a boolean');
    }
    out.plan_only = raw.plan_only;
  }
  return out;
}

/**
 * The command allowlist. The model never supplies a command string: it can only pick a tool
 * (run_tests, run_linter, ...) and optionally a target FILE. The argv templates below are the
 * only things that can ever be executed. `{file}` is replaced by a sandbox-validated path.
 * NOTE: this constrains WHICH command runs, not what the repo's own scripts do (e.g. `npm test`
 * runs whatever package.json says) — see docs/TECHNICAL-NOTES.md.
 */
export interface AgentConfig {
  models?: AgentModels;
  orchestrate?: OrchestrateConfig;
  providers?: Record<string, ProviderConfig>;
  power_mode?: PowerMode;
  test?: string[];
  test_target?: string[];
  lint?: string[];
  lint_target?: string[];
  format_target?: string[];
  build?: string[];
  timeout_ms?: number;
  max_result_bytes?: number;
}

const ARGV_KEYS = ["test", "test_target", "lint", "lint_target", "format_target", "build"] as const;
const LIMIT_KEYS = ["timeout_ms", "max_result_bytes"] as const;
const POWER_MODES: PowerMode[] = ["performance", "balanced", "battery", "silent_cool", "low_memory"];
export const AGENT_CONFIG_KEYS = ["models", "orchestrate", "providers", "power_mode", ...ARGV_KEYS, ...LIMIT_KEYS] as const;
export const agentConfigPath = (root: string) => path.join(root, ".localcoder", "agent.json");

export function readAgentConfigOverrides(root: string): Record<string, unknown> {
  const file = agentConfigPath(root);
  if (!existsSync(file)) return {};
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(".localcoder/agent.json must contain a JSON object");
  }
  return raw as Record<string, unknown>;
}

export function parseAgentConfig(raw: Record<string, unknown>): AgentConfig {
  const config: AgentConfig = {};
  if (raw.models !== undefined) config.models = parseAgentModels(raw.models);
  if (raw.orchestrate !== undefined) config.orchestrate = parseOrchestrateConfig(raw.orchestrate);
  if (raw.providers !== undefined) config.providers = parseProvidersMap(raw.providers);
  if (raw.power_mode !== undefined) {
    if (typeof raw.power_mode !== "string" || !POWER_MODES.includes(raw.power_mode as PowerMode)) {
      throw new Error(`.localcoder/agent.json: "power_mode" must be one of ${POWER_MODES.join(", ")}`);
    }
    config.power_mode = raw.power_mode as PowerMode;
  }
  for (const key of ARGV_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string")) {
      throw new Error(`.localcoder/agent.json: "${key}" must be a non-empty array of strings`);
    }
    config[key] = value;
  }
  for (const key of LIMIT_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
      throw new Error(`.localcoder/agent.json: "${key}" must be an integer from 1 to 2147483647`);
    }
    config[key] = value;
  }
  return config;
}

export function loadAgentConfig(root: string): AgentConfig {
  const cfg: AgentConfig = {};
  const pkgPath = path.join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const scripts = JSON.parse(readFileSync(pkgPath, "utf8")).scripts ?? {};
      if (typeof scripts.test === "string") cfg.test = ["npm", "test", "--silent"];
      if (typeof scripts.lint === "string") cfg.lint = ["npm", "run", "lint", "--silent"];
      if (typeof scripts.build === "string") cfg.build = ["npm", "run", "build", "--silent"];
    } catch { /* unreadable package.json: no auto-detected commands */ }
  }
  return { ...cfg, ...parseAgentConfig(readAgentConfigOverrides(root)) };
}
