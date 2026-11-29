# flocode — Product Understanding

Handoff document for continuing work on flocode in a new agent session. Read this first, then `README.md` (user-facing docs). State as of **2026-11-28**.

---

## 1. What flocode is

An **IDE that shows how code actually works, with optional AI agents** (originally pitched "agent-first"; since 2026-11-28 AI is opt-in and everything else is deterministic and offline-capable). It reads a codebase and draws it as a graph of files, functions, classes and the places the program meets the outside world (HTTP routes, DB tables, env vars, external services). Edges show who calls what, which client hits which route, and what data is passed. Every node can be inspected, and AI agents can explain the code and propose changes the user approves.

**Priorities (user, 2026-11-28): TUI first, MCP second, web supporting.**

- **TUI — the primary entry point** (`flocode` in any project dir): search, neighbourhood view (callers → focus → callees as boxes), flow pipeline, edit review, container, agent (if AI on), command bar (Ctrl+K), status bar. **No node graph in the TUI** (explicit user requirement; the boxes are text views of one node's neighbours, not a graph).
- **MCP** — the graph tools in the user's own agent (Claude Code, Codex): `flocode mcp install` → stdio server, no URL/token. Own on/off switch, separate from AI.
- **Web app — supporting**: the graph (map), inspector, editor, agent, edits, run panel. Opened from the terminal: `w` in the TUI / `flocode web` prints a clickable localhost link (one-time code) focused on what the terminal showed.
- Runs as a **local daemon** next to the code; TUI, web and MCP are clients. **Remote is SSH-first**: `flocode connect user@host dir` from the laptop, or run `flocode` inside SSH and it prints the `ssh -L` hint next to web links.
- Installed with npm and started inside any project directory: `npm i -g flocode && cd my-project && flocode`.

## 2. Hard requirements from the user (keep honoring)

1. **All TypeScript.**
2. **AI is optional and chosen at onboarding** (changed by the user 2026-11-28; previously "CLIs only, no API keys"): Claude Agent SDK → `claude` CLI, Codex SDK → `codex` CLI ("ChatGPT"), or an **OpenAI-compatible API key**. With no AI configured the product must adapt and stay fully usable. **API keys must be handled carefully and securely** (see §3a).
11. **Must run without AI and without internet.** The `flocode` CLI must never depend on AI, even when AI is configured. Must work reliably with **small models** (Haiku 5.5, small ChatGPT models).
3. **TUI must not render the node graph.**
4. **Framework-agnostic / universal** analysis — no per-framework plugins.
5. Name: **flocode**.
6. **Per-project container is an option; default is plain IDE mode** ("like grok bot": each project can get its own container where the end product runs).
7. **Installable with npm** and usable by running it in the desired project directory.
8. User will install `codex` later (Codex provider written but untested).
9. **TUI is the primary entry point, MCP next, web is supporting** (user, 2026-11-28; this replaces the earlier "let the TUI be as it is"). Remote use must be seamless (SSH-first). IDE mode must **not** run commands on the host (user kept the current safety model).
12. **MCP has its own switch**, on by default, independent of the AI switch; `--no-ai` closes both.
10. Never use git worktrees; work in the normal checkout. User does installs/publishing decisions themselves; don't publish to npm or push without being asked.

## 3. Features (what exists and works)

| Area | Feature |
|---|---|
| Graph | Node kinds: `dir, file, class, function, method, route, table, env, external`. Edge kinds: `contains, imports, calls, http, serves, queries, reads_env, external, annotated`. Edges carry labels (args/data) and confidence (uncertain = dashed). |
| Languages | tree-sitter (web-tree-sitter 0.25 + tree-sitter-wasms 0.1.13): TS/JS (+ `.vue`/`.svelte` `<script>`), Python, Go, Rust, Java, Kotlin, C#, C/C++, Ruby, PHP, Swift, Scala, Lua, Dart, Bash (17). |
| Routes (universal) | Route string counts as *serve* when: an inline lambda is passed alongside it (creates anon def `VERB /path`); an identifier argument resolves to a function; a decorator/annotation contains it; or it's compared/`case`d against (weak serve, conf 0.7, dropped if a strong serve exists). |
| Requests | `fetch`-style strings, template strings with `{*}` base-URL prefixes, `http://localhost…` URLs. Matching: exact → concrete-to-pattern → suffix (mounted prefixes). Normalization: `:id`, `{id}`, `<id>`, `[id]`, `*` → `*`. |
| Other boundaries | SQL strings → `table` nodes; env reads (regex) → `env`; absolute non-local URLs → `external` host (host must contain `.`, not `.test/.example/...`). |
| Call resolution | Same language family only; test-file targets excluded unless caller is a test; `self/this` → same class; receiver calls: free functions only if receiver names an imported module; `COMMON_METHODS` (get/set/push/log/…) skipped unless static `Capitalized.method`; non-static only to same/imported files; fallback local → imported → unique global. |
| Web UI | Expand/collapse map (double-click folder→files→functions; edges roll up to nearest visible ancestor); boundary kinds grouped into `group:<kind>` nodes (open by default when ≤6 members); Flow and Highlight focus modes ("Trace flow"); isolated nodes packed in a grid under the layout; `MAX_VISIBLE=450`. Inspector: signature, agent summary (cached by source hash), callers/callees with args, tests reaching the node (BFS), git history, runtime stats, CodeMirror editor (save with baseHash conflict check). Inspector explanation is structured (gist, pseudocode/parts, in/out, effects, watch). Shell: title bar (project, back/forward, Ctrl+K palette for nodes and `>` commands, AI switch); activity bar → left views Files / I/O / Changes (diff review) / Run (container, traces, project settings), Ctrl+B collapses; center tab strip = pinned Map + file tabs; right = Inspect (+ Agent with AI); status bar (connection, index, container, live, pending edits, AI). Navigation history = browser history (mouse back/forward, Alt+←/→). Markdown renderer links `path:line`. |
| TUI | Ink 6 + React 19 (`packages/tui/src`: `app.tsx` shell + agent/edits/container tabs, `explore.tsx`, `views.ts` pure render helpers + command parser, `ui.tsx`). Explore is home: browse list (routes/tables/services/env/files from graph.get) + live preview pane (≥96 cols); `/` filters (type, ↑↓, Enter opens) → node = neighbourhood boxes (←→ side, ↑↓ pick, Enter go, Esc back via history stack, PgUp/PgDn details) → `f`/`u` flow pipeline (single column of boxes, connector = edge kind + label, "from X ·" on branches; Enter open, `r` reverse). `w` = one-time web link to current node/flow (notice box; plus the `ssh -L` hint when inside SSH). Ctrl+K command bar (`/search /open /trace [up] /web /mcp [on|off] /ai [on|off] /connect /help /quit`; `/…` in the agent input too). Status bar: local/remote, AI, MCP, pending edits, disconnected. Plain 1-4 switch views (Alt+n while typing; agent is last so numbers don't shift), `?` full-screen key help per view, `q`/Ctrl+C quit; in a node Tab cycles in/out/contents panes; edits show list + diff side by side. |
| Agents | Claude provider: `@anthropic-ai/claude-agent-sdk` `query()` with `pathToClaudeCodeExecutable` = detected `claude`; tools Read/Grep/Glob/WebFetch/WebSearch/TodoWrite + `mcp__nx`; `permissionMode: 'dontAsk'`; MCP server `nx` over HTTP with Bearer token; partial messages; resume. Codex provider: dynamic import of `@openai/codex-sdk` with `codexPathOverride` (untested). Sessions persisted; focus-node context prefix; busy guard. |
| Agent tools (MCP, shared by both providers) | `graph_overview, graph_search, node_inspect, flow_trace, ui_highlight, edit_propose, edit_status, graph_annotate, container_exec, runtime_stats`. |
| Safety | **Agents cannot write files.** Changes go through `edit_propose` → user approves/rejects (web or TUI). `safePath` blocks path escapes and `.git`. Daemon binds 127.0.0.1; token required for WS, MCP, OTLP. |
| Containers (optional) | Docker/Podman CLI. One container per project `flocode-<id>`, project mounted at `/workspace`, ports published on 127.0.0.1, OTEL env injected; app via nohup → `/tmp/nx-app.log`, `/tmp/nx-app.pid`. |
| Runtime overlay | OTLP/HTTP **JSON** traces at `/otlp/<ingestToken>/<projectId>/v1/traces`. Spans mapped to nodes by `code.function`/`code.filepath`, `http.route`/`url.path`, db table, server host, or span name. Per-node count/errors/avg/p95/samples, parent→child edge counts. |
| Annotations | Agents/users add edges static analysis can't see (DI, queues); they survive re-indexing. |
| Project settings | `.flocode.json` at project root: `{mode, defaultProvider, ignore, container:{image, dockerfile, setup, run, ports, env}}`. UI overrides stored per-user, layered on top (defaults ← file ← UI). |

## 3a. AI switch, providers, key handling (added 2026-11-28)

- `daemon/src/ai.ts` `AiManager` owns it. `~/.flocode/config.json` → `ai: {configured, enabled, providers[], defaultProvider, models{claude,codex}, openai{baseUrl, model, apiKeyEnv}}` (no secrets). `~/.flocode/secrets.json` (0600, atomic write, perms re-tightened on read) holds `openaiApiKey`.
- **active = configured && enabled && providers.length && !locked.** Lock: `serve --no-ai` / `FLOCODE_AI=off` (UI can't override). Providers are created **lazily** (dynamic import) — with AI off no `which claude`, no SDK load, no network.
- Gated when inactive: `agent.start/send`, `node.summarize` (423), `/mcp` (403), summaries dropped from `inspect`, **agent-written annotations hidden** (annotations table has `source user|agent`; legacy rows = agent). Switching off interrupts running turns. `ai.updated` notification.
- RPC: `ai.get/detect/configure/setEnabled/test`, `graph.annotate` (user) / `graph.unannotate`. `dispatch(method, params, {loopback})`.
- OpenAI-compatible provider (`agent/openai.ts`): Chat Completions + streaming + tool calls, tools taken from the daemon's own MCP endpoint (same powers as other agents), threads persisted under `~/.flocode/threads/` (0600). Small-model hardening: arg repair (fences, trailing commas, double-encoding), unknown-tool and repeated-call guards, 40-step cap; shared tools coerce `"6"`→6, string→list, `"upstream"`→up, and `resolveNode` accepts bare names/`{ids}`. New tool `file_read`. System prompt shortened with id examples.
- **Key security:** https only (http only for loopback); no credentials/query in URL; `redirect: 'error'`; key only in Authorization header; errors redacted (`redact()`); never in RPC results/events/logs/config; key RPC refused from non-loopback clients; stored key dropped when the endpoint host changes or the provider is removed; key env var stripped from claude/codex subprocess env (`childEnv`, `SECRET_ENV`); terminal input hidden (readline closed during entry); web uses a password field and clears it after save.
- Onboarding: CLI first run (`flocode [dir]`/`tui`, TTY only, skip with `--no-setup`) → `daemon/src/setup.ts`; web shows `AiSetup` modal when `!ai.configured`. "Continue without AI" = `configure({providers: []})`.
- Without AI: web hides Agent tab / Ask agent / Explain; top bar has the AI switch + ⚙ setup; inspector shows `structuralSummary()` (protocol/view.ts, deterministic) and "Link to…" manual links. TUI drops the agent tab, opens on Explore, hides s/a keys.

## 3b. Terminal-first UX, MCP, remote (added 2026-11-28)

- **MCP auth split** (`agent/mcp.ts`): internal `mcpToken` (flocode's own agents) requires `ai.active`; the user token (`hub.token`, your MCP clients) requires `ai.mcpOpen` = `mcpOn && !locked`. `config.json` `mcp.enabled` (default true). RPC `mcp.setEnabled`, notification `mcp.updated`; `daemon.info` returns `mcp`, `host`, `port`.
- **Stdio MCP** (`daemon/src/mcp-stdio.ts`): `flocode mcp --stdio [dir]` = MCP SDK `Server`+`StdioServerTransport` proxying to the daemon's HTTP endpoint (ensureDaemon + projects.add on cwd). stdout is protocol only. `installMcp`: `claude mcp remove/add --scope user flocode -- <node> <cli.js realpath> mcp --stdio`; Codex: replaces/appends `[mcp_servers.flocode]` in `$CODEX_HOME/config.toml`.
- **One-time web links**: `web.link {projectId,nodeId?,flow?}` → `/#k=<code>`; context is stored with the code (16 random bytes, 10 min, single use, ≤200 live). Web POSTs `/api/redeem {k}` → `{token, project, node, flow}`, stores the token, strips the hash, selects the node and traces the flow. Old `#token=` still accepted.
- **Remote** (`daemon/src/remote.ts`): `connectRemote(target, dir, {remoteCmd, sshArgs})`: validates the destination (no leading `-`), shared ControlMaster socket, `ssh host sh -lc 'exec flocode handshake <dir>'` (stdin inherited for passwords/host keys; last stdout line is `{"flocode":1,version,port,token,projectId,root,name}`), free local port (prefers the remote one), `ssh -N -o ExitOnForwardFailure=yes -L lp:127.0.0.1:rp`, waits for `/api/health`; `close()` kills the tunnel + `-O exit`. `FLOCODE_SSH` overrides the ssh binary (tests use a fake ssh). `sshTunnelHint(port)` from `SSH_CONNECTION`.
- CLI: non-TTY `flocode [dir]` prints the project + link instead of the TUI. Browser is opened only with `flocode web --open` (the user's flow is clicking the printed link).

### CLI
```
flocode [dir]                 terminal UI (alias: tui); non-TTY → prints a web link
flocode web [dir] [--open]    one-time link to the web graph
flocode connect <host> [dir]  SSH: handshake + tunnel + local TUI (--web, --ssh "<args>", --remote-cmd)
flocode mcp | mcp install [--client claude|codex] | mcp on|off | mcp --stdio [dir]
flocode ai [setup|on|off]     (flocode setup = ai setup)
flocode status | stop | serve | token | handshake [dir] (internal, used by connect)
--container | --ide  --port <n>  --host <addr>  --url <u> --token <t>  --no-ai  --no-setup
```
Env: `FLOCODE_HOME` (data dir, default `~/.flocode`), `FLOCODE_URL`, `FLOCODE_TOKEN`.

## 4. Architecture

```
web app ──WS JSON-RPC (/rpc?token=)──┐
TUI ──────WS JSON-RPC───────────────►│ flocode daemon (one per user, default port 7420)
MCP clients ──HTTP /mcp/<projectId>──►│  Hub → Projects → Indexer (tree-sitter facts → linker) → Graph
OTel ──HTTP /otlp/...───────────────►│  SQLite per project (node:sqlite): facts, graph, summaries,
                                      │  edits, sessions, runtime_nodes/edges, annotations
                                      │  Agents: Claude Agent SDK → claude · Codex SDK → codex
                                      │  Containers: docker/podman CLI
```
- HTTP also serves the built web app and `/api/health`. MCP endpoint is stateless streamable HTTP (JSON response).
- Indexer: per-file facts (defs/calls/imports/strings/envs) cached by key `${EXTRACTOR_VERSION}:${sha1}`; global linker builds graph; `fs.watch` recursive + 300 ms debounce re-extracts only changed files. Uses `git ls-files` or a walk with `DEFAULT_IGNORE`. Parse failure → empty facts for that file.
- ~50-file project indexes in ~0.35 s.

### Repo layout (npm workspaces)
```
package.json            root: name flocode, bin dist/cli.js, deps = runtime deps of the bundle
scripts/build.mjs       tsc -b protocol/tui/daemon → web build → esbuild bundle daemon/src/cli.ts → dist/cli.js
                        (third-party deps external; @openai/codex-sdk external) → copy packages/web/dist → dist/web
packages/protocol       types.ts (GraphNode/Edge, NodeDetail, Flow, ProjectSettings, AgentEvent, EditProposal,
                        ContainerStatus…), rpc.ts (Methods/Notifications maps, RpcError), client.ts (NxClient WS),
                        view.ts (KIND_GLYPH, formatFlow…)
packages/daemon/src     cli.ts, config.ts, server.ts, hub.ts (all RPC handlers), project.ts, store.ts, query.ts
                        (GraphIndex: search/callers/callees/tests/flow), runtime.ts, container.ts,
                        indexer/{languages,extract,link,index}.ts, agent/{provider,claude,codex,tools,mcp,sessions}.ts,
                        test/{indexer,daemon}.test.ts
packages/web            Vite 8 + React 19 + @xyflow/react v13 + elkjs + CodeMirror 6 (@uiw/react-codemirror) + zustand;
                        src/{App,store,graphView,main}.tsx/ts, components/{GraphCanvas,Sidebar,Inspector,AgentPanel,
                        EditsPanel,RunPanel,TopBar,StatusBar,ActivityBar,Palette,Markdown}.tsx, styles.css (plain CSS)
packages/tui            Ink: app.tsx (tabs), index.tsx (runTui, alternate screen)
```

### RPC methods (packages/protocol/src/rpc.ts)
`daemon.info; projects.list/add/remove/update; index.rebuild; graph.get/search; node.inspect/summarize; flow.trace; graph.annotate; file.read/write; agent.start/send/interrupt/list/get/close; edits.list/approve/reject; container.status/start/stop/exec/runApp/stopApp/logs; runtime.get/clear`. Notifications include `project.updated`, `container.updated`, `runtime.updated`, agent events.

## 5. Build / run / test (critical quirks)

- **Node is not on PATH on the user's machine**: `export PATH=$HOME/.local/share/redrabbit/node/bin:$PATH` (Node v24).
- **Daemon must run with `node --liftoff-only`** — tree-sitter grammar WASM makes V8 TurboFan OOM (~4 GB Zone). Setting it at runtime via `v8.setFlagsFromString` does NOT work; the CLI spawns/re-execs with the flag.
- `FLOCODE_HOME` must be set **before** `config.ts` is imported (scripts that set it after imports write to the real `~/.flocode`).
- Commands:
  ```
  npm install
  npm run build        # → dist/cli.js + dist/web
  npm test             # 12 node:test tests (indexer 6, daemon 6: auth, cross-lang graph, edits/conflict/safety, MCP, OTLP, container)
  npm run typecheck
  npm run dev:web      # Vite, proxies to daemon on :7420 (or FLOCODE_DAEMON)
  npm i -g .           # local global install
  ```
- Daemon test script: `tsc -b && node --liftoff-only --test --test-reporter=spec 'dist/test/*.test.js'` (glob, not directory).
- **Bump `EXTRACTOR_VERSION`** (`packages/daemon/src/indexer/index.ts`, currently 3) whenever extraction output changes, or cached facts hide the change.
- React Flow v13 has no `colorMode` prop.
- UI verification: headless Chromium via `playwright-core` in the session scratchpad; needs `libasound` extracted from `apt-get download libasound2t64` + `LD_LIBRARY_PATH`. (Scratchpad is temporary; may need to recreate.)

## 6. Verification status

Verified:
- Indexing on real repos: `~/projects/redrabbit-ai` (46 files) and `~/projects/nord-watch-re` (164 files). Trace of `/v1/audio/speech` in redrabbit-ai follows TS gateway → PriorityQueue → Python TTS service.
- Real Claude agent turn through the daemon (graph tools, highlight, annotate; ~$0.24).
- Web UI screenshots (map, inspector, flow, agent, edits); TUI in a pseudo-terminal.
- `npm pack` (~1.3 MB, 125 files) + global install into a scratch prefix, run from another project.
- 2026-11-28 terminal-first update: **23/23 tests** (new: MCP switch independent of AI + `--no-ai` lock; web links single-use with context; `mcp --stdio` end-to-end via the built CLI; `connect` handshake + tunnel through a fake ssh; TUI pipeline/command parser). TUI driven in a pty on redrabbit-ai under the offline netguard: neighbourhood view, `/trace` → pipeline, `w` notice with ssh hint. Web: a `w` link opened in headless Chromium lands on the same node with the "what leads to" flow, token absent from the address bar, reused link refused, 0 outbound requests.
- 18/18 tests and typecheck pass (6 added 2026-11-28: no-AI daemon, manual vs agent links, key storage/redaction/loopback/host-binding, scripted sloppy small model through the OpenAI loop, the switch, `--no-ai` lock + env-key stripping).
- 2026-11-28 offline check: daemon + CLI + TUI run under a Node preload that blocks/logs every non-loopback socket/DNS (`unshare -n` is blocked by AppArmor here); web app driven in headless Chromium with all non-localhost requests aborted. Zero outbound attempts, no-AI and AI-via-localhost flows. Bundle scan: no CDN/font/remote assets.
- 2026-11-28 real **Claude Haiku 5.5** turn via `claude` CLI on redrabbit-ai: 7 tool calls, 0 tool errors, correct trace, $0.006; summary OK.

Not verified:
- **Container mode** (no Docker/Podman on this laptop).
- **`flocode connect` against a real SSH server** (only a fake ssh in tests) and `flocode mcp install` against real Claude Code/Codex configs (Codex path covered by code only; `claude mcp add` not run, to avoid changing the user's real config).
- **Codex provider** (needs `codex` CLI + `npm i -g @openai/codex-sdk`), so small ChatGPT models are untested.
- OpenAI-compatible provider against a real hosted API (only a local scripted stand-in so far).

## 7. Known limits / open issues

- Static analysis can't see dynamic dispatch, DI or message queues (use `graph_annotate`).
- Two services serving the same path (e.g. `/health`) → a request links to all of them.
- OTLP ingest is JSON only (415 for protobuf).
- Nothing is committed yet (repo `git init`'d on `master`, no remote). Ask before committing/pushing.
- Not published to npm; name availability of `flocode` on npm not checked.
- License: MIT (chosen by the agent; user may change).

## 8. Ideas discussed but NOT approved (don't implement unless asked)

- (Implemented 2026-11-28: neighbourhood view, flow pipeline, status bar, command bar, `w` web link.) Still not approved from the workspace redesign: focus rail, inline edits with graph-derived impact summary, `/overview`, agent step timeline, run/test/logs pane, session "what changed" graph diff. Full graph in Ink remains out (requirement #3).
- **Local command execution in IDE mode** (`/run`, `/test`, agent-proposed commands with approval). Declined for now.
- **install.sh distribution**: recommended as a secondary channel after npm — release tarball with pinned Node + dist + deps into `~/.flocode/app`, launcher in `~/.local/bin` adding `--liftoff-only`, checksum verification; needs GitHub Releases (no remote yet). Single-binary (Node SEA/Bun) judged risky (WASM assets, node:sqlite, V8 flag).

## 9. Marketing website (separate project)

- Location: `~/projects/nxcode-site` (Astro 7, static; separate git init, nothing committed). Domain: **nxcode.parikshithv.in** (`site` set in `astro.config.mjs`). Not deployed.
- User rules: content short and to the point, **no technical specifics** about the project; design inspired by graphite.com's feel (dark, glow, scroll-driven) **without copying content or logo**; as creative as possible in design and interactions.
- Components (`src/components/`): `Nav` (floating, condenses on scroll), `Logo`, `HeroGraph` (canvas flow map: particles, hover-lights path, click burst, drag), `ProductMock` (3D-tilted app window flattening on scroll), `Features` (sticky scroll story, 6 animated scenes), `Terminal` (self-typing session + "any stack" marquee), `GetStarted` (steps + copy button), `Footer` (cursor-lit outline wordmark). Layout `src/layouts/Base.astro` (Geist fonts self-hosted via @fontsource, global styles, cursor glow, reveal-on-scroll). Dark only; reduced-motion respected.
- Site shows `npm i -g flocode`, which only works after npm publish.
- Run: `npm run dev` / `npm run build` → `dist/`; deploy to any static host + CNAME `nxcode`.

## 10. Related user context

- User's machine: i5-8265U, 16 GB RAM, MX250, Ubuntu 24.04; no Docker/Podman installed.
- Other projects used as test subjects: `~/projects/redrabbit-ai` (in-house TTS + judge service; TS gateway + Python), `~/projects/nord-watch-re`. Don't modify them while testing (the one test edit on redrabbit-ai was rejected; repo unchanged).
- User email/personal details are private — never send them to external services.
