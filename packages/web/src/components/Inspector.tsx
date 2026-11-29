import { useEffect, useMemo, useState } from 'react';
import CodeMirror, { EditorView } from '@uiw/react-codemirror';
import { lineNumbers } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { parseExplanation, providerLabel, ROLES, truncate, type EdgeKind, type Explanation, type GraphNode, type LinkSuggestion, type NodeRef } from '@flocode/protocol';
import { EDGE_COLOR, KIND_COLOR, KIND_LABEL } from '../graphView';
import { Icon } from '../icons';
import { addToAgentContext, client, openCode, select, setError, showOnMap, traceFlow, useStore } from '../store';
import { codeTheme, loadLang } from './codeTheme';

export function Inspector() {
  const detail = useStore((s) => s.detail);
  const selectedId = useStore((s) => s.selectedId);
  const projectId = useStore((s) => s.projectId);
  const ai = useStore((s) => s.ai);
  const aiOn = !!ai?.active;
  const agentsOn = !!ai?.agents;
  const centerView = useStore((s) => s.centerView);
  const [linking, setLinking] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => setLinking(false), [detail?.node.id]);

  if (!selectedId) {
    return (
      <div className="empty-state">
        <Icon name="target" size={28} />
        <b>Select something</b>
        <span>Click a box on the map or a file in the sidebar.</span>
        <div className="keys">
          <span><kbd>Ctrl K</kbd> find</span>
          <span><kbd>Alt ←</kbd> back</span>
          <span><kbd>dbl-click</kbd> open box</span>
        </div>
      </div>
    );
  }
  if (!detail || detail.node.id !== selectedId) return <div className="empty-state"><div className="loader" /></div>;
  const n = detail.node;
  const isCode = !!n.file && n.kind !== 'dir';
  const isSymbol = n.kind === 'function' || n.kind === 'method' || n.kind === 'class';
  const lines = n.startLine && n.endLine && n.kind !== 'file' ? n.endLine - n.startLine + 1 : undefined;

  const summarize = async (force = false) => {
    setBusy(true);
    try {
      const s = await client.call('node.summarize', { projectId: projectId!, nodeId: n.id, force });
      useStore.setState((st) => (st.detail?.node.id === n.id ? { detail: { ...st.detail, summary: s } } : {}));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const callers = dedupe(detail.callers);
  const callees = dedupe(detail.callees);

  return (
    <div className="inspector">
      <header className="insp-head" style={{ ['--kc' as string]: KIND_COLOR[n.kind] }}>
        <div className="insp-title">
          <span className="tile lg">
            <Icon name={n.kind} size={18} />
          </span>
          <div className="min0">
            <div className="nm" title={n.name}>{n.name}</div>
            <div className="meta">
              <span className="kind-chip">{KIND_LABEL[n.kind]}</span>
              {n.test ? <span className="kind-chip">test</span> : null}
              {detail.role ? (
                <span className="kind-chip role" title={`What this is for, judged by Jev (${Math.round(detail.role.p * 100)}% sure): ${ROLES[detail.role.id].hint}`}>
                  {ROLES[detail.role.id].label}
                </span>
              ) : null}
              {n.kind === 'route'
                ? ((n.meta?.methods as string[] | undefined) ?? []).map((m) => (
                    <b key={m} className={`verb v-${m.toLowerCase()}`}>{m}</b>
                  ))
                : null}
              {n.file ? (
                <a className="loc" onClick={() => isCode && openCode(n.file!, n.kind === 'file' ? undefined : n.startLine, n.kind === 'file' ? undefined : n.endLine)} title={n.file}>
                  {n.file.split('/').pop()}
                  {n.startLine && n.kind !== 'file' && n.kind !== 'dir' ? `:${n.startLine}` : ''}
                </a>
              ) : null}
            </div>
          </div>
        </div>
        {n.signature ? (
          <code className="sig" title={n.signature}>
            {n.signature}
          </code>
        ) : null}
        <div className="actions">
          <Action icon="flow" label="Flow" title="Trace what this leads to" onClick={() => void traceFlow(n.id, 'down')} />
          <Action icon="up" label="Callers" title="Trace what leads here" onClick={() => void traceFlow(n.id, 'up')} />
          {isCode ? (
            centerView === 'code' ? (
              <Action icon="map" label="Map" title="Show on the map" onClick={() => showOnMap(n.id)} />
            ) : (
              <Action icon="code" label="Code" title="Open in the code reader" onClick={() => openCode(n.file!, n.kind === 'file' ? undefined : n.startLine, n.kind === 'file' ? undefined : n.endLine)} />
            )
          ) : null}
          <Action icon="link" label="Link" title="Record a connection the analysis can't see (queues, DI, config)" on={linking} onClick={() => setLinking((v) => !v)} />
          {aiOn ? <Action icon="spark" label="Ask" title="Ask the agent about this" onClick={() => addToAgentContext(n.id)} /> : null}
        </div>
      </header>

      <div className="insp-body">
        {linking ? <LinkForm from={n} onDone={() => setLinking(false)} /> : null}

        <div className="tiles">
          <Tile icon="arrowIn" value={callers.length} label="in" />
          <Tile icon="arrowOut" value={callees.length} label="out" />
          {n.kind === 'dir' || n.kind === 'file' ? (
            <Tile icon="layers" value={detail.children.length} label="inside" />
          ) : (
            <Tile icon="test" value={detail.tests.length} label="tests" tone={!detail.tests.length && isSymbol && !n.test ? 'warn' : undefined} />
          )}
          {lines ? <Tile icon="lines" value={lines} label="lines" /> : null}
        </div>

        {detail.runtime ? (
          <div className="tiles runtime">
            <Tile icon="pulse" value={fmt(detail.runtime.count)} label="calls" tone="ok" />
            <Tile icon="x" value={detail.runtime.errors} label="errors" tone={detail.runtime.errors ? 'err' : undefined} />
            <Tile icon="history" value={`${detail.runtime.avgMs.toFixed(0)}`} label="avg ms" />
            <Tile icon="history" value={`${detail.runtime.p95Ms.toFixed(0)}`} label="p95 ms" />
          </div>
        ) : null}

        {aiOn && (agentsOn || detail.summary) ? (
          <div className="ai-card">
            <div className="ai-head">
              <Icon name="spark" size={13} />
              <span>AI explanation</span>
              {detail.summary?.stale ? (
                <span className="stale" title={ai?.judge.active ? 'The code changed since this was written. Update asks Jev first whether it still holds, so a new one is only written when needed.' : 'The code changed since this was written: update for an up-to-date one'}>
                  stale
                </span>
              ) : detail.summary?.check?.revalidatedAt ? (
                <span className="checked" title="The code changed, and Jev judged that this explanation still describes it">still current</span>
              ) : null}
              <span className="spacer" />
              {detail.summary && agentsOn ? (
                <button
                  className="ghost xs"
                  disabled={busy}
                  onClick={() => void summarize(!detail.summary?.stale)}
                  title={`by ${providerLabel(detail.summary.provider, ai)} · ${detail.summary.stale ? 'update' : 'write a new one'}`}
                >
                  {busy ? '…' : detail.summary.stale ? 'update' : 'refresh'}
                </button>
              ) : null}
            </div>
            {detail.summary ? (
              <ExplanationView text={detail.summary.text} refs={[...callees, ...detail.children]} unsupported={detail.summary.check?.unsupported} />
            ) : (
              <button className="ghost" disabled={busy} onClick={() => void summarize()}>
                {busy ? 'Reading the code…' : 'Explain this'}
              </button>
            )}
          </div>
        ) : null}

        {n.kind === 'route' && Array.isArray(n.meta?.raw) ? (
          <div className="chips">
            {(n.meta.raw as string[]).map((r) => (
              <code key={r}>{r}</code>
            ))}
          </div>
        ) : null}

        <Refs title="Incoming" icon="arrowIn" refs={callers} dir="in" />
        <Refs title="Outgoing" icon="arrowOut" refs={callees} dir="out" />
        {detail.suggestions?.length ? <Suggestions node={n} list={detail.suggestions} /> : null}

        {isSymbol && detail.source ? <SourcePreview node={n} source={detail.source} /> : null}

        {detail.children.length ? <Refs title={n.kind === 'class' ? 'Members' : 'Contents'} icon="layers" refs={detail.children} dir="none" limit={12} /> : null}
        {detail.tests.length ? <Refs title="Tests" icon="test" refs={detail.tests} dir="none" limit={6} /> : null}

        {detail.history.length ? (
          <details className="isec history">
            <summary>
              <Icon name="history" size={13} /> History <span className="count">{detail.history.length}</span>
            </summary>
            {detail.history.map((c) => (
              <div key={c.hash} className="commit" title={`${c.hash} · ${c.author} · ${c.date}`}>
                <code>{c.hash.slice(0, 7)}</code>
                <span className="subj">{c.subject}</span>
                <span className="muted">{relDate(c.date)}</span>
              </div>
            ))}
          </details>
        ) : null}
      </div>
    </div>
  );
}

/** The AI explanation: gist, pseudocode (or the main parts), data in/out, effects, cautions. */
function ExplanationView({ text, refs, unsupported = [] }: { text: string; refs: NodeRef[]; unsupported?: string[] }) {
  const e = useMemo(() => parseExplanation(text), [text]);
  const doubt = new Set(unsupported);
  const doubtTitle = 'Jev did not find this in the code: check before relying on it';
  if (!e) return <p className="ai-plain">{text}</p>; // written before explanations were structured
  return (
    <div className="explain">
      <p className="gist">{e.gist}</p>
      {e.steps.length ? <Pseudo steps={e.steps} refs={refs} /> : null}
      {e.input || e.output ? (
        <div className="io">
          {e.input ? (
            <div>
              <span className="lbl">in</span>
              {e.input}
            </div>
          ) : null}
          {e.output ? (
            <div>
              <span className="lbl">out</span>
              {e.output}
            </div>
          ) : null}
        </div>
      ) : null}
      {e.effects.length ? (
        <div className="effects">
          {e.effects.map((x) => (
            <span key={x} className={`effect${doubt.has(x) ? ' doubt' : ''}`} title={doubt.has(x) ? doubtTitle : undefined}>
              {doubt.has(x) ? '? ' : ''}
              {x}
            </span>
          ))}
        </div>
      ) : null}
      {e.watch.map((w) => (
        <div key={w} className={`watch${doubt.has(w) ? ' doubt' : ''}`} title={doubt.has(w) ? doubtTitle : undefined}>
          <span>{doubt.has(w) ? '?' : '!'}</span>
          {w}
        </div>
      ))}
      {doubt.size ? <div className="doubt-note">? = Jev could not find this in the code</div> : null}
    </div>
  );
}

const KEYWORD = /^(if|else if|else|elif|for each|for|while|return|throw|raise|try|catch|except|finally|await|yield|break|continue|switch|case|otherwise|then|end)\b/i;

/** Pseudocode lines: keywords picked out, nesting kept, `names` that are nodes are links. */
function Pseudo({ steps, refs }: { steps: Explanation['steps']; refs: NodeRef[] }) {
  const byName = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of refs) {
      m.set(r.name, r.id);
      const short = r.name.split('.').pop()!;
      if (!m.has(short)) m.set(short, r.id);
    }
    return m;
  }, [refs]);
  return (
    <div className="pseudo">
      {steps.map((raw, i) => {
        const indent = Math.min(6, Math.floor((raw.length - raw.trimStart().length) / 2));
        const line = raw.trim().replace(/^[-*•]\s+|^\d+[.)]\s+/, '');
        const kw = KEYWORD.exec(line)?.[0];
        const rest = kw ? line.slice(kw.length) : line;
        return (
          <div key={i} className="pl" style={{ paddingLeft: indent * 14 }}>
            {kw ? <span className="kw">{kw}</span> : null}
            {rest.split(/(`[^`]+`)/g).map((t, j) => {
              if (!(t.startsWith('`') && t.endsWith('`') && t.length > 2)) return t;
              const name = t.slice(1, -1);
              const id = byName.get(name.replace(/\(.*\)$/, '')) ?? byName.get(name.replace(/\(.*\)$/, '').split('.').pop()!);
              return id ? (
                <a key={j} className="nref" onClick={() => void select(id, { reveal: true })} title="Go to it">
                  {name}
                </a>
              ) : (
                <code key={j}>{name}</code>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function Action({ icon, label, title, onClick, on }: { icon: string; label: string; title: string; onClick(): void; on?: boolean }) {
  return (
    <button className={`action${on ? ' on' : ''}`} onClick={onClick} title={title}>
      <Icon name={icon} size={15} />
      <span>{label}</span>
    </button>
  );
}

function Tile({ icon, value, label, tone }: { icon: string; value: number | string; label: string; tone?: 'warn' | 'err' | 'ok' }) {
  return (
    <div className={`tile-stat${tone ? ` ${tone}` : ''}`}>
      <Icon name={icon} size={13} />
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

type Ref = NodeRef & { times: number };

/** one row per (node, edge kind); repeated edges become a ×n count */
function dedupe(refs: NodeRef[]): Ref[] {
  const m = new Map<string, Ref>();
  for (const r of refs) {
    const k = `${r.id}|${r.edgeKind ?? ''}`;
    const cur = m.get(k);
    if (cur) cur.times++;
    else m.set(k, { ...r, times: 1 });
  }
  return [...m.values()];
}

const EDGE_WORD: Partial<Record<EdgeKind, string>> = { calls: 'call', http: 'HTTP', serves: 'handler', queries: 'SQL', reads_env: 'env', external: 'API', imports: 'import', annotated: 'link' };

function Refs({ title, icon, refs, dir, limit = 8 }: { title: string; icon: string; refs: (NodeRef & { times?: number })[]; dir: 'in' | 'out' | 'none'; limit?: number }) {
  const [all, setAll] = useState(false);
  // a guessed or Jev-picked link: show where the candidate lives, so candidates with one name can be told apart
  const loc = (r: NodeRef) => r.defFile ?? r.file;
  if (!refs.length && dir === 'none') return null;
  const shown = all ? refs : refs.slice(0, limit);
  return (
    <div className="isec">
      <div className="isec-title">
        <Icon name={icon} size={13} />
        {title}
        <span className="count">{refs.length}</span>
      </div>
      {!refs.length ? <div className="none">none</div> : null}
      {shown.map((r, i) => {
        const ek = dir !== 'none' ? r.edgeKind : undefined;
        return (
          <button key={r.id + (r.edgeKind ?? '') + i} className="ref-row" onClick={() => void select(r.id, { reveal: true })} title={[r.label, r.file ? `${r.file}${r.line ? `:${r.line}` : ''}` : ''].filter(Boolean).join('\n')}>
            {ek ? (
              <span className="ek" style={{ color: EDGE_COLOR[ek] === EDGE_COLOR.calls ? 'var(--fg2)' : EDGE_COLOR[ek] }} title={EDGE_WORD[ek] ?? ek}>
                <Icon name={ek} size={12} />
              </span>
            ) : null}
            <Icon name={r.kind} size={13} style={{ color: KIND_COLOR[r.kind] }} />
            <span className="nm">{r.name}</span>
            {r.label ? <span className="data">{truncate(r.label, 36)}</span> : <span className="spacer" />}
            {r.times && r.times > 1 ? <span className="times">×{r.times}</span> : null}
            {r.judged ? (
              <span className="how jev" title={`An ambiguous call: Jev picked this target${r.confidence !== undefined ? ` (${Math.round(r.confidence * 100)}% likely)` : ''}`}>
                Jev{r.confidence !== undefined ? ` ${Math.round(r.confidence * 100)}%` : ''}
              </span>
            ) : r.confidence !== undefined && r.confidence < 0.8 ? (
              <span className="how" title="A guess: several definitions share this name">
                maybe
              </span>
            ) : null}
            {loc(r) && r.kind !== 'file' ? <span className="loc">{loc(r)!.split('/').pop()}</span> : null}
            {r.edgeKind === 'annotated' && dir !== 'none' ? (
              <span
                className="unlink"
                role="button"
                title="Remove this link"
                onClick={(e) => {
                  e.stopPropagation();
                  const { projectId, detail } = useStore.getState();
                  if (!projectId || !detail) return;
                  const [from, to] = dir === 'out' ? [detail.node.id, r.id] : [r.id, detail.node.id];
                  void client.call('graph.unannotate', { projectId, from, to }).catch(setError);
                }}
              >
                <Icon name="x" size={11} />
              </span>
            ) : null}
          </button>
        );
      })}
      {refs.length > limit && !all ? (
        <button className="more" onClick={() => setAll(true)}>
          +{refs.length - limit} more
        </button>
      ) : null}
    </div>
  );
}

/** read-only source of the symbol, numbered as in the file */
function SourcePreview({ node, source }: { node: GraphNode; source: string }) {
  const [lang, setLang] = useState<Extension>();
  useEffect(() => {
    let live = true;
    if (node.file) loadLang(node.file).then((l) => live && setLang(l));
    return () => {
      live = false;
    };
  }, [node.file]);
  const offset = (node.startLine ?? 1) - 1;
  const ext = useMemo(() => {
    const e: Extension[] = [codeTheme, EditorView.editable.of(false), lineNumbers({ formatNumber: (k) => String(k + offset) })];
    if (lang) e.push(lang);
    return e;
  }, [lang, offset]);
  return (
    <div className="isec">
      <div className="isec-title">
        <Icon name="code" size={13} />
        Source
        <span className="spacer" />
        <button className="ghost xs" onClick={() => openCode(node.file!, node.startLine, node.endLine)}>
          Open <Icon name="chevron" size={11} />
        </button>
      </div>
      <div className="source-preview">
        <CodeMirror value={source} theme="none" extensions={ext} editable={false} basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLine: false, highlightActiveLineGutter: false }} />
      </div>
    </div>
  );
}

/** Manual link: a person records an edge the static analysis can't see. Pure graph data, no AI. */
/** Runtime links Jev thinks exist (a shared event, queue or method name): accept records them as links, dismiss hides them. */
function Suggestions({ node, list }: { node: GraphNode; list: LinkSuggestion[] }) {
  const projectId = useStore((s) => s.projectId)!;
  const drop = (key: string) =>
    useStore.setState((st) => (st.detail?.node.id === node.id ? { detail: { ...st.detail, suggestions: st.detail.suggestions?.filter((x) => x.key !== key) } } : {}));
  const accept = async (x: LinkSuggestion) => {
    try {
      await client.call('graph.annotate', { projectId, from: x.from, to: x.to, label: `"${x.value}"` });
      drop(x.key);
    } catch (e) {
      setError(e);
    }
  };
  const dismiss = async (x: LinkSuggestion) => {
    try {
      await client.call('judge.dismiss', { projectId, key: x.key });
      drop(x.key);
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="isec suggestions">
      <div className="isec-title" title="Places that share a string with this code but have no link the analysis can see. Jev thinks they are connected at runtime.">
        <Icon name="link" size={13} /> Possible runtime links <span className="count">{list.length}</span>
      </div>
      {list.map((x) => {
        const out = x.from === node.id;
        const other = out ? x.to : x.from;
        return (
          <div key={x.key} className="sugg">
            <Icon name={out ? 'arrowOut' : 'arrowIn'} size={12} />
            <a className="nm" onClick={() => void select(other)} title={other}>{out ? x.toName : x.fromName}</a>
            <code className="via" title="the shared string">{x.value}</code>
            <span className="how" title="How likely Jev thinks this link is real">Jev {Math.round(x.p * 100)}%</span>
            <span className="grow" />
            <button className="mini" onClick={() => void accept(x)} title="Record this as a link on the map">Add link</button>
            <button className="mini ghost" onClick={() => void dismiss(x)} title="Not a real link: don't suggest it again">Dismiss</button>
          </div>
        );
      })}
    </div>
  );
}

function LinkForm({ from, onDone }: { from: GraphNode; onDone(): void }) {
  const projectId = useStore((s) => s.projectId)!;
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<GraphNode[]>([]);
  const [to, setTo] = useState<GraphNode>();
  const [label, setLabel] = useState('');
  useEffect(() => {
    if (to || q.trim().length < 2) return setHits([]);
    const t = setTimeout(() => {
      client.call('graph.search', { projectId, query: q, limit: 8 }).then((h) => setHits(h.filter((x) => x.id !== from.id)), () => {});
    }, 150);
    return () => clearTimeout(t);
  }, [q, to, projectId, from.id]);
  const save = async () => {
    try {
      await client.call('graph.annotate', { projectId, from: from.id, to: to!.id, label });
      onDone();
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="isec link-form">
      <div className="isec-title">
        <Icon name="link" size={13} /> Link to…
      </div>
      {to ? (
        <div className="row">
          <Icon name={to.kind} size={13} style={{ color: KIND_COLOR[to.kind] }} />
          <b>{to.name}</b>
          <button className="ghost xs" onClick={() => setTo(undefined)}>
            change
          </button>
        </div>
      ) : (
        <>
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search target…" spellCheck={false} />
          {hits.map((h) => (
            <button key={h.id} className="ref-row" onClick={() => setTo(h)}>
              <Icon name={h.kind} size={13} style={{ color: KIND_COLOR[h.kind] }} />
              <span className="nm">{h.name}</span>
              <span className="spacer" />
              {h.file ? <span className="loc">{h.file.split('/').pop()}</span> : null}
            </button>
          ))}
        </>
      )}
      <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder='How? e.g. "publishes to jobs queue"' maxLength={200} />
      <div className="row">
        <button className="primary" disabled={!to || !label.trim()} onClick={() => void save()}>
          Add link
        </button>
        <button className="ghost" onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function fmt(n: number) {
  return n > 999 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function relDate(d: string): string {
  const t = Date.parse(d);
  if (Number.isNaN(t)) return d;
  const days = Math.floor((Date.now() - t) / 86_400_000);
  if (days < 1) return 'today';
  if (days < 30) return `${days}d`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}
