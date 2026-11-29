import { useEffect, useMemo, useRef, useState } from 'react';
import { KIND_GLYPH, providerLabel, type AgentEvent, type ProviderId } from '@flocode/protocol';
import { client, newSession, openSession, sendToAgent, setError, setFocus, showLeftView, useStore } from '../store';
import { Markdown } from './Markdown';

type Item =
  | { kind: 'user'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; output?: string; isError?: boolean }
  | { kind: 'note'; text: string; tone?: 'err' | 'ok' | 'hl'; nodeIds?: string[]; edit?: boolean };

function toItems(events: AgentEvent[]): Item[] {
  const out: Item[] = [];
  const tools = new Map<string, Extract<Item, { kind: 'tool' }>>();
  for (const e of events) {
    if (e.type === 'user') out.push({ kind: 'user', text: e.text });
    else if (e.type === 'text') {
      const last = out[out.length - 1];
      if (last?.kind === 'text') last.text += e.delta;
      else out.push({ kind: 'text', text: e.delta });
    } else if (e.type === 'tool_call') {
      const t: Extract<Item, { kind: 'tool' }> = { kind: 'tool', id: e.id, name: e.name, input: e.input };
      tools.set(e.id, t);
      out.push(t);
    } else if (e.type === 'tool_result') {
      const t = tools.get(e.id);
      if (t) {
        t.output = e.output;
        t.isError = e.isError;
      }
    } else if (e.type === 'highlight') out.push({ kind: 'note', text: `highlighted ${e.nodeIds.length} nodes${e.note ? ` — ${e.note}` : ''}`, tone: 'hl', nodeIds: e.nodeIds });
    else if (e.type === 'edit_proposed') out.push({ kind: 'note', text: `proposed an edit to ${e.path}`, tone: 'ok', edit: true });
    else if (e.type === 'done' && e.error) out.push({ kind: 'note', text: e.error, tone: 'err' });
    else if (e.type === 'done' && e.costUsd) out.push({ kind: 'note', text: `done · $${e.costUsd.toFixed(4)}` });
  }
  return out;
}

export function AgentPanel() {
  const events = useStore((s) => s.events);
  const sessions = useStore((s) => s.sessions);
  const sessionId = useStore((s) => s.sessionId);
  const providers = useStore((s) => s.ai?.providers ?? []);
  const aiDefault = useStore((s) => s.ai?.defaultProvider);
  const ai = useStore((s) => s.ai);
  const context = useStore((s) => s.agentContext);
  const byId = useStore((s) => s.byId);
  const projects = useStore((s) => s.projects);
  const projectId = useStore((s) => s.projectId);
  const [text, setText] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const session = sessions.find((s) => s.id === sessionId);
  const running = session?.status === 'running';
  const items = useMemo(() => toItems(events), [events]);
  const project = projects.find((p) => p.id === projectId);
  const [provider, setProvider] = useState<ProviderId | undefined>(project?.settings.defaultProvider ?? aiDefault);

  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 200) el.scrollTop = el.scrollHeight;
  }, [items]);

  const submit = async () => {
    const t = text.trim();
    if (!t || running) return;
    setText('');
    try {
      if (!sessionId) await newSession(provider);
      await sendToAgent(t);
    } catch (e) {
      setError(e);
      setText(t);
    }
  };

  return (
    <div className="agent">
      <div className="agent-head">
        <select value={sessionId ?? ''} onChange={(e) => (e.target.value ? void openSession(e.target.value) : useStore.setState({ sessionId: undefined, events: [] }))}>
          <option value="">New conversation</option>
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title} · {providerLabel(s.provider, ai)}
            </option>
          ))}
        </select>
        {!sessionId ? (
          providers.length > 1 ? (
            <select value={provider ?? ''} onChange={(e) => setProvider(e.target.value as ProviderId)} title="Agent">
              {providers.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.available} title={p.reason}>
                  {providerLabel(p.id, ai)}
                  {p.available ? '' : ' (unavailable)'}
                </option>
              ))}
            </select>
          ) : (
            <span className="muted small">{providers[0] ? providerLabel(providers[0].id, ai) : ''}</span>
          )
        ) : (
          <span className="muted small">{session ? providerLabel(session.provider, ai) : ''}</span>
        )}
        {running ? (
          <button onClick={() => void client.call('agent.interrupt', { sessionId: sessionId! })}>Stop</button>
        ) : (
          <button onClick={() => useStore.setState({ sessionId: undefined, events: [] })} title="Start a new conversation">
            New
          </button>
        )}
      </div>

      <div className="agent-log" ref={scroller}>
        {!items.length ? (
          <div className="panel-empty">
            <h3>Ask about this codebase</h3>
            <p>The agent reads the same graph you see. It can explain flows, find where data comes from, and propose changes — which wait for your review in Changes.</p>
            <div className="examples">
              {['What happens end to end when a request comes in?', 'Where does configuration get loaded, and which env vars matter?', 'Which parts of the code talk to the database?'].map((q) => (
                <button key={q} onClick={() => setText(q)}>
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {items.map((it, i) => {
          if (it.kind === 'user') return <div key={i} className="msg user">{it.text}</div>;
          if (it.kind === 'text') return <div key={i} className="msg bot"><Markdown text={it.text} /></div>;
          if (it.kind === 'tool') return <ToolRow key={i} item={it} />;
          return (
            <div key={i} className={`note ${it.tone ?? ''}`}>
              {it.tone === 'hl' && it.nodeIds ? (
                <a onClick={() => setFocus({ nodeIds: it.nodeIds!, kind: 'highlight', note: it.text })}>◎ {it.text}</a>
              ) : it.edit ? (
                <a onClick={() => showLeftView('edits')} title="Review it in Changes">{it.text} · review</a>
              ) : (
                it.text
              )}
            </div>
          );
        })}
        {running ? <div className="note working">working…</div> : null}
      </div>

      {context.length ? (
        <div className="ctx">
          {context.map((id) => {
            const n = byId.get(id);
            return (
              <span key={id} className="chip">
                {n ? `${KIND_GLYPH[n.kind]} ${n.name}` : id}
                <button onClick={() => useStore.setState((s) => ({ agentContext: s.agentContext.filter((x) => x !== id) }))}>×</button>
              </span>
            );
          })}
        </div>
      ) : null}
      <div className="composer">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={running ? 'The agent is working…' : 'Ask, or describe a change…  (Enter to send, Shift+Enter for a new line)'}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void submit();
            }
          }}
          rows={3}
        />
        <button className="primary" disabled={!text.trim() || running} onClick={() => void submit()}>
          Send
        </button>
      </div>
    </div>
  );
}

function ToolRow({ item }: { item: Extract<Item, { kind: 'tool' }> }) {
  const [open, setOpen] = useState(false);
  const arg = typeof item.input === 'object' && item.input ? Object.values(item.input as Record<string, unknown>).find((v) => typeof v === 'string') : item.input;
  return (
    <div className={`tool${item.isError ? ' err' : ''}`}>
      <button className="tool-head" onClick={() => setOpen(!open)}>
        <span className="caret">{open ? '▾' : '▸'}</span>
        <span className="tn">{item.name}</span>
        <span className="ta">{typeof arg === 'string' ? arg.slice(0, 80) : ''}</span>
        {item.output === undefined ? <span className="spin" /> : null}
      </button>
      {open ? (
        <div className="tool-body">
          <pre>{JSON.stringify(item.input, null, 2)}</pre>
          {item.output !== undefined ? <pre className="out">{item.output}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}
