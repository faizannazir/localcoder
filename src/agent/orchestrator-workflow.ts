import { BackendTokenCounter, EstimatingTokenCounter } from "../context/token-counter";
import { FOUNDRY_MODEL_PREFIX, type FoundryLocal } from "../inference/foundry-local";
import { FoundryBackend, parseRemoteModelId, RemoteProviderBackend, type ProviderConfig } from "../inference/remote-provider";
import { isRejection, type HardwareProfiler, type InferenceBackend, type ModelRegistryEntry, type PolicyEngine, type ResourcePolicy, type RoutingDecision, type TaskClass, type TokenCounter } from "../types/index";
import type { DefaultModelManager } from "../manager/model-manager";
import type { DefaultModelRouter } from "../router/router";
import type { OrchestrateRole, OrchestrateStrategy } from "./config";
import type { RoleModel } from "./model-workflow";

export interface RoleTelemetry {
  model_id: string;
  calls: number;
  prompt_tokens: number;
  latency_ms: number;
}

export interface SmartWorkflowDeps {
  profiler: HardwareProfiler;
  policyEngine: PolicyEngine;
  router: DefaultModelRouter;
  registry: ModelRegistryEntry[];
  modelManager: DefaultModelManager;
  foundry?: FoundryLocal;
  providers?: Map<string, ProviderConfig>;
}

const LOW_MEMORY_RESIDENCY_CAP_GB = 12;

function taskClassForRole(role: OrchestrateRole): TaskClass {
  switch (role) {
    case "fast": return "chat_simple";
    case "researcher": return "normal_coding";
    case "reviewer": return "code_review";
    case "orchestrator":
    case "planner":
    case "coder": return "hard_agent";
  }
}

function fallbackChain(role: OrchestrateRole): OrchestrateRole[] {
  switch (role) {
    case "orchestrator": return ["orchestrator", "planner", "coder"];
    case "planner": return ["planner", "orchestrator", "coder"];
    case "researcher": return ["researcher", "fast", "planner", "coder"];
    case "coder": return ["coder", "orchestrator", "planner"];
    case "reviewer": return ["reviewer", "planner", "orchestrator", "coder"];
    case "fast": return ["fast", "researcher", "coder"];
  }
}

function remoteDecision(modelId: string, ctxWindow: number, maxOutput: number): RoutingDecision {
  return {
    model_id: modelId,
    ctx_window: ctxWindow,
    kv_cache_budget_mb: 0,
    kv_cache_dtype: "f16",
    max_output_tokens: maxOutput,
    gpu_offload_fraction: 0,
  };
}

/**
 * Multi-model workflow supporting:
 * - Hybrid local GGUF + Foundry Local + configured remote OpenAI/Anthropic providers
 * - Role fallback chains + automatic hardware-aware assignment
 * - Smart residency: keeps models hot when RAM allows (>=12GB), and reuses the same resident model
 *   on tight budgets without unnecessary reloads before swapping.
 */
export class SmartModelWorkflow {
  private heldLeases = new Map<string, {
    modelId: string;
    backend: InferenceBackend;
    decision: RoutingDecision;
    policy: ResourcePolicy;
    tokenCounter: TokenCounter;
    release: () => void;
  }>();
  private telemetry = new Map<string, RoleTelemetry>();
  private resolvedModels = new Map<OrchestrateRole, string>();

  constructor(
    private deps: SmartWorkflowDeps,
    private roleModels: Partial<Record<OrchestrateRole, string>> = {},
    private strategy: OrchestrateStrategy = "auto",
    private signal?: AbortSignal
  ) {}

  getStrategy(): OrchestrateStrategy { return this.strategy; }

  getTelemetry(): Record<string, RoleTelemetry> {
    return Object.fromEntries(this.telemetry.entries());
  }

  recordUsage(role: OrchestrateRole, modelId: string, promptTokens: number, latencyMs: number): void {
    const prev = this.telemetry.get(role);
    if (prev && prev.model_id === modelId) {
      prev.calls++;
      prev.prompt_tokens += promptTokens;
      prev.latency_ms += latencyMs;
    } else {
      this.telemetry.set(role, {
        model_id: modelId,
        calls: (prev?.calls ?? 0) + 1,
        prompt_tokens: (prev?.prompt_tokens ?? 0) + promptTokens,
        latency_ms: (prev?.latency_ms ?? 0) + latencyMs,
      });
    }
  }

  addTokens(role: OrchestrateRole, modelId: string, promptTokens: number): void {
    const prev = this.telemetry.get(role);
    if (prev) {
      prev.prompt_tokens += promptTokens;
    } else {
      this.telemetry.set(role, {
        model_id: modelId,
        calls: 0,
        prompt_tokens: promptTokens,
        latency_ms: 0,
      });
    }
  }

  async resolveModelId(role: OrchestrateRole): Promise<string> {
    const cached = this.resolvedModels.get(role);
    if (cached) return cached;

    for (const candidateRole of fallbackChain(role)) {
      const explicit = this.roleModels[candidateRole];
      if (explicit) {
        this.resolvedModels.set(role, explicit);
        return explicit;
      }
    }

    const profile = await this.deps.profiler.sample();
    const policy = this.deps.policyEngine.derive(profile);
    const task = taskClassForRole(role);
    const decision = this.deps.router.route(task, policy, this.deps.registry);
    if (isRejection(decision)) {
      if (this.deps.registry.length === 0) {
        throw new Error("No models are installed. Run `localcoder models add <file.gguf>` or configure a remote provider.");
      }
      throw new Error(`No installed model fits the current memory budget for role "${role}" (${decision.reason}).`);
    }
    this.resolvedModels.set(role, decision.model_id);
    return decision.model_id;
  }

  private async releaseLease(modelId: string): Promise<void> {
    const lease = this.heldLeases.get(modelId);
    if (!lease) return;
    this.heldLeases.delete(modelId);
    lease.release();
  }

  private async releaseOtherLeases(keepModelId: string): Promise<void> {
    for (const id of [...this.heldLeases.keys()]) {
      if (id !== keepModelId) await this.releaseLease(id);
    }
  }

  async withRole<T>(role: OrchestrateRole, operation: (model: RoleModel) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const combinedSignal = this.signal && signal ? AbortSignal.any([this.signal, signal]) : signal ?? this.signal;
    combinedSignal?.throwIfAborted();

    const modelId = await this.resolveModelId(role);
    const started = Date.now();

    // Foundry Local model
    if (modelId.startsWith(FOUNDRY_MODEL_PREFIX)) {
      const name = modelId.slice(FOUNDRY_MODEL_PREFIX.length);
      if (!name || !this.deps.foundry) {
        throw new Error(`Role "${role}" requested "${modelId}", but LOCALCODER_FOUNDRY_ENDPOINT is not configured.`);
      }
      const policy = this.deps.policyEngine.derive(await this.deps.profiler.sample());
      const backend = new FoundryBackend(this.deps.foundry, name);
      const decision = remoteDecision(modelId, Math.max(8192, policy.max_context_tokens), 4096);
      try {
        return await operation({ backend, tokenCounter: new EstimatingTokenCounter(), decision, policy });
      } finally {
        this.recordUsage(role, modelId, 0, Date.now() - started);
      }
    }

    // Remote OpenAI/Anthropic-compatible provider model
    const remote = this.deps.providers ? parseRemoteModelId(modelId, this.deps.providers) : null;
    if (remote) {
      const policy = this.deps.policyEngine.derive(await this.deps.profiler.sample());
      const backend = new RemoteProviderBackend(remote.provider, remote.modelName);
      const decision = remoteDecision(
        modelId,
        remote.provider.default_context_window ?? 32_768,
        remote.provider.default_max_output_tokens ?? 4096
      );
      try {
        return await operation({ backend, tokenCounter: new EstimatingTokenCounter(), decision, policy });
      } finally {
        this.recordUsage(role, modelId, 0, Date.now() - started);
      }
    }

    // Local GGUF model
    const registry = this.deps.registry.filter((entry) => entry.model_id === modelId);
    if (!registry.length) {
      throw new Error(`${role} model "${modelId}" is not installed. Run \`localcoder models list\` or configure a provider.`);
    }

    const profile = await this.deps.profiler.sample();
    const policy = this.deps.policyEngine.derive(profile);
    const task = taskClassForRole(role);
    const decision = this.deps.router.route(task, policy, registry);
    if (isRejection(decision)) {
      throw new Error(`${role} model "${modelId}" does not fit the current memory budget (${policy.memory_budget_gb.toFixed(2)} GB).`);
    }

    const canKeepMultiple = this.strategy === "resident" || (this.strategy === "auto" && policy.memory_budget_gb >= LOW_MEMORY_RESIDENCY_CAP_GB);
    let lease = this.heldLeases.get(modelId);
    if (lease && lease.decision.ctx_window < decision.ctx_window) {
      await this.releaseLease(modelId);
      await this.deps.modelManager.unload(modelId);
      lease = undefined;
    }

    if (!lease) {
      if (!canKeepMultiple) {
        await this.releaseOtherLeases(modelId);
        // Explicitly unload any other resident model on sequential/low-memory mode before loading the next one.
        for (const resident of this.deps.modelManager.resident()) {
          if (resident.model_id !== modelId) await this.deps.modelManager.unload(resident.model_id);
        }
      }
      const acquired = await this.deps.modelManager.acquire(decision, policy, 8, combinedSignal);
      lease = {
        modelId,
        backend: acquired.backend,
        decision: acquired.decision,
        policy,
        tokenCounter: new BackendTokenCounter(acquired.backend, combinedSignal),
        release: acquired.release,
      };
      this.heldLeases.set(modelId, lease);
    }

    try {
      combinedSignal?.throwIfAborted();
      return await operation({
        backend: lease.backend,
        tokenCounter: new BackendTokenCounter(lease.backend, combinedSignal),
        decision: lease.decision,
        policy,
      });
    } finally {
      this.recordUsage(role, modelId, 0, Date.now() - started);
    }
  }

  async dispose(): Promise<void> {
    const leases = [...this.heldLeases.values()];
    this.heldLeases.clear();
    for (const lease of leases) {
      try { lease.release(); } catch { /* ignore */ }
    }
    if (this.strategy === "sequential") {
      await this.deps.modelManager.unloadAll().catch(() => {});
    }
  }
}
