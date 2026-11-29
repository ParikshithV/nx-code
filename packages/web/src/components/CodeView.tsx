import { useEffect, useMemo, useRef, useState } from 'react';
import CodeMirror, { EditorView, type ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { Decoration, GutterMarker, gutter } from '@codemirror/view';
import { RangeSet, RangeSetBuilder, type Extension } from '@codemirror/state';
import type { GraphNode } from '@flocode/protocol';
import { KIND_COLOR } from '../graphView';
import { Icon } from '../icons';
import { client, closeFile, nodeAt, openCode, select, setCenterView, showOnMap, useStore } from '../store';
import { codeTheme, loadLang } from './codeTheme';

const SYMBOL_KINDS = new Set(['class', 'function', 'method']);

/** unsaved edits survive switching tabs */
const drafts = new Map<string, string>();

export function CodeView() {
  const activeFile = useStore((s) => s.activeFile);
  if (!activeFile) {
    return (
      <div className="code-view">
        <div className="empty-state">
          <Icon name="code" size={28} />
          <b>No file open</b>
          <span>Pick a file in the sidebar, or press Code on any node.</span>
        </div>
      </div>
    );
  }
  return (
    <div className="code-view">
      <FileReader key={activeFile} file={activeFile} />
    </div>
  );
}

/** One tab strip for the center: the map is the first, pinned tab; open files follow. */
export function EditorTabs() {
  const files = useStore((s) => s.openFiles);
  const active = useStore((s) => s.activeFile);
  const view = useStore((s) => s.centerView);
  return (
    <div className="file-tabs">
      <div className={`file-tab map-tab${view === 'map' ? ' on' : ''}`} onClick={() => setCenterView('map')} title="The map">
        <Icon name="map" size={13} />
        <span>Map</span>
      </div>
      {files.map((f) => (
        <div key={f} className={`file-tab${view === 'code' && f === active ? ' on' : ''}`} onClick={() => openCode(f)} title={f} onAuxClick={(e) => e.button === 1 && closeFile(f)}>
          <Icon name="file" size={13} />
          <span>{f.split('/').pop()}</span>
          {drafts.has(f) ? <i className="dirty-dot" /> : null}
          <button
            className="ghost x"
            onClick={(e) => {
              e.stopPropagation();
              closeFile(f);
            }}
            aria-label={`Close ${f}`}
          >
            <Icon name="x" size={11} />
          </button>
        </div>
      ))}
    </div>
  );
}

function FileReader({ file }: { file: string }) {
  const projectId = useStore((s) => s.projectId);
  const graph = useStore((s) => s.graph);
  const selectedId = useStore((s) => s.selectedId);
  const byId = useStore((s) => s.byId);
  const target = useStore((s) => s.codeTarget);
  const [doc, setDoc] = useState<{ content: string; hash: string }>();
  const [value, setValue] = useState('');
  const [lang, setLang] = useState<Extension>();
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState('');
  const ref = useRef<ReactCodeMirrorRef>(null);

  useEffect(() => {
    let live = true;
    client.call('file.read', { projectId: projectId!, path: file }).then(
      (r) => {
        if (!live) return;
        setDoc(r);
        const d = drafts.get(file);
        setValue(d ?? r.content);
        if (d !== undefined) setEditing(true);
      },
      (e) => live && setMsg((e as Error).message),
    );
    loadLang(file).then((l) => live && setLang(l));
    return () => {
      live = false;
    };
  }, [file, projectId]);

  // symbols defined in this file, in source order, with how often they are used
  const symbols = useMemo(() => {
    if (!graph) return [];
    const inDeg = new Map<string, number>();
    for (const e of graph.edges) if (e.kind !== 'contains' && e.kind !== 'imports') inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
    return graph.nodes
      .filter((n) => n.file === file && SYMBOL_KINDS.has(n.kind))
      .sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0))
      .map((n) => ({ node: n, uses: inDeg.get(n.id) ?? 0, depth: n.kind === 'method' || byId.get(n.parent ?? '')?.kind === 'class' ? 1 : 0 }));
  }, [graph, file, byId]);

  const fileNode = useMemo(() => graph?.nodes.find((n) => n.kind === 'file' && n.file === file), [graph, file]);
  const sel = selectedId ? byId.get(selectedId) : undefined;
  const selInFile = sel && sel.file === file && SYMBOL_KINDS.has(sel.kind) ? sel : undefined;

  // scroll to the requested range once the document is in
  useEffect(() => {
    const view = ref.current?.view;
    if (!view || !doc || !target) return;
    const lines = view.state.doc.lines;
    const ln = Math.min(Math.max(1, target.line), lines);
    const pos = view.state.doc.line(ln).from;
    view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: ln > 1 ? 'start' : 'nearest', yMargin: 60 }) });
  }, [doc, target]);

  const dirty = !!doc && value !== doc.content;
  useEffect(() => {
    if (dirty) drafts.set(file, value);
    else drafts.delete(file);
  }, [dirty, value, file]);

  const save = async () => {
    try {
      const r = await client.call('file.write', { projectId: projectId!, path: file, content: value, baseHash: doc!.hash });
      setDoc({ content: value, hash: r.hash });
      drafts.delete(file);
      setMsg('Saved');
      setTimeout(() => setMsg(''), 1500);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const extensions = useMemo(() => {
    const ext: Extension[] = [codeTheme, symbolGutter(symbols.map((s) => s.node)), EditorView.editable.of(editing)];
    if (lang) ext.push(lang);
    if (selInFile?.startLine) ext.push(rangeHighlight(selInFile.startLine, selInFile.endLine ?? selInFile.startLine));
    ext.push(
      EditorView.updateListener.of((u) => {
        // clicking into the code selects the innermost symbol there
        if (!u.selectionSet || !u.transactions.some((t) => t.isUserEvent('select.pointer'))) return;
        const line = u.state.doc.lineAt(u.state.selection.main.head).number;
        const n = nodeAt(file, line);
        if (n && n.id !== useStore.getState().selectedId) void select(n.id, { keepTab: true, followCode: false });
      }),
    );
    return ext;
  }, [lang, symbols, selInFile?.startLine, selInFile?.endLine, editing, file]);

  const crumbs = file.split('/');

  return (
    <div className="reader">
      <div className="reader-bar">
        <div className="crumbs" title={file}>
          {crumbs.map((c, i) => (
            <span key={i} className={i === crumbs.length - 1 ? 'last' : ''}>
              {c}
            </span>
          ))}
          {selInFile ? (
            <span className="sym" style={{ color: KIND_COLOR[selInFile.kind] }}>
              <Icon name={selInFile.kind} size={12} />
              {selInFile.name}
            </span>
          ) : null}
        </div>
        <span className="spacer" />
        {msg ? <span className="muted small">{msg}</span> : null}
        <button className="ghost" onClick={() => showOnMap(selInFile?.id ?? fileNode?.id ?? '')} disabled={!fileNode} title="Show on the map">
          <Icon name="map" size={14} /> Map
        </button>
        {editing ? (
          <>
            <button className="primary" disabled={!dirty} onClick={() => void save()} title="Save (Ctrl+S)">
              <Icon name="save" size={13} /> Save
            </button>
            <button
              className="ghost"
              onClick={() => {
                if (doc) setValue(doc.content);
                setEditing(false);
              }}
              title={dirty ? 'Discard changes' : 'Stop editing'}
            >
              {dirty ? 'Discard' : 'Done'}
            </button>
          </>
        ) : (
          <button className="ghost" onClick={() => setEditing(true)} title="Edit this file">
            <Icon name="edit" size={13} /> Edit
          </button>
        )}
      </div>
      <div className="reader-body">
        {symbols.length ? (
          <nav className="outline">
            <div className="outline-title">Outline</div>
            {symbols.map(({ node: n, uses, depth }) => (
              <button
                key={n.id}
                className={`outline-item${n.id === selectedId ? ' on' : ''}`}
                style={{ paddingLeft: 10 + depth * 14 }}
                onClick={() => {
                  void select(n.id, { keepTab: true, followCode: false });
                  openCode(file, n.startLine, n.endLine);
                }}
                title={`${n.name}${n.signature ?? ''} · line ${n.startLine}`}
              >
                <Icon name={n.kind} size={12} style={{ color: KIND_COLOR[n.kind] }} />
                <span className="nm">{n.name}</span>
                {uses ? <span className="uses">{uses}</span> : null}
              </button>
            ))}
          </nav>
        ) : null}
        <div
          className={`code-wrap${editing ? ' editing' : ''}`}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 's') {
              e.preventDefault();
              if (dirty) void save();
            }
          }}
        >
          {doc ? (
            <CodeMirror ref={ref} value={value} onChange={setValue} theme="none" extensions={extensions} height="100%" basicSetup={{ foldGutter: true, highlightActiveLine: editing, highlightActiveLineGutter: editing }} />
          ) : (
            <div className="empty-state">{msg || <div className="loader" />}</div>
          )}
        </div>
      </div>
    </div>
  );
}

class SymbolMarker extends GutterMarker {
  constructor(readonly node: GraphNode) {
    super();
  }
  eq(o: SymbolMarker) {
    return o.node.id === this.node.id;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'sym-mark';
    el.style.background = KIND_COLOR[this.node.kind];
    el.title = `${this.node.kind} ${this.node.name}`;
    return el;
  }
}

/** a coloured dot where each symbol starts; click it to select the symbol */
function symbolGutter(nodes: GraphNode[]): Extension {
  return gutter({
    class: 'cm-sym-gutter',
    markers: (view) => {
      const b = new RangeSetBuilder<GutterMarker>();
      const seen = new Set<number>();
      for (const n of nodes) {
        const ln = n.startLine ?? 0;
        if (ln < 1 || ln > view.state.doc.lines || seen.has(ln)) continue;
        seen.add(ln);
        b.add(view.state.doc.line(ln).from, view.state.doc.line(ln).from, new SymbolMarker(n));
      }
      return b.finish();
    },
    initialSpacer: () => new SymbolMarker({ id: '', kind: 'function', name: '' }),
    domEventHandlers: {
      mousedown(view, line) {
        const ln = view.state.doc.lineAt(line.from).number;
        const n = nodes.find((x) => x.startLine === ln);
        if (n) void select(n.id, { keepTab: true, followCode: false });
        return !!n;
      },
    },
  });
}

const selLine = Decoration.line({ class: 'cm-sym-range' });
const selFirst = Decoration.line({ class: 'cm-sym-range first' });

/** tint the lines of the selected symbol */
function rangeHighlight(start: number, end: number): Extension {
  return EditorView.decorations.of((view) => {
    const lines = view.state.doc.lines;
    if (start > lines) return RangeSet.empty;
    const b = new RangeSetBuilder<Decoration>();
    for (let l = start; l <= Math.min(end, lines); l++) b.add(view.state.doc.line(l).from, view.state.doc.line(l).from, l === start ? selFirst : selLine);
    return b.finish();
  });
}
