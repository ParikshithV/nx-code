import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentSessionInfo, AnnotationSource, EditProposal, Graph, RuntimeEdgeStats, RuntimeNodeStats, Summary } from '@flocode/protocol';
import type { FileFacts } from './indexer/extract.js';
import { paths } from './config.js';

/** One SQLite file per project under ~/.flocode/projects/<id>/nx.db */
export class Store {
  readonly db: DatabaseSync;

  constructor(projectId: string) {
    const dir = paths.projectDir(projectId);
    fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(path.join(dir, 'nx.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS facts (path TEXT PRIMARY KEY, hash TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS graph (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, indexed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS summaries (node_id TEXT PRIMARY KEY, hash TEXT NOT NULL, provider TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS edits (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_nodes (node_id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_edges (k TEXT PRIMARY KEY, src TEXT NOT NULL, dst TEXT NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS annotations (k TEXT PRIMARY KEY, src TEXT NOT NULL, dst TEXT NOT NULL, label TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS judgments (k TEXT PRIMARY KEY, model TEXT NOT NULL, json TEXT NOT NULL, created_at INTEGER NOT NULL);
    `);
    // v0.1 annotations had no author; only agents could create them then
    const cols = this.db.prepare('PRAGMA table_info(annotations)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'source')) this.db.exec("ALTER TABLE annotations ADD COLUMN source TEXT NOT NULL DEFAULT 'agent'");
    const scols = this.db.prepare('PRAGMA table_info(summaries)').all() as { name: string }[];
    if (!scols.some((c) => c.name === 'check_json')) this.db.exec('ALTER TABLE summaries ADD COLUMN check_json TEXT');
  }

  close() {
    this.db.close();
  }

  // facts
  allFacts(): Map<string, FileFacts> {
    const rows = this.db.prepare('SELECT path, json FROM facts').all() as { path: string; json: string }[];
    return new Map(rows.map((r) => [r.path, JSON.parse(r.json)]));
  }
  putFacts(f: FileFacts) {
    this.db.prepare('INSERT OR REPLACE INTO facts (path, hash, json) VALUES (?, ?, ?)').run(f.path, f.hash, JSON.stringify(f));
  }
  deleteFacts(p: string) {
    this.db.prepare('DELETE FROM facts WHERE path = ?').run(p);
  }
  transaction(fn: () => void) {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // graph
  loadGraph(): Graph | undefined {
    const r = this.db.prepare('SELECT json FROM graph WHERE id = 1').get() as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  saveGraph(g: Graph) {
    this.db.prepare('INSERT OR REPLACE INTO graph (id, json, indexed_at) VALUES (1, ?, ?)').run(JSON.stringify(g), g.indexedAt);
  }

  // summaries
  getSummary(nodeId: string): Summary | undefined {
    const r = this.db.prepare('SELECT * FROM summaries WHERE node_id = ?').get(nodeId) as
      | { hash: string; provider: string; text: string; created_at: number; check_json: string | null }
      | undefined;
    if (!r) return undefined;
    const s: Summary = { hash: r.hash, provider: r.provider, text: r.text, createdAt: r.created_at };
    if (r.check_json) {
      try {
        s.check = JSON.parse(r.check_json);
      } catch {}
    }
    return s;
  }
  putSummary(nodeId: string, s: Summary) {
    this.db
      .prepare('INSERT OR REPLACE INTO summaries (node_id, hash, provider, text, created_at, check_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(nodeId, s.hash, s.provider, s.text, s.createdAt, s.check ? JSON.stringify(s.check) : null);
  }

  // Jev judgments, keyed by a hash of model + state + questions
  getJudgment(k: string): unknown {
    const r = this.db.prepare('SELECT json FROM judgments WHERE k = ?').get(k) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  putJudgment(k: string, model: string, answers: unknown) {
    this.db.prepare('INSERT OR REPLACE INTO judgments (k, model, json, created_at) VALUES (?, ?, ?, ?)').run(k, model, JSON.stringify(answers), Date.now());
  }

  // edits
  listEdits(): EditProposal[] {
    return (this.db.prepare('SELECT json FROM edits ORDER BY created_at DESC LIMIT 500').all() as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  getEdit(id: string): EditProposal | undefined {
    const r = this.db.prepare('SELECT json FROM edits WHERE id = ?').get(id) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : undefined;
  }
  putEdit(e: EditProposal) {
    this.db.prepare('INSERT OR REPLACE INTO edits (id, created_at, json) VALUES (?, ?, ?)').run(e.id, e.createdAt, JSON.stringify(e));
  }

  // agent sessions (history survives daemon restarts)
  listSessions(): AgentSessionInfo[] {
    return (this.db.prepare('SELECT json FROM sessions ORDER BY created_at DESC LIMIT 50').all() as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  putSession(s: AgentSessionInfo & { providerSessionId?: string }) {
    this.db.prepare('INSERT OR REPLACE INTO sessions (id, created_at, json) VALUES (?, ?, ?)').run(s.id, s.createdAt, JSON.stringify(s));
  }
  deleteSession(id: string) {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  // runtime
  loadRuntime(): { nodes: Record<string, RuntimeNodeStats>; edges: RuntimeEdgeStats[] } {
    const nodes: Record<string, RuntimeNodeStats> = {};
    for (const r of this.db.prepare('SELECT node_id, json FROM runtime_nodes').all() as { node_id: string; json: string }[]) nodes[r.node_id] = JSON.parse(r.json);
    const edges = (this.db.prepare('SELECT src, dst, count FROM runtime_edges').all() as { src: string; dst: string; count: number }[]).map((r) => ({
      from: r.src,
      to: r.dst,
      count: r.count,
    }));
    return { nodes, edges };
  }
  saveRuntime(nodes: Record<string, RuntimeNodeStats>, edges: RuntimeEdgeStats[]) {
    this.transaction(() => {
      const pn = this.db.prepare('INSERT OR REPLACE INTO runtime_nodes (node_id, json) VALUES (?, ?)');
      for (const [k, v] of Object.entries(nodes)) pn.run(k, JSON.stringify(v));
      const pe = this.db.prepare('INSERT OR REPLACE INTO runtime_edges (k, src, dst, count) VALUES (?, ?, ?, ?)');
      for (const e of edges) pe.run(`${e.from}->${e.to}`, e.from, e.to, e.count);
    });
  }
  clearRuntime() {
    this.db.exec('DELETE FROM runtime_nodes; DELETE FROM runtime_edges;');
  }

  // annotations (agent/person-added edges, kept across re-indexing)
  annotations(): { from: string; to: string; label: string; source: AnnotationSource }[] {
    return (this.db.prepare('SELECT src, dst, label, source FROM annotations').all() as { src: string; dst: string; label: string; source: string }[]).map((r) => ({
      from: r.src,
      to: r.dst,
      label: r.label,
      source: r.source === 'user' ? 'user' : 'agent',
    }));
  }
  annotate(from: string, to: string, label: string, source: AnnotationSource) {
    this.db.prepare('INSERT OR REPLACE INTO annotations (k, src, dst, label, source) VALUES (?, ?, ?, ?, ?)').run(`${from}->${to}`, from, to, label, source);
  }
  removeAnnotation(from: string, to: string): boolean {
    return Number(this.db.prepare('DELETE FROM annotations WHERE k = ?').run(`${from}->${to}`).changes) > 0;
  }
}
