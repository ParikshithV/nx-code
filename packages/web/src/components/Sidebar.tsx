import { useEffect, useMemo, useRef, useState } from 'react';
import { KIND_GLYPH, type GraphNode, type NodeKind } from '@nx-code/protocol';
import { KIND_COLOR } from '../graphView';
import { select, useStore } from '../store';

const GROUPS: { kind: NodeKind; title: string }[] = [
  { kind: 'route', title: 'Routes' },
  { kind: 'table', title: 'Tables' },
  { kind: 'external', title: 'External services' },
  { kind: 'env', title: 'Environment' },
];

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
  const selectedId = useStore((s) => s.selectedId);
  const showTests = useStore((s) => s.showTests);
  const showImports = useStore((s) => s.showImports);
  const showRuntime = useStore((s) => s.showRuntime);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({ route: true, table: true, external: false, env: false });
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA' && !document.activeElement?.closest('.cm-editor')) {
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
      .slice(0, 60)
      .map(([, n]) => n);
  }, [q, graph]);

  const boundary = useMemo(() => {
    const m = new Map<NodeKind, GraphNode[]>();
    for (const n of graph?.nodes ?? []) if (GROUPS.some((g) => g.kind === n.kind)) (m.get(n.kind) ?? m.set(n.kind, []).get(n.kind)!).push(n);
    for (const l of m.values()) l.sort((a, b) => a.name.localeCompare(b.name));
    return m;
  }, [graph]);

  const item = (n: GraphNode) => (
    <button key={n.id} className={`side-item${n.id === selectedId ? ' active' : ''}`} onClick={() => void select(n.id, { reveal: true })} title={n.file ? `${n.file}:${n.startLine ?? 1}` : n.name}>
      <span className="glyph" style={{ color: KIND_COLOR[n.kind] }}>
        {KIND_GLYPH[n.kind]}
      </span>
      <span className="nm">{n.name}</span>
      {n.kind === 'route' && (n.meta?.methods as string[] | undefined)?.length ? <span className="tag">{(n.meta!.methods as string[]).join(' ')}</span> : null}
      {n.file && n.kind !== 'file' && n.kind !== 'dir' ? <span className="loc">{n.file.split('/').pop()}</span> : null}
    </button>
  );

  return (
    <aside className="sidebar">
      <div className="search">
        <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search code, routes, tables…  ( / )" spellCheck={false} onKeyDown={(e) => e.key === 'Escape' && setQ('')} />
      </div>
      <div className="side-scroll">
        {q.trim() ? (
          <div className="group">
            <div className="group-title">{results.length ? `Results` : 'No matches'}</div>
            {results.map(item)}
          </div>
        ) : (
          <>
            <div className="intro muted">
              The parts of the program that talk to the outside world. Click one to see who uses it, then trace the flow from there.
            </div>
            {GROUPS.map((g) => {
              const list = boundary.get(g.kind) ?? [];
              if (!list.length) return null;
              return (
                <div className="group" key={g.kind}>
                  <button className="group-title clickable" onClick={() => setOpen((o) => ({ ...o, [g.kind]: !o[g.kind] }))}>
                    {open[g.kind] ? '▾' : '▸'} {g.title} <span className="count">{list.length}</span>
                  </button>
                  {open[g.kind] ? list.map(item) : null}
                </div>
              );
            })}
            {!boundary.size && graph ? <div className="muted pad">No routes, tables, env vars or external hosts detected. Use search to find code.</div> : null}
          </>
        )}
      </div>
      <div className="side-opts">
        <label>
          <input type="checkbox" checked={showTests} onChange={(e) => useStore.setState({ showTests: e.target.checked })} /> tests
        </label>
        <label>
          <input type="checkbox" checked={showImports} onChange={(e) => useStore.setState({ showImports: e.target.checked })} /> imports
        </label>
        <label>
          <input type="checkbox" checked={showRuntime} onChange={(e) => useStore.setState({ showRuntime: e.target.checked })} /> runtime
        </label>
      </div>
    </aside>
  );
}
