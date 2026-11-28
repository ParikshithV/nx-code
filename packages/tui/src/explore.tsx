import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  KIND_GLYPH,
  PROVIDER_LABEL,
  refLabel,
  structuralSummary,
  truncate,
  type Flow,
  type GraphNode,
  type NodeDetail,
  type NodeRef,
  type NxClient,
  type ProjectInfo,
  type ProviderId,
} from '@flocode/protocol';
import { BORDER, Hints, InputText, Scroll, THEME, useLineInput, wrap, type Line } from './ui.js';
import { pipelineLines, refRow, uniqueRefs } from './views.js';

/** Commands from the command bar, delivered to Explore. */
export type ExploreRequest = { seq: number } & ({ kind: 'search'; query: string } | { kind: 'open'; target: string; flow?: 'down' | 'up' });

/** What Explore is showing, for "open in web here". */
export interface ExploreContext {
  nodeId?: string;
  nodeName?: string;
  flow?: 'down' | 'up';
}

type Col = 'in' | 'out';

export function ExploreTab({
  client,
  project,
  active,
  height,
  width,
  ai,
  request,
  onAsk,
  onContext,
  onWeb,
  openCommands,
}: {
  client: NxClient;
  project: ProjectInfo;
  active: boolean;
  height: number;
  width: number;
  /** AI features (explain, ask agent) are offered only when on */
  ai: boolean;
  request?: ExploreRequest;
  onAsk(n: GraphNode): void;
  onContext(c: ExploreContext): void;
  onWeb(c: ExploreContext): void;
  openCommands(): void;
}) {
  const [results, setResults] = useState<GraphNode[]>([]);
  const [sel, setSel] = useState(0);
  /** visited nodes; the last one is shown. Esc walks back. */
  const [stack, setStack] = useState<NodeDetail[]>([]);
  const [col, setCol] = useState<Col>('out');
  const [selIn, setSelIn] = useState(0);
  const [selOut, setSelOut] = useState(0);
  const [flow, setFlow] = useState<{ dir: 'down' | 'up'; data: Flow; sel: number }>();
  const [scroll, setScroll] = useState(0);
  const [msg, setMsg] = useState('');
  const detail = stack[stack.length - 1];
  const callers = useMemo(() => uniqueRefs(detail?.callers ?? []), [detail]);
  const callees = useMemo(() => uniqueRefs(detail?.callees ?? []), [detail]);

  const [query, setQuery, li] = useLineInput(
    active && !detail,
    () => {},
    (inp, key, cur) => {
      // `:` on an empty search opens commands (search text may start with / for routes)
      if (inp === ':' && !cur.value) {
        openCommands();
        return true;
      }
      // Enter is handled below (open the selected result)
      return !!key.return;
    },
  );
  useEffect(() => {
    const t = setTimeout(() => {
      if (!query.trim()) return setResults([]);
      client
        .call('graph.search', { projectId: project.id, query, limit: 50 })
        .then((r) => {
          setResults(r);
          setSel(0);
        })
        .catch((e) => setMsg(e.message));
    }, 120);
    return () => clearTimeout(t);
  }, [query, client, project.id]);

  useEffect(() => {
    onContext(detail ? { nodeId: detail.node.id, nodeName: detail.node.name, flow: flow?.dir } : {});
  }, [detail, flow?.dir, onContext]);

  const showFlow = async (id: string, dir: 'down' | 'up') => {
    try {
      const data = await client.call('flow.trace', { projectId: project.id, nodeId: id, direction: dir, depth: 8 });
      setFlow({ dir, data, sel: 0 });
      setScroll(0);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const open = async (id: string, opts: { replace?: boolean; flow?: 'down' | 'up' } = {}) => {
    try {
      setMsg('');
      const d = await client.call('node.inspect', { projectId: project.id, nodeId: id });
      setStack((s) => (opts.replace ? [d] : [...s, d].slice(-50)));
      setFlow(undefined);
      setScroll(0);
      setSelIn(0);
      setSelOut(0);
      setCol(d.callees.length || !d.callers.length ? 'out' : 'in');
      if (opts.flow) await showFlow(id, opts.flow);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  // command bar → explore
  useEffect(() => {
    if (!request) return;
    if (request.kind === 'search') {
      setStack([]);
      setFlow(undefined);
      setQuery(request.query);
      return;
    }
    void (async () => {
      let id = request.target;
      if (!id.includes(':')) {
        const hits = await client.call('graph.search', { projectId: project.id, query: id, limit: 1 }).catch(() => []);
        if (!hits[0]) return setMsg(`nothing called "${request.target}"`);
        id = hits[0].id;
      }
      await open(id, { replace: true, flow: request.flow });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.seq]);

  const back = () => {
    if (flow) return setFlow(undefined);
    setStack((s) => s.slice(0, -1));
    setScroll(0);
  };

  useInput(
    (inp, key) => {
      if (!detail) {
        if (key.upArrow) setSel((s) => Math.max(0, s - 1));
        else if (key.downArrow) setSel((s) => Math.min(results.length - 1, s + 1));
        else if (key.return && results[sel]) void open(results[sel].id, { replace: true });
        return;
      }
      const page = Math.max(1, height - 8);
      if (key.escape || key.backspace || key.delete) return back();
      if (inp === 'w') return onWeb({ nodeId: detail.node.id, nodeName: detail.node.name, flow: flow?.dir });
      if (flow) {
        const n = flow.data.steps.length + 1;
        if (key.upArrow) setFlow({ ...flow, sel: Math.max(0, flow.sel - 1) });
        else if (key.downArrow) setFlow({ ...flow, sel: Math.min(n - 1, flow.sel + 1) });
        else if (key.pageUp) setFlow({ ...flow, sel: Math.max(0, flow.sel - 5) });
        else if (key.pageDown) setFlow({ ...flow, sel: Math.min(n - 1, flow.sel + 5) });
        else if (key.return) {
          const item = flow.sel === 0 ? flow.data.entry : flow.data.steps[flow.sel - 1].node;
          void open(item.id);
        } else if (inp === 'r') void showFlow(detail.node.id, flow.dir === 'down' ? 'up' : 'down');
        return;
      }
      if (key.leftArrow) setCol('in');
      else if (key.rightArrow) setCol('out');
      else if (key.upArrow) col === 'in' ? setSelIn((s) => Math.max(0, s - 1)) : setSelOut((s) => Math.max(0, s - 1));
      else if (key.downArrow) col === 'in' ? setSelIn((s) => Math.min(callers.length - 1, s + 1)) : setSelOut((s) => Math.min(callees.length - 1, s + 1));
      else if (key.return) {
        const r = col === 'in' ? callers[selIn] : callees[selOut];
        if (r) void open(r.id);
      } else if (key.pageUp) setScroll((s) => Math.max(0, s - page));
      else if (key.pageDown) setScroll((s) => s + page);
      else if (inp === 'f' || inp === 'u') void showFlow(detail.node.id, inp === 'f' ? 'down' : 'up');
      else if (ai && (inp === 's' || inp === 'S')) {
        setMsg('asking the AI…');
        client
          .call('node.summarize', { projectId: project.id, nodeId: detail.node.id, force: inp === 'S' })
          .then((s) => {
            setStack((st) => st.map((d, i) => (i === st.length - 1 ? { ...d, summary: s } : d)));
            setMsg('');
          })
          .catch((e) => setMsg(e.message));
      } else if (ai && inp === 'a') onAsk(detail.node);
    },
    { isActive: active },
  );

  // ---------- flow pipeline ----------
  if (detail && flow) {
    const { lines, starts } = pipelineLines(flow.data, flow.sel, width - 2);
    const h = height - 3;
    const top = starts[flow.sel] ?? 0;
    const offset = Math.max(0, Math.min(top - Math.floor(h / 3), lines.length - h));
    return (
      <Box flexDirection="column">
        <Text wrap="truncate">
          <Text color={THEME.muted}>{flow.dir === 'down' ? 'flow from ' : 'what leads to '}</Text>
          <Text bold color={THEME.accent}>
            {KIND_GLYPH[detail.node.kind]} {detail.node.name}
          </Text>
          <Text color={THEME.muted}> · {flow.data.steps.length} steps</Text>
        </Text>
        {flow.data.steps.length ? <Scroll lines={lines} height={h} offset={offset} /> : <Box height={h}><Text color={THEME.muted}>{flow.dir === 'down' ? 'It leads nowhere else in the project.' : 'Nothing in the project leads here.'}</Text></Box>}
        <Hints msg={msg} items={[['↑↓', 'step'], ['Enter', 'open'], ['r', 'reverse'], ['w', 'web'], ['Esc', 'back']]} />
      </Box>
    );
  }

  // ---------- node: neighbourhood + facts + details ----------
  if (detail) {
    const n = detail.node;
    const colW = Math.max(18, Math.floor((width - 12) / 3));
    const rows = Math.min(7, Math.max(2, callers.length, callees.length));
    const facts = structuralSummary(detail).flatMap((l) => wrap(l, width - 4));
    const aiLines = detail.summary ? wrap(`${detail.summary.text} — ${PROVIDER_LABEL[detail.summary.provider as ProviderId] ?? detail.summary.provider}`, width - 2).slice(0, 4) : [];
    const lines: Line[] = [];
    const push = (text: string, o: Partial<Line> = {}) => wrap(text, width - 2).forEach((t) => lines.push({ text: t, ...o }));
    if (detail.runtime) push(`runtime  ${detail.runtime.count} calls · ${detail.runtime.errors} errors · avg ${detail.runtime.avgMs.toFixed(1)}ms · p95 ${detail.runtime.p95Ms.toFixed(1)}ms`, { color: THEME.ok });
    if (detail.children.length) {
      push(`contains (${detail.children.length})`, { bold: true, color: THEME.accent });
      detail.children.slice(0, 30).forEach((c) => push(`  ${refLabel(c)}`));
    }
    if (detail.tests.length) {
      push(`tests (${detail.tests.length})`, { bold: true, color: THEME.accent });
      detail.tests.slice(0, 12).forEach((t) => push(`  ${refLabel(t)}`, { color: 'green' }));
    }
    if (detail.history.length) {
      push('history', { bold: true, color: THEME.accent });
      detail.history.slice(0, 5).forEach((c) => push(`  ${c.hash} ${c.date} ${c.author}: ${c.subject}`, { dim: true }));
    }
    if (detail.source && n.kind !== 'dir') {
      push('source', { bold: true, color: THEME.accent });
      const start = n.kind === 'file' ? 1 : (n.startLine ?? 1);
      detail.source.split('\n').forEach((l, i) => lines.push({ text: truncate(`${String(start + i).padStart(5)}  ${l.replace(/\t/g, '  ')}`, width - 2) }));
    }
    const headH = 1 + (n.signature ? 1 : 0) + (stack.length > 1 ? 1 : 0);
    const nbH = rows + 3;
    const restH = Math.max(3, height - headH - nbH - facts.length - aiLines.length - 3);
    return (
      <Box flexDirection="column">
        {stack.length > 1 ? (
          <Text color={THEME.muted} wrap="truncate">
            {stack
              .slice(-5)
              .map((d) => d.node.name)
              .join(' › ')}
          </Text>
        ) : null}
        <Text wrap="truncate">
          <Text bold color={THEME.accent}>
            {KIND_GLYPH[n.kind]} {n.name}
          </Text>
          <Text color={THEME.muted}>
            {'  '}
            {n.kind}
            {n.file ? `  ${n.file}${n.startLine && n.kind !== 'file' ? `:${n.startLine}-${n.endLine}` : ''}` : ''}
            {n.test ? '  test' : ''}
          </Text>
        </Text>
        {n.signature ? (
          <Text color={THEME.muted} wrap="truncate">
            {n.signature}
          </Text>
        ) : null}
        <Box>
          <Neighbours title="comes in from" refs={callers} sel={selIn} focused={col === 'in'} width={colW} rows={rows} />
          <Box width={6} justifyContent="center" alignItems="center">
            <Text color={THEME.border}>──▶</Text>
          </Box>
          <Box borderStyle={BORDER} borderColor={THEME.accent} width={colW} height={rows + 3} flexDirection="column" paddingX={1}>
            <Text bold wrap="truncate">
              {KIND_GLYPH[n.kind]} {n.name}
            </Text>
            <Text color={THEME.muted} wrap="truncate">
              {n.file ? n.file.split('/').pop() : n.kind}
            </Text>
          </Box>
          <Box width={6} justifyContent="center" alignItems="center">
            <Text color={THEME.border}>──▶</Text>
          </Box>
          <Neighbours title="goes out to" refs={callees} sel={selOut} focused={col === 'out'} width={colW} rows={rows} />
        </Box>
        {facts.map((l, i) => (
          <Text key={i} wrap="truncate" color="#c9d1dc">
            <Text color={THEME.accent}>{i === 0 ? '• ' : '  '}</Text>
            {l}
          </Text>
        ))}
        {aiLines.map((l, i) => (
          <Text key={`ai${i}`} color={THEME.accent2} wrap="truncate">
            {l}
          </Text>
        ))}
        <Scroll lines={lines} height={restH} offset={scroll} />
        <Hints
          msg={msg}
          items={[
            ['←→', 'side'],
            ['↑↓', 'pick'],
            ['Enter', 'go'],
            ['Esc', 'back'],
            ['f', 'flow'],
            ['u', 'callers'],
            ['w', 'web'],
            ...(ai ? ([['s', 'explain'], ['a', 'ask']] as [string, string][]) : []),
            [':', 'commands'],
          ]}
        />
      </Box>
    );
  }

  // ---------- search list ----------
  const listH = height - 4;
  const start = Math.max(0, sel - listH + 1);
  return (
    <Box flexDirection="column">
      <Box borderStyle={BORDER} borderColor={active ? THEME.accent : THEME.border} paddingX={1}>
        <Text wrap="truncate">
          <Text color={THEME.accent}>⌕ </Text>
          <InputText value={query} cursor={li.cursor} active={active} placeholder="search functions, files, routes, tables…" />
        </Text>
      </Box>
      <Box flexDirection="column" height={listH}>
        {results.slice(start, start + listH).map((r, i) => (
          <Text key={r.id} backgroundColor={start + i === sel ? THEME.sel : undefined} wrap="truncate" color={r.kind === 'route' || r.kind === 'table' || r.kind === 'external' || r.kind === 'env' ? THEME.io : undefined} bold={start + i === sel}>
            <Text color={start + i === sel ? THEME.accent : THEME.border}>{start + i === sel ? '▸ ' : '  '}</Text>
            {refLabel(r)}
            {r.signature ? <Text color={THEME.muted} bold={false}> {truncate(r.signature, 60)}</Text> : null}
          </Text>
        ))}
        {!results.length ? (
          query ? (
            <Text color={THEME.muted}>  no matches</Text>
          ) : (
            <Box flexDirection="column" paddingX={1}>
              <Text color={THEME.muted}>Type a name, route (/api/…), table or env var.</Text>
              <Text color={THEME.muted}>
                <Text color="white" bold>:</Text> or <Text color="white" bold>Ctrl+K</Text> for commands, e.g. trace POST /login
              </Text>
            </Box>
          )
        ) : null}
      </Box>
      <Box justifyContent="space-between">
        <Hints msg={msg} msgColor={THEME.err} items={[['↑↓', 'select'], ['Enter', 'inspect'], [':', 'commands']]} />
        {project.stats ? (
          <Text color={THEME.muted}>
            {project.stats.files} files · {project.stats.nodes} nodes
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}

function Neighbours({ title, refs, sel, focused, width, rows }: { title: string; refs: NodeRef[]; sel: number; focused: boolean; width: number; rows: number }) {
  const start = Math.max(0, Math.min(sel - Math.floor(rows / 2), refs.length - rows));
  const shown = refs.slice(start, start + rows);
  return (
    <Box borderStyle={BORDER} borderColor={focused ? THEME.accent : THEME.border} width={width} height={rows + 3} flexDirection="column" paddingX={1}>
      <Text color={THEME.muted} wrap="truncate">
        {title} ({refs.length}){start > 0 ? ' ↑' : ''}
        {start + rows < refs.length ? ' ↓' : ''}
      </Text>
      {shown.length ? (
        shown.map((r, i) => (
          <Text key={r.id} backgroundColor={focused && start + i === sel ? THEME.sel : undefined} color={start + i === sel ? (focused ? 'white' : THEME.accent) : undefined} bold={focused && start + i === sel} wrap="truncate">
            {refRow(r, width - 4)}
          </Text>
        ))
      ) : (
        <Text color={THEME.muted}>nothing</Text>
      )}
    </Box>
  );
}

