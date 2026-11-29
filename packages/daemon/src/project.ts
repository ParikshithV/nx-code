import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { EditProposal, NodeDetail, ProjectInfo, ProviderId, Summary } from '@flocode/protocol';
import { RpcError, parseExplanation } from '@flocode/protocol';
import { ContainerManager } from './container.js';
import { Indexer, hashOf } from './indexer/index.js';
import { GraphIndex, gitHistory, readSource } from './query.js';
import { RuntimeOverlay } from './runtime.js';
import { Store } from './store.js';
import type { Hub } from './hub.js';

/** Everything the daemon knows and does for one project directory. */
export class Project {
  readonly store: Store;
  readonly indexer: Indexer;
  readonly runtime: RuntimeOverlay;
  readonly container: ContainerManager;
  private gi?: GraphIndex;
  indexing = false;

  constructor(
    public info: ProjectInfo,
    private hub: Hub,
  ) {
    this.store = new Store(info.id);
    this.indexer = new Indexer(info.root, this.store, () => this.info.settings.ignore, {
      onIndexed: (g) => {
        this.gi = new GraphIndex(g);
        this.hub.notify('index.updated', { projectId: info.id, indexedAt: g.indexedAt });
        this.hub.notify('project.updated', this.describe());
      },
      onState: (on) => {
        this.indexing = on;
        this.hub.notify('project.updated', this.describe());
      },
      showAgentAnnotations: () => this.hub.ai.active,
    });
    if (this.indexer.graph) this.gi = new GraphIndex(this.indexer.graph);
    this.runtime = new RuntimeOverlay(this.store);
    this.container = new ContainerManager(
      info.id,
      info.root,
      () => this.info.settings.container,
      () => this.hub.port,
      () => `/otlp/${this.hub.ingestToken}/${info.id}`,
    );
  }

  get id() {
    return this.info.id;
  }
  get root() {
    return this.info.root;
  }

  describe(): ProjectInfo {
    const g = this.indexer.graph;
    return { ...this.info, indexedAt: g?.indexedAt, stats: g?.stats, indexing: this.indexing };
  }

  start() {
    void this.indexer.rebuild().catch((e) => console.error(`[flocode] index failed for ${this.root}:`, e));
    this.indexer.watch();
  }

  async stop() {
    await this.indexer.dispose();
    this.runtime.dispose();
    this.store.close();
  }

  get index(): GraphIndex {
    if (!this.gi) throw new RpcError(409, 'Project is still being indexed. Try again in a moment.');
    return this.gi;
  }

  node(id: string) {
    const n = this.index.byId.get(id);
    if (!n) throw new RpcError(404, `No node ${id}`);
    return n;
  }

  async inspect(nodeId: string): Promise<NodeDetail> {
    const gi = this.index;
    const node = this.node(nodeId);
    const source = readSource(this.root, node);
    // AI-written summaries are only shown while AI is on; the cache is kept for when it comes back
    const summary = this.hub.ai.active ? this.store.getSummary(nodeId) : undefined;
    const fresh = summary && (source === undefined || summary.hash !== hashOf(source)) ? { ...summary, stale: true } : summary;
    return {
      node,
      source,
      callers: gi.callers(nodeId),
      callees: gi.callees(nodeId),
      children: gi.children(nodeId),
      tests: gi.tests(nodeId),
      history: await gitHistory(this.root, node),
      summary: fresh,
      runtime: this.runtime.snapshot().nodes[nodeId],
    };
  }

  /** AI summary of a node, cached by the hash of its source. */
  async summarize(nodeId: string, provider?: ProviderId, force = false): Promise<Summary> {
    const gi = this.index;
    const node = this.node(nodeId);
    const source = readSource(this.root, node) ?? '';
    const cached = this.store.getSummary(nodeId);
    // plain-text summaries from before explanations were structured count as a miss
    if (cached && cached.hash === hashOf(source) && !force && parseExplanation(cached.text)) return cached;
    const p = await this.hub.provider(provider ?? this.hub.ai.defaultProvider(this.info.settings.defaultProvider));
    const rel = (refs: ReturnType<GraphIndex['callers']>) =>
      refs
        .slice(0, 25)
        .map((r) => `- ${r.edgeKind} ${r.kind} ${r.name}${r.file ? ` (${r.file})` : ''}${r.label ? ` with ${r.label.slice(0, 80)}` : ''}`)
        .join('\n') || '- none';
    const runs = node.kind === 'function' || node.kind === 'method' || (node.kind === 'route' && !!source.trim());
    const steps = runs
      ? '3-8 lines of pseudo-code for the main path, each at most 10 words. Use if / else / for each / return / throw. Indent nested lines with two spaces. Wrap names of functions it calls in backticks, like `saveUser`. Skip logging and trivial lines.'
      : '3-7 lines, one per important part, as: `name` — its role in at most 8 words. Most important first.';
    const prompt = [
      `Explain this ${node.kind} from the project at ${this.root} so a developer understands it in ten seconds.`,
      `Name: ${node.name}${node.file ? `  File: ${node.file}:${node.startLine ?? 1}` : ''}${node.signature ? `  Signature: ${node.signature}` : ''}`,
      `Incoming (who uses it):\n${rel(gi.callers(nodeId))}`,
      `Outgoing (what it uses):\n${rel(gi.callees(nodeId))}`,
      node.kind === 'dir' ? `Contents:\n${rel(gi.children(nodeId))}` : `Source:\n\`\`\`\n${source.slice(0, 24_000)}\n\`\`\``,
      [
        'Reply with only this JSON object: no prose, no code fence.',
        '{',
        '  "gist": "one plain sentence, at most 14 words: what it does and why it exists",',
        `  "steps": [${JSON.stringify(steps)}],`,
        '  "input": "what comes in, at most 8 words; empty string if nothing",',
        '  "output": "what it returns or sends on, at most 8 words; empty string if nothing",',
        '  "effects": ["each side effect in at most 6 words, e.g. writes users table, POST api.stripe.com, reads DATABASE_URL; [] if none"],',
        '  "watch": ["at most 2 surprising or risky things, at most 12 words each; [] if none"]',
        '}',
        'Use short, plain words. Do not repeat the name or signature back.',
      ].join('\n'),
    ].join('\n\n');
    const raw = await p.complete(prompt, { cwd: this.root, model: this.hub.ai.model(p.id) });
    const e = parseExplanation(raw);
    const text = e ? JSON.stringify(e) : raw; // a model that ignored the format still gets shown
    const s: Summary = { text, provider: p.id, hash: hashOf(source), createdAt: Date.now() };
    this.store.putSummary(nodeId, s);
    return s;
  }

  // ---------- files ----------

  safePath(rel: string): string {
    const abs = path.resolve(this.root, rel);
    const root = path.resolve(this.root);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new RpcError(400, `Path escapes the project: ${rel}`);
    if (abs.split(path.sep).includes('.git')) throw new RpcError(400, 'Refusing to touch .git');
    return abs;
  }

  readFile(rel: string) {
    const abs = this.safePath(rel);
    const content = fs.readFileSync(abs, 'utf8');
    return { path: rel, content, hash: hashOf(content) };
  }

  writeFile(rel: string, content: string, baseHash?: string) {
    const abs = this.safePath(rel);
    if (baseHash && fs.existsSync(abs)) {
      const cur = hashOf(fs.readFileSync(abs, 'utf8'));
      if (cur !== baseHash) throw new RpcError(409, 'File changed on disk since you opened it. Reload before saving.');
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    void this.indexer.touch([path.relative(this.root, abs).split(path.sep).join('/')]);
    return { hash: hashOf(content) };
  }

  // ---------- edit proposals ----------

  proposeEdit(input: { path: string; kind: 'replace' | 'create'; oldString?: string; newString: string; reason: string; sessionId?: string }): EditProposal {
    const rel = path.relative(this.root, this.safePath(input.path)).split(path.sep).join('/');
    const abs = this.safePath(rel);
    let before = '';
    let after: string;
    if (input.kind === 'create') {
      if (fs.existsSync(abs)) throw new RpcError(409, `${rel} already exists; propose a replace edit instead.`);
      after = input.newString;
    } else {
      if (!fs.existsSync(abs)) throw new RpcError(404, `${rel} does not exist; propose a create edit instead.`);
      if (!input.oldString) throw new RpcError(400, 'old_string is required for replace edits');
      before = fs.readFileSync(abs, 'utf8');
      const count = before.split(input.oldString).length - 1;
      if (count === 0) throw new RpcError(409, `old_string not found in ${rel}. Read the file again and copy the text exactly.`);
      if (count > 1) throw new RpcError(409, `old_string occurs ${count} times in ${rel}; include more surrounding lines so it is unique.`);
      after = before.replace(input.oldString, () => input.newString);
    }
    const e: EditProposal = {
      id: crypto.randomUUID(),
      projectId: this.id,
      sessionId: input.sessionId,
      path: rel,
      kind: input.kind,
      oldString: input.oldString,
      newString: input.newString,
      reason: input.reason,
      status: 'pending',
      diff: createTwoFilesPatch(`a/${rel}`, `b/${rel}`, before, after, '', '', { context: 3 }),
      createdAt: Date.now(),
    };
    this.store.putEdit(e);
    this.hub.notify('edits.updated', e);
    return e;
  }

  approveEdit(id: string): EditProposal {
    const e = this.store.getEdit(id);
    if (!e) throw new RpcError(404, 'No such edit');
    if (e.status !== 'pending') throw new RpcError(409, `Edit is already ${e.status}`);
    const abs = this.safePath(e.path);
    try {
      if (e.kind === 'create') {
        if (fs.existsSync(abs)) throw new Error('file now exists');
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, e.newString);
      } else {
        const cur = fs.readFileSync(abs, 'utf8');
        const count = cur.split(e.oldString!).length - 1;
        if (count !== 1) throw new Error(count ? 'the original text now occurs more than once' : 'the original text is no longer in the file');
        fs.writeFileSync(abs, cur.replace(e.oldString!, () => e.newString));
      }
      e.status = 'applied';
      void this.indexer.touch([e.path]);
    } catch (err) {
      e.status = 'conflict';
      e.error = (err as Error).message;
    }
    this.store.putEdit(e);
    this.hub.notify('edits.updated', e);
    return e;
  }

  rejectEdit(id: string): EditProposal {
    const e = this.store.getEdit(id);
    if (!e) throw new RpcError(404, 'No such edit');
    if (e.status === 'pending') e.status = 'rejected';
    this.store.putEdit(e);
    this.hub.notify('edits.updated', e);
    return e;
  }
}
