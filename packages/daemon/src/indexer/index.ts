import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Graph } from '@flocode/protocol';
import type { Store } from '../store.js';
import { extractFile, type FileFacts } from './extract.js';
import { isIndexable, langForPath } from './languages.js';
import { link, type AmbiguousCall, type LinkCandidate } from './link.js';

const run = promisify(execFile);

const DEFAULT_IGNORE = [
  'node_modules/',
  '.git/',
  'dist/',
  'build/',
  'out/',
  'target/',
  'vendor/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.next/',
  '.nuxt/',
  '.svelte-kit/',
  'coverage/',
  '.cache/',
  '.turbo/',
  '.gradle/',
  'Pods/',
  '.flocode/',
];
const MAX_FILE_BYTES = 1_000_000;

export function isIgnored(rel: string, extra: string[]): boolean {
  const p = rel.split(path.sep).join('/');
  for (const ig of [...DEFAULT_IGNORE, ...extra]) {
    if (ig.endsWith('/')) {
      if (p.startsWith(ig) || p.includes('/' + ig)) return true;
    } else if (p === ig || p.startsWith(ig + '/') || p.endsWith(ig)) return true;
  }
  return /\.min\.(js|css)$|\.bundle\.js$|\.d\.ts$/.test(p);
}

async function listFiles(root: string, extra: string[]): Promise<string[]> {
  let files: string[] | undefined;
  if (fs.existsSync(path.join(root, '.git'))) {
    try {
      const { stdout } = await run('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
      files = stdout.split('\0').filter(Boolean);
    } catch {}
  }
  if (!files) {
    files = [];
    const walk = (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!isIgnored(rel + '/', extra) && !e.name.startsWith('.')) walk(rel);
        } else if (e.isFile()) files!.push(rel);
      }
    };
    walk('');
  }
  return files.filter((f) => isIndexable(f) && !isIgnored(f, extra));
}

export const hashOf = (s: string) => crypto.createHash('sha1').update(s).digest('hex');

/** Bump when extraction changes so cached facts are rebuilt. */
const EXTRACTOR_VERSION = 5;
const factsKey = (content: string) => `${EXTRACTOR_VERSION}:${hashOf(content)}`;

export interface IndexerEvents {
  onIndexed(g: Graph): void;
  onState(indexing: boolean): void;
  /** include annotations written by AI agents (false while AI is off) */
  showAgentAnnotations(): boolean;
  /** cached judgments for ambiguous calls; undefined while Jev is off for this project */
  callHints?(): ((site: AmbiguousCall) => Record<string, number> | undefined) | undefined;
}

/**
 * Keeps the graph for one project current: full scan on start, then
 * incremental re-extraction of changed files and a cheap global re-link.
 */
export class Indexer {
  graph?: Graph;
  /** ambiguous call sites from the last link */
  ambiguous: AmbiguousCall[] = [];
  /** node pairs that share a key string but have no link, from the last link */
  linkCandidates: LinkCandidate[] = [];
  private lastDuration = 0;
  private facts = new Map<string, FileFacts>();
  private watcher?: fs.FSWatcher;
  private dirty = new Set<string>();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private rerun = false;
  private disposed = false;

  constructor(
    private root: string,
    private store: Store,
    private ignore: () => string[],
    private events: IndexerEvents,
  ) {
    this.graph = store.loadGraph();
    this.facts = store.allFacts();
  }

  /** Full scan; unchanged files reuse cached facts. */
  rebuild(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      this.events.onState(true);
      try {
        do {
          this.rerun = false;
          await this.scan();
        } while (this.rerun);
      } finally {
        this.running = undefined;
        this.events.onState(false);
      }
    })();
    return this.running;
  }

  private async scan() {
    const t0 = Date.now();
    const files = await listFiles(this.root, this.ignore());
    const seen = new Set(files);
    const changed: FileFacts[] = [];
    const removed: string[] = [];
    for (const rel of files) {
      const f = await this.extract(rel);
      if (f === null) continue;
      if (f) changed.push(f);
    }
    for (const p of this.facts.keys()) if (!seen.has(p)) removed.push(p);
    this.persist(changed, removed);
    this.relink(Date.now() - t0);
  }

  /** returns new facts, undefined if unchanged, null if unreadable */
  private async extract(rel: string): Promise<FileFacts | undefined | null> {
    const abs = path.join(this.root, rel);
    let content: string;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
    if (content.includes('\0')) return null;
    const hash = factsKey(content);
    const prev = this.facts.get(rel);
    if (prev && prev.hash === hash) return undefined;
    try {
      const f = await extractFile(rel, content, hash);
      return f ?? null;
    } catch {
      // grammar failure (e.g. an unsupported scanner construct): keep the file, skip its symbols
      const lang = langForPath(rel);
      return lang ? { path: rel, lang: lang.id, hash, lines: content.split('\n').length, defs: [], calls: [], imports: [], strings: [], envs: [] } : null;
    }
  }

  private persist(changed: FileFacts[], removed: string[]) {
    if (this.disposed || (!changed.length && !removed.length)) return;
    this.store.transaction(() => {
      for (const f of changed) {
        this.facts.set(f.path, f);
        this.store.putFacts(f);
      }
      for (const p of removed) {
        this.facts.delete(p);
        this.store.deleteFacts(p);
      }
    });
  }

  private relink(durationMs: number) {
    if (this.disposed) return;
    const ambiguous: AmbiguousCall[] = [];
    const linkCandidates: LinkCandidate[] = [];
    const g = link([...this.facts.values()], durationMs, { callHints: this.events.callHints?.(), ambiguous, linkCandidates });
    this.ambiguous = ambiguous;
    this.linkCandidates = linkCandidates;
    this.lastDuration = durationMs;
    const ids = new Set(g.nodes.map((n) => n.id));
    const agentToo = this.events.showAgentAnnotations();
    for (const a of this.store.annotations()) {
      if (a.source === 'agent' && !agentToo) continue;
      if (ids.has(a.from) && ids.has(a.to)) g.edges.push({ id: `annotated:${a.from}->${a.to}`, from: a.from, to: a.to, kind: 'annotated', label: a.label, source: a.source });
    }
    g.stats.edges = g.edges.length;
    this.graph = g;
    this.store.saveGraph(g);
    this.events.onIndexed(g);
  }

  /** Link again from the facts in memory (no parsing): after new judgments or a switch change. */
  relinkNow() {
    if (this.running || !this.facts.size) return;
    this.relink(this.lastDuration);
  }

  /** Re-index only the given files (after an edit or a watcher event). */
  async touch(rels: string[]) {
    if (this.disposed) return;
    for (const r of rels) this.dirty.add(r);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), 300);
  }

  private async flush() {
    if (this.disposed) return;
    if (this.running) {
      this.timer = setTimeout(() => void this.flush(), 300);
      return;
    }
    const batch = [...this.dirty];
    this.dirty.clear();
    if (!batch.length) return;
    const t0 = Date.now();
    const changed: FileFacts[] = [];
    const removed: string[] = [];
    const extra = this.ignore();
    for (const rel of batch) {
      if (!isIndexable(rel) || isIgnored(rel, extra)) continue;
      if (!fs.existsSync(path.join(this.root, rel))) {
        if (this.facts.has(rel)) removed.push(rel);
        continue;
      }
      const f = await this.extract(rel);
      if (f) changed.push(f);
    }
    if (!changed.length && !removed.length) return;
    this.persist(changed, removed);
    this.relink(Date.now() - t0);
  }

  watch() {
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, (_ev, file) => {
        if (!file) return;
        const rel = file.toString().split(path.sep).join('/');
        if (isIgnored(rel, this.ignore()) || !isIndexable(rel)) return;
        void this.touch([rel]);
      });
      this.watcher.on('error', () => this.unwatch());
    } catch (e) {
      console.error('[flocode] file watching unavailable:', (e as Error).message);
    }
  }

  unwatch() {
    this.watcher?.close();
    this.watcher = undefined;
  }

  /** stop watching and drop pending work; the store may be closed afterwards */
  async dispose() {
    this.disposed = true;
    this.unwatch();
    clearTimeout(this.timer);
    await this.running?.catch(() => {});
  }
}
