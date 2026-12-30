# LocalCoder

> [!WARNING]
> **Experimental Project:** LocalCoder is an experimental project under active development. Features, CLI flags, multi-model orchestration workflows, and configuration formats may evolve rapidly. Review generated diffs and run your project's test suite before committing changes.

**LocalCoder is an open-source local AI coding agent for your terminal and editor.** It runs GGUF models through llama.cpp on your machine, searches your repository, edits files, and runs your project's checks. The memory router chooses models that fit your hardware. A task can use separate planner, researcher, coder, and reviewer models in sequential or multi-model orchestrate mode.

[Quick start](#quick-start) · [Try the coding demo](docs/DEMO.md) · [Connect an editor or OpenCode](docs/USAGE.md#using-localcoder-from-an-ide) · [Contribute](CONTRIBUTING.md)

## Quick start

Prebuilt CLI archives are available for macOS, Linux, and Windows. See [GitHub Releases](https://github.com/faizannazir/localcoder/releases/latest) and the [release installation guide](docs/INSTALL.md#install-from-github-releases).

On an **Apple Silicon Mac**, install Node.js 22.13 or newer and npm, then run:

```bash
git clone https://github.com/faizannazir/localcoder.git
cd localcoder
bash scripts/setup-macos.sh --link
localcoder doctor
node scripts/demo.cjs
```

Setup downloads about 1.14 GB of pinned engine and model files. The demo starts with a failing JavaScript test, asks a trained Qwen model to repair the bug, reruns the original test independently, and verifies undo. It works in a disposable directory. If memory is tight, `doctor` reports the available budget. [Demo and troubleshooting](docs/DEMO.md)

For **Windows and Linux**, or to use an existing llama.cpp installation, see the [platform setup guide](docs/SETUP-WINDOWS-LINUX-MAC.md). Use the [model guide](docs/MODELS.md) to select, download, or import a GGUF.

## Work with a repository

Run these commands from the repository you want to work on:

```bash
localcoder index .
localcoder search "parseToken"
localcoder agent "Fix the failing token parser test"
localcoder orchestrate "Refactor token validation and update tests"
localcoder undo
```

- **Big-project indexing, search, and exploration.** A local SQLite index stores text and extracted JavaScript, TypeScript, and Python symbols, skipping binary files, files over 2 MB, and common build/cache directories. Re-running `localcoder index .` performs incremental mtime+size sync (`--full` forces a rebuild). Agents can inspect `repo_overview`, `file_outline`, symbol or `around_line` reads, filtered multi-term search, and sandboxed `grep`. [Search and memory commands](docs/USAGE.md#repository-intelligence-and-memory)
- **Adaptive context management.** Large current files fall back to focused excerpts and outlines, import resolution covers TS/JS/Python/Go/Rust plus reverse callers, file summaries include structural declaration outlines, and metadata layers are capped so project memories never starve repository code. [Context management](docs/USAGE.md#repository-intelligence-and-memory)
- **Targeted file edits and undo.** Single and atomic multi-edit (`multi_replace`) replacements preserve supported encodings, BOMs, and line endings, with nearest-line mismatch hints on large files. Deletion requires an explicit file path. Undo restores the original bytes and checks for later edits. [File operations](docs/USAGE.md#file-operations)
- **Multi-model orchestrate mode.** Configure role assignments (`orchestrator`, `planner`, `researcher`, `coder`, `reviewer`, `fast`) to decompose tasks, run parallel read-only research, execute subtasks with live checklists, verify with build/lint/tests, run adversarial review + repair loops, and emit per-role telemetry. Also exposed via `POST /v1/agent/orchestrate` and the virtual `localcoder-orchestrate` model across OpenAI & Anthropic APIs, with smart warm residency on roomy RAM and hybrid local/Foundry/remote providers. [Orchestrate workflow](docs/USAGE.md#multi-model-orchestrate-mode)

Here is an example role configuration for the two downloadable Qwen models. Run `localcoder models list --downloaded` to find the IDs available on your machine.

```bash
localcoder config set models '{"planner":"qwen2.5-coder-0.5b-q4","coder":"qwen2.5-coder-1.5b-q4","reviewer":"qwen2.5-coder-1.5b-q4"}'
```

The agent runs checks configured in `.localcoder/agent.json` or discovered from `package.json`. Use it in workspaces whose scripts you trust. [Agent configuration](docs/USAGE.md#coding-agent)

## Terminal chat, OpenCode, and editor setup

```bash
localcoder models list --downloaded
localcoder start --port 8080
localcoder chat --mode orchestrate
localcoder run qwen2.5-coder-1.5b-q4 "Explain a JavaScript closure"
localcoder stop
```

- **Interactive terminal chat (`localcoder chat`).** Switch live between `/mode chat|plan|agent|orchestrate`, draft read-only plans with `/plan` and execute with `/approve`, attach files with `@path/to/file`, compact history with `/compact`, view `<think>` reasoning separately, and track live TTFT / tok-s metrics.
- **OpenCode integration.** Generate native OpenCode V2 configuration (or `--v1` legacy) with `localcoder opencode --tools --orchestrate --write` (or `--global`) to safely merge LocalCoder providers and `plan`/`build`/`review`/`explore` agents into `opencode.json` without exposing raw API tokens.
- **VS Code Copilot Chat, Continue & Anthropic API.** Run `localcoder vscode <model-id> --tools` (or `--continue` / `--opencode`). Clients supporting the Anthropic Messages API can point directly at `POST /v1/messages` with full streaming, thinking, and tool translation. Microsoft Foundry Local and opt-in OpenAI/Anthropic-compatible remote providers are supported via the same endpoint. [Editor, OpenCode, and API setup](docs/USAGE.md#using-localcoder-from-an-ide)

To try the small model verified for tool calling, run `localcoder models download qwen3-0.6b-q8-0`, then generate its editor or OpenCode settings with `localcoder vscode qwen3-0.6b-q8-0 --tools` or `localcoder opencode qwen3-0.6b-q8-0 --tools` after starting or restarting the server.

On macOS 27, Apple’s built-in `system` model is available for editor chat through Apple’s `fm serve`. Use LocalCoder’s GGUF backend for workspace edits, verification, and undo. [Apple Foundation Model setup](docs/USAGE.md#apple-foundation-model-chat-on-macos-27)

## Updating LocalCoder from git

When running from a git checkout, LocalCoder can check your remote branch for new commits and prompt you to fast-forward update:

```bash
localcoder update --check   # inspect remote status and incoming commits
localcoder update           # prompt to pull --ff-only, install changed deps, and rebuild
```

Interactive terminal commands perform a cached read-only check against the git remote (24h TTL) and prompt before updating. Machine-readable commands, pipes, and CI are never prompted; set `LOCALCODER_NO_UPDATE_CHECK=1` to disable automatic checks.

## Performance and verification

A dense search fixture with 15,000 matching lines ran in about **8 ms median**, down from about **550 ms** before the search changes, on an M1 Pro. This measures indexed text search on a synthetic repository. [Method and scope](docs/TECHNICAL-NOTES.md#repository-search-and-file-identity)

```bash
npm ci
npm run build
npm run typecheck
npm test
```

Set `LOCALCODER_LLAMA_SERVER_BIN` to a local llama.cpp binary to include native-engine tests. The suite uses generated model fixtures for protocol and process checks. Run the [trained-model demo](docs/DEMO.md) to evaluate coding behavior. [Verification notes](docs/VERIFICATION.md)

## Contribute

Start with a [bug report or feature request](https://github.com/faizannazir/localcoder/issues/new/choose), or pick a small contribution in the [contributor guide](CONTRIBUTING.md). Clean-checkout setup reports, Windows and Linux verification, and reproducible local-model results are especially welcome.

Use the [security policy](SECURITY.md) for private vulnerability reporting. LocalCoder is licensed under [Apache-2.0](LICENSE).

## Acknowledgment

Thanks to the llama.cpp maintainers and contributors. Their inference engine makes it possible for LocalCoder to load and run GGUF models on your machine. [llama.cpp](https://github.com/ggml-org/llama.cpp)
