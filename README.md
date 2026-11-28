# flocode

An IDE that shows how your code actually works. flocode reads a codebase and draws it as a graph: files, functions and classes, plus the places where the program meets the outside world (HTTP routes, database tables, environment variables, external services). Edges show who calls what, which client hits which route, and the data passed along each step. You can click any node to see what it does — and, if you set up AI, ask an agent to explain or change it.

**AI is optional.** Everything except the agent is deterministic and works offline: indexing, the map, flow tracing, the inspector, the editor, manual links, containers and the runtime overlay. On first run flocode asks whether to use Claude, ChatGPT (Codex), an OpenAI-compatible API — or no AI. One switch turns every AI feature off again.

**The terminal is the front door.** Run `flocode` in any project and you get a terminal UI: search, a callers → node → callees view, flows as a pipeline of boxes, edit review, and the agent if AI is on. Press `w` and it prints a localhost link that opens the **web graph** right on what you were looking at. Your own agent (Claude Code, Codex…) can use the same graph through **MCP**, set up with one command. Everything runs in a local daemon next to the code, so it works the same on a remote machine: `flocode connect user@host ~/project` from your laptop.

```
npm i -g flocode
cd my-project
flo                   # terminal UI for this directory (alias of flocode)
flocode mcp install   # give Claude Code / Codex the graph tools (once)
```

## What you get

- **Flow graph, for any stack.** Parsing is done with tree-sitter for TypeScript/JavaScript (incl. `.vue`/`.svelte` scripts), Python, Go, Rust, Java, Kotlin, C#, C/C++, Ruby, PHP, Swift, Scala, Lua, Dart and Bash. No framework plugins: routes are found from how code is written, not which library it uses — route strings registered next to a handler (`app.get('/x', h)`, `HandleFunc("/x", h)`), in decorators/annotations (`@app.get`, `@GetMapping`, `#[get]`), or compared against a path (`if path == "/x"`, `case "/x":`). Requests (`fetch`, `requests.get`, template strings with base URLs, `http://localhost:…`) are matched to those routes, across languages and services. SQL strings become table nodes, env reads become env nodes, absolute URLs become external services.
- **Zoom by opening boxes.** Start at folders; double-click to open folders into files and files into functions. Edges always roll up to whatever is visible.
- **Trace flow.** Pick a route, function or button handler and follow it end to end (client → route → handler → queue → other service → database).
- **Inspector.** Signature, counts at a glance (in, out, tests, lines), incoming and outgoing edges with the arguments passed, the node's source, tests that reach it, git history and runtime stats — all from the graph, no AI. With AI on, also an agent-written explanation (cached until the code changes).
- **Code reader.** Switch the center pane from Map to Code: a file tree in the sidebar, file tabs, an outline of the file's symbols (with how often each is used), coloured markers where each symbol starts, and the selected symbol highlighted. Clicking into the code selects that symbol on the map and in the inspector. Read-only until you press Edit.
- **Manual links.** "Link to…" records a connection static analysis can't see (queues, DI, config wiring); it survives re-indexing.
- **Agents that use the graph (optional).** Three ways to run them: the **Claude Agent SDK** driving your installed `claude` CLI and its login; the **Codex SDK** driving your installed `codex` CLI (ChatGPT sign-in); or any **OpenAI-compatible endpoint** with an API key (OpenAI, OpenRouter, Ollama, LM Studio…). You can pick a model per provider — small models such as Claude Haiku work well. Agents get graph tools over MCP — `graph_overview`, `graph_search`, `node_inspect`, `file_read`, `flow_trace`, `ui_highlight`, `graph_annotate`, `edit_propose`, `edit_status`, `container_exec`, `runtime_stats` — and highlight what they're talking about on your map. The tools accept the slips small models make (bare names instead of ids, numbers as strings). **Agents never write files directly**: every change is a proposed diff you apply or reject (web or TUI).
- **Containers, optional.** Default is plain IDE mode (nothing runs). Switch a project to container mode and it gets its own Docker/Podman container with the project mounted at `/workspace`: run the app there with ports published, and let agents run tests and commands inside it.
- **Runtime overlay.** Point an OpenTelemetry exporter (OTLP/HTTP JSON) at flocode and real call counts, latency, errors and sample attributes appear on the graph. Containers are wired up automatically.

## Requirements

- Node.js 22.13 or newer.
- No internet and no AI needed for anything but the agent.
- For agents (optional), any of: [Claude Code](https://claude.com/claude-code) (`claude`) installed and logged in; the Codex CLI (`codex`) logged in with ChatGPT, plus `npm i -g @openai/codex-sdk`; or an OpenAI-compatible endpoint and API key.
- For container mode: Docker or Podman.

## Commands

```
flocode [dir]               terminal UI for dir (default .) — starts the daemon if needed
flocode web [dir]           print a link to the web graph (--open to also open a browser)
flocode connect <host> [dir]  work on a project on another machine over SSH
flocode mcp                 MCP status and setup hints
flocode mcp install         register flocode with Claude Code and/or Codex (--client claude|codex)
flocode mcp on | off        let your MCP clients use the graph (on by default)
flocode mcp --stdio [dir]   the stdio MCP server those clients launch
flocode ai [setup|on|off]   flocode's own AI: Claude / ChatGPT (Codex) / OpenAI-compatible API / none
flocode status | stop | serve | token

--container | --ide    set the project's mode
--port <n>             daemon port (default 7420)
--url <u> --token <t>  use a daemon you reach directly (also FLOCODE_URL / FLOCODE_TOKEN)
--no-ai                start the daemon with AI and MCP locked off (or FLOCODE_AI=off)
--no-setup             skip the first-run AI question (it is also skipped when not in a terminal)
```

When stdout isn't a terminal (scripts, pipes), `flocode [dir]` prints the project and a web link instead of starting the UI.

### The terminal UI

- **Explore** (home): type to search, Enter to inspect. A node shows three boxes — what comes in, the node, what goes out — with the graph-derived summary, tests, history and source below. ←/→ pick a side, ↑/↓ pick a neighbour, Enter walks to it, Esc walks back.
- **Flows**: `f` (what happens from here) or `u` (what leads here) draws the flow as a pipeline of boxes with the call/request/query on each connector; Enter opens a step, `r` reverses.
- **`w`** prints a link to the web graph focused on the current node and flow. It is a one-time code (works once, for 10 minutes), so no token ends up in your scrollback.
- **`:`** (or Ctrl+K, or `/` outside a text field) opens the command palette: `search`, `open`, `trace [up] <name>`, `web`, `mcp [on|off]`, `ai [on|off]`, `connect`, `help`. It suggests commands as you type, completes node names for `open`/`trace`/`search`, and lists recent commands when empty. Tab completes, Enter runs, ↑/↓ choose, ←/→ move the cursor.
- The status bar shows where you are (local / remote host), AI and MCP state, and edits waiting for review.

### MCP: the graph in your own agent

`flocode mcp install` registers a stdio server with Claude Code (`claude mcp add --scope user`) and/or Codex (`~/.codex/config.toml`). The client starts `flocode mcp --stdio` in its working directory; that finds or starts the daemon, opens the project and bridges to it — no URL or token to configure. The streamable-HTTP endpoint (`/mcp/<project>`, bearer token) is still there for other clients (`flocode mcp` prints it).

MCP has **its own switch** (`flocode mcp on|off`, `/mcp` in the TUI), separate from AI: with flocode's AI off, your own agent can still use the graph. `--no-ai` closes both.

### AI switch and API keys

- With AI off (or never set up) there is no agent tab, no AI summaries, and flocode's own agents can't reach the MCP endpoint (your MCP clients follow the separate MCP switch). No provider is created: flocode does not look for or start the `claude`/`codex` CLIs and makes no network requests. Agent-written links are hidden; your own links stay.
- `--no-ai` / `FLOCODE_AI=off` lock AI off for that daemon; the UI switch can't override them.
- API keys for the OpenAI-compatible provider: prefer an environment variable of the daemon (nothing stored). Otherwise the key is stored in `~/.flocode/secrets.json` (mode 0600), never in `config.json` or `.flocode.json`. It is never sent back to any client, never logged, never passed to a subprocess, and redacted from error messages. It is sent only in the `Authorization` header to the configured base URL, which must be `https://` (plain `http://` only for localhost), with redirects refused. A key can only be entered from the machine running flocode (a remote browser over plain `ws://` is refused), the terminal prompt does not echo it, and changing the endpoint's host or removing the provider forgets it.

### Remote use

flocode needs to be installed on the machine with the code. Two ways in, both over SSH:

- **From your laptop:** `flocode connect user@host ~/project`. It runs `flocode handshake` there over SSH (starting the daemon if needed), opens a tunnel to a local port and runs the terminal UI locally. `w` links then open in your laptop's browser. The token is fetched over SSH and kept in memory only. `--web` keeps just the tunnel and prints a web link; `--ssh "<args>"` passes ssh options (e.g. `-p 2222 -i key`); `--remote-cmd` sets the remote command if `flocode` isn't on the remote login PATH. The daemon stays bound to 127.0.0.1 on the remote machine.
- **Inside an SSH session:** just run `flocode`. It notices the SSH session, and next to every web link prints the `ssh -N -L 7420:127.0.0.1:7420 user@host` command to run on the laptop.

`flocode serve --host 0.0.0.0` plus `--url`/`--token` still works for networks where you'd rather not tunnel.

## Project settings — `.flocode.json`

Optional, at the project root (settings changed in the UI are stored per user and layered on top):

```json
{
  "mode": "container",
  "defaultProvider": "claude",
  "ignore": ["fixtures/", "generated/"],
  "container": {
    "image": "node:24-bookworm",
    "dockerfile": "Dockerfile.dev",
    "setup": "npm ci",
    "run": "npm run dev -- --host 0.0.0.0",
    "ports": [5173],
    "env": { "NODE_ENV": "development" }
  }
}
```

`defaultProvider` is optional: which of your configured AI providers this project's agent uses.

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

- Indexing is incremental: a file watcher re-extracts changed files only, then the (cheap) global linking runs again. A ~50-file project indexes in well under a second.
- Call resolution is name-based and import-aware (same file → imported files → unique match), restricted to the same language family, and built-in method names (`.get`, `.push`, `.encode`…) are not linked. Edges that rest on a guess are marked uncertain (dashed).
- Everything is stored under `~/.flocode` (override with `FLOCODE_HOME`): `config.json` (AI setup, no secrets), `secrets.json` (API key, 0600), `projects.json`, one SQLite file per project. The daemon binds to 127.0.0.1 and requires a token for the web/TUI socket, MCP and OTLP ingest.

### Known limits

- Static analysis can't see dynamic dispatch, dependency injection or message queues; agents (or you) can add those edges with `graph_annotate`, and they survive re-indexing.
- When two services serve the same path (e.g. both have `/health`), a request is linked to every server of that path; nothing in the code says which host it goes to.
- Container mode has been written against the Docker/Podman CLI but not yet exercised on a machine with a container runtime.

## Development

```
npm install
npm run build        # typecheck, web build, bundle → dist/
npm test             # indexer + daemon integration tests
npm run dev:web      # Vite dev server, proxying to a daemon on :7420
```

Workspaces: `packages/protocol` (shared types + WebSocket client), `packages/daemon` (indexer, server, agents, CLI), `packages/web` (React + React Flow + ELK + CodeMirror), `packages/tui` (Ink).
