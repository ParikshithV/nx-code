import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { GraphNode, NodeKind } from '@flocode/protocol';
import { KIND_COLOR } from '../graphView';
import { Icon } from '../icons';
import { openCode, select, useStore } from '../store';

const GROUPS: { kind: NodeKind; title: string }[] = [
  { kind: 'route', title: 'Routes' },
  { kind: 'table', title: 'Tables' },
  { kind: 'external', title: 'Services' },
  { kind: 'env', title: 'Env vars' },
];

const TREE_KINDS = new Set<NodeKind>(['dir', 'file', 'class', 'function', 'method']);

function score(n: GraphNode, q: string): number {
  const name = n.name.toLowerCase();
  if (name === q) return 100;
  if (name.startsWith(q)) return 80;
  if (name.includes(q)) return 60;
  if ((n.file ?? '').toLowerCase().includes(q)) return 25;
  return 0;
}

export function Sidebar() {
  const graph = useStore((s) => s.graph);
  const showTests = useStore((s) => s.showTests);
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<'files' | 'endpoints'>('files');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const a = document.activeElement;
      if (e.key === '/' && a?.tagName !== 'INPUT' && a?.tagName !== 'TEXTAREA' && !a?.closest('.cm-editor')) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const results = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t || !graph) return [];
    return graph.nodes
      .map((n) => [score(n, t) - (n.test ? 5 : 0) - (n.kind === 'dir' ? 10 : 0), n] as const)
      .filter(([s]) => s > 0)
      .sort((a, b) => b[0] - a[0] || a[1].name.length - b[1].name.length)
      .slice(0, 80)
      .map(([, n]) => n);
  }, [q, graph]);

  const boundaryCount = useMemo(() => (graph?.nodes ?? []).filter((n) => GROUPS.some((g) => g.kind === n.kind)).length, [graph]);

  return (
    <aside className="sidebar">
      <div className="search">
        <Icon name="search" size={14} />
        <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" spellCheck={false} onKeyDown={(e) => e.key === 'Escape' && (setQ(''), input.current?.blur())} />
        {q ? (
          <button className="ghost x" onClick={() => setQ('')} aria-label="Clear search">
            <Icon name="x" size={12} />
          </button>
        ) : (
          <kbd>/</kbd>
        )}
      </div>
      {q.trim() ? (
        <div className="side-scroll">
          {results.length ? results.map((n) => <Row key={n.id} n={n} depth={0} showLoc />) : <div className="none pad">No matches</div>}
        </div>
      ) : (
        <>
          <div className="seg wide side-tabs">
            <button className={tab === 'files' ? 'on' : ''} onClick={() => setTab('files')}>
              <Icon name="file" size={13} /> Files
            </button>
            <button className={tab === 'endpoints' ? 'on' : ''} onClick={() => setTab('endpoints')}>
              <Icon name="route" size={13} /> I/O <span className="count">{boundaryCount}</span>
            </button>
          </div>
          <div className="side-scroll">{tab === 'files' ? <FileTree showTests={showTests} /> : <Endpoints />}</div>
        </>
      )}
    </aside>
  );
}

function Row({ n, depth, open, onToggle, showLoc, hasKids }: { n: GraphNode; depth: number; open?: boolean; onToggle?(): void; showLoc?: boolean; hasKids?: boolean }) {
  const active = useStore((s) => s.selectedId === n.id);
  const isActiveFile = useStore((s) => s.centerView === 'code' && n.kind === 'file' && s.activeFile === n.file);
  const methods = n.kind === 'route' ? ((n.meta?.methods as string[] | undefined) ?? []) : [];
  const click = () => {
    if (n.kind === 'dir') {
      onToggle?.();
      return;
    }
    if (n.kind === 'file') {
      onToggle?.();
      void select(n.id, { followCode: false });
      openCode(n.file!);
      return;
    }
    void select(n.id, { reveal: true });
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
