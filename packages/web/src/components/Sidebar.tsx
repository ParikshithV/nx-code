import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { GraphNode, NodeKind } from '@flocode/protocol';
import { KIND_COLOR } from '../graphView';
import { Icon } from '../icons';
import { goToNode, openPalette, useStore, type LeftView } from '../store';
import { EditsPanel } from './EditsPanel';
import { RunPanel } from './RunPanel';

const GROUPS: { kind: NodeKind; title: string }[] = [
  { kind: 'route', title: 'Routes' },
  { kind: 'table', title: 'Tables' },
  { kind: 'external', title: 'Services' },
  { kind: 'env', title: 'Env vars' },
];

const TREE_KINDS = new Set<NodeKind>(['dir', 'file', 'class', 'function', 'method']);

const TITLES: Record<LeftView, string> = { files: 'Files', io: 'I/O', edits: 'Changes', run: 'Run' };

/** The left view the activity bar picked. Finding things by name is the palette's job (Ctrl+K). */
export function Sidebar({ view }: { view: LeftView }) {
  const showTests = useStore((s) => s.showTests);
  const boundaryCount = useStore((s) => s.graph?.nodes.filter((n) => GROUPS.some((g) => g.kind === n.kind)).length ?? 0);
  return (
    <aside className="sidebar">
      <div className="side-head">
        <span>{TITLES[view]}</span>
        {view === 'io' && boundaryCount ? <span className="count">{boundaryCount}</span> : null}
        <span className="spacer" />
        {view === 'files' || view === 'io' ? (
          <button className="ghost x" onClick={() => openPalette()} title="Find a file or symbol (Ctrl+K)" aria-label="Find">
            <Icon name="search" size={13} />
          </button>
        ) : null}
        <button className="ghost x" onClick={() => useStore.setState({ leftView: null })} title="Hide the sidebar (Ctrl+B)" aria-label="Hide the sidebar">
          <Icon name="x" size={12} />
        </button>
      </div>
      {view === 'files' ? (
        <div className="side-scroll">
          <FileTree showTests={showTests} />
        </div>
      ) : view === 'io' ? (
        <div className="side-scroll">
          <Endpoints />
        </div>
      ) : view === 'edits' ? (
        <EditsPanel />
      ) : (
        <RunPanel />
      )}
    </aside>
  );
}

function Row({ n, depth, open, onToggle, showLoc, hasKids }: { n: GraphNode; depth: number; open?: boolean; onToggle?(): void; showLoc?: boolean; hasKids?: boolean }) {
  const active = useStore((s) => s.selectedId === n.id);
  const isActiveFile = useStore((s) => s.centerView === 'code' && n.kind === 'file' && s.activeFile === n.file);
  const methods = n.kind === 'route' ? ((n.meta?.methods as string[] | undefined) ?? []) : [];
  const click = () => {
    if (n.kind === 'dir' || n.kind === 'file') onToggle?.();
    if (n.kind !== 'dir') goToNode(n);
  };
  return (
    <button className={`tree-row${active ? ' active' : ''}${isActiveFile ? ' open-file' : ''}${n.test ? ' test' : ''}`} style={{ paddingLeft: 8 + depth * 12 }} onClick={click} title={n.file ? `${n.file}${n.startLine && n.kind !== 'file' ? `:${n.startLine}` : ''}` : n.name}>
      <span
        className={`caret${hasKids ? '' : ' none'}${open ? ' open' : ''}`}
        onClick={(e) => {
          if (!hasKids) return;
          e.stopPropagation();
          onToggle?.();
        }}
      >
        <Icon name="chevron" size={11} />
      </span>
      <Icon name={n.kind} size={13} style={{ color: KIND_COLOR[n.kind] }} />
      <span className="nm">{n.name}</span>
      {methods.slice(0, 2).map((m) => (
        <b key={m} className={`verb v-${m.toLowerCase()}`}>{m}</b>
      ))}
      {showLoc && n.file && n.kind !== 'file' && n.kind !== 'dir' ? <span className="loc">{n.file.split('/').pop()}</span> : null}
    </button>
  );
}

function FileTree({ showTests }: { showTests: boolean }) {
  const graph = useStore((s) => s.graph);
  const selectedId = useStore((s) => s.selectedId);
  const byId = useStore((s) => s.byId);
  const [open, setOpen] = useState<Set<string>>(() => new Set(['dir:.']));

  const children = useMemo(() => {
    const m = new Map<string, GraphNode[]>();
    if (!graph) return m;
    const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const e of graph.edges) {
      if (e.kind !== 'contains') continue;
      const c = nodes.get(e.to);
      if (!c || !TREE_KINDS.has(c.kind) || (!showTests && c.test)) continue;
      (m.get(e.from) ?? m.set(e.from, []).get(e.from)!).push(c);
    }
    const rank = (n: GraphNode) => (n.kind === 'dir' ? 0 : n.kind === 'file' ? 1 : 2);
    for (const l of m.values()) l.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? (a.startLine ?? 0) - (b.startLine ?? 0) : a.name.localeCompare(b.name)));
    return m;
  }, [graph, showTests]);

  // keep the selected node visible in the tree
  useEffect(() => {
    if (!selectedId) return;
    const add: string[] = [];
    let p = byId.get(selectedId)?.parent;
    while (p) {
      add.push(p);
      p = byId.get(p)?.parent;
    }
    if (add.some((a) => !open.has(a))) setOpen((o) => new Set([...o, ...add]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, byId]);

  if (!graph) return null;
  const toggle = (id: string) =>
    setOpen((o) => {
      const s = new Set(o);
      if (s.has(id)) s.delete(id);
      else s.add(id);
      return s;
    });

  const rows: ReactNode[] = [];
  const walk = (id: string, depth: number) => {
    for (const c of children.get(id) ?? []) {
      const kids = (children.get(c.id)?.length ?? 0) > 0;
      const isOpen = open.has(c.id);
      rows.push(<Row key={c.id} n={c} depth={depth} open={isOpen} hasKids={kids} onToggle={() => toggle(c.id)} />);
      if (kids && isOpen) walk(c.id, depth + 1);
    }
  };
  walk('dir:.', 0);
  return <div className="tree">{rows.length ? rows : <div className="none pad">No files indexed</div>}</div>;
}

function Endpoints() {
  const graph = useStore((s) => s.graph);
  const [closed, setClosed] = useState<Record<string, boolean>>({ env: true });
  const groups = useMemo(() => {
    const m = new Map<NodeKind, GraphNode[]>();
    for (const n of graph?.nodes ?? []) if (GROUPS.some((g) => g.kind === n.kind)) (m.get(n.kind) ?? m.set(n.kind, []).get(n.kind)!).push(n);
    for (const l of m.values()) l.sort((a, b) => a.name.localeCompare(b.name));
    return m;
  }, [graph]);
  if (!groups.size) return <div className="none pad">No routes, tables, services or env vars found.</div>;
  return (
    <>
      {GROUPS.map((g) => {
        const list = groups.get(g.kind) ?? [];
        if (!list.length) return null;
        return (
          <div className="group" key={g.kind}>
            <button className="group-title" onClick={() => setClosed((o) => ({ ...o, [g.kind]: !o[g.kind] }))}>
              <span className={`caret${closed[g.kind] ? '' : ' open'}`}>
                <Icon name="chevron" size={11} />
              </span>
              <Icon name={g.kind} size={12} style={{ color: KIND_COLOR[g.kind] }} />
              {g.title}
              <span className="count">{list.length}</span>
            </button>
            {!closed[g.kind] ? list.map((n) => <Row key={n.id} n={n} depth={1} showLoc />) : null}
          </div>
        );
      })}
    </>
  );
}
