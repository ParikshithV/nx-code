<div align="center">

# flocode

**See how your code actually works.**

An IDE that turns any codebase into a living flow graph: files, functions, routes, tables and services, and every call between them.

[![npm](https://img.shields.io/npm/v/flocode?color=cb3837&logo=npm)](https://www.npmjs.com/package/flocode)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-ready-8A2BE2)](#mcp-give-your-agent-the-graph)

[Quick start](#quick-start) · [Features](#features) · [Terminal UI](#terminal-ui) · [MCP](#mcp-give-your-agent-the-graph) · [Remote](#remote-use) · [How it works](#how-it-works)

</div>

---

## Quick start

```bash
npm i -g flocode
cd my-project
flo                    # open the terminal UI (alias of `flocode`)
```

Press **`w`** to open the web graph right where you are. Want your own agent to use it?

```bash
flocode mcp install    # register with Claude Code and/or Codex (once)
```

## Why flocode?

|  |  |
|---|---|
| **Map, not a file list** | Code is drawn as a graph, including where it meets the outside world: HTTP routes, DB tables, env vars, external services. |
| **Works offline, AI optional** | Indexing, map, tracing, inspector and editor are all deterministic. AI is opt-in and one switch turns it off. |
| **Any stack, no plugins** | 15+ languages through tree-sitter. Routes are found from how code is written, not which framework it uses. |
| **Terminal first, web when you need it** | A fast TUI, a rich web graph, and an MCP server, all backed by the same local daemon. |
| **Agents propose, you approve** | Agents never write files. Every change is a diff you apply or reject. |

## Features

- **Flow graph.** Calls, client → route matches (even across languages and services), SQL → tables, env reads, external URLs.
- **Zoom by opening boxes.** Folders → files → functions. Edges roll up to whatever's visible.
- **Trace flow.** Follow a route or handler end to end: client → route → handler → queue → service → database.
- **Inspector.** Signature, callers and callees with arguments, source, tests, git history and runtime stats. Plus AI explanations if you turn AI on.
- **Code reader.** File tree, tabs and symbol outline, synced with the map. Read-only until you press Edit.
- **Manual links.** Record what static analysis can't see (queues, DI, config). Links survive re-indexing.
- **Agents (optional).** Claude, ChatGPT (Codex), or any OpenAI-compatible endpoint you type in (OpenRouter, OpenAI, Ollama, LM Studio…), using graph tools that highlight what they're talking about on your map.
- **Quick checks with Jev (optional).** Add a [Typesafe](https://docs.typesafe.ai) key and Jev answers fast yes/no and pick-one questions about your code. It never writes code; it only labels, ranks and flags things for you:
  - flags risky agent edits (scope creep, auth or secrets, weaker error handling, data loss, exposed secrets);
  - checks AI explanations against the code, and keeps an old explanation when the code changed but it still holds;
  - picks the right target for ambiguous calls (or says it is none of them), and for runtime spans that match several functions;
  - suggests links the analysis can't see, such as an event one part notifies and another listens to (you add or dismiss each);
  - tags what each file, class and function is for (entry point, core logic, data access, UI, …);
  - understands phrase search ("where are api keys saved") in the palette, the terminal search and the agent's `graph_search`, and points the agent at the right code before it starts.
- **Containers (optional).** A Docker/Podman container per project to run the app, tests and agent commands.
- **Runtime overlay.** Send OpenTelemetry (OTLP/HTTP JSON) to flocode and see real call counts, latency and errors on the graph.

<details>
<summary><b>Supported languages</b></summary>

TypeScript / JavaScript (incl. `.vue` / `.svelte`), Python, Go, Rust, Java, Kotlin, C#, C/C++, Ruby, PHP, Swift, Scala, Lua, Dart, Bash.

Routes are detected from registrations (`app.get('/x', h)`, `HandleFunc("/x", h)`), decorators and annotations (`@app.get`, `@GetMapping`, `#[get]`) and path comparisons (`if path == "/x"`, `case "/x":`). Requests (`fetch`, `requests.get`, template URLs, `http://localhost:…`) are matched to them.
</details>

## Requirements

| Need | For |
|---|---|
| **Node.js ≥ 22.13** | Everything |
| [Claude Code](https://claude.com/claude-code), the Codex CLI + `@openai/codex-sdk`, **or** OpenAI-compatible endpoints (e.g. an OpenRouter key) | AI agents *(optional)* |
| A Typesafe API key | Jev quick checks *(optional)* |
| Docker or Podman | Container mode *(optional)* |

## Commands

| Command | What it does |
|---|---|
| `flocode [dir]` | Terminal UI (starts the daemon if needed) |
| `flocode web [dir]` | Print a web graph link (`--open` to launch a browser) |
| `flocode connect <host> [dir]` | Work on a remote project over SSH |
| `flocode mcp install` | Register with Claude Code / Codex (`--client claude\|codex`) |
| `flocode mcp on \| off` | Allow or block MCP clients |
| `flocode ai [setup\|on\|off]` | Configure flocode's own AI |
| `flocode status \| stop \| serve \| token` | Manage the daemon |

<details>
<summary><b>Flags</b></summary>

| Flag | Meaning |
|---|---|
| `--container` / `--ide` | Set the project's mode |
| `--port <n>` | Daemon port (default `7420`) |
| `--url <u> --token <t>` | Use a daemon directly (or `FLOCODE_URL` / `FLOCODE_TOKEN`) |
| `--no-ai` | Lock AI and MCP off (or `FLOCODE_AI=off`) |
| `--no-setup` | Skip the first-run AI question |

When stdout isn't a terminal, `flocode [dir]` prints the project and a web link instead.
</details>

## Terminal UI

Explore opens on a list of everything worth starting from (routes, tables, services, env vars, files), with a live preview of the highlighted item. `?` lists every key for the view you're in.

| Key | Action |
|---|---|
| `↑` `↓` · `/` | Move through the list (the preview follows) · filter it |
| `Enter` / `Esc` | Open it, or walk to a neighbour / walk back |
| `←` `→` · `Tab` | In a node: pick a side · move to its contents and tests |
| `f` / `u` | Flow from here / flow leading here (`r` reverses it) |
| `w` | One-time web link for the current view (valid once, 10 min) |
| `1` `2` `3` `4` | Explore · edits (diff beside the list, `a` apply, `r` reject, `c` check with Jev) · run · agent |
| `:` · `Ctrl+K` | Command palette: `search`, `open`, `trace`, `web`, `mcp`, `ai`, `connect`, `help` |
| `?` · `q` | All keys for this view · quit |

## MCP: give your agent the graph

```bash
flocode mcp install
```

Claude Code or Codex then launches `flocode mcp --stdio` on its own. No URL or token to set up. Other clients can use the streamable-HTTP endpoint at `/mcp/<project>` (run `flocode mcp` to see it).

**Tools:** `graph_overview` · `graph_search` · `node_inspect` · `file_read` · `flow_trace` · `ui_highlight` · `graph_annotate` · `edit_propose` · `edit_status` · `container_exec` · `runtime_stats`

> MCP has its own switch, separate from AI. Your agent can use the graph even with flocode's AI off. `--no-ai` turns both off.

## Remote use

Install flocode on the machine that has the code, then pick one:

```bash
# From your laptop: tunnels over SSH and runs the TUI locally
flocode connect user@host ~/project

# Inside an SSH session: prints the matching `ssh -L` command next to each web link
flocode
```

<details>
<summary><b>More options</b></summary>

- `--web`: keep only the tunnel and print a web link
- `--ssh "<args>"`: pass ssh options, e.g. `-p 2222 -i key`
- `--remote-cmd`: the remote command, if `flocode` isn't on the remote PATH
- The remote daemon stays bound to `127.0.0.1`. The token is fetched over SSH and kept in memory only.
- `flocode serve --host 0.0.0.0` with `--url`/`--token` works if you'd rather not tunnel.
</details>

## Configuration

Optional `.flocode.json` at the project root:

```json
{
  "mode": "container",
  "defaultProvider": "claude",
  "ignore": ["fixtures/", "generated/"],
  "container": {
    "image": "node:24-bookworm",
    "setup": "npm ci",
    "run": "npm run dev -- --host 0.0.0.0",
    "ports": [5173],
    "env": { "NODE_ENV": "development" }
  }
}
```

<details>
<summary><b>AI, privacy and API keys</b></summary>

- **AI off means off.** No agent, no summaries, no Jev checks, no `claude`/`codex` processes started, and no network requests. Jev-picked links, reviews and checks are hidden too.
- `--no-ai` / `FLOCODE_AI=off` lock AI off for that daemon. The UI can't override it.
- **Endpoints** are typed in: base URL, model, and a key. Add them with `flocode ai setup` or the AI settings in the web app; the web settings also let you pick a default agent and, optionally, a cheaper one for explanations.
- **OpenRouter:** flocode only routes to model hosts that neither keep nor train on your prompts, unless you allow it per endpoint. It shows real cost per turn and says so when you are out of credits.
- **Endpoint keys:** an environment variable is best (nothing stored). Otherwise the key goes in `~/.flocode/secrets.json` (mode `0600`), bound to the host it was entered for.
- **Jev** takes just a key, stored the same way. flocode uses the official `@typesafe-ai/sdk` with every option set explicitly, so stray `TYPESAFE_*` variables are ignored. The model is pinned (`jev-1.14.0`), answers are cached per project, and it never logs request bodies. You can turn Jev off for a single project in **Run**.
- Keys are never logged, never returned to clients, never passed to subprocesses, and are redacted from errors. They are sent only to their `https://` base URL (plain `http://` only for localhost), and redirects are refused.
- Keys can only be entered on the host machine. Changing an endpoint's host or removing it deletes its key.
</details>

## How it works

```
                 ┌──────────────────────── flocode daemon (one per user) ────────────────────────┐
  web app ──WS──►│ JSON-RPC ─► projects ─► indexer (tree-sitter facts → cross-file linker) ─► graph │
  TUI ─────WS──►│            │            SQLite per project: facts cache, graph, summaries,    │
  any MCP ─HTTP─►│ /mcp ◄─────┤            edits, agent sessions, runtime stats, annotations     │
  OTel ────HTTP─►│ /otlp      └─ AI (optional): Claude SDK → `claude` · Codex SDK → `codex` · HTTP API │
                 │                  containers: docker/podman CLI, one container per project     │
                 └───────────────────────────────────────────────────────────────────────────────┘
```

- **Incremental.** A file watcher re-indexes only changed files. A ~50-file project indexes in well under a second.
- **Import-aware resolution.** Calls are resolved by name within the same file, then imported files, then a unique match. Guessed edges are drawn dashed.
- **Local and token-protected.** Data lives in `~/.flocode` (or `FLOCODE_HOME`). The daemon binds to `127.0.0.1` and requires a token.

<details>
<summary><b>Known limits</b></summary>

- Static analysis can't see dynamic dispatch, DI or message queues. Add those edges with manual links or `graph_annotate`.
- If two services serve the same path (e.g. `/health`), a request is linked to all of them.
- Container mode hasn't been tested on a real container runtime yet.
</details>

## Development

```bash
npm install
npm run build      # typecheck, web build, bundle → dist/
npm test           # indexer + daemon integration tests
npm run dev:web    # Vite dev server, proxying to a daemon on :7420
```

| Package | Contents |
|---|---|
| `packages/protocol` | Shared types + WebSocket client |
| `packages/daemon` | Indexer, server, agents, CLI |
| `packages/web` | React + React Flow + ELK + CodeMirror |
| `packages/tui` | Ink terminal UI |

## License

[MIT](LICENSE) © Parikshith V
