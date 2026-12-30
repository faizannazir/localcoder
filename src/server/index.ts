import { existsSync } from "fs";
import http, { IncomingMessage, ServerResponse } from "http";
import path from "path";
import { HardwareProfiler } from "../hardware/profiler";
import { DefaultPolicyEngine } from "../policy/engine";
import { HeuristicTaskClassifier } from "../router/classifier";
import { DefaultModelRouter } from "../router/router";
import { loadRegistry, loadFullRegistry, installedOnly } from "../router/registry";
import { checkRequest, securityFromEnv, SecurityOptions } from "./security";
import { DefaultModelManager } from "../manager/model-manager";
import { LlamaCppBackend } from "../inference/llama-cpp-backend";
import { MockInferenceBackend } from "../inference/mock-backend";
import { indexDbPath, openIndexStore } from "../index/open";
import { DefaultContextManager } from "../context/context-manager";
import { EstimatingTokenCounter } from "../context/token-counter";
import type { AppContext } from "./context";
import { handleModelResidency, handleModels } from "./routes/models";
import { handleResource } from "./routes/resource";
import { handleChatCompletions } from "./routes/chat";
import { handleCompletions } from "./routes/completions";
import { handleAnthropicMessages } from "./routes/anthropic";
import { handleAgentOrchestrate, handleAgentRun, handleAgentUndo } from "./routes/agent";
import { CONTROL_ROUTE, handleServerControl, type ServerControl } from "./control";
import { FoundryLocal } from "../inference/foundry-local";
import { loadProviders, type ProviderConfig } from "../inference/remote-provider";
import { loadAgentConfig } from "../agent/config";

export interface ServeOptions {
  port?: number;
  baseDir?: string;
  backend?: "llama" | "mock";
  repoRoot?: string;
  openWorkspaceIndex?: boolean;
  control?: ServerControl;
  foundryEndpoint?: string;
  providers?: Record<string, ProviderConfig>;
  /** Test seam: supply a specific InferenceBackend (e.g. a scripted one in unit tests). */
  backendFactory?: () => import("../types/index").InferenceBackend;
}

function maxBodyBytes(): number {
  const raw = process.env.LOCALCODER_MAX_BODY_BYTES?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return 1024 * 1024;
}

class RequestBodyError extends Error {
  constructor(readonly status: 400 | 413, message: string) { super(message); }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const limit = maxBodyBytes();
  return new Promise((resolve, reject) => {
    req.once("error", reject);
    if (Number(req.headers["content-length"]) > limit) {
      req.resume();
      reject(new RequestBodyError(413, `Request body exceeds the ${limit === 1024 * 1024 ? "1 MiB" : `${limit}-byte`} limit.`));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limit) {
        chunks.length = 0;
        req.removeListener("data", onData);
        req.resume();
        reject(new RequestBodyError(413, `Request body exceeds the ${limit === 1024 * 1024 ? "1 MiB" : `${limit}-byte`} limit.`));
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.once("aborted", () => {
      chunks.length = 0;
      reject(new RequestBodyError(400, "Request body was interrupted."));
    });
    req.once("end", () => {
      if (bytes > limit) return;
      if (bytes === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")));
      } catch {
        reject(new RequestBodyError(400, "Invalid JSON body"));
      }
    });
  });
}

export function buildContext(opts: ServeOptions = {}): AppContext {
  const foundry = opts.foundryEndpoint === undefined ? undefined : new FoundryLocal(opts.foundryEndpoint);
  const baseDir = opts.baseDir ?? path.join(__dirname, "..", "..");
  const backendChoice = opts.backend ?? (process.env.LOCALCODER_BACKEND === "mock" ? "mock" : "llama");

  // Explicit baseDir = hermetic (tests); otherwise shipped registry + the user's own models (~/.localcoder).
  let registry = opts.baseDir !== undefined ? loadRegistry(path.join(baseDir, "registry", "models.json")) : loadFullRegistry();
  // With the real engine, only INSTALLED models may be routed to — never offer a model whose file does not exist.
  if (!opts.backendFactory && backendChoice === "llama") registry = installedOnly(registry);
  const backendFactory = opts.backendFactory ?? (() => (backendChoice === "mock" ? new MockInferenceBackend() : new LlamaCppBackend()));

  const repoRoot = opts.repoRoot ?? process.cwd();
  const hasIndex = opts.openWorkspaceIndex !== false && existsSync(indexDbPath(repoRoot));
  const indexStore = hasIndex ? openIndexStore(repoRoot) : undefined;
  const contextManager = indexStore ? new DefaultContextManager(indexStore, new EstimatingTokenCounter()) : undefined;

  let projectProviders = opts.providers;
  if (!projectProviders) {
    try { projectProviders = loadAgentConfig(repoRoot).providers; } catch { /* ignore unreadable agent.json */ }
  }
  const providers = opts.baseDir !== undefined && !opts.providers
    ? new Map<string, ProviderConfig>()
    : loadProviders(projectProviders);

  return {
    profiler: new HardwareProfiler(),
    policyEngine: new DefaultPolicyEngine(),
    classifier: new HeuristicTaskClassifier(),
    router: new DefaultModelRouter(),
    modelManager: new DefaultModelManager(registry, backendFactory),
    registry,
    foundry,
    providers: providers.size > 0 ? providers : undefined,
    baseDir,
    repoRoot,
    indexStore,
    contextManager,
  };
}

export function createServer(ctx: AppContext, security: SecurityOptions = securityFromEnv(), control?: ServerControl) {
  return http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    res.once("close", abort);
    try {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";
      const method = req.method ?? "GET";

      if (control && pathname === CONTROL_ROUTE && (method === "GET" || method === "POST")) {
        return handleServerControl(req, res, control);
      }
      const denied = checkRequest(req, security);
      if (denied) {
        res.writeHead(denied.status, { "Content-Type": "application/json" });
        return void res.end(JSON.stringify({ error: { message: denied.message } }));
      }
      const origin = req.headers.origin;
      if (origin && security.allowedOrigins.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
      if (method === "OPTIONS") {
        if (origin && security.allowedOrigins.includes(origin)) {
          res.writeHead(204, {
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, anthropic-version",
            "Access-Control-Max-Age": "600",
          });
          return void res.end();
        }
        res.writeHead(403, { "Content-Type": "application/json" });
        return void res.end(JSON.stringify({ error: { message: "Cross-origin preflight is not allowed." } }));
      }

      if (method === "GET" && pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return void res.end(JSON.stringify({ status: "ok", resident_models: ctx.modelManager.resident().length }));
      }
      if (method === "GET" && pathname === "/v1/models") {
        const includeVirtual = parsedUrl.searchParams.get("include_virtual") === "true";
        return await handleModels(undefined, res, ctx, cancellation.signal, { includeVirtual });
      }
      if (method === "POST" && (pathname === "/v1/models/load" || pathname === "/v1/models/unload")) {
        return await handleModelResidency(await readJsonBody(req), res, ctx, pathname.endsWith("/unload") ? "unload" : "load");
      }
      if (method === "GET" && pathname === "/v1/resource") {
        return await handleResource(undefined, res, ctx);
      }
      if (method === "POST" && pathname === "/v1/chat/completions") {
        const body = await readJsonBody(req);
        return await handleChatCompletions(body, res, ctx, cancellation.signal);
      }
      if (method === "POST" && pathname === "/v1/messages") {
        const body = await readJsonBody(req);
        return await handleAnthropicMessages(body, res, ctx, cancellation.signal);
      }
      if (method === "POST" && pathname === "/v1/completions") {
        const body = await readJsonBody(req);
        return await handleCompletions(body, res, ctx, cancellation.signal);
      }
      if (method === "POST" && pathname === "/v1/agent/run") {
        const body = await readJsonBody(req);
        return await handleAgentRun(body, res, ctx, req, cancellation.signal);
      }
      if (method === "POST" && pathname === "/v1/agent/orchestrate") {
        const body = await readJsonBody(req);
        return await handleAgentOrchestrate(body, res, ctx, cancellation.signal);
      }
      if (method === "POST" && pathname === "/v1/agent/undo") {
        const body = await readJsonBody(req);
        return await handleAgentUndo(body, res, ctx);
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `No route for ${method} ${pathname}` } }));
    } catch (err) {
      if (!res.headersSent) {
        const status = err instanceof RequestBodyError ? err.status : 500;
        res.writeHead(status, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ error: { message: (err as Error).message ?? "Internal error" } }));
    } finally { res.removeListener("close", abort); }
  });
}

export async function serve(opts: ServeOptions = {}): Promise<{ port: number; close: () => Promise<void> }> {
  const ctx = buildContext(opts);
  const server = createServer(ctx, securityFromEnv(), opts.control);
  const port = opts.port ?? 8080;

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
  } catch (error) {
    ctx.indexStore?.close();
    throw error;
  }
  if (ctx.foundry?.port === (server.address() as import("net").AddressInfo).port) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.indexStore?.close();
    throw new Error("Foundry Local and LocalCoder must use different ports.");
  }

  return {
    port: (server.address() as import("net").AddressInfo).port,
    close: async () => {
      const stopped = new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      server.closeAllConnections();
      try { await ctx.modelManager.unloadAll(); }
      finally { await stopped; ctx.indexStore?.close(); }
    },
  };
}
