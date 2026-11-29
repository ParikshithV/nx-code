import type { GraphNode } from '@flocode/protocol';
import { readSource } from '../query.js';

/**
 * Candidates for a phrase search ("where are api keys saved"): BM25 over each
 * symbol's name words, doc comment, identifiers in its body and file path, with
 * a few code synonyms. A judge then re-ranks the top of this list; it can only
 * pick what retrieval finds, so recall matters more than order here.
 */

const SYNONYMS: Record<string, string[]> = {
  save: ['write', 'store', 'persist', 'put'],
  store: ['save', 'write', 'persist'],
  write: ['save', 'store', 'put'],
  read: ['load', 'get', 'fetch', 'parse'],
  load: ['read', 'get'],
  get: ['read', 'load', 'fetch'],
  fetch: ['get', 'request', 'load'],
  delete: ['remove', 'rm', 'drop', 'clear'],
  remove: ['delete', 'rm', 'drop', 'strip'],
  start: ['serve', 'launch', 'run', 'boot', 'listen'],
  run: ['start', 'exec', 'execute', 'launch'],
  stop: ['interrupt', 'abort', 'kill', 'cancel'],
  cancel: ['abort', 'interrupt', 'stop'],
  show: ['render', 'draw', 'view', 'display'],
  draw: ['render', 'canvas', 'show'],
  render: ['draw', 'show', 'view'],
  check: ['validate', 'verify', 'review', 'test'],
  validate: ['check', 'verify'],
  review: ['check', 'judge'],
  config: ['settings', 'setup', 'configure', 'options'],
  configure: ['setup', 'settings', 'config'],
  approve: ['apply', 'accept'],
  apply: ['approve', 'accept', 'write'],
  refuse: ['reject', 'deny', 'forbid'],
  machine: ['host', 'remote', 'loopback'],
  settings: ['config', 'setup', 'options'],
  setup: ['configure', 'config', 'init'],
  key: ['secret', 'token', 'apikey'],
  keys: ['secrets', 'tokens'],
  secret: ['key', 'token'],
  error: ['fail', 'exception', 'err'],
  explain: ['summarize', 'summary', 'explanation'],
  explanation: ['summary', 'summarize', 'explain'],
  change: ['edit', 'diff', 'patch'],
  edit: ['change', 'diff', 'patch'],
  diff: ['edit', 'change', 'patch'],
  commit: ['git', 'history', 'log'],
  history: ['git', 'log', 'commits', 'nav'],
  span: ['trace', 'otlp', 'telemetry'],
  spans: ['traces', 'otlp', 'telemetry', 'span'],
  trace: ['span', 'flow', 'otlp'],
  opentelemetry: ['otlp', 'otel', 'span', 'trace'],
  stream: ['chunk', 'sse', 'read'],
  agent: ['session', 'provider', 'turn'],
  ai: ['agent', 'provider', 'model', 'llm'],
  graph: ['node', 'edge', 'map', 'canvas'],
  file: ['path', 'fs'],
  files: ['paths', 'fs', 'file'],
  watch: ['watcher', 'chokidar', 'fsevents'],
  remote: ['ssh', 'tunnel', 'connect'],
  route: ['path', 'endpoint', 'url'],
  path: ['route', 'file'],
  call: ['invoke', 'callee', 'link'],
  wizard: ['setup', 'prompt', 'ask'],
  container: ['docker', 'podman'],
  docker: ['container', 'podman'],
  back: ['nav', 'previous', 'history'],
  previous: ['back', 'nav', 'history'],
  instructions: ['prompt', 'system'],
  prompt: ['instructions', 'system'],
  cache: ['cached', 'memo', 'store'],
  token: ['key', 'secret', 'auth'],
  tab: ['panel', 'view'],
  terminal: ['tui', 'ink', 'cli'],
  browser: ['web', 'ui', 'canvas'],
};

/** synonyms keyed and valued by stem */
const SYN = new Map<string, string[]>();

const STOP = new Set(
  'the and for are was were with what where which who how does did this that from into is be can could should would will its it of to in on at by an a or not all any when then than there here use used uses using like so do some way them they their them'.split(' '),
);

/** words of an identifier or text: camelCase, snake_case and paths split, lower-cased, light stemming */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2 || STOP.has(raw) || /^\d+$/.test(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

/** save / saves / saved / saving → sav: crude, but the same for the query and the index, which is all that matters */
const stem = (w: string) => {
  if (w.length <= 3) return w;
  const s = w.replace(/(ing|ed|es|e|s)$/, '');
  return s.length >= 3 ? s : w;
};

for (const [k, v] of Object.entries(SYNONYMS)) SYN.set(stem(k), [...new Set([...(SYN.get(stem(k)) ?? []), ...v.map(stem)])]);

interface Doc {
  node: GraphNode;
  tf: Map<string, number>;
  len: number;
}

export class TextIndex {
  private docs: Doc[] = [];
  private df = new Map<string, number>();
  private avgLen = 1;

  constructor(root: string, nodes: GraphNode[]) {
    for (const n of nodes) {
      if (n.test || !(n.kind === 'function' || n.kind === 'method' || n.kind === 'class' || n.kind === 'file' || n.kind === 'route' || n.kind === 'table')) continue;
      const tf = new Map<string, number>();
      const add = (words: string[], w: number) => {
        for (const t of words) tf.set(t, (tf.get(t) ?? 0) + w);
      };
      add(tokens(n.name), 4);
      if (n.file) add(tokens(n.file.replace(/\.[a-z]+$/i, '')), 1);
      if (n.signature) add(tokens(n.signature), 1);
      if (n.kind !== 'file' && n.kind !== 'route' && n.kind !== 'table') {
        const src = readSource(root, n, 4) ?? '';
        const lines = src.split('\n');
        // doc comment just above the definition counts double
        const doc = lines.filter((l) => /^\s*(\/\/|\/?\*|#|""")/.test(l)).join(' ');
        add(tokens(doc), 2);
        add(tokens(lines.slice(0, 80).join('\n')).slice(0, 400), 0.5);
      }
      if (!tf.size) continue;
      let len = 0;
      for (const v of tf.values()) len += v;
      this.docs.push({ node: n, tf, len });
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    }
    this.avgLen = this.docs.reduce((a, d) => a + d.len, 0) / Math.max(1, this.docs.length);
  }

  search(query: string, limit: number): GraphNode[] {
    const words = [...new Set(tokens(query))];
    if (!words.length) return [];
    // the query's own words weigh 1, synonyms 0.4
    const terms = new Map<string, number>();
    for (const w of words) terms.set(w, 1);
    for (const w of words) for (const s of SYN.get(w) ?? []) if (!terms.has(s)) terms.set(s, 0.4);
    const N = this.docs.length;
    const k1 = 1.2;
    const b = 0.75;
    const scored: [number, GraphNode][] = [];
    for (const d of this.docs) {
      let s = 0;
      for (const [t, w] of terms) {
        const f = d.tf.get(t);
        if (!f) continue;
        const df = this.df.get(t) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        s += w * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / this.avgLen)));
      }
      if (s > 0) scored.push([d.node.kind === 'file' ? s * 0.7 : s, d.node]);
    }
    scored.sort((x, y) => y[0] - x[0]);
    return scored.slice(0, limit).map((x) => x[1]);
  }
}

/** Exact-name hits first, then text matches, then per-word name matches; no folders. */
export function searchCandidates(gi: { search(q: string, limit: number): GraphNode[] }, text: TextIndex, query: string, max: number): GraphNode[] {
  const seen = new Map<string, GraphNode>();
  const add = (list: GraphNode[]) => {
    for (const n of list) if (n.kind !== 'dir' && !seen.has(n.id) && seen.size < max) seen.set(n.id, n);
  };
  add(gi.search(query, 6));
  add(text.search(query, max));
  for (const w of tokens(query)) add(gi.search(w, 3));
  return [...seen.values()];
}
