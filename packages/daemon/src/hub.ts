import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WebSocket } from 'ws';
import type { Methods, MethodName, Notifications, NotificationName, ProjectInfo, ProjectSettings } from '@flocode/protocol';
import { RpcError } from '@flocode/protocol';
import type { Provider } from './agent/provider.js';
import { SessionManager } from './agent/sessions.js';
import { AiManager } from './ai.js';
import { VERSION, getToken, projectIdFor, readRegistry, resolveSettings, toInfo, writeRegistry } from './config.js';
import { containerRuntime } from './container.js';
import { Project } from './project.js';

/** Who is calling: `loopback` is false for clients connecting from another machine. */
export interface CallCtx {
  loopback: boolean;
}

type Handler<M extends MethodName> = (params: Methods[M]['params'], ctx: CallCtx) => Promise<Methods[M]['result']> | Methods[M]['result'];

/** The daemon's state: projects, the AI switch and providers, sessions and connected clients. */
export class Hub {
  readonly token = getToken();
  /** separate secret handed to agent processes for the MCP endpoint */
  readonly mcpToken = crypto.randomBytes(24).toString('base64url');
  /** path secret for the OTLP ingest endpoint (exporters cannot always send headers) */
  readonly ingestToken = crypto.createHash('sha256').update(this.token + ':ingest').digest('base64url').slice(0, 24);
  port = 0;
  readonly projects = new Map<string, Project>();
  readonly clients = new Set<WebSocket>();
  readonly sessions = new SessionManager(this);
  /** AI is optional: nothing here creates a provider or runs a model unless the user set one up and AI is on. */
  readonly ai: AiManager;
  host = '127.0.0.1';
  /** one-time web link codes → expiry and what the link points at */
  private linkCodes = new Map<string, { exp: number; project?: string; node?: string; flow?: 'down' | 'up' }>();

  constructor(opts: { noAi?: boolean } = {}) {
    this.ai = new AiManager(opts);
    let was = { active: this.ai.active, judge: this.ai.judgeActive };
    this.ai.onChange = (s) => {
      if (!s.agents) this.sessions.interruptAll();
      // agent-written links and Jev-judged calls show only while AI is on: re-link (no re-parse)
      if (s.active !== was.active || s.judge.active !== was.judge) for (const p of this.projects.values()) p.judgeSwitched();
      was = { active: s.active, judge: s.judge.active };
      this.notify('ai.updated', s);
    };
    for (const entry of readRegistry().projects) {
      if (!fs.existsSync(entry.root)) continue;
      const p = new Project(toInfo(entry), this);
      this.projects.set(p.id, p);
    }
  }

  startAll() {
    for (const p of this.projects.values()) p.start();
    this.ai.warm();
  }

  async shutdown() {
    await Promise.all([...this.projects.values()].map((p) => p.stop()));
  }

  notify<N extends NotificationName>(method: N, params: Notifications[N]) {
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params });
    for (const c of this.clients) if (c.readyState === 1) c.send(msg);
  }

  project(id: string): Project {
    const p = this.projects.get(id);
    if (!p) throw new RpcError(404, `Unknown project ${id}`);
    return p;
  }

  /** A ready AI provider; throws if AI is off or the provider is not set up. */
  provider(id?: string): Promise<Provider> {
    return this.ai.provider(id);
  }

  addProject(root: string, name?: string): ProjectInfo {
    const abs = path.resolve(root);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new RpcError(400, `Not a directory: ${abs}`);
    const id = projectIdFor(abs);
    const existing = this.projects.get(id);
    if (existing) return existing.describe();
    const reg = readRegistry();
    const entry = { id, root: abs, name: name ?? path.basename(abs) };
    reg.projects = [...reg.projects.filter((p) => p.id !== id), entry];
    writeRegistry(reg);
    const p = new Project(toInfo(entry), this);
    this.projects.set(id, p);
    p.start();
    const info = p.describe();
    this.notify('project.updated', info);
    return info;
  }

  updateSettings(projectId: string, settings: Partial<ProjectSettings>): ProjectInfo {
    const p = this.project(projectId);
    const reg = readRegistry();
    const entry = reg.projects.find((x) => x.id === projectId);
    if (!entry) throw new RpcError(404, 'project not in registry');
    entry.settings = { ...entry.settings, ...settings, container: { ...entry.settings?.container, ...settings.container } };
    writeRegistry(reg);
    const before = p.info.settings.ignore.join('\n');
    const judgeBefore = p.judgeOn;
    p.info = { ...p.info, settings: resolveSettings(p.root, entry.settings) };
    if (p.info.settings.ignore.join('\n') !== before) void p.indexer.rebuild();
    else if (p.judgeOn !== judgeBefore) p.judgeSwitched();
    const info = p.describe();
    this.notify('project.updated', info);
    return info;
  }

  removeProject(projectId: string) {
    const p = this.project(projectId);
    void p.stop();
    this.projects.delete(projectId);
    const reg = readRegistry();
    reg.projects = reg.projects.filter((x) => x.id !== projectId);
    writeRegistry(reg);
  }

  private async containerChanged(projectId: string) {
    const status = await this.project(projectId).container.status();
    this.notify('container.updated', { projectId, status });
    return status;
  }

  // ---------- RPC ----------

  readonly handlers: { [M in MethodName]: Handler<M> } = {
    'daemon.info': () => ({
      version: VERSION,
      ai: this.ai.state(),
      mcp: this.ai.mcpState(),
      containerRuntime: containerRuntime(),
      host: this.host,
      port: this.port,
    }),

    'mcp.setEnabled': ({ enabled }) => {
      const s = this.ai.setMcpEnabled(!!enabled);
      this.notify('mcp.updated', s);
      return s;
    },
    'web.link': ({ projectId, nodeId, flow }) => {
      if (projectId) this.project(projectId);
      // the context lives with the code, so the link stays short enough to click in any terminal
      return { path: `/#k=${this.issueLinkCode({ project: projectId, node: nodeId, flow: flow === 'down' || flow === 'up' ? flow : undefined })}` };
    },

    'ai.get': () => this.ai.state(),
    'ai.detect': () => this.ai.detect(),
    'ai.configure': (input, ctx) => this.ai.configure(input, ctx),
    'ai.setEnabled': ({ enabled }) => this.ai.setEnabled(!!enabled),
    'ai.test': async ({ provider }) => {
      try {
        const p = await this.ai.provider(provider);
        const text = await p.complete('Reply with the single word OK.', { cwd: process.cwd(), signal: AbortSignal.timeout(90_000), model: this.ai.model(p.id) });
        return { ok: true, message: text ? `answered: ${text.slice(0, 60)}` : 'answered (empty reply)' };
      } catch (e) {
        return { ok: false, message: (e as Error).message };
      }
    },
    'ai.testJudge': async () => {
      try {
        const j = await this.ai.judge();
        return { ok: true, message: await j.test({ signal: AbortSignal.timeout(30_000) }) };
      } catch (e) {
        return { ok: false, message: (e as Error).message };
      }
    },
    'judge.calls': ({ projectId }) => {
      const p = this.project(projectId);
      if (!p.judgeOn) throw new RpcError(412, 'Jev is not on for this project.');
      return p.judgedCalls();
    },
    'judge.roles': ({ projectId }) => this.project(projectId).rolesMap(),
    'judge.suggestions': ({ projectId }) => this.project(projectId).suggestions(),
    'judge.dismiss': ({ projectId, key }) => {
      this.project(projectId).dismissSuggestion(key);
      return { ok: true as const };
    },

    'projects.list': () => [...this.projects.values()].map((p) => p.describe()),
    'projects.add': ({ root, name }) => this.addProject(root, name),
    'projects.remove': ({ projectId }) => {
      this.removeProject(projectId);
      return { ok: true };
    },
    'projects.update': ({ projectId, settings }) => this.updateSettings(projectId, settings),

    'index.rebuild': ({ projectId }) => {
      void this.project(projectId).indexer.rebuild();
      return { ok: true };
    },
    'graph.get': ({ projectId }) => this.project(projectId).index.graph,
    'graph.search': ({ projectId, query, limit }) => this.project(projectId).index.search(query, limit),
    'graph.smartSearch': ({ projectId, query, limit }) => this.project(projectId).smartSearch(query, limit),
    'node.inspect': ({ projectId, nodeId }) => this.project(projectId).inspect(nodeId),
    'node.summarize': ({ projectId, nodeId, provider, force }) => {
      this.ai.requireActive();
      return this.project(projectId).summarize(nodeId, provider, force);
    },
    'flow.trace': ({ projectId, nodeId, direction, depth }) => this.project(projectId).index.flow(nodeId, direction, depth),
    'graph.annotate': ({ projectId, from, to, label }) => {
      const p = this.project(projectId);
      p.node(from);
      p.node(to);
      if (from === to) throw new RpcError(400, 'A link needs two different nodes.');
      const text = String(label ?? '').trim().slice(0, 200);
      if (!text) throw new RpcError(400, 'Describe the link, e.g. "publishes to queue jobs".');
      p.store.annotate(from, to, text, 'user');
      void p.indexer.rebuild();
      return { ok: true };
    },
    'graph.unannotate': ({ projectId, from, to }) => {
      const p = this.project(projectId);
      const ok = p.store.removeAnnotation(from, to);
      if (ok) void p.indexer.rebuild();
      return { ok };
    },

    'file.read': ({ projectId, path: rel }) => this.project(projectId).readFile(rel),
    'file.write': ({ projectId, path: rel, content, baseHash }) => this.project(projectId).writeFile(rel, content, baseHash),

    'agent.start': async ({ projectId, provider, title }) => {
      this.ai.requireActive();
      const p = this.project(projectId);
      const id = provider ?? this.ai.defaultProvider(p.info.settings.defaultProvider);
      await this.provider(id);
      return this.sessions.start(projectId, id!, title);
    },
    'agent.send': async ({ sessionId, text, focusNodeIds }) => {
      this.ai.requireActive();
      await this.sessions.send(sessionId, text, focusNodeIds);
      return { ok: true };
    },
    'agent.interrupt': ({ sessionId }) => {
      this.sessions.interrupt(sessionId);
      return { ok: true };
    },
    'agent.list': ({ projectId }) => this.sessions.list(projectId),
    'agent.get': ({ sessionId }) => this.sessions.get(sessionId),
    'agent.close': ({ sessionId }) => {
      this.sessions.close(sessionId);
      return { ok: true };
    },

    'edits.list': ({ projectId, status }) => {
      const p = this.project(projectId);
      return p.store
        .listEdits()
        .filter((e) => !status || e.status === status)
        .map((e) => p.present(e));
    },
    'edits.review': ({ editId }) => this.projectForEdit(editId).review(editId, { wait: true }),
    'edits.approve': ({ editId }) => this.projectForEdit(editId).approveEdit(editId),
    'edits.reject': ({ editId }) => this.projectForEdit(editId).rejectEdit(editId),

    'container.status': ({ projectId }) => this.project(projectId).container.status(),
    'container.start': async ({ projectId }) => {
      await this.project(projectId).container.start();
      return this.containerChanged(projectId);
    },
    'container.stop': async ({ projectId, remove }) => {
      await this.project(projectId).container.stop(remove);
      return this.containerChanged(projectId);
    },
    'container.exec': ({ projectId, command, timeoutMs }) => this.project(projectId).container.exec(command, timeoutMs),
    'container.runApp': async ({ projectId }) => {
      await this.project(projectId).container.runApp();
      return this.containerChanged(projectId);
    },
    'container.stopApp': async ({ projectId }) => {
      await this.project(projectId).container.stopApp();
      return this.containerChanged(projectId);
    },
    'container.logs': async ({ projectId, lines }) => ({ text: await this.project(projectId).container.logs(lines) }),

    'runtime.get': ({ projectId }) => ({
      ...this.project(projectId).runtime.snapshot(),
      ingestUrl: `http://127.0.0.1:${this.port}/otlp/${this.ingestToken}/${projectId}`,
    }),
    'runtime.clear': ({ projectId }) => {
      this.project(projectId).runtime.clear();
      this.notify('runtime.updated', { projectId });
      return { ok: true };
    },
  };

  private issueLinkCode(ctx: { project?: string; node?: string; flow?: 'down' | 'up' }): string {
    const now = Date.now();
    for (const [k, v] of this.linkCodes) if (v.exp < now) this.linkCodes.delete(k);
    if (this.linkCodes.size > 200) this.linkCodes.delete(this.linkCodes.keys().next().value!);
    const code = crypto.randomBytes(16).toString('base64url');
    this.linkCodes.set(code, { exp: now + 10 * 60_000, ...ctx });
    return code;
  }

  /** Trade a one-time link code for the access token and the link's target (POST /api/redeem). */
  redeemLinkCode(code: string): { token: string; project?: string; node?: string; flow?: 'down' | 'up' } | undefined {
    const v = this.linkCodes.get(code);
    if (!v) return undefined;
    this.linkCodes.delete(code);
    if (v.exp < Date.now()) return undefined;
    return { token: this.token, project: v.project, node: v.node, flow: v.flow };
  }

  private projectForEdit(editId: string): Project {
    for (const p of this.projects.values()) if (p.store.getEdit(editId)) return p;
    throw new RpcError(404, 'No such edit');
  }

  async dispatch(method: string, params: unknown, ctx: CallCtx = { loopback: false }): Promise<unknown> {
    const h = (this.handlers as Record<string, (p: unknown, c: CallCtx) => unknown>)[method];
    if (!h) throw new RpcError(-32601, `Unknown method ${method}`);
    return h(params ?? {}, ctx);
  }
}
