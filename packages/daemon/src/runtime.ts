import type { RuntimeEdgeStats, RuntimeNodeStats } from '@flocode/protocol';
import { normalizeRoute } from './indexer/link.js';
import type { GraphIndex } from './query.js';
import type { Store } from './store.js';

/* Minimal OTLP/HTTP JSON shapes (https://opentelemetry.io/docs/specs/otlp/) */
interface AnyValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
}
interface KeyValue {
  key: string;
  value?: AnyValue;
}
interface Span {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: KeyValue[];
  status?: { code?: number | string };
}
export interface OtlpTraces {
  resourceSpans?: { scopeSpans?: { spans?: Span[] }[] }[];
}

const val = (v?: AnyValue) => v?.stringValue ?? (v?.intValue !== undefined ? Number(v.intValue) : (v?.doubleValue ?? v?.boolValue));

/**
 * Runtime overlay: maps OpenTelemetry spans onto graph nodes, by code
 * attributes (code.function/code.filepath), by route (http.route/url.path),
 * by table (db.sql.table / statement), or by span name, and aggregates counts,
 * latency and sample attributes per node and per parent→child edge.
 */
/** A span that matches several functions by name: what a judge needs to pick one. */
export interface AmbiguousSpan {
  /** stable for spans of the same kind (name + code attributes), so one answer covers them all */
  sig: string;
  name: string;
  attributes: Record<string, unknown>;
  candidates: string[];
}

/** Picks the node for an ambiguous span: `hint` answers from memory, `ask` queues the question. */
export interface SpanResolver {
  hint(sig: string): string | null | undefined;
  ask(span: AmbiguousSpan): void;
}

export class RuntimeOverlay {
  nodes: Record<string, RuntimeNodeStats & { durations?: number[] }> = {};
  edges = new Map<string, RuntimeEdgeStats>();
  private flushTimer?: NodeJS.Timeout;
  /** set while Jev is on: resolves spans that match several functions */
  resolver?: SpanResolver;
  /** spans waiting for an answer, replayed once it arrives (bounded) */
  private pending = new Map<string, Span[]>();

  constructor(private store: Store) {
    const r = store.loadRuntime();
    this.nodes = r.nodes;
    for (const e of r.edges) this.edges.set(`${e.from}->${e.to}`, e);
  }

  snapshot() {
    const nodes: Record<string, RuntimeNodeStats> = {};
    for (const [k, v] of Object.entries(this.nodes)) {
      const { durations: _d, ...rest } = v;
      nodes[k] = rest;
    }
    return { nodes, edges: [...this.edges.values()] };
  }

  dispose() {
    clearTimeout(this.flushTimer);
    const snap = this.snapshot();
    if (Object.keys(snap.nodes).length) this.store.saveRuntime(snap.nodes, snap.edges);
  }

  clear() {
    this.nodes = {};
    this.edges.clear();
    this.store.clearRuntime();
  }

  ingest(body: OtlpTraces, gi: GraphIndex | undefined): number {
    if (!gi) return 0;
    const bySpan = new Map<string, string>();
    const spans: Span[] = [];
    for (const rs of body.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) spans.push(s);
    for (const s of spans) {
      const node = this.match(s, gi);
      if (!node || !s.spanId) continue;
      bySpan.set(s.spanId, node);
      const attrs: Record<string, unknown> = {};
      for (const a of s.attributes ?? []) attrs[a.key] = val(a.value);
      const dur = (Number(s.endTimeUnixNano ?? 0) - Number(s.startTimeUnixNano ?? 0)) / 1e6;
      const st = (this.nodes[node] ??= { count: 0, errors: 0, avgMs: 0, p95Ms: 0, lastSeen: 0, samples: [], durations: [] });
      st.count++;
      if (s.status?.code === 2 || s.status?.code === 'STATUS_CODE_ERROR') st.errors++;
      st.avgMs = st.avgMs + (dur - st.avgMs) / st.count;
      st.durations = [...(st.durations ?? []), dur].slice(-200);
      const sorted = [...st.durations].sort((a, b) => a - b);
      st.p95Ms = sorted[Math.floor(sorted.length * 0.95)] ?? dur;
      st.lastSeen = Date.now();
      st.samples = [{ span: s.name, ms: Math.round(dur * 10) / 10, ...attrs }, ...st.samples].slice(0, 5);
    }
    for (const s of spans) {
      if (!s.spanId || !s.parentSpanId) continue;
      const a = bySpan.get(s.parentSpanId);
      const b = bySpan.get(s.spanId);
      if (!a || !b || a === b) continue;
      const k = `${a}->${b}`;
      const e = this.edges.get(k) ?? { from: a, to: b, count: 0 };
      e.count++;
      this.edges.set(k, e);
    }
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      const snap = this.snapshot();
      this.store.saveRuntime(snap.nodes, snap.edges);
    }, 2000);
    return bySpan.size;
  }

  /** An ambiguous span kind was resolved: count the spans that were waiting for it. */
  replay(sig: string, gi: GraphIndex | undefined): number {
    const spans = this.pending.get(sig);
    this.pending.delete(sig);
    if (!spans?.length || !gi) return 0;
    return this.ingest({ resourceSpans: [{ scopeSpans: [{ spans }] }] }, gi);
  }

  /** several candidates: ask the resolver (if any), keep the span until it answers */
  private ambiguous(s: Span, a: Record<string, unknown>, cands: { id: string }[]): string | undefined {
    if (!this.resolver || cands.length < 2 || cands.length > 12) return undefined;
    const ids = cands.map((c) => c.id).sort();
    const attrs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(a)) if (/^(code\.|http\.|url\.|rpc\.|messaging\.|db\.(system|operation|name)|service\.)/.test(k)) attrs[k] = typeof v === 'string' ? v.slice(0, 200) : v;
    const sig = JSON.stringify([s.name ?? '', attrs['code.function.name'] ?? attrs['code.function'] ?? '', attrs['code.file.path'] ?? attrs['code.filepath'] ?? '', attrs['code.namespace'] ?? '', ids]);
    const h = this.resolver.hint(sig);
    if (h) return h;
    if (h === null) return undefined; // asked before: no confident answer
    const q = this.pending.get(sig) ?? (this.pending.size < 200 ? this.pending.set(sig, []).get(sig)! : undefined);
    if (q) {
      if (q.length < 100) q.push(s);
      if (q.length === 1) this.resolver.ask({ sig, name: s.name ?? '', attributes: attrs, candidates: ids });
    }
    return undefined;
  }

  private match(s: Span, gi: GraphIndex): string | undefined {
    const a: Record<string, unknown> = {};
    for (const kv of s.attributes ?? []) a[kv.key] = val(kv.value);
    const fn = (a['code.function.name'] ?? a['code.function']) as string | undefined;
    const file = (a['code.file.path'] ?? a['code.filepath']) as string | undefined;
    if (fn) {
      const short = String(fn).split(/[.:]/).pop()!;
      const cands = gi.graph.nodes.filter((n) => (n.kind === 'function' || n.kind === 'method') && (n.name === short || n.name.endsWith('.' + short)));
      const byFile = file ? cands.find((n) => n.file && String(file).endsWith(n.file)) : undefined;
      if (byFile || cands.length === 1) return (byFile ?? cands[0]).id;
      // several functions with this name: the judge decides (or the span waits for it)
      if (cands.length > 1 && this.resolver) return this.ambiguous(s, a, cands);
    }
    const route = (a['http.route'] ?? a['url.path'] ?? a['http.target']) as string | undefined;
    if (route) {
      const id = `route:${normalizeRoute(String(route))}`;
      if (gi.byId.has(id)) return id;
    }
    const table = (a['db.sql.table'] ?? a['db.collection.name']) as string | undefined;
    if (table && gi.byId.has(`table:${String(table).toLowerCase()}`)) return `table:${String(table).toLowerCase()}`;
    const host = (a['server.address'] ?? a['net.peer.name']) as string | undefined;
    if (host && gi.byId.has(`ext:${String(host).toLowerCase()}`)) return `ext:${String(host).toLowerCase()}`;
    // "GET /users/:id" or a bare function name
    const name = s.name ?? '';
    const rm = /^(?:[A-Z]+\s+)?(\/\S*)$/.exec(name);
    if (rm) {
      const id = `route:${normalizeRoute(rm[1])}`;
      if (gi.byId.has(id)) return id;
    }
    const cands = gi.graph.nodes.filter((n) => (n.kind === 'function' || n.kind === 'method') && (n.name === name || n.name.endsWith('.' + name)));
    return cands.length === 1 ? cands[0].id : this.ambiguous(s, a, cands);
  }
}
