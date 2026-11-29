import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Commit, EdgeKind, Flow, FlowStep, Graph, GraphEdge, GraphNode, NodeRef } from '@flocode/protocol';

const run = promisify(execFile);

export const FLOW_KINDS: EdgeKind[] = ['calls', 'http', 'serves', 'queries', 'reads_env', 'external', 'annotated'];

/** Adjacency-indexed view over a graph snapshot. Rebuilt on every re-index. */
export class GraphIndex {
  readonly byId = new Map<string, GraphNode>();
  readonly out = new Map<string, GraphEdge[]>();
  readonly in = new Map<string, GraphEdge[]>();

  constructor(readonly graph: Graph) {
    for (const n of graph.nodes) this.byId.set(n.id, n);
    for (const e of graph.edges) {
      (this.out.get(e.from) ?? this.out.set(e.from, []).get(e.from)!).push(e);
      (this.in.get(e.to) ?? this.in.set(e.to, []).get(e.to)!).push(e);
    }
  }

  ref(id: string, e?: GraphEdge): NodeRef {
    const n = this.byId.get(id);
    return {
      id,
      kind: n?.kind ?? 'function',
      name: n?.name ?? id,
      file: e?.file ?? n?.file,
      line: e?.line ?? n?.startLine,
      edgeKind: e?.kind,
      label: e?.label,
      confidence: e?.confidence !== undefined && e.confidence < 1 ? e.confidence : undefined,
      judged: e?.judged,
      defFile: e && ((e.confidence ?? 1) < 1 || e.judged) ? n?.file : undefined,
    };
  }

  search(query: string, limit = 30): GraphNode[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const scored: [number, GraphNode][] = [];
    for (const n of this.graph.nodes) {
      const name = n.name.toLowerCase();
      const file = (n.file ?? '').toLowerCase();
      let s = 0;
      if (name === q) s = 100;
      else if (name.startsWith(q)) s = 80;
      else if (name.includes(q)) s = 60;
      else if (file.includes(q)) s = 30;
      else if (fuzzy(name, q)) s = 15;
      if (!s) continue;
      if (n.kind === 'dir') s -= 10;
      if (n.test) s -= 5;
      if (n.kind === 'route' || n.kind === 'function' || n.kind === 'method') s += 3;
      scored.push([s, n]);
    }
    scored.sort((a, b) => b[0] - a[0] || a[1].name.length - b[1].name.length);
    return scored.slice(0, limit).map((x) => x[1]);
  }

  callers(id: string): NodeRef[] {
    return (this.in.get(id) ?? []).filter((e) => e.kind !== 'contains').map((e) => this.ref(e.from, e));
  }

  callees(id: string): NodeRef[] {
    return (this.out.get(id) ?? []).filter((e) => e.kind !== 'contains').map((e) => this.ref(e.to, e));
  }

  children(id: string): NodeRef[] {
    return (this.out.get(id) ?? []).filter((e) => e.kind === 'contains').map((e) => this.ref(e.to));
  }

  /** test symbols that reach this node through calls (up to 5 hops) */
  tests(id: string): NodeRef[] {
    const seen = new Set([id]);
    const found: NodeRef[] = [];
    let frontier = [id];
    for (let d = 0; d < 5 && frontier.length; d++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const e of this.in.get(cur) ?? []) {
          if (!FLOW_KINDS.includes(e.kind) || seen.has(e.from)) continue;
          seen.add(e.from);
          const n = this.byId.get(e.from);
          if (n?.test) found.push(this.ref(e.from));
          else next.push(e.from);
        }
      }
      frontier = next;
    }
    return found.slice(0, 30);
  }

  /** BFS along data/control edges from an entry point */
  flow(entry: string, direction: 'down' | 'up' = 'down', maxDepth = 6, maxNodes = 120): Flow {
    const steps: FlowStep[] = [];
    const nodeIds = new Set([entry]);
    const edgeIds = new Set<string>();
    const visit = (id: string, depth: number) => {
      if (depth > maxDepth || nodeIds.size >= maxNodes) return;
      const list = direction === 'down' ? this.out.get(id) : this.in.get(id);
      const sorted = [...(list ?? [])].filter((e) => FLOW_KINDS.includes(e.kind)).sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
      for (const e of sorted) {
        const next = direction === 'down' ? e.to : e.from;
        edgeIds.add(e.id);
        if (nodeIds.has(next)) continue;
        nodeIds.add(next);
        steps.push({ depth, node: this.ref(next), via: { kind: e.kind, label: e.label } });
        visit(next, depth + 1);
      }
    };
    visit(entry, 1);
    return { entry: this.ref(entry), steps, nodeIds: [...nodeIds], edgeIds: [...edgeIds] };
  }
}

function fuzzy(s: string, q: string): boolean {
  let i = 0;
  for (const ch of s) if (ch === q[i]) i++;
  return i === q.length;
}

export function readSource(root: string, n: GraphNode, contextLines = 0): string | undefined {
  if (!n.file || n.kind === 'dir') return undefined;
  try {
    const text = fs.readFileSync(path.join(root, n.file), 'utf8');
    if (n.kind === 'file') return text.length > 200_000 ? text.slice(0, 200_000) + '\n…(truncated)' : text;
    const lines = text.split('\n');
    const start = Math.max(0, (n.startLine ?? 1) - 1 - contextLines);
    const end = Math.min(lines.length, (n.endLine ?? n.startLine ?? 1) + contextLines);
    const out = lines.slice(start, end).join('\n');
    return out.length > 60_000 ? out.slice(0, 60_000) + '\n…(truncated)' : out;
  } catch {
    return undefined;
  }
}

export async function gitHistory(root: string, n: GraphNode): Promise<Commit[]> {
  if (!n.file) return [];
  const args = ['log', '-n', '10', '--format=%h%x1f%an%x1f%ad%x1f%s', '--date=short'];
  if (n.startLine && n.endLine && n.kind !== 'file' && n.kind !== 'dir') {
    args.push('--no-patch', `-L${n.startLine},${n.endLine}:${n.file}`);
  } else args.push('--', n.file);
  try {
    const { stdout } = await run('git', args, { cwd: root, timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    return stdout
      .split('\n')
      .filter((l) => l.includes('\x1f'))
      .map((l) => {
        const [hash, author, date, subject] = l.split('\x1f');
        return { hash, author, date, subject };
      });
  } catch {
    return [];
  }
}
