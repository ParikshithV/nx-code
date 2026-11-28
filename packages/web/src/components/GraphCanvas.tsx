import { memo, useEffect, useMemo, useState } from 'react';
import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, useReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { KIND_GLYPH, truncate } from '@flocode/protocol';
import { EDGE_COLOR, KIND_COLOR, computeView, dominantKind, layout, type ViewEdge, type ViewNode } from '../graphView';
import { select, setFocus, toggleExpand, useStore, expandToLevel } from '../store';

type NxNodeData = {
  view: ViewNode;
  selected: boolean;
  dim: boolean;
  glow: boolean;
  runtime?: { count: number; errors: number; avgMs: number };
};
type NxNode = Node<NxNodeData, 'nx'>;

const NxNodeView = memo(function NxNodeView({ data }: NodeProps<NxNode>) {
  const { view, selected, dim, glow, runtime } = data;
  const n = view.node;
  const color = KIND_COLOR[n.kind];
  const sub = n.meta?.group
    ? 'double-click to show'
    : n.kind === 'dir'
      ? `${view.childCount} entries`
      : n.kind === 'file'
        ? n.file?.split('/').slice(0, -1).join('/') || n.lang
        : n.kind === 'route'
          ? ((n.meta?.methods as string[] | undefined)?.join(' ') || 'route')
          : n.file
            ? `${n.file.split('/').pop()}:${n.startLine}`
            : n.kind;
  return (
    <div
      className={`nx-node kind-${n.kind}${selected ? ' selected' : ''}${dim ? ' dim' : ''}${glow ? ' glow' : ''}${n.test ? ' test' : ''}`}
      style={{ width: view.width, height: view.height, ['--kc' as string]: color }}
      title={n.signature ? `${n.name}${n.signature}` : n.name}
    >
      <Handle type="target" position={Position.Left} className="nx-handle" />
      <span className="glyph">{KIND_GLYPH[n.kind]}</span>
      <div className="txt">
        <div className="name">{n.name}</div>
        <div className="sub">{sub}</div>
      </div>
      {view.expandable ? <span className="exp">{view.expanded ? '−' : '+'}</span> : null}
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
  const selectedId = useStore((s) => s.selectedId);
  const runtime = useStore((s) => s.runtime);
  const showRuntime = useStore((s) => s.showRuntime);
  const fitTick = useStore((s) => s.fitTick);
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(new Map());
  const [hoverEdge, setHoverEdge] = useState<string>();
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
        return new Map(view.nodes.map((n, i) => [n.id, { x: (i % cols) * 260, y: Math.floor(i / cols) * 90 }]));
      })
      .then((p) => {
        if (cancelled) return;
        setPositions(p);
        requestAnimationFrame(() => rf.fitView({ padding: 0.12, duration: 300, maxZoom: 1.2 }));
      });
    return () => {
      cancelled = true;
    };
  }, [view, rf]);

  useEffect(() => {
    if (fitTick) requestAnimationFrame(() => rf.fitView({ padding: 0.12, duration: 300, maxZoom: 1.2 }));
  }, [fitTick, rf]);

  // selection neighbourhood for dimming
  const near = useMemo(() => {
    if (!view || !selectedId || focus) return undefined;
    const s = new Set([selectedId]);
    for (const e of view.edges) {
      if (e.from === selectedId) s.add(e.to);
      if (e.to === selectedId) s.add(e.from);
    }
    return s;
  }, [view, selectedId, focus]);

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
        const color = EDGE_COLOR[kind];
        const active = hoverEdge === e.id || (!!selectedId && (e.from === selectedId || e.to === selectedId));
        const dim = !!near && !(near.has(e.from) && near.has(e.to));
        const live = showRuntime ? runtimeEdges.get(e.id) : undefined;
        const label = active ? edgeLabel(e) : undefined;
        return {
          id: e.id,
          source: e.from,
          target: e.to,
          animated: !!live || kind === 'http',
          label,
          labelStyle: { fill: '#d6deeb', fontSize: 11 },
          labelBgStyle: { fill: '#11161c', fillOpacity: 0.92 },
          labelBgPadding: [6, 3] as [number, number],
          style: {
            stroke: color,
            strokeWidth: Math.min(4, 1 + Math.log2(e.count + (live ?? 0))) + (active ? 1 : 0),
            strokeDasharray: e.minConfidence < 0.8 ? '5 4' : undefined,
            opacity: dim ? 0.12 : active ? 1 : 0.7,
          },
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
          zIndex: active ? 10 : 0,
        };
      }),
    [view, hoverEdge, selectedId, near, runtimeEdges, showRuntime],
  );

  if (!graph) {
    return <div className="canvas-empty">Indexing project… the graph appears as soon as the first pass finishes.</div>;
  }

  return (
    <div className="canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={(_, n) => (n.id.startsWith('group:') ? toggleExpand(n.id) : void select(n.id))}
        onNodeDoubleClick={(_, n) => {
          const v = (n.data as NxNodeData).view;
          if (focus) setFocus(undefined);
          if (v.expandable) toggleExpand(n.id);
        }}
        onEdgeMouseEnter={(_, e) => setHoverEdge(e.id)}
        onEdgeMouseLeave={() => setHoverEdge(undefined)}
        onPaneClick={() => void select(undefined)}
        nodesConnectable={false}
        minZoom={0.05}
        maxZoom={2.5}
        onlyRenderVisibleElements
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={24} size={1} color="#1d242c" />
        <Controls showInteractive={false} position="bottom-left" />
        <MiniMap pannable zoomable nodeColor={(n) => KIND_COLOR[(n.data as NxNodeData).view.node.kind]} maskColor="rgba(10,13,17,0.75)" bgColor="#0d1116" position="bottom-right" />
      </ReactFlow>
      <div className="canvas-toolbar">
        {focus ? (
          <>
            <span className={`focus-pill ${focus.kind}`}>
              {focus.kind === 'flow' ? '⇢' : '◎'} {focus.note ?? `${focus.nodeIds.length} nodes`}
            </span>
            <button onClick={() => setFocus(undefined)}>Back to map</button>
          </>
        ) : (
          <>
            <span className="muted">Zoom level</span>
            <button onClick={() => expandToLevel('dirs')}>Folders</button>
            <button onClick={() => expandToLevel('files')}>Files</button>
            <button onClick={() => expandToLevel('symbols')}>Symbols</button>
            <span className="muted hint">double-click a box to open or close it</span>
          </>
        )}
        {view?.truncated ? <span className="warn">{view.truncated} least-connected nodes hidden — close some folders or trace a flow</span> : null}
      </div>
      <Legend />
    </div>
  );
}

function edgeLabel(e: ViewEdge): string {
  const kinds = e.kinds.filter((k) => k !== 'imports' || e.kinds.length === 1).join(' · ');
  const data = e.labels[0] ? ` ${truncate(e.labels[0], 48)}` : '';
  return `${kinds}${e.count > 1 ? ` ×${e.count}` : ''}${data}`;
}

function Legend() {
  const items: [string, string][] = [
    ['calls', EDGE_COLOR.calls],
    ['http / serves', EDGE_COLOR.http],
    ['queries', EDGE_COLOR.queries],
    ['env', EDGE_COLOR.reads_env],
    ['external', EDGE_COLOR.external],
    ['annotated', EDGE_COLOR.annotated],
  ];
  return (
    <div className="legend">
      {items.map(([l, c]) => (
        <span key={l}>
          <i style={{ background: c }} />
          {l}
        </span>
      ))}
      <span>
        <i className="dashed" />
        uncertain
      </span>
    </div>
  );
}
