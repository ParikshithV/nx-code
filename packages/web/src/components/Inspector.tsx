import { useEffect, useMemo, useRef, useState } from 'react';
import CodeMirror, { EditorView, type ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { languages } from '@codemirror/language-data';
import { LanguageDescription, type LanguageSupport } from '@codemirror/language';
import { oneDark } from '@codemirror/theme-one-dark';
import { KIND_GLYPH, PROVIDER_LABEL, structuralSummary, truncate, type GraphNode, type NodeRef, type ProviderId } from '@flocode/protocol';
import { KIND_COLOR } from '../graphView';
import { addToAgentContext, client, select, setError, traceFlow, useStore } from '../store';

export function Inspector() {
  const detail = useStore((s) => s.detail);
  const selectedId = useStore((s) => s.selectedId);
  const projectId = useStore((s) => s.projectId);
  const aiOn = useStore((s) => !!s.ai?.active);
  const [tab, setTab] = useState<'overview' | 'code'>('overview');
  const [linking, setLinking] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (detail?.node.kind === 'dir') setTab('overview');
    setLinking(false);
  }, [detail?.node.id]);

  if (!selectedId) {
    return (
      <div className="panel-empty">
        <h3>Nothing selected</h3>
        <p>Click a box on the map, a route in the sidebar, or a search result. You'll see what it does, what calls it, what it calls and with which data, plus its code.</p>
        <p className="muted">Double-click folders and files to open them up. Use "Trace flow" to follow a request end to end.</p>
      </div>
    );
  }
  if (!detail || detail.node.id !== selectedId) return <div className="panel-empty muted">Loading…</div>;
  const n = detail.node;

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

  return (
    <div className="inspector">
      <div className="insp-head">
        <div className="insp-title">
          <span className="glyph" style={{ color: KIND_COLOR[n.kind] }}>
            {KIND_GLYPH[n.kind]}
          </span>
          <span className="nm">{n.name}</span>
          <span className="kind">{n.kind}</span>
          {n.test ? <span className="kind">test</span> : null}
        </div>
        {n.file ? (
          <div className="insp-loc">
            {n.file}
            {n.startLine && n.kind !== 'file' && n.kind !== 'dir' ? `:${n.startLine}–${n.endLine}` : ''}
          </div>
        ) : null}
        {n.signature ? <code className="sig">{n.signature}</code> : null}
        <div className="insp-actions">
          <button onClick={() => void traceFlow(n.id, 'down')} title="What does this lead to?">
            Trace flow ↓
          </button>
          <button onClick={() => void traceFlow(n.id, 'up')} title="What leads here?">
            Callers ↑
          </button>
          {aiOn ? <button onClick={() => addToAgentContext(n.id)}>Ask agent</button> : null}
          <button onClick={() => setLinking((v) => !v)} title="Add a connection the code analysis can't see (queues, DI, config wiring)">
            Link to…
          </button>
          {n.file && n.kind !== 'dir' ? (
            <div className="seg">
              <button className={tab === 'overview' ? 'on' : ''} onClick={() => setTab('overview')}>
                Overview
              </button>
              <button className={tab === 'code' ? 'on' : ''} onClick={() => setTab('code')}>
                Code
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {tab === 'code' && n.file ? (
        <CodeTab file={n.file} line={n.kind === 'file' ? 1 : (n.startLine ?? 1)} endLine={n.kind === 'file' ? undefined : n.endLine} />
      ) : (
        <div className="insp-body">
          {linking ? <LinkForm from={n} onDone={() => setLinking(false)} /> : null}
          <section>
            <div className="sec-title">
              What it does
              <span className="spacer" />
              {aiOn && detail.summary ? (
                <button className="link" disabled={busy} onClick={() => void summarize(true)}>
                  {busy ? 'thinking…' : 'refresh AI'}
                </button>
              ) : null}
            </div>
            <ul className="facts">
              {structuralSummary(detail).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            {aiOn && detail.summary ? (
              <p className="summary">
                {detail.summary.text}
                <span className="muted small"> — {PROVIDER_LABEL[detail.summary.provider as ProviderId] ?? detail.summary.provider}</span>
              </p>
            ) : aiOn ? (
              <button disabled={busy} onClick={() => void summarize()}>
                {busy ? 'Reading the code…' : 'Explain with AI'}
              </button>
            ) : null}
          </section>

          {detail.runtime ? (
            <section>
              <div className="sec-title">Observed at runtime</div>
              <div className="stats">
                <span>
                  <b>{detail.runtime.count}</b> calls
                </span>
                <span className={detail.runtime.errors ? 'err' : ''}>
                  <b>{detail.runtime.errors}</b> errors
                </span>
                <span>
                  avg <b>{detail.runtime.avgMs.toFixed(1)}</b>ms
                </span>
                <span>
                  p95 <b>{detail.runtime.p95Ms.toFixed(1)}</b>ms
                </span>
              </div>
              {detail.runtime.samples[0] ? <pre className="sample">{JSON.stringify(detail.runtime.samples[0], null, 2)}</pre> : null}
            </section>
          ) : null}

          {n.kind === 'route' && n.meta?.raw ? (
            <section>
              <div className="sec-title">Written as</div>
              <div className="chips">
                {(n.meta.raw as string[]).map((r) => (
                  <code key={r}>{r}</code>
                ))}
              </div>
            </section>
          ) : null}

          <RefList title="Comes in from" empty="Nothing in the project points here." refs={detail.callers} dir="in" />
          <RefList title="Goes out to" empty="It doesn't call anything inside the project." refs={detail.callees} dir="out" />
          {detail.children.length ? <RefList title="Contains" refs={detail.children} dir="none" limit={80} /> : null}
          {detail.tests.length ? <RefList title="Tests that reach it" refs={detail.tests} dir="none" /> : null}

          {detail.history.length ? (
            <section>
              <div className="sec-title">Recent changes</div>
              {detail.history.map((c) => (
                <div key={c.hash} className="commit">
                  <code>{c.hash}</code> <span className="muted">{c.date}</span> {c.subject} <span className="muted">— {c.author}</span>
                </div>
              ))}
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}

const EDGE_WORD: Record<string, string> = {
  calls: 'call',
  http: 'HTTP',
  serves: 'handler',
  queries: 'SQL',
  reads_env: 'env',
  external: 'API',
  imports: 'import',
  annotated: 'note',
};

/** Manual link: a person records an edge the static analysis can't see. Pure graph data, no AI. */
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
    <section className="link-form">
      <div className="sec-title">Link {from.name} to…</div>
      {to ? (
        <div className="row">
          <span className="glyph" style={{ color: KIND_COLOR[to.kind] }}>
            {KIND_GLYPH[to.kind]}
          </span>
          <b>{to.name}</b>
          <button className="link" onClick={() => setTo(undefined)}>
            change
          </button>
        </div>
      ) : (
        <>
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="search for the target node" spellCheck={false} />
          {hits.map((h) => (
            <button key={h.id} className="ref-row" onClick={() => setTo(h)}>
              <span className="glyph" style={{ color: KIND_COLOR[h.kind] }}>
                {KIND_GLYPH[h.kind]}
              </span>
              <span className="nm">{h.name}</span>
              {h.file ? <span className="loc">{h.file}</span> : null}
            </button>
          ))}
        </>
      )}
      <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder='what connects them, e.g. "publishes to jobs queue"' maxLength={200} />
      <div className="row">
        <button className="primary" disabled={!to || !label.trim()} onClick={() => void save()}>
          Add link
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </section>
  );
}

function RefList({ title, refs, empty, dir, limit = 40 }: { title: string; refs: NodeRef[]; empty?: string; dir: 'in' | 'out' | 'none'; limit?: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? refs : refs.slice(0, limit);
  return (
    <section>
      <div className="sec-title">
        {title} <span className="count">{refs.length}</span>
      </div>
      {!refs.length && empty ? <div className="muted small">{empty}</div> : null}
      {shown.map((r, i) => (
        <button key={r.id + i} className="ref-row" onClick={() => void select(r.id, { reveal: true })} title={r.label ?? ''}>
          {dir !== 'none' && r.edgeKind ? <span className={`ek ek-${r.edgeKind}`}>{EDGE_WORD[r.edgeKind] ?? r.edgeKind}</span> : null}
          <span className="glyph" style={{ color: KIND_COLOR[r.kind] }}>
            {KIND_GLYPH[r.kind]}
          </span>
          <span className="nm">{r.name}</span>
          {r.label ? <span className="data">{truncate(r.label, 70)}</span> : null}
          {r.file && r.kind !== 'file' ? <span className="loc">{r.file.split('/').pop()}{r.line ? `:${r.line}` : ''}</span> : null}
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
              ×
            </span>
          ) : null}
        </button>
      ))}
      {refs.length > limit && !all ? (
        <button className="link" onClick={() => setAll(true)}>
          show all {refs.length}
        </button>
      ) : null}
    </section>
  );
}

const langCache = new Map<string, Promise<LanguageSupport | undefined>>();
function loadLang(file: string) {
  const d = LanguageDescription.matchFilename(languages, file);
  if (!d) return Promise.resolve(undefined);
  if (!langCache.has(d.name)) langCache.set(d.name, d.load().catch(() => undefined));
  return langCache.get(d.name)!;
}

function CodeTab({ file, line, endLine }: { file: string; line: number; endLine?: number }) {
  const projectId = useStore((s) => s.projectId);
  const [doc, setDoc] = useState<{ content: string; hash: string }>();
  const [value, setValue] = useState('');
  const [lang, setLang] = useState<LanguageSupport>();
  const [msg, setMsg] = useState('');
  const ref = useRef<ReactCodeMirrorRef>(null);

  useEffect(() => {
    let live = true;
    setDoc(undefined);
    client.call('file.read', { projectId: projectId!, path: file }).then(
      (r) => {
        if (!live) return;
        setDoc(r);
        setValue(r.content);
      },
      (e) => setMsg((e as Error).message),
    );
    loadLang(file).then((l) => live && setLang(l));
    return () => {
      live = false;
    };
  }, [file, projectId]);

  // scroll to the symbol once the document is in
  useEffect(() => {
    const view = ref.current?.view;
    if (!view || !doc) return;
    const ln = Math.min(Math.max(1, line), view.state.doc.lines);
    const from = view.state.doc.line(ln).from;
    const to = endLine ? view.state.doc.line(Math.min(endLine, view.state.doc.lines)).to : from;
    view.dispatch({ selection: { anchor: from, head: endLine ? to : from }, effects: EditorView.scrollIntoView(from, { y: 'start', yMargin: 40 }) });
  }, [doc, line, endLine]);

  const dirty = !!doc && value !== doc.content;
  const save = async () => {
    try {
      const r = await client.call('file.write', { projectId: projectId!, path: file, content: value, baseHash: doc!.hash });
      setDoc({ content: value, hash: r.hash });
      setMsg('saved');
      setTimeout(() => setMsg(''), 1500);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const extensions = useMemo(() => [...(lang ? [lang] : []), EditorView.lineWrapping], [lang]);
  if (!doc) return <div className="panel-empty muted">{msg || 'Loading file…'}</div>;
  return (
    <div className="code-tab">
      <div className="code-bar">
        <span className="muted">{file}</span>
        <span className="spacer" />
        {msg ? <span className="muted">{msg}</span> : null}
        <button className="primary" disabled={!dirty} onClick={() => void save()}>
          {dirty ? 'Save' : 'Saved'}
        </button>
      </div>
      <div
        className="code-wrap"
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 's') {
            e.preventDefault();
            if (dirty) void save();
          }
        }}
      >
        <CodeMirror ref={ref} value={value} onChange={setValue} theme={oneDark} extensions={extensions} height="100%" basicSetup={{ foldGutter: true }} />
      </div>
    </div>
  );
}
