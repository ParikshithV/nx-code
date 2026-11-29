import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Background, BackgroundVariant, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, useReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { truncate } from '@flocode/protocol';
import { EDGE_COLOR, KIND_COLOR, computeView, dominantKind, layout, type ViewEdge, type ViewNode } from '../graphView';
import { Icon } from '../icons';
import { Logo } from '../Logo';
import { expandToLevel, select, setFocus, toggleExpand, useStore } from '../store';

type NxNodeData = {
  view: ViewNode;
  selected: boolean;
  dim: boolean;
  glow: boolean;
  runtime?: { count: number; errors: number; avgMs: number };
};
type NxNode = Node<NxNodeData, 'nx'>;

const BOUNDARY = new Set(['route', 'table', 'env', 'external']);

function subtitle(view: ViewNode): string {
  const n = view.node;
  if (n.meta?.group) return 'click to expand';
  if (n.kind === 'dir') return `${view.childCount} item${view.childCount === 1 ? '' : 's'}`;
  if (n.kind === 'file') return n.file?.split('/').slice(0, -1).join('/') || './';
  if (n.file) return `${n.file.split('/').pop()}:${n.startLine}`;
  return n.kind;
}

const NxNodeView = memo(function NxNodeView({ data }: NodeProps<NxNode>) {
  const { view, selected, dim, glow, runtime } = data;
  const n = view.node;
  const group = !!n.meta?.group;
  const methods = n.kind === 'route' ? ((n.meta?.methods as string[] | undefined) ?? []) : [];
  const cls = [
    'nx-node',
    `kind-${n.kind}`,
    BOUNDARY.has(n.kind) ? 'boundary' : '',
    group ? 'group' : '',
    view.expandable && !group ? 'container' : '',
    selected ? 'selected' : '',
    dim ? 'dim' : '',
    glow ? 'glow' : '',
    n.test ? 'test' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls} style={{ width: view.width, height: view.height, ['--kc' as string]: KIND_COLOR[n.kind] }} title={n.signature ? `${n.name}${n.signature}` : n.name}>
      <Handle type="target" position={Position.Left} className="nx-handle" />
      <span className="tile">
        <Icon name={n.kind} size={15} />
      </span>
      <div className="txt">
        <div className="name">{n.name}</div>
        <div className="sub">
          {methods.length ? methods.slice(0, 3).map((m) => <b key={m} className={`verb v-${m.toLowerCase()}`}>{m}</b>) : null}
          <span>{methods.length ? '' : subtitle(view)}</span>
        </div>
      </div>
      {view.expandable ? (
        <span className="exp" title={view.expanded ? 'Collapse' : `Open (${view.childCount})`}>
          {view.expanded ? <Icon name="minus" size={11} /> : <span className="cnt">{view.childCount}</span>}
        </span>
      ) : null}
      {n.test ? <span className="flag">test</span> : null}
      {runtime ? (
        <span className={`rt${runtime.errors ? ' err' : ''}`} title={`${runtime.count} calls · ${runtime.errors} errors · avg ${runtime.avgMs.toFixed(1)}ms`}>
          {runtime.count > 999 ? `${(runtime.count / 1000).toFixed(1)}k` : runtime.count}
        </span>
      ) : null}
      <Handle type="source" position={Position.Right} className="nx-handle" />
    </div>
  );
});

const nodeTypes = { nx: NxNodeView };

export function GraphCanvas() {
  const graph = useStore((s) => s.graph);
  const expanded = useStore((s) => s.expanded);
  const focus = useStore((s) => s.focus);
  const showTests = useStore((s) => s.showTests);
  const showImports = useStore((s) => s.showImports);
  const showRuntime = useStore((s) => s.showRuntime);
  const selectedId = useStore((s) => s.selectedId);
  const runtime = useStore((s) => s.runtime);
  const fitTick = useStore((s) => s.fitTick);
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(new Map());
  const [hoverEdge, setHoverEdge] = useState<string>();
  const [hoverNode, setHoverNode] = useState<string>();
  const rf = useReactFlow();

  const view = useMemo(() => (graph ? computeView(graph, { expanded, focus, showTests, showImports }) : undefined), [graph, expanded, focus, showTests, showImports]);

  useEffect(() => {
    if (!view) return;
    let cancelled = false;
    layout(view.nodes, view.edges)
      .catch((e) => {
        // never leave the canvas unplaced: fall back to a plain grid
        console.error('layout failed', e);
        const cols = Math.max(1, Math.ceil(Math.sqrt(view.nodes.length)));
        return new Map(view.nodes.map((n, i) => [n.id, { x: (i % cols) * 280, y: Math.floor(i / cols) * 96 }]));
      })
      .then((p) => {
        if (cancelled) return;
        setPositions(p);
        requestAnimationFrame(() => rf.fitView({ padding: 0.14, duration: 350, maxZoom: 1.15 }));
      });
    return () => {
      cancelled = true;
    };
  }, [view, rf]);

  useEffect(() => {
    if (fitTick) requestAnimationFrame(() => rf.fitView({ padding: 0.14, duration: 350, maxZoom: 1.15 }));
  }, [fitTick, rf]);

  // neighbourhood of the selected (or hovered) node, for dimming the rest
  const anchor = hoverNode ?? selectedId;
  const near = useMemo(() => {
    if (!view || !anchor || focus) return undefined;
    if (!view.nodes.some((n) => n.id === anchor)) return undefined;
    const s = new Set([anchor]);
    for (const e of view.edges) {
      if (e.from === anchor) s.add(e.to);
      if (e.to === anchor) s.add(e.from);
    }
    return s;
  }, [view, anchor, focus]);

  const highlight = focus?.kind === 'highlight' ? new Set(focus.nodeIds) : undefined;

  const nodes: NxNode[] = useMemo(
    () =>
      (view?.nodes ?? []).map((v) => {
        const r = showRuntime ? runtime.nodes[v.id] : undefined;
        return {
          id: v.id,
          type: 'nx',
          position: positions.get(v.id) ?? { x: 0, y: 0 },
          data: {
            view: v,
            selected: v.id === selectedId,
            dim: !!near && !near.has(v.id),
            glow: !!highlight?.has(v.id),
            runtime: r ? { count: r.count, errors: r.errors, avgMs: r.avgMs } : undefined,
          },
          draggable: true,
          selectable: false,
        };
      }),
    [view, positions, selectedId, near, highlight, runtime, showRuntime],
  );

  const runtimeEdges = useMemo(() => new Map(runtime.edges.map((e) => [`${e.from}->${e.to}`, e.count])), [runtime.edges]);

  const edges: Edge[] = useMemo(
    () =>
      (view?.edges ?? []).map((e: ViewEdge) => {
        const kind = dominantKind(e.kinds);
        const touches = !!anchor && (e.from === anchor || e.to === anchor);
        const active = hoverEdge === e.id || touches;
        const dim = !!near && !touches;
        const color = active && kind === 'calls' ? '#9aa6a3' : EDGE_COLOR[kind];
        const live = showRuntime ? runtimeEdges.get(e.id) : undefined;
        return {
          id: e.id,
          source: e.from,
          target: e.to,
          type: 'smoothstep',
          pathOptions: { borderRadius: 14, offset: 18 },
          animated: !!live || kind === 'http' || kind === 'serves',
          label: active && hoverEdge === e.id ? edgeLabel(e) : undefined,
          labelStyle: { fill: '#f2f5f4', fontSize: 11, fontFamily: 'var(--mono)' },
          labelBgStyle: { fill: '#131617', fillOpacity: 0.96, stroke: '#2e3438' },
          labelBgPadding: [7, 4] as [number, number],
          labelBgBorderRadius: 6,
          interactionWidth: 14,
          style: {
            stroke: color,
            strokeWidth: Math.min(3, 1.1 + Math.log2(e.count + (live ?? 0)) * 0.5) + (active ? 0.6 : 0),
            strokeDasharray: e.minConfidence < 0.8 ? '4 4' : undefined,
            opacity: dim ? 0.07 : active ? 1 : 0.55,
            transition: 'opacity .15s',
          },
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
          zIndex: active ? 10 : 0,
        } as Edge;
      }),
    [view, hoverEdge, anchor, near, runtimeEdges, showRuntime],
  );

  if (!graph) {
    return (
      <div className="canvas-empty">
        <Logo size={44} animated />
        <span>Indexing project…</span>
      </div>
    );
  }

  const level = levelOf(expanded, graph.nodes);

  return (
    <div className="canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={(_, n) => (n.id.startsWith('group:') ? toggleExpand(n.id) : void select(n.id, { followCode: false }))}
        onNodeDoubleClick={(_, n) => {
          const v = (n.data as NxNodeData).view;
          if (focus) setFocus(undefined);
          if (v.expandable) toggleExpand(n.id);
        }}
        onNodeMouseEnter={(_, n) => setHoverNode(n.id)}
        onNodeMouseLeave={() => setHoverNode(undefined)}
        onEdgeMouseEnter={(_, e) => setHoverEdge(e.id)}
        onEdgeMouseLeave={() => setHoverEdge(undefined)}
        onPaneClick={() => void select(undefined)}
        nodesConnectable={false}
        minZoom={0.05}
        maxZoom={2.5}
        onlyRenderVisibleElements
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="#1f2426" />
        <Controls showInteractive={false} position="bottom-left" />
        <MiniMap
          pannable
          zoomable
          nodeColor={(n) => KIND_COLOR[(n.data as NxNodeData).view.node.kind]}
          nodeBorderRadius={6}
          maskColor="rgba(8,9,10,0.7)"
          bgColor="#0b0d0e"
          position="bottom-right"
          style={{ width: 170, height: 110 }}
        />
      </ReactFlow>

      <div className="canvas-toolbar">
        {focus ? (
          <div className={`glass focus-pill ${focus.kind}`}>
            <Icon name={focus.kind === 'flow' ? 'flow' : 'target'} size={14} />
            <span>{focus.note ?? `${focus.nodeIds.length} nodes`}</span>
            <span className="muted">{focus.nodeIds.length}</span>
            <button className="ghost" onClick={() => setFocus(undefined)} title="Back to the full map (Esc)">
              <Icon name="x" size={13} />
            </button>
          </div>
        ) : (
          <div className="glass seg" title="How deep to open the map. Double-click any box to open or close it.">
            {(['dirs', 'files', 'symbols'] as const).map((l) => (
              <button key={l} className={level === l ? 'on' : ''} onClick={() => expandToLevel(l)}>
                <Icon name={l === 'dirs' ? 'dir' : l === 'files' ? 'file' : 'function'} size={13} />
                {l === 'dirs' ? 'Folders' : l === 'files' ? 'Files' : 'Symbols'}
              </button>
            ))}
          </div>
        )}
        <ViewMenu showTests={showTests} showImports={showImports} showRuntime={showRuntime} />
        {view?.truncated ? (
          <div className="glass warn-pill" title="The least-connected nodes are hidden. Close some folders or trace a flow.">
            +{view.truncated} hidden
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Display options and the legend, folded into one menu so the map stays clear. */
function ViewMenu({ showTests, showImports, showRuntime }: { showTests: boolean; showImports: boolean; showRuntime: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Element) && setOpen(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  const on = [showTests && 'tests', showImports && 'imports', showRuntime && 'live'].filter(Boolean).length;
  return (
    <div className="view-menu" ref={ref}>
      <button className={`glass view-btn${open ? ' on' : ''}`} onClick={() => setOpen((v) => !v)} aria-expanded={open} title="What the map shows, and what the lines mean">
        <Icon name="eye" size={13} /> View{on ? <span className="count">{on}</span> : null}
        <Icon name="chevron" size={11} className="dd" />
      </button>
      {open ? (
        <div className="glass view-pop">
          <div className="vp-title">Show</div>
          <Check on={showTests} label="Tests" icon="test" onClick={() => useStore.setState({ showTests: !showTests })} />
          <Check on={showImports} label="Imports" icon="imports" onClick={() => useStore.setState({ showImports: !showImports })} />
          <Check on={showRuntime} label="Live runtime data" icon="pulse" onClick={() => useStore.setState({ showRuntime: !showRuntime })} />
          <div className="vp-title">Lines</div>
          <Legend />
        </div>
      ) : null}
    </div>
  );
}

function Check({ on, label, icon, onClick }: { on: boolean; label: string; icon: string; onClick(): void }) {
  return (
    <button className={`vp-check${on ? ' on' : ''}`} onClick={onClick} role="menuitemcheckbox" aria-checked={on}>
      <span className="box">{on ? '✓' : ''}</span>
      <Icon name={icon} size={13} />
      {label}
    </button>
  );
}

/** Which zoom preset the current expansion matches, if any. */
function levelOf(expanded: Set<string>, nodes: { id: string; kind: string }[]): 'dirs' | 'files' | 'symbols' | undefined {
  let files = 0;
  let filesOpen = 0;
  let dirs = 0;
  let dirsOpen = 0;
  for (const n of nodes) {
    if (n.kind === 'file') {
      files++;
      if (expanded.has(n.id)) filesOpen++;
    } else if (n.kind === 'dir') {
      dirs++;
      if (expanded.has(n.id)) dirsOpen++;
    }
  }
  if (files && filesOpen === files) return 'symbols';
  if (dirs && dirsOpen === dirs && !filesOpen) return 'files';
  if (!filesOpen && dirsOpen < dirs) return 'dirs';
  return undefined;
}

const EDGE_WORD: Record<string, string> = { calls: 'calls', http: 'HTTP', serves: 'serves', queries: 'SQL', reads_env: 'env', external: 'API', imports: 'imports', annotated: 'link' };

function edgeLabel(e: ViewEdge): string {
  const kinds = e.kinds
    .filter((k) => k !== 'imports' || e.kinds.length === 1)
    .map((k) => EDGE_WORD[k] ?? k)
    .join(' · ');
  const data = e.labels[0] ? `  ${truncate(e.labels[0], 40)}` : '';
  return `${kinds}${e.count > 1 ? ` ×${e.count}` : ''}${data}`;
}

function Legend() {
  const items: [string, string][] = [
    ['call', EDGE_COLOR.calls],
    ['HTTP', EDGE_COLOR.http],
    ['SQL', EDGE_COLOR.queries],
    ['env', EDGE_COLOR.reads_env],
    ['API', EDGE_COLOR.external],
    ['link', EDGE_COLOR.annotated],
  ];
  return (
    <div className="legend">
      {items.map(([l, c]) => (
        <span key={l}>
          <i style={{ background: c }} />
          {l}
        </span>
      ))}
      <span title="Resolved by name only; may be wrong">
        <i className="dashed" />
        guess
      </span>
    </div>
  );
}
