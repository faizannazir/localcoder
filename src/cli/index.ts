#!/usr/bin/env node
import { runServe } from "./serve";
import { runDoctor } from "./doctor";
import { runModels } from "./models";
import { runIndex } from "./index-cmd";
import { runSearch } from "./search";
import { runSymbols } from "./symbols";
import { runContext } from "./context-cmd";
import { runMemory, runTask } from "./memory-cmd";
import { runAgent, runFiles, runOrchestrate, runUndo } from "./agent-cmd";
import { runVerify } from "./verify";
import { runConfig } from "./config";
import { runPrompt } from "./server-client";
import { manageBackgroundServer } from "./background-server";
import { runVscode } from "./vscode";
import { runOpencode } from "./opencode";
import { runChat } from "./chat-cmd";
import { maybePromptForUpdate, runUpdate } from "./update";

async function main() {
  const [, , command, ...rest] = process.argv;
  await maybePromptForUpdate(command);

  switch (command) {
    case "serve":
      await runServe(rest);
      return;
    case "start":
      await runServe([...rest, "--background"]);
      return;
    case "status":
    case "stop":
    case "restart":
      await manageBackgroundServer(command, rest);
      return;
    case "run":
      await runPrompt(rest);
      return;
    case "chat":
      await runChat(rest);
      return;
    case "vscode":
      await runVscode(rest);
      return;
    case "opencode":
      await runOpencode(rest);
      return;
    case "doctor":
      await runDoctor();
      return;
    case "models":
      await runModels(rest);
      return;
    case "config":
      runConfig(rest);
      return;
    case "index":
      await runIndex(rest);
      return;
    case "search":
      await runSearch(rest);
      return;
    case "symbols":
      await runSymbols(rest);
      return;
    case "context":
      await runContext(rest);
      return;
    case "verify":
      await runVerify(rest);
      return;
    case "agent":
      await runAgent(rest);
      return;
    case "orchestrate":
      await runOrchestrate(rest);
      return;
    case "undo":
      await runUndo(rest);
      return;
    case "files":
      await runFiles(rest);
      return;
    case "memory":
      await runMemory(rest);
      return;
    case "task":
      await runTask(rest);
      return;
    case "update":
      await runUpdate(rest);
      return;
    default:
      // eslint-disable-next-line no-console
      console.log(
        [
          "LocalCoder — local inference, repository intelligence, and coding tools",
          "",
          "Usage:",
          "  localcoder serve [--background] [--port 8080] [--backend llama|mock]",
          "  localcoder start [--port 8080] [--backend llama|mock]",
          "  localcoder status | stop | restart",
          '  localcoder run <id> "<prompt>" [--port <port>]',
          "  localcoder chat [--model <id>] [--mode chat|plan|agent|orchestrate] [--port <port>] [--session <id>]",
          "  localcoder vscode <id> [<id> ...] [--continue|--opencode] [--tools] [--port <port>] [--input-tokens <count>]",
          "  localcoder opencode [<id> ...] [--tools] [--orchestrate] [--v1] [--write [path]] [--global] [--provider-id <id>] [--port <port>]",
          "  localcoder doctor",
          "  localcoder models list [--downloaded]",
          "  localcoder models download <id>",
          "  localcoder models load <id> | unload <id> [--port <port>]",
          "  localcoder models ps [--port <port>]",
          "  localcoder models add <file.gguf> | remove <id>",
          "  localcoder config [list|path|get|set|unset]",
          "  localcoder index [path] [--sync|--full] [--status] [--clear] [--watch]",
          '  localcoder search "<query>"',
          '  localcoder symbols "<query>"',
          '  localcoder context "<query>" [--file <path>] [--symbol <name>] [--budget N] [--explain]',
          '  localcoder agent "<task>" [--mode agent|orchestrate|plan] [--strategy auto|resident|sequential] [--model <id>] [--delete-file <path>] [--session <id>] [--resume <task_id>] [--backend llama|mock]',
          '  localcoder orchestrate "<task>" [--planner <id>] [--researcher <id>] [--coder <id>] [--reviewer <id>] [--fast <id>] [--strategy auto|resident|sequential] [--plan-only] [--session <id>] [--backend llama|mock]',
          "  localcoder files delete <path>",
          '  localcoder undo [task_id] [--force]',
          '  localcoder memory [status|list|add|refresh|delete|prune-cache]',
          '  localcoder task [new "<title>" "<summary>" [files...]|done]',
          "  localcoder update [--check] [--yes] [--remote <name>] [--branch <name>]",
        ].join("\n")
      );
      if (command && command !== "help" && command !== "--help") {
        console.log(`\nUnknown command: "${command}"`);
        process.exitCode = 1;
      }
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`localcoder: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
