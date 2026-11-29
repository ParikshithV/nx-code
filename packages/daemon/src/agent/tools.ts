import { z } from 'zod';
import { BOUNDARY_KINDS, explanationLines, formatFlow, refLabel, ROLES, truncate, type GraphNode, type NodeRef } from '@flocode/protocol';
import type { Hub } from '../hub.js';
import type { Project } from '../project.js';

export interface ToolCtx {
  hub: Hub;
  project: Project;
  sessionId?: string;
}

export interface NxTool {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  run(ctx: ToolCtx, args: Record<string, unknown>): Promise<string> | string;
}

// ---- forgiving argument handling: smaller models send "6" for 6, a string for a list, or a bare name for an id ----

const num = (min: number, max: number) => z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v)) ? Number(v) : v), z.number().int().min(min).max(max));
const bool = () => z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());
const list = (max: number) => z.preprocess((v) => (typeof v === 'string' ? v.split(/[\s,]+/).filter(Boolean) : v), z.array(z.string()).min(1).max(max));
const direction = () =>
  z.preprocess((v) => {
    const s = String(v ?? '').toLowerCase();
    return /^(up|in|caller|callers|upstream|incoming|backward)/.test(s) ? 'up' : s ? 'down' : undefined;
  }, z.enum(['down', 'up']));

/**
 * Accepts an exact node id, an id wrapped in {braces} or quotes, or a plain
 * name/path when it identifies one node. Otherwise explains with candidates,
 * so the model can retry with a real id.
 */
export function resolveNode(project: Project, raw: unknown): string {
  const gi = project.index;
  const id = String(raw ?? '')
    .trim()
    .replace(/^[{"'`]+|[}"'`]+$/g, '');
  if (!id) throw new Error('nodeId is required. Get ids from graph_search or graph_overview.');
  if (gi.byId.has(id)) return id;
  for (const prefix of ['sym:', 'file:', 'route:', 'table:', 'env:', 'ext:', 'dir:']) if (gi.byId.has(prefix + id)) return prefix + id;
  const bare = id.replace(/^(sym|file|route|table|env|ext|dir):/, '');
  const hits = gi.search(bare.split(/[#/]/).pop() || bare, 8);
  const exact = hits.filter((n) => n.name === bare || n.id.endsWith(bare) || n.name.endsWith(`.${bare}`));
  if (exact.length === 1) return exact[0].id;
  const cands = (exact.length ? exact : hits).slice(0, 6).map((n) => `${n.id}`);
  throw new Error(`No node "${id}".${cands.length ? ` Did you mean one of: ${cands.join(', ')}?` : ' Use graph_search to find the id.'}`);
}

const refs = (list: NodeRef[], max = 40) =>
  list.length
    ? list
        .slice(0, max)
        .map((r) => `  ${r.edgeKind ? `[${r.edgeKind}] ` : ''}${refLabel(r)}  {${r.id}}${r.label ? `  data: ${truncate(r.label, 100)}` : ''}`)
        .join('\n') + (list.length > max ? `\n  …${list.length - max} more` : '')
    : '  (none)';

/**
 * Graph tools exposed to every agent (Claude, Codex, or any MCP client).
 * Node ids look like  sym:path/file.ts#Class.method,  file:path,  route:/api/x,
 * table:users,  env:API_KEY,  ext:api.example.com.
 */
export const FLOCODE_TOOLS: NxTool[] = [
  {
    name: 'graph_overview',
    description:
      'Overview of the project graph: languages, top-level directories, and every boundary node (HTTP routes, DB tables, env vars, external hosts). Start here to orient yourself.',
    shape: {},
    run({ project }) {
      const gi = project.index;
      const g = gi.graph;
      const dirs = g.nodes.filter((n) => n.kind === 'dir' && n.parent === 'dir:.');
      const lines = [
        `Project ${project.info.name} at ${project.root} (mode: ${project.info.settings.mode})`,
        `${g.stats.files} files, ${g.stats.nodes} nodes, ${g.stats.edges} edges. Languages: ${Object.entries(g.stats.languages)
          .map(([k, v]) => `${k}:${v}`)
          .join(', ')}`,
        '',
        'Top-level directories:',
        ...dirs.map((d) => `  ${d.name}  {${d.id}}  ${gi.children(d.id).length} entries`),
      ];
      for (const kind of BOUNDARY_KINDS) {
        const ns = g.nodes.filter((n) => n.kind === kind);
        if (!ns.length) continue;
        lines.push('', `${kind} nodes (${ns.length}):`);
        for (const n of ns.slice(0, 60)) {
          const inc = (gi.in.get(n.id) ?? []).length;
          const out = (gi.out.get(n.id) ?? []).filter((e) => e.kind === 'serves').length;
          const methods = (n.meta?.methods as string[] | undefined)?.join(',') ?? '';
          lines.push(`  ${n.name} ${methods}  {${n.id}}  used by ${inc}${kind === 'route' ? `, handlers ${out}` : ''}`);
        }
      }
      return lines.join('\n');
    },
  },
  {
    name: 'graph_search',
    description: 'Find nodes (functions, classes, files, routes, tables, env vars) by name or path, or by a short description ("where sessions are saved"). Returns node ids for the other tools.',
    shape: { query: z.string().describe('name, partial name, path fragment, or a few words describing it'), limit: num(1, 100).optional() },
    async run({ project }, a) {
      const limit = (a.limit as number) ?? 25;
      const r = await project.smartSearch(String(a.query), limit);
      const line = (n: GraphNode) => `${refLabel(n)}  {${n.id}}${n.signature ? `  ${truncate(n.signature, 80)}` : ''}${r.scores?.[n.id] !== undefined ? `  (likely match ${Math.round(r.scores[n.id] * 100)}%)` : ''}`;
      return r.nodes.length ? r.nodes.map(line).join('\n') : 'No matches.';
    },
  },
  {
    name: 'node_inspect',
    description:
      'Everything about one node: signature, source, incoming edges (callers, requests, handlers), outgoing edges (calls, HTTP requests, queries, env reads) with the data passed, tests that reach it, cached summary and runtime stats.',
    shape: { nodeId: z.string().describe('node id from graph_search, e.g. sym:src/app.ts#main'), includeSource: bool().optional().describe('default true') },
    async run({ project }, a) {
      const d = await project.inspect(resolveNode(project, a.nodeId));
      const n = d.node;
      const out = [
        `${n.kind} ${n.name}${n.file ? `  ${n.file}:${n.startLine ?? 1}-${n.endLine ?? ''}` : ''}${n.test ? '  (test)' : ''}`,
        n.signature ? `signature: ${n.signature}` : '',
        n.meta && Object.keys(n.meta).length ? `meta: ${JSON.stringify(n.meta)}` : '',
        d.summary ? `summary${d.summary.stale ? ' (stale: code changed since)' : ''}:\n${explanationLines(d.summary.text).join('\n')}` : '',
        d.role ? `role (automatic guess, ${Math.round(d.role.p * 100)}%): ${ROLES[d.role.id].label}` : '',
        d.suggestions?.length
          ? `possible runtime links (automatic guesses, not verified; they share a string):\n${d.suggestions.map((x) => `  ${x.from === n.id ? `→ ${x.toName} {${x.to}}` : `← ${x.fromName} {${x.from}}`} via "${x.value}" ${Math.round(x.p * 100)}%`).join('\n')}`
          : '',
        d.runtime ? `runtime: ${d.runtime.count} calls, ${d.runtime.errors} errors, avg ${d.runtime.avgMs.toFixed(1)}ms, p95 ${d.runtime.p95Ms.toFixed(1)}ms` : '',
        `incoming:\n${refs(d.callers)}`,
        `outgoing:\n${refs(d.callees)}`,
        d.children.length ? `contains:\n${refs(d.children, 60)}` : '',
        d.tests.length ? `tests:\n${refs(d.tests)}` : '',
        a.includeSource !== false && d.source && n.kind !== 'file' ? `source:\n${d.source.slice(0, 12_000)}` : '',
      ];
      return out.filter(Boolean).join('\n');
    },
  },
  {
    name: 'file_read',
    description: 'Read a project file (or a line range of it). Paths are project-relative, as shown in node results.',
    shape: {
      path: z.string(),
      startLine: num(1, 1_000_000).optional(),
      endLine: num(1, 1_000_000).optional(),
    },
    run({ project }, a) {
      const rel = String(a.path).replace(/:(\d+)(-\d+)?$/, '');
      const { content } = project.readFile(rel);
      const all = content.split('\n');
      const start = Math.max(1, (a.startLine as number) ?? 1);
      const end = Math.min(all.length, (a.endLine as number) ?? start + 399, start + 799);
      const body = all
        .slice(start - 1, end)
        .map((l, i) => `${String(start + i).padStart(5)}  ${l}`)
        .join('\n');
      return `${rel} lines ${start}-${end} of ${all.length}\n${body}${end < all.length ? `\n… (more: call again with startLine ${end + 1})` : ''}`;
    },
  },
  {
    name: 'flow_trace',
    description:
      'Trace how control and data flow from a node: "down" follows calls → HTTP routes → handlers → DB/env/external; "up" finds what leads to the node. Use it to answer "what happens when…" questions.',
    shape: {
      nodeId: z.string(),
      direction: direction().optional().describe('"down" (default) or "up"'),
      depth: num(1, 12).optional(),
    },
    run({ project, hub, sessionId }, a) {
      const f = project.index.flow(resolveNode(project, a.nodeId), (a.direction as 'down' | 'up') ?? 'down', (a.depth as number) ?? 6);
      if (sessionId) hub.sessions.emit(sessionId, { type: 'highlight', nodeIds: f.nodeIds, note: `flow from ${f.entry.name}` });
      return formatFlow(f) + `\n\n(${f.nodeIds.length} nodes)`;
    },
  },
  {
    name: 'ui_highlight',
    description:
      "Highlight nodes in the developer's graph view (web IDE) to show them what you are talking about. Call it when you explain a path or point at specific code.",
    shape: { nodeIds: list(200), note: z.string().optional() },
    run({ hub, sessionId, project }, a) {
      const ids: string[] = [];
      const missed: string[] = [];
      for (const raw of a.nodeIds as string[]) {
        try {
          ids.push(resolveNode(project, raw));
        } catch {
          missed.push(raw);
        }
      }
      if (sessionId) hub.sessions.emit(sessionId, { type: 'highlight', nodeIds: ids, note: a.note as string | undefined });
      return `Highlighted ${ids.length} node(s).${missed.length ? ` Unknown: ${missed.join(', ')}` : ''}`;
    },
  },
  {
    name: 'edit_propose',
    description:
      'Propose a code change. Nothing is written until the developer approves it in flocode. kind "replace": old_string must appear exactly once in the file (copy it exactly, with enough context); kind "create": new file with new_string as content. Propose one focused edit per call.',
    shape: {
      path: z.string().describe('project-relative path'),
      kind: z.enum(['replace', 'create']),
      old_string: z.string().optional(),
      new_string: z.string(),
      reason: z.string().describe('one line: why this change'),
    },
    run({ project, hub, sessionId }, a) {
      const e = project.proposeEdit({
        path: String(a.path),
        kind: a.kind as 'replace' | 'create',
        oldString: a.old_string as string | undefined,
        newString: String(a.new_string),
        reason: String(a.reason),
        sessionId,
      });
      if (sessionId) hub.sessions.emit(sessionId, { type: 'edit_proposed', editId: e.id, path: e.path });
      return `Proposed edit ${e.id} to ${e.path}; waiting for the developer to approve or reject it.\n${e.diff.slice(0, 3000)}`;
    },
  },
  {
    name: 'edit_status',
    description: 'Status of edits proposed in this project (pending / applied / rejected / conflict).',
    shape: { status: z.enum(['pending', 'applied', 'rejected', 'conflict']).optional() },
    run({ project }, a) {
      const list = project.store.listEdits().filter((e) => !a.status || e.status === a.status);
      return list.length ? list.slice(0, 30).map((e) => `${e.id} ${e.status} ${e.path} — ${e.reason}${e.error ? ` (${e.error})` : ''}`).join('\n') : 'No edits.';
    },
  },
  {
    name: 'graph_annotate',
    description:
      'Add a relationship the static analysis missed (dynamic dispatch, message queues, config-driven wiring). The edge is kept across re-indexing and shown in the graph.',
    shape: { from: z.string(), to: z.string(), label: z.string() },
    run({ project }, a) {
      const from = resolveNode(project, a.from);
      const to = resolveNode(project, a.to);
      project.store.annotate(from, to, String(a.label).slice(0, 200), 'agent');
      void project.indexer.rebuild();
      return 'Annotation saved; graph is re-linking.';
    },
  },
  {
    name: 'container_exec',
    description:
      "Run a shell command inside this project's container (/workspace is the project). Use it to run tests, builds, or the app. Only available when the project is in container mode.",
    shape: { command: z.string(), timeoutSec: num(1, 1800).optional() },
    async run({ project }, a) {
      if (project.info.settings.mode !== 'container') return 'Container mode is off for this project, so commands cannot be run. Ask the developer to switch the project to container mode.';
      const r = await project.container.exec(String(a.command), ((a.timeoutSec as number) ?? 120) * 1000);
      return `exit ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${(r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : '')).slice(-12_000)}`;
    },
  },
  {
    name: 'runtime_stats',
    description: 'Observed runtime behaviour from OpenTelemetry traces (call counts, latency, errors, sample attributes), per node or for the hottest nodes.',
    shape: { nodeId: z.string().optional() },
    run({ project }, a) {
      const snap = project.runtime.snapshot();
      if (a.nodeId) {
        const s = snap.nodes[resolveNode(project, a.nodeId)];
        return s ? JSON.stringify(s, null, 2) : 'No runtime data for this node yet.';
      }
      const top = Object.entries(snap.nodes)
        .sort((x, y) => y[1].count - x[1].count)
        .slice(0, 25);
      return top.length
        ? top.map(([id, s]) => `${id}  ${s.count} calls, ${s.errors} err, avg ${s.avgMs.toFixed(1)}ms`).join('\n')
        : 'No traces received yet. Point an OpenTelemetry exporter (OTLP/HTTP JSON) at the ingest URL shown in flocode.';
    },
  },
];

export function systemPrompt(project: Project): string {
  const s = project.info.settings;
  // kept short and literal so smaller models (Haiku-class, mini models) follow it reliably
  return `
You are the assistant inside flocode, an IDE that maps a codebase as a graph. Nodes: files, functions, classes, methods, HTTP routes, DB tables, env vars, external hosts. Edges: calls, imports, http (client → route), serves (route → handler), queries, reads_env, annotated — labelled with the data passed.

Project: ${project.info.name} at ${project.root}. Mode: ${s.mode}${s.mode === 'container' ? ' (you can run commands with container_exec)' : ' (you cannot run commands)'}.

Node ids look like: sym:src/app.ts#main, sym:src/db.py#Repo.save, file:src/app.ts, route:/api/users/*, table:users, env:DATABASE_URL, ext:api.stripe.com

Workflow:
1. Find nodes with graph_search (or graph_overview for the big picture). Use the ids it returns.
2. Understand with node_inspect (callers, callees, data, source) and flow_trace (what happens next, or what leads here). Use file_read for other code.
3. When you point at code, call ui_highlight with the node ids so the developer sees them on the graph.
4. You cannot write files. To change code, call edit_propose with a small, exact change; the developer approves or rejects it.
5. If you find a connection the graph is missing (queues, dependency injection, config wiring), record it with graph_annotate.

How to answer (it is read in a narrow side panel, so it must be quick to scan):
- Start with the direct answer in one plain sentence.
- Then, only if needed: up to 6 short bullets, or for "how does X work" a short pseudo-code block in a \`\`\`text fence (if / for each / return, one step per line, nested steps indented). No real code unless asked.
- No preamble, no restating the question, no closing summary. Stay under about 120 words unless asked for more.
- Refer to code as path:line; it becomes a link.
If a tool returns an error, read it and retry with corrected arguments.
`.trim();
}
