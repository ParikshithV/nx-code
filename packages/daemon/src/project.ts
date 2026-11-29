import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { EditProposal, GraphNode, JudgeProgress, LinkSuggestion, NodeDetail, NodeRole, ProjectInfo, ProviderId, Summary } from '@flocode/protocol';
import type { LinkCandidate } from './indexer/link.js';
import { askCached, cachedOnly, type Judge } from './judge/index.js';
import { searchCandidates, TextIndex } from './judge/retrieve.js';
import {
  checkExplanation,
  fileReader,
  judgeCalls,
  linkQuestion,
  pool,
  queryWords,
  rankQuestion,
  reviewEdit,
  roleFrom,
  roleQuestion,
  roleWorthy,
  routeQuestion,
  spanQuestion,
  suggestionFrom,
  type CallHints,
} from './judge/features.js';
import { RpcError, parseExplanation } from '@flocode/protocol';
import { ContainerManager } from './container.js';
import { Indexer, hashOf } from './indexer/index.js';
import { GraphIndex, gitHistory, readSource } from './query.js';
import { RuntimeOverlay, type SpanResolver } from './runtime.js';

/** bounds per background pass, so a large project never runs up a surprise bill */
const MAX_ROLES = 1500;
const MAX_LINK_QUESTIONS = 120;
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
  /** Jev's answers for ambiguous calls, by call site (from the judgment cache or the network) */
  private hints: CallHints = new Map();
  private roles = new Map<string, NodeRole>();
  private roleTotal = 0;
  private suggested = new Map<string, LinkSuggestion>();
  private judgePass?: AbortController;
  private judgeTimer?: NodeJS.Timeout;
  private judgeState: { running: boolean; phase?: JudgeProgress['phase']; error?: string } = { running: false };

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
        this.scheduleJudge();
      },
      onState: (on) => {
        this.indexing = on;
        this.hub.notify('project.updated', this.describe());
      },
      showAgentAnnotations: () => this.hub.ai.active,
      callHints: () =>
        this.judgeOn
          ? (site) => {
              const h = this.hints.get(site.key);
              return h && h.candidates === site.candidates.join('|') ? h.probs : undefined;
            }
          : undefined,
    });
    if (this.indexer.graph) this.gi = new GraphIndex(this.indexer.graph);
    // a saved graph may hold Jev-judged calls from when AI was on: AI off means none are shown
    if (!this.judgeOn && this.indexer.graph?.edges.some((e) => e.judged)) this.indexer.relinkNow();
    this.runtime = new RuntimeOverlay(this.store);
    if (this.judgeOn) this.runtime.resolver = this.spanResolver;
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
    const info: ProjectInfo = { ...this.info, indexedAt: g?.indexedAt, stats: g?.stats, indexing: this.indexing };
    if (this.judgeOn) {
      const sites = this.indexer.ambiguous;
      info.judge = {
        ambiguous: sites.length,
        judged: sites.filter((x) => this.hints.has(x.key)).length,
        roles: { done: this.roles.size, total: this.roleTotal },
        suggestions: this.suggestions().length,
        ...this.judgeState,
      };
    }
    return info;
  }

  // ---------- Jev ----------

  /** Jev is set up, AI is on, and this project did not opt out */
  get judgeOn(): boolean {
    return this.hub.ai.judgeActive && this.info.settings.judge !== false;
  }

  /** AI or the project's Jev setting changed: drop or apply judged edges, and resume resolving. */
  judgeSwitched() {
    if (!this.judgeOn) {
      this.judgePass?.abort();
      this.judgeState = { running: false };
    }
    this.runtime.resolver = this.judgeOn ? this.spanResolver : undefined;
    this.indexer.relinkNow();
    if (this.indexer.graph && !this.indexing) this.hub.notify('project.updated', this.describe());
  }

  /** After each index: calls, then roles, then hidden links. Cached answers are free; only new questions go out. */
  private scheduleJudge() {
    if (!this.judgeOn) return;
    clearTimeout(this.judgeTimer);
    this.judgeTimer = setTimeout(() => void this.runJudge(), 1500);
  }

  private async runJudge() {
    if (!this.judgeOn || !this.gi) return;
    this.judgePass?.abort();
    const pass = new AbortController();
    this.judgePass = pass;
    let judge: Judge;
    try {
      judge = await this.hub.ai.judge();
    } catch {
      return;
    }
    let last = 0;
    const progress = (force = false) => {
      if (!force && Date.now() - last < 1000) return;
      last = Date.now();
      this.hub.notify('project.updated', this.describe());
    };
    const phase = (p: NonNullable<JudgeProgress['phase']>) => {
      this.judgeState = { running: true, phase: p };
      progress(true);
    };

    phase('calls');
    const r = await judgeCalls({
      root: this.root,
      store: this.store,
      judge,
      sites: this.indexer.ambiguous,
      byId: this.gi.byId,
      hints: this.hints,
      limit: 300,
      signal: pass.signal,
      onProgress: () => progress(),
    }).catch((e: Error) => ({ changed: false, asked: 0, error: e.message }));
    if (pass.signal.aborted) return;
    if (r.error) return this.judgeFailed(r.error);
    // new picks change the graph: re-link, and the next pass (from onIndexed) carries on with roles and links
    if (r.changed && this.judgeOn) return this.indexer.relinkNow();

    phase('roles');
    const roleErr = await this.judgeRoles(judge, pass.signal, () => progress());
    if (pass.signal.aborted) return;
    if (roleErr) return this.judgeFailed(roleErr);

    phase('links');
    const linkErr = await this.judgeLinks(judge, pass.signal, () => progress());
    if (pass.signal.aborted) return;
    if (linkErr) return this.judgeFailed(linkErr);
    this.judgeState = { running: false };
    progress(true);
  }

  private judgeFailed(error: string) {
    console.error(`[flocode] jev for ${this.root}: ${error}`);
    this.judgeState = { running: false, error };
    this.hub.notify('project.updated', this.describe());
  }

  /** What each file, class and function is for. */
  private async judgeRoles(judge: Judge, signal: AbortSignal, onProgress: () => void): Promise<string | undefined> {
    const gi = this.gi!;
    const todo: { n: GraphNode; q: ReturnType<typeof roleQuestion> }[] = [];
    const keep = new Set<string>();
    for (const n of gi.graph.nodes) {
      if (!roleWorthy(n) || keep.size >= MAX_ROLES) continue;
      keep.add(n.id);
      const names = (refs: { name: string }[]) => [...new Set(refs.map((x) => x.name))];
      const q = roleQuestion(this.root, gi.byId, n, names(gi.callees(n.id)), names(gi.callers(n.id)));
      const hit = cachedOnly(this.store, judge.model, q.state, q.questions);
      const role = hit && roleFrom(hit);
      if (role) this.roles.set(n.id, role);
      else todo.push({ n, q });
    }
    for (const id of [...this.roles.keys()]) if (!keep.has(id)) this.roles.delete(id);
    this.roleTotal = keep.size;
    return pool(todo, 6, signal, async ({ n, q }) => {
      const role = roleFrom(await askCached(this.store, judge, q.state, q.questions, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) }));
      if (role) this.roles.set(n.id, role);
      onProgress();
    });
  }

  /** Pairs that share a key string: which are connected at runtime. */
  private async judgeLinks(judge: Judge, signal: AbortSignal, onProgress: () => void): Promise<string | undefined> {
    const gi = this.gi!;
    const read = fileReader(this.root);
    const keep = new Set<string>();
    const todo: { c: LinkCandidate; q: ReturnType<typeof linkQuestion> }[] = [];
    for (const c of this.indexer.linkCandidates.slice(0, MAX_LINK_QUESTIONS)) {
      keep.add(c.key);
      const q = linkQuestion(gi.byId, c, read);
      const hit = cachedOnly(this.store, judge.model, q.state, q.questions);
      if (hit) this.setSuggestion(c.key, suggestionFrom(c, hit, gi.byId));
      else todo.push({ c, q });
    }
    for (const k of [...this.suggested.keys()]) if (!keep.has(k)) this.suggested.delete(k);
    return pool(todo, 4, signal, async ({ c, q }) => {
      this.setSuggestion(c.key, suggestionFrom(c, await askCached(this.store, judge, q.state, q.questions, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) }), gi.byId));
      onProgress();
    });
  }

  private setSuggestion(key: string, s: LinkSuggestion | undefined) {
    if (s) this.suggested.set(key, s);
    else this.suggested.delete(key);
  }

  /** Suggestions a person has not dismissed, for links the graph does not already have. */
  suggestions(nodeId?: string): LinkSuggestion[] {
    if (!this.judgeOn || !this.gi) return [];
    const gi = this.gi;
    const has = (a: string, b: string) => (gi.out.get(a) ?? []).some((e) => e.to === b && (e.kind === 'calls' || e.kind === 'annotated'));
    return [...this.suggested.values()]
      .filter((x) => !nodeId || x.from === nodeId || x.to === nodeId)
      .filter((x) => gi.byId.has(x.from) && gi.byId.has(x.to) && !has(x.from, x.to) && !has(x.to, x.from))
      .filter((x) => !this.store.getJudgment(`dismissed:${x.key}`))
      .sort((a, b) => b.p - a.p);
  }

  dismissSuggestion(key: string) {
    this.store.putJudgment(`dismissed:${key}`, 'user', true);
    this.hub.notify('project.updated', this.describe());
  }

  /** a method takes its class's role */
  private roleOf(id: string): NodeRole | undefined {
    const n = this.gi?.byId.get(id);
    return this.roles.get(id) ?? (n?.kind === 'method' && n.parent ? this.roles.get(n.parent) : undefined);
  }

  rolesMap(): Record<string, NodeRole> {
    return this.judgeOn ? Object.fromEntries(this.roles) : {};
  }

  /** Runtime spans that match several functions: Jev picks one; spans wait (bounded) and are counted once it answers. */
  private spanHints = new Map<string, string | null>();
  private readonly spanResolver: SpanResolver = {
    hint: (sig) => this.spanHints.get(sig),
    ask: (span) => {
      void (async () => {
        if (!this.judgeOn || !this.gi) return;
        const judge = await this.hub.ai.judge();
        const q = spanQuestion(this.root, this.gi.byId, span);
        let pick: string | null = null;
        try {
          const a = await askCached(this.store, judge, q.state, q.questions, { signal: AbortSignal.timeout(60_000) });
          const r = a.node;
          if (r?.type === 'choice' && (r.probabilities[r.choice] ?? 0) >= 0.6) pick = q.labels[r.choice] ?? null;
        } catch {
          return; // not cached as "no answer": asked again next time such a span arrives
        }
        this.spanHints.set(span.sig, pick);
        if (pick && this.runtime.replay(span.sig, this.gi)) this.hub.notify('runtime.updated', { projectId: this.id });
      })().catch(() => {});
    },
  };

  /** Search that understands phrases: lexical candidates, re-ranked by Jev while it is on. */
  async smartSearch(query: string, limit = 30): Promise<{ nodes: GraphNode[]; ranked: boolean; scores?: Record<string, number> }> {
    const gi = this.index;
    const plain = gi.search(query, limit);
    const words = queryWords(query);
    if (!this.judgeOn || words.length < 2) return { nodes: plain, ranked: false };
    const cands = this.searchCandidates(query, words, 30);
    if (cands.length < 2) return { nodes: plain, ranked: false };
    try {
      const judge = await this.hub.ai.judge();
      const q = rankQuestion(query, cands, gi.byId, this.roles);
      const a = await askCached(this.store, judge, q.state, q.questions, { signal: AbortSignal.timeout(8000) });
      const r = a.best;
      if (r?.type !== 'choice') return { nodes: plain, ranked: false };
      const scores: Record<string, number> = {};
      for (const [label, p] of Object.entries(r.probabilities)) if (q.labels[label]) scores[q.labels[label]] = Math.round(p * 1000) / 1000;
      const order = new Map(cands.map((n, i) => [n.id, i]));
      const nodes = [...cands].sort((x, y) => (scores[y.id] ?? 0) - (scores[x.id] ?? 0) || order.get(x.id)! - order.get(y.id)!).slice(0, limit);
      return { nodes, ranked: true, scores };
    } catch {
      return { nodes: plain, ranked: false };
    }
  }

  /** text index for phrase search, rebuilt when the graph changes */
  private textIndex?: { graph: unknown; index: TextIndex };
  private searchCandidates(query: string, _words: string[], max: number): GraphNode[] {
    const gi = this.index;
    if (this.textIndex?.graph !== gi.graph) this.textIndex = { graph: gi.graph, index: new TextIndex(this.root, gi.graph.nodes) };
    return searchCandidates(gi, this.textIndex.index, query, max);
  }

  /**
   * A question to the agent, routed first by Jev: what kind of request it is and
   * which part of the code it is about. The agent starts there instead of searching.
   */
  async routeQuestion(text: string, signal: AbortSignal): Promise<{ intent?: string; nodeIds: string[] } | undefined> {
    if (!this.judgeOn || !this.gi) return undefined;
    const words = queryWords(text);
    if (!words.length) return undefined;
    const cands = this.searchCandidates(text, words, 20);
    const judge = await this.hub.ai.judge();
    const q = routeQuestion(text, cands, this.gi.byId);
    const a = await askCached(this.store, judge, q.state, q.questions, { signal });
    const intent = a.intent?.type === 'choice' && (a.intent.probabilities[a.intent.choice] ?? 0) >= 0.5 ? a.intent.choice : undefined;
    const f = a.focus;
    const nodeIds =
      f?.type === 'choice'
        ? Object.entries(f.probabilities)
            .filter(([label, p]) => label !== 'none' && q.labels[label] && p >= 0.25)
            .sort((x, y) => y[1] - x[1])
            .slice(0, 3)
            .map(([label]) => q.labels[label])
        : [];
    return { intent, nodeIds };
  }

  /** Ambiguous calls with Jev's answers (for evaluation). */
  judgedCalls() {
    return this.indexer.ambiguous.map((x) => ({ key: x.key, from: x.from, file: x.file, line: x.line, name: x.name, candidates: x.candidates, probabilities: this.hints.get(x.key)?.probs }));
  }

  /** an edit as clients may see it: Jev's review only while AI is on */
  present(e: EditProposal): EditProposal {
    return this.hub.ai.active || !e.review ? e : { ...e, review: undefined };
  }

  /** Jev reviews a proposed diff in the background; the review lands on the edit when ready. */
  async review(editId: string, opts: { wait?: boolean } = {}): Promise<EditProposal> {
    const e = this.store.getEdit(editId);
    if (!e) throw new RpcError(404, 'No such edit');
    if (!this.judgeOn) {
      if (opts.wait) throw new RpcError(412, this.hub.ai.judgeActive ? 'Jev is turned off for this project.' : 'Jev is not on. Set it up in the AI settings.');
      return e;
    }
    const judge = await this.hub.ai.judge();
    let review;
    try {
      review = await reviewEdit(this.store, judge, e, AbortSignal.timeout(60_000));
    } catch (err) {
      review = { model: judge.model, at: Date.now(), checks: [], error: (err as Error).message };
    }
    const cur = this.store.getEdit(editId) ?? e;
    cur.review = review;
    this.store.putEdit(cur);
    this.hub.notify('edits.updated', this.present(cur));
    return this.present(cur);
  }

  start() {
    void this.indexer.rebuild().catch((e) => console.error(`[flocode] index failed for ${this.root}:`, e));
    this.indexer.watch();
  }

  async stop() {
    this.judgePass?.abort();
    clearTimeout(this.judgeTimer);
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
      role: this.judgeOn ? this.roleOf(nodeId) : undefined,
      suggestions: this.judgeOn ? this.suggestions(nodeId) : undefined,
    };
  }

  /** AI summary of a node, cached by the hash of its source. */
  async summarize(nodeId: string, provider?: ProviderId, force = false): Promise<Summary> {
    const gi = this.index;
    const node = this.node(nodeId);
    const source = readSource(this.root, node) ?? '';
    const cached = this.store.getSummary(nodeId);
    const hash = hashOf(source);
    const old = cached ? parseExplanation(cached.text) : undefined;
    // plain-text summaries from before explanations were structured count as a miss
    if (cached && cached.hash === hash && !force && old) return cached;
    // the code changed: ask Jev whether the explanation still holds before paying for a new one
    if (cached && old && !force && this.judgeOn) {
      try {
        const r = await checkExplanation(this.store, await this.hub.ai.judge(), node, source, old, { stillHolds: true, signal: AbortSignal.timeout(20_000) });
        if ((r.holds ?? 0) >= 0.8) {
          const kept: Summary = { ...cached, hash, check: { model: this.hub.ai.state().judge.model, unsupported: r.unsupported, revalidatedAt: Date.now() } };
          this.store.putSummary(nodeId, kept);
          return kept;
        }
      } catch {}
    }
    const p = await this.hub.provider(provider ?? this.hub.ai.explainProvider(this.info.settings.defaultProvider));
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
    const s: Summary = { text, provider: p.id, hash, createdAt: Date.now() };
    // Jev checks each claimed effect / risk against the source (fast; skipped on any failure)
    if (e && this.judgeOn) {
      try {
        const judge = await this.hub.ai.judge();
        const r = await checkExplanation(this.store, judge, node, source, e, { signal: AbortSignal.timeout(20_000) });
        s.check = { model: judge.model, unsupported: r.unsupported };
      } catch {}
    }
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
    if (this.judgeOn) void this.review(e.id).catch(() => {});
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
    this.hub.notify('edits.updated', this.present(e));
    return this.present(e);
  }

  rejectEdit(id: string): EditProposal {
    const e = this.store.getEdit(id);
    if (!e) throw new RpcError(404, 'No such edit');
    if (e.status === 'pending') e.status = 'rejected';
    this.store.putEdit(e);
    this.hub.notify('edits.updated', this.present(e));
    return this.present(e);
  }
}
