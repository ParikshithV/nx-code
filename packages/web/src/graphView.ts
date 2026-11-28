import ELK from 'elkjs/lib/elk.bundled.js';
import { BOUNDARY_KINDS, type EdgeKind, type Graph, type GraphNode, type NodeKind } from '@flocode/protocol';
import type { Focus } from './store';

export interface ViewNode {
  id: string;
  node: GraphNode;
  expandable: boolean;
  expanded: boolean;
  childCount: number;
  width: number;
  height: number;
}

export interface ViewEdge {
  id: string;
  from: string;
  to: string;
  kinds: EdgeKind[];
  count: number;
  labels: string[];
  minConfidence: number;
  /** ids of the underlying graph edges */
  members: string[];
}

export const KIND_PRIORITY: EdgeKind[] = ['http', 'serves', 'queries', 'external', 'reads_env', 'annotated', 'calls', 'imports', 'contains'];
export const MAX_VISIBLE = 450;

const GROUP_NAME: Record<string, string> = { route: 'route', table: 'table', env: 'env var', external: 'external service' };
export const groupId = (kind: NodeKind) => `group:${kind}`;
/** groups with few members start open */
export const GROUP_OPEN_MAX = 6;

export function dominantKind(kinds: EdgeKind[]): EdgeKind {
  for (const k of KIND_PRIORITY) if (kinds.includes(k)) return k;
  return kinds[0] ?? 'calls';
}

function sizeOf(n: GraphNode): { width: number; height: number } {
  // icon tile + name (mono ~7.2px/char) + room for the expand chevron / badge
  const label = n.name.length;
  return { width: Math.round(Math.min(280, Math.max(150, label * 7.2 + 84))), height: 52 };
}

interface Opts {
  expanded: Set<string>;
  focus?: Focus;
  showTests: boolean;
  showImports: boolean;
}

/**
 * Collapses the full graph to what the user has expanded: every node is drawn
 * as its nearest visible ancestor and edges between those are aggregated.
 * Boundary nodes (routes, tables, env, external) are always visible.
 */
export function computeView(g: Graph, o: Opts): { nodes: ViewNode[]; edges: ViewEdge[]; truncated: number } {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const children = new Map<string, string[]>();
  for (const e of g.edges) if (e.kind === 'contains') (children.get(e.from) ?? children.set(e.from, []).get(e.from)!).push(e.to);
  const hidden = (n: GraphNode) => !o.showTests && !!n.test;

  const visible = new Set<string>();
  if (o.focus) {
    for (const id of o.focus.nodeIds) if (byId.has(id)) visible.add(id);
  } else {
    const walk = (id: string) => {
      const n = byId.get(id);
      if (!n || hidden(n)) return;
      if (o.expanded.has(id) && (children.get(id)?.length ?? 0) > 0) for (const c of children.get(id)!) walk(c);
      else visible.add(id);
    };
    if (byId.has('dir:.')) walk('dir:.');
    // boundary nodes: one group node per kind until the group is opened
    for (const kind of BOUNDARY_KINDS) {
      const members = g.nodes.filter((n) => n.kind === kind);
      if (!members.length) continue;
      const gid = groupId(kind);
      if (o.expanded.has(gid)) for (const n of members) visible.add(n.id);
      else {
        const gn: GraphNode = { id: gid, kind, name: `${members.length} ${GROUP_NAME[kind]}${members.length === 1 ? '' : 's'}`, meta: { group: true } };
        byId.set(gid, gn);
        for (const n of members) byId.set(n.id, { ...n, parent: gid });
        children.set(gid, members.map((n) => n.id));
        visible.add(gid);
      }
    }
  }

  const rep = (id: string): string | undefined => {
    let cur: string | undefined = id;
    for (let i = 0; cur && i < 40; i++) {
      if (visible.has(cur)) return cur;
      cur = byId.get(cur)?.parent;
    }
    return undefined;
  };

  const agg = new Map<string, ViewEdge>();
  const focusEdges = o.focus?.edgeIds ? new Set(o.focus.edgeIds) : undefined;
  for (const e of g.edges) {
    if (e.kind === 'contains') continue;
    if (e.kind === 'imports' && !o.showImports) continue;
    if (focusEdges && !focusEdges.has(e.id) && o.focus?.kind === 'flow') continue;
    const fromN = byId.get(e.from);
    const toN = byId.get(e.to);
    if (!fromN || !toN || hidden(fromN) || hidden(toN)) continue;
    const a = o.focus ? (visible.has(e.from) ? e.from : undefined) : rep(e.from);
    const b = o.focus ? (visible.has(e.to) ? e.to : undefined) : rep(e.to);
    if (!a || !b || a === b) continue;
    const key = `${a}->${b}`;
    let v = agg.get(key);
    if (!v) agg.set(key, (v = { id: key, from: a, to: b, kinds: [], count: 0, labels: [], minConfidence: 1, members: [] }));
    v.count++;
    if (!v.kinds.includes(e.kind)) v.kinds.push(e.kind);
    if (e.label && v.labels.length < 4 && !v.labels.includes(e.label)) v.labels.push(e.label);
    v.minConfidence = Math.min(v.minConfidence, e.confidence ?? 1);
    if (v.members.length < 50) v.members.push(e.id);
  }

  // boundary nodes nobody connects to only add noise
  const connected = new Set<string>();
  for (const e of agg.values()) {
    connected.add(e.from);
    connected.add(e.to);
  }
  let ids = [...visible].filter((id) => !BOUNDARY_KINDS.includes(byId.get(id)!.kind) || connected.has(id) || o.focus);
  if (!ids.some((id) => !BOUNDARY_KINDS.includes(byId.get(id)!.kind))) ids = [...visible];
  let truncated = 0;
  if (ids.length > MAX_VISIBLE) {
    // keep the most connected nodes
    const degree = new Map<string, number>();
    for (const e of agg.values()) {
      degree.set(e.from, (degree.get(e.from) ?? 0) + e.count);
      degree.set(e.to, (degree.get(e.to) ?? 0) + e.count);
    }
    ids.sort((x, y) => (degree.get(y) ?? 0) - (degree.get(x) ?? 0));
    truncated = ids.length - MAX_VISIBLE;
    ids = ids.slice(0, MAX_VISIBLE);
  }
  const keep = new Set(ids);
  const nodes: ViewNode[] = ids.map((id) => {
    const n = byId.get(id)!;
    const kids = (children.get(id) ?? []).filter((c) => !hidden(byId.get(c)!));
    return { id, node: n, expandable: kids.length > 0, expanded: o.expanded.has(id), childCount: kids.length, ...sizeOf(n) };
  });
  const edges = [...agg.values()].filter((e) => keep.has(e.from) && keep.has(e.to));
  return { nodes, edges, truncated };
}

const elk = new ELK();

export async function layout(allNodes: ViewNode[], edges: ViewEdge[]): Promise<Map<string, { x: number; y: number }>> {
  // nodes without any edge go into a compact grid under the connected graph
  const linked = new Set<string>();
  for (const e of edges) {
    linked.add(e.from);
    linked.add(e.to);
  }
  const nodes = allNodes.filter((n) => linked.has(n.id));
  const lonely = allNodes.filter((n) => !linked.has(n.id));
  const res = await elk.layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.layered.spacing.nodeNodeBetweenLayers': '110',
      'elk.layered.spacing.edgeNodeBetweenLayers': '30',
      'elk.spacing.nodeNode': '26',
      'elk.spacing.componentComponent': '60',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.separateConnectedComponents': 'true',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    },
    children: nodes.map((n) => ({ id: n.id, width: n.width, height: n.height })),
    edges: edges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  });
  const pos = new Map<string, { x: number; y: number }>();
  let maxX = 0;
  let maxY = 0;
  for (const c of res.children ?? []) {
    pos.set(c.id, { x: c.x ?? 0, y: c.y ?? 0 });
    maxX = Math.max(maxX, (c.x ?? 0) + (c.width ?? 0));
    maxY = Math.max(maxY, (c.y ?? 0) + (c.height ?? 0));
  }
  if (lonely.length) {
    const colW = 260;
    const cols = Math.max(3, Math.floor(Math.max(maxX, 1200) / colW));
    const top = nodes.length ? maxY + 80 : 0;
    lonely.forEach((n, i) => pos.set(n.id, { x: (i % cols) * colW, y: top + Math.floor(i / cols) * 72 }));
  }
  return pos;
}

export const KIND_COLOR: Record<NodeKind, string> = {
  dir: '#8c9794',
  file: '#b3bcba',
  class: '#fbbf24',
  function: '#60a5fa',
  method: '#818cf8',
  route: '#a78bfa',
  table: '#fb923c',
  env: '#5eead4',
  external: '#86d07a',
};

export const EDGE_COLOR: Record<EdgeKind, string> = {
  http: '#a78bfa',
  serves: '#a78bfa',
  queries: '#fb923c',
  external: '#86d07a',
  reads_env: '#5eead4',
  annotated: '#fbbf24',
  calls: '#56615e',
  imports: '#3a4240',
  contains: '#2a3033',
};

export const KIND_LABEL: Record<NodeKind, string> = {
  dir: 'folder',
  file: 'file',
  class: 'class',
  function: 'function',
  method: 'method',
  route: 'route',
  table: 'table',
  env: 'env var',
  external: 'service',
};
