import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { Sandbox } from "../agent/sandbox";
import { IgnoreRules } from "../index/ignore";
import { decodeWorkspaceText } from "../util/workspace-text";
import { runAgent, runOrchestrate, runUndo } from "./agent-cmd";
import { runContext } from "./context-cmd";
import { serverPort, serverRequest } from "./server-client";
import { runUpdate } from "./update";

export type ChatMode = "chat" | "plan" | "agent" | "orchestrate";

export interface ChatTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

const MAX_MENTION_BYTES = 12_000;

/** Expand sandbox-checked @path/to/file mentions into bounded inline excerpts. */
export function expandFileMentions(input: string, root: string): { prompt: string; attached: string[]; skipped: string[] } {
  const sandbox = new Sandbox(root, new IgnoreRules(root));
  const attached: string[] = [];
  const skipped: string[] = [];
  const mentionRe = /(?:^|\s)@([A-Za-z0-9_./-]+)/g;
  const seen = new Set<string>();
  const snippets: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = mentionRe.exec(input)) !== null) {
    const rel = match[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    const checked = sandbox.resolve(rel, false);
    if (!checked.ok) {
      skipped.push(`${rel} (${checked.reason})`);
      continue;
    }
    if (!existsSync(checked.abs) || !statSync(checked.abs).isFile()) {
      skipped.push(`${rel} (not found)`);
      continue;
    }
    try {
      const raw = readFileSync(checked.abs);
      const { text } = decodeWorkspaceText(raw);
      const bounded = text.length > MAX_MENTION_BYTES ? text.slice(0, MAX_MENTION_BYTES) + "\n[... truncated ...]" : text;
      snippets.push(`=== @${checked.rel} ===\n${bounded}`);
      attached.push(checked.rel);
    } catch (err) {
      skipped.push(`${rel} (${(err as Error).message})`);
    }
  }
  const prompt = snippets.length ? `${input}\n\n${snippets.join("\n\n")}` : input;
  return { prompt, attached, skipped };
}

/** Separate <think>...</think> blocks from visible assistant text. */
export function splitThinkContent(text: string): { thinking: string; answer: string } {
  const thinkingParts: string[] = [];
  const answer = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thinkingParts.push(trimmed);
    return "";
  }).trim();
  return { thinking: thinkingParts.join("\n\n"), answer };
}

export function compactHistory(turns: ChatTurn[]): string {
  const lines = turns
    .filter((t) => t.role !== "system")
    .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content.replace(/\s+/g, " ").slice(0, 220)}`);
  return lines.slice(-12).join("\n").slice(-2000);
}

export function parseSlashCommand(line: string): { cmd: string; arg: string } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return null;
  const sp = trimmed.indexOf(" ");
  if (sp === -1) return { cmd: trimmed.slice(1).toLowerCase(), arg: "" };
  return { cmd: trimmed.slice(1, sp).toLowerCase(), arg: trimmed.slice(sp + 1).trim() };
}

function helpText(): string {
  return [
    "Commands:",
    "  /mode <chat|plan|agent|orchestrate>  Switch active mode",
    "  /plan <task>                         Read-only plan & research brief",
    "  /approve                             Execute the last /plan in orchestrate mode",
    "  /orchestrate <task>                  Run multi-model orchestrate mode",
    "  /agent <task>                        Run coding agent",
    "  /review                              Review current git diff",
    "  /model [id|orchestrate|auto]         Show or switch model",
    "  /models                              List server models and residency",
    "  /compact                             Compact conversation history",
    "  /diff                                Show git diff",
    "  /undo [task_id]                      Undo last agent/orchestrate edits",
    "  /context <query>                     Inspect adaptive context assembly",
    "  /status                              Show server, mode, model, and session stats",
    "  /update [--check]                    Check for or install LocalCoder git updates",
    "  /clear                               Clear conversation turns",
    "  /exit                                Exit chat",
  ].join("\n");
}

async function streamChatTurn(
  port: number,
  model: string,
  messages: ChatTurn[]
): Promise<{ content: string; reasoning: string; routedModel: string; routedRole?: string; ttftMs: number; tokPerSec: number; outTokens: number }> {
  const token = process.env.LOCALCODER_API_TOKEN;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const started = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true } }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok || !res.body) {
    const errText = await res.text();
    throw new Error(errText || `HTTP ${res.status}`);
  }
  const routedModel = res.headers.get("x-localcoder-routed-model") ?? model;
  const routedRole = res.headers.get("x-localcoder-routed-role") ?? undefined;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let ttftMs = 0;
  let chunkTokens = 0;
  let reportedOutTokens = 0;
  let printedThinkHeader = false;
  let closedThink = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const line = block.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") break;
        try {
          const obj = JSON.parse(data) as { choices?: { delta?: { content?: string; reasoning_content?: string } }[]; usage?: { completion_tokens?: number } };
          if (typeof obj.usage?.completion_tokens === "number") reportedOutTokens = obj.usage.completion_tokens;
          const delta = obj.choices?.[0]?.delta;
          if (!delta) continue;
          if (delta.reasoning_content) {
            if (!ttftMs) ttftMs = Date.now() - started;
            if (!printedThinkHeader) {
              stdout.write("\n[thinking] ");
              printedThinkHeader = true;
            }
            reasoning += delta.reasoning_content;
            chunkTokens++;
            stdout.write(delta.reasoning_content);
          }
          if (delta.content) {
            if (!ttftMs) ttftMs = Date.now() - started;
            if (printedThinkHeader && !closedThink) {
              stdout.write("\n\n");
              closedThink = true;
            }
            content += delta.content;
            chunkTokens++;
            stdout.write(delta.content);
          }
        } catch { /* ignore malformed SSE */ }
      }
    }
  } finally {
    reader.releaseLock();
  }
  stdout.write("\n");
  const outTokens = reportedOutTokens > 0 ? reportedOutTokens : chunkTokens;
  const elapsedSec = Math.max(0.001, (Date.now() - started) / 1000);
  return { content, reasoning, routedModel, routedRole, ttftMs, tokPerSec: Math.round((outTokens / elapsedSec) * 10) / 10, outTokens };
}

export async function runChat(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      model: { type: "string" },
      mode: { type: "string" },
      port: { type: "string" },
      session: { type: "string" },
    },
  });
  const port = await serverPort(values.port);
  let mode: ChatMode = (values.mode === "plan" || values.mode === "agent" || values.mode === "orchestrate" ? values.mode : "chat");
  let model = values.model?.trim() || "localcoder-auto";
  const sessionId = values.session?.trim() || `chat_${Date.now().toString(36)}`;
  const root = process.cwd();
  let turns: ChatTurn[] = [];
  let pendingPlan: string | undefined;
  let totalOutTokens = 0;

  console.log(`LocalCoder interactive chat (http://127.0.0.1:${port})`);
  console.log(`Mode: ${mode}  Model: ${model}  Session: ${sessionId}`);
  console.log("Type /help for commands, @path/to/file to attach files, /exit to quit.\n");

  const rl = createInterface({ input: stdin, output: stdout });
  try {
    for (;;) {
      let line: string;
      try {
        line = await rl.question(`[${mode}:${model}] > `);
      } catch {
        break;
      }
      if (!line.trim()) continue;
      const slash = parseSlashCommand(line);
      if (slash) {
        const { cmd, arg } = slash;
        if (cmd === "exit" || cmd === "quit") break;
        if (cmd === "help") { console.log(helpText()); continue; }
        if (cmd === "clear") { turns = []; console.log("Conversation cleared."); continue; }
        if (cmd === "mode") {
          if (arg === "chat" || arg === "plan" || arg === "agent" || arg === "orchestrate") {
            mode = arg;
            console.log(`Switched mode to ${mode}.`);
          } else {
            console.log("Usage: /mode <chat|plan|agent|orchestrate>");
          }
          continue;
        }
        if (cmd === "model") {
          if (!arg) console.log(`Current model: ${model}`);
          else {
            model = arg === "auto" ? "localcoder-auto" : arg === "orchestrate" ? "localcoder-orchestrate" : arg;
            console.log(`Switched model to ${model}.`);
          }
          continue;
        }
        if (cmd === "models") {
          try {
            const res = await serverRequest<{ data: { id: string; resident?: boolean; supports_tools?: boolean; context_window?: number }[] }>(port, "/v1/models?include_virtual=true");
            for (const m of res.data) {
              console.log(`  ${m.id}${m.resident ? " [resident]" : ""}${m.supports_tools ? " [tools]" : ""}${m.context_window ? ` ctx=${m.context_window}` : ""}`);
            }
          } catch (err) { console.error(`error: ${(err as Error).message}`); }
          continue;
        }
        if (cmd === "compact") {
          const summary = compactHistory(turns);
          turns = summary ? [{ role: "system", content: `Compacted conversation summary:\n${summary}` }] : [];
          console.log(summary ? `Compacted to ${summary.length} chars.` : "Nothing to compact.");
          continue;
        }
        if (cmd === "diff") {
          try { console.log(execFileSync("git", ["--no-pager", "diff"], { cwd: root, encoding: "utf8" }) || "(no unstaged diff)"); }
          catch (err) { console.error(`error: ${(err as Error).message}`); }
          continue;
        }
        if (cmd === "undo") {
          await runUndo(arg ? [arg] : []);
          continue;
        }
        if (cmd === "context") {
          if (!arg) console.log("Usage: /context <query>");
          else await runContext([arg, "--explain"]);
          continue;
        }
        if (cmd === "status") {
          try {
            const res = await serverRequest<{ profile: { memory_budget_gb: number }; policy: { power_mode: string; max_context_tokens: number } }>(port, "/v1/resource");
            console.log(`Mode: ${mode}  Model: ${model}  Turns: ${turns.length}  Tokens: ${totalOutTokens}`);
            console.log(`Power: ${res.policy.power_mode}  Budget: ${res.profile.memory_budget_gb} GB  Max ctx: ${res.policy.max_context_tokens}`);
          } catch (err) { console.error(`error: ${(err as Error).message}`); }
          continue;
        }
        if (cmd === "update") {
          await runUpdate(arg ? arg.split(/\s+/) : []);
          continue;
        }
        if (cmd === "plan") {
          if (!arg) { console.log("Usage: /plan <task>"); continue; }
          pendingPlan = arg;
          await runOrchestrate([arg, "--plan-only", "--session", sessionId]);
          console.log("Run /approve to execute this plan.");
          continue;
        }
        if (cmd === "approve") {
          if (!pendingPlan) { console.log("No pending plan. Run /plan <task> first."); continue; }
          const task = pendingPlan;
          pendingPlan = undefined;
          await runOrchestrate([task, "--session", sessionId]);
          continue;
        }
        if (cmd === "orchestrate") {
          if (!arg) { console.log("Usage: /orchestrate <task>"); continue; }
          await runOrchestrate([arg, "--session", sessionId]);
          continue;
        }
        if (cmd === "agent") {
          if (!arg) { console.log("Usage: /agent <task>"); continue; }
          await runAgent([arg, "--session", sessionId]);
          continue;
        }
        if (cmd === "review") {
          try {
            const diff = execFileSync("git", ["--no-pager", "diff"], { cwd: root, encoding: "utf8" });
            if (!diff.trim()) { console.log("No unstaged diff to review."); continue; }
            const reply = await streamChatTurn(port, model, [
              { role: "system", content: "You are a careful code reviewer. List bugs, edge cases, and suggestions concisely." },
              { role: "user", content: `Review this diff:\n\n${diff.slice(0, 16_000)}` },
            ]);
            totalOutTokens += reply.outTokens;
            console.log(`[${reply.routedModel}${reply.routedRole ? `:${reply.routedRole}` : ""} · ttft ${reply.ttftMs}ms · ${reply.tokPerSec} tok/s]`);
          } catch (err) { console.error(`error: ${(err as Error).message}`); }
          continue;
        }
        console.log(`Unknown command "/${cmd}". Type /help for commands.`);
        continue;
      }

      if (mode === "plan") {
        pendingPlan = line;
        await runOrchestrate([line, "--plan-only", "--session", sessionId]);
        console.log("Run /approve to execute this plan.");
        continue;
      }
      if (mode === "agent") {
        await runAgent([line, "--session", sessionId]);
        continue;
      }
      if (mode === "orchestrate") {
        await runOrchestrate([line, "--session", sessionId]);
        continue;
      }

      const expanded = expandFileMentions(line, root);
      if (expanded.attached.length) console.log(`  attached: ${expanded.attached.join(", ")}`);
      for (const s of expanded.skipped) console.warn(`  skipped @${s}`);
      turns.push({ role: "user", content: expanded.prompt });
      try {
        const reply = await streamChatTurn(port, model, turns);
        const { answer } = splitThinkContent(reply.content);
        turns.push({ role: "assistant", content: answer || reply.content });
        totalOutTokens += reply.outTokens;
        console.log(`[${reply.routedModel}${reply.routedRole ? `:${reply.routedRole}` : ""} · ttft ${reply.ttftMs}ms · ${reply.tokPerSec} tok/s · ${reply.outTokens} tok]`);
      } catch (err) {
        turns.pop();
        console.error(`error: ${(err as Error).message}`);
      }
    }
  } finally {
    rl.close();
  }
}
