import crypto from 'node:crypto';
import type { AgentEvent, AgentSessionInfo, ProviderId } from '@flocode/protocol';
import { RpcError } from '@flocode/protocol';
import type { Hub } from '../hub.js';
import { systemPrompt } from './tools.js';

interface Live {
  info: AgentSessionInfo;
  resumeId?: string;
  abort?: AbortController;
}

const MAX_EVENTS = 3000;

/**
 * Agent sessions live in the daemon, not in a client: the web app and the TUI
 * can attach to the same conversation, and history survives restarts.
 */
export class SessionManager {
  private live = new Map<string, Live>();

  constructor(private hub: Hub) {}

  private load(id: string): Live {
    let s = this.live.get(id);
    if (s) return s;
    for (const p of this.hub.projects.values()) {
      const found = p.store.listSessions().find((x) => x.id === id) as (AgentSessionInfo & { resumeId?: string }) | undefined;
      if (found) {
        const { resumeId, ...info } = found;
        s = { info: { ...info, status: info.status === 'running' ? 'idle' : info.status }, resumeId };
        this.live.set(id, s);
        return s;
      }
    }
    throw new RpcError(404, 'No such agent session');
  }

  list(projectId: string): AgentSessionInfo[] {
    const p = this.hub.project(projectId);
    const stored = p.store.listSessions();
    return stored.map((s) => {
      const live = this.live.get(s.id);
      const info = live ? live.info : s;
      return { ...info, events: info.events.slice(-1) };
    });
  }

  get(id: string): AgentSessionInfo {
    return this.load(id).info;
  }

  start(projectId: string, provider: ProviderId, title?: string): AgentSessionInfo {
    this.hub.project(projectId);
    const info: AgentSessionInfo = {
      id: crypto.randomUUID(),
      projectId,
      provider,
      title: title ?? 'New session',
      status: 'idle',
      createdAt: Date.now(),
      events: [],
    };
    this.live.set(info.id, { info });
    this.persist(info.id);
    this.hub.notify('agent.session', info);
    return info;
  }

  close(id: string) {
    const s = this.load(id);
    s.abort?.abort();
    this.live.delete(id);
    this.hub.project(s.info.projectId).store.deleteSession(id);
  }

  emit(id: string, event: AgentEvent) {
    const s = this.live.get(id);
    if (!s) return;
    const evs = s.info.events;
    // coalesce streamed text so stored history stays compact
    const last = evs[evs.length - 1];
    if (event.type === 'text' && last?.type === 'text') last.delta += event.delta;
    else evs.push(event.type === 'text' ? { ...event } : event);
    if (evs.length > MAX_EVENTS) evs.splice(0, evs.length - MAX_EVENTS);
    this.hub.notify('agent.event', { sessionId: id, projectId: s.info.projectId, event });
  }

  private setStatus(s: Live, status: AgentSessionInfo['status'], message?: string) {
    s.info.status = status;
    this.emit(s.info.id, { type: 'status', status, message });
    this.hub.notify('agent.session', { ...s.info, events: [] });
  }

  private persist(id: string) {
    const s = this.live.get(id);
    if (!s) return;
    this.hub.project(s.info.projectId).store.putSession({ ...s.info, resumeId: s.resumeId } as AgentSessionInfo);
  }

  interrupt(id: string) {
    this.load(id).abort?.abort();
  }

  /** AI was switched off: stop every running turn. */
  interruptAll() {
    for (const s of this.live.values()) s.abort?.abort();
  }

  async send(id: string, text: string, focusNodeIds?: string[]) {
    const s = this.load(id);
    if (s.info.status === 'running') throw new RpcError(409, 'The agent is still working on the previous message. Interrupt it or wait.');
    const project = this.hub.project(s.info.projectId);
    const provider = await this.hub.provider(s.info.provider);
    s.info.provider = provider.id; // sessions from before named endpoints said "openai"
    if (s.info.title === 'New session') s.info.title = text.slice(0, 60);

    let prompt = text;
    if (focusNodeIds?.length) {
      const gi = project.index;
      const lines = focusNodeIds
        .map((nid) => gi.byId.get(nid))
        .filter(Boolean)
        .map((n) => `- ${n!.kind} ${n!.name} {${n!.id}}${n!.file ? ` at ${n!.file}:${n!.startLine ?? 1}` : ''}`);
      if (lines.length) prompt = `[The developer has these nodes selected in the graph]\n${lines.join('\n')}\n\n${text}`;
    }
    this.emit(id, { type: 'user', text });
    this.setStatus(s, 'running');
    const abort = new AbortController();
    s.abort = abort;
    void (async () => {
      try {
        // nothing selected: Jev guesses what the question is about, so the agent starts there instead of searching
        if (!focusNodeIds?.length && project.judgeOn) {
          const route = await project.routeQuestion(text, AbortSignal.any([abort.signal, AbortSignal.timeout(6000)])).catch(() => undefined);
          const gi = project.index;
          const nodes = (route?.nodeIds ?? []).map((nid) => gi.byId.get(nid)).filter((n) => !!n);
          if (nodes.length) {
            const lines = nodes.map((n) => `- ${n.kind} ${n.name} {${n.id}}${n.file ? ` at ${n.file}:${n.startLine ?? 1}` : ''}`);
            prompt = `[Probably relevant (a quick automatic guess; verify before relying on it)]\n${lines.join('\n')}\n\n${prompt}`;
            this.emit(id, { type: 'highlight', nodeIds: nodes.map((n) => n.id), note: `Jev: probably about ${nodes.map((n) => n.name).join(', ')}` });
          }
        }
        const r = await provider.runTurn({
          prompt,
          resumeId: s.resumeId,
          cwd: project.root,
          systemPrompt: systemPrompt(project),
          mcpUrl: `http://127.0.0.1:${this.hub.port}/mcp/${project.id}/${id}`,
          mcpToken: this.hub.mcpToken,
          signal: abort.signal,
          model: this.hub.ai.model(provider.id),
          emit: (e) => this.emit(id, e),
          setResumeId: (rid) => (s.resumeId = rid),
        });
        this.emit(id, { type: 'done', costUsd: r.costUsd });
        this.setStatus(s, 'idle');
      } catch (e) {
        const aborted = abort.signal.aborted;
        const msg = aborted ? 'interrupted' : (e as Error).message;
        this.emit(id, { type: 'done', error: msg });
        this.setStatus(s, aborted ? 'idle' : 'error', msg);
      } finally {
        s.abort = undefined;
        this.persist(id);
      }
    })();
  }
}
