import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  KIND_GLYPH,
  providerLabel,
  ROLES,
  refLabel,
  structuralSummary,
  explanationLines,
  truncate,
  type Flow,
  type GraphNode,
  type NodeDetail,
  type NodeRef,
  type NxClient,
  type ProjectInfo,
  type AiState,
  type Summary,
} from '@flocode/protocol';
import { BORDER, Hints, InputText, Scroll, THEME, clip, useLineInput, wrap, type Line } from './ui.js';
import { pipelineLines, refRow, uniqueRefs } from './views.js';

/** Commands from the command bar, delivered to Explore. */
export type ExploreRequest = { seq: number } & ({ kind: 'search'; query: string } | { kind: 'open'; target: string; flow?: 'down' | 'up' });

/** What Explore is showing, for "open in web here". */
export interface ExploreContext {
  nodeId?: string;
  nodeName?: string;
  flow?: 'down' | 'up';
  /** keys go to a text field (the filter): global single-key shortcuts must not fire */
  typing?: boolean;
  /** inside a node, Tab moves between its panes rather than between views */
  ownsTab?: boolean;
}

/** the browse list: section headings and nodes */
type BrowseRow = { head: string; count: number } | { node: GraphNode };

const SECTIONS: { kind: GraphNode['kind']; title: string }[] = [
  { kind: 'route', title: 'routes' },
  { kind: 'table', title: 'tables' },
  { kind: 'external', title: 'services' },
  { kind: 'env', title: 'env vars' },
  { kind: 'file', title: 'files' },
];

const isIo = (k: string) => k === 'route' || k === 'table' || k === 'external' || k === 'env';

/** a details-pane line; lines with an id can be picked and opened */
type DLine = Line & { id?: string };

type Col = 'in' | 'out' | 'inside';

export function ExploreTab({
  client,
  project,
  active,
  height,
  width,
  ai,
  aiState,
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
  /** for provider names in explanations */
  aiState?: AiState;
  request?: ExploreRequest;
  onAsk(n: GraphNode): void;
  onContext(c: ExploreContext): void;
  onWeb(c: ExploreContext): void;
  openCommands(): void;
}) {
  const [results, setResults] = useState<GraphNode[]>([]);
  const [all, setAll] = useState<GraphNode[]>([]);
  const [sel, setSel] = useState(0);
  const [filtering, setFiltering] = useState(false);
  /** visited nodes; the last one is shown. Esc walks back. */
  const [stack, setStack] = useState<NodeDetail[]>([]);
  const [col, setCol] = useState<Col>('out');
  const [selIn, setSelIn] = useState(0);
  const [selOut, setSelOut] = useState(0);
  const [selInside, setSelInside] = useState(0);
  const [flow, setFlow] = useState<{ dir: 'down' | 'up'; data: Flow; sel: number }>();
  const [scroll, setScroll] = useState(0);
  const [msg, setMsg] = useState('');
  const [preview, setPreview] = useState<NodeDetail>();
  const cache = useRef(new Map<string, NodeDetail>());
  const detail = stack[stack.length - 1];
  const callers = useMemo(() => uniqueRefs(detail?.callers ?? []), [detail]);
  const callees = useMemo(() => uniqueRefs(detail?.callees ?? []), [detail]);

  const [query, setQuery, li] = useLineInput(
    active && !detail && filtering,
    () => {},
    (_inp, key, cur) => {
      if (key.escape) {
        cur.set('');
        setFiltering(false);
        return true;
      }
      // type to narrow, arrows to pick, Enter opens: no need to leave the filter first
      if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) return (move(key.upArrow ? -1 : key.downArrow ? 1 : key.pageUp ? -10 : 10), true);
      if (key.return) {
        if (pickable[sel]) {
          setFiltering(false); // the filter stays, the keys go back to actions
          void open(pickable[sel].id, { replace: true });
        }
        return true;
      }
      return false;
    },
  );

  // everything browsable, loaded once and on re-index
  useEffect(() => {
    const load = () => client.call('graph.get', { projectId: project.id }).then((g) => setAll(g.nodes), () => {});
    load();
    return client.on('index.updated', (u) => u.projectId === project.id && load());
  }, [client, project.id]);

  useEffect(() => {
    const t = setTimeout(() => {
      if (!query.trim()) return setResults([]);
      client
        .call('graph.search', { projectId: project.id, query, limit: 80 })
        .then((r) => {
          setResults(r);
          setSel(0);
        })
        .catch((e) => setMsg(e.message));
    }, 100);
    // a phrase ("where are sessions saved") while Jev is on: its best matches go first
    const phrase = !!aiState?.judge.active && project.settings.judge !== false && query.trim().split(/\s+/).filter((w) => w.length > 2).length >= 2;
    let live = true;
    const t2 = phrase
      ? setTimeout(() => {
          client
            .call('graph.smartSearch', { projectId: project.id, query, limit: 8 })
            .then((r) => {
              if (!live || !r.ranked) return;
              const top = r.nodes.filter((n) => (r.scores?.[n.id] ?? 0) >= 0.05);
              const ids = new Set(top.map((n) => n.id));
              setResults((cur) => [...top, ...cur.filter((n) => !ids.has(n.id))]);
              setMsg(top.length ? `first ${top.length} ranked by Jev` : '');
            })
            .catch(() => {});
        }, 450)
      : undefined;
    return () => {
      live = false;
      clearTimeout(t);
      clearTimeout(t2);
    };
  }, [query, client, project.id, aiState?.judge.active, project.settings.judge]);

  /** sections when browsing, a flat ranked list when filtering */
  const rows = useMemo((): BrowseRow[] => {
    if (query.trim()) return results.map((node) => ({ node }));
    const out: BrowseRow[] = [];
    for (const sec of SECTIONS) {
      const list = all.filter((n) => n.kind === sec.kind && !n.test);
      if (!list.length) continue;
      list.sort((a, b) => (sec.kind === 'file' ? (a.file ?? '').localeCompare(b.file ?? '') : a.name.localeCompare(b.name)));
      out.push({ head: sec.title, count: list.length }, ...list.map((node) => ({ node })));
    }
    return out;
  }, [query, results, all]);
  const pickable = useMemo(() => rows.flatMap((r) => ('node' in r ? [r.node] : [])), [rows]);
  const cur = pickable[Math.min(sel, pickable.length - 1)];
  const move = (d: number) => setSel((s) => Math.max(0, Math.min(pickable.length - 1, s + d)));

  /** the node's details below the neighbourhood; contents and tests can be picked (Tab) */
  const details = useMemo(() => (detail ? detailLines(detail, width, aiState) : []), [detail, width, aiState]);
  const insideIds = useMemo(() => details.flatMap((l) => (l.id ? [l.id] : [])), [details]);

  // live preview of the highlighted row, without opening it
  useEffect(() => {
    if (!cur || detail) return;
    const hit = cache.current.get(cur.id);
    if (hit) return setPreview(hit);
    const t = setTimeout(() => {
      client.call('node.inspect', { projectId: project.id, nodeId: cur.id }).then(
        (d) => {
          cache.current.set(cur.id, d);
          if (cache.current.size > 200) cache.current.delete(cache.current.keys().next().value!);
          setPreview(d);
        },
        () => {},
      );
    }, 120);
    return () => clearTimeout(t);
  }, [cur?.id, detail, client, project.id]);

  useEffect(() => {
    onContext(detail ? { nodeId: detail.node.id, nodeName: detail.node.name, flow: flow?.dir, ownsTab: !flow } : { typing: filtering });
  }, [detail, flow?.dir, filtering, onContext]);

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
      setSelInside(0);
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
      setFiltering(!!request.query);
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
        if (filtering) return; // the filter field has the keys
        if (inp === '/') setFiltering(true);
        else if (key.upArrow || inp === 'k') move(-1);
        else if (key.downArrow || inp === 'j') move(1);
        else if (key.pageUp) move(-Math.max(1, height - 6));
        else if (key.pageDown) move(Math.max(1, height - 6));
        else if (inp === 'g') setSel(0);
        else if (inp === 'G') setSel(pickable.length - 1);
        else if (key.escape && query) setQuery('');
        else if (!cur) return;
        else if (key.return || key.rightArrow || inp === 'l') void open(cur.id, { replace: true });
        else if (inp === 'f' || inp === 'u') void open(cur.id, { replace: true, flow: inp === 'f' ? 'down' : 'up' });
        else if (inp === 'w') onWeb({ nodeId: cur.id, nodeName: cur.name });
        else if (ai && inp === 'a') onAsk(cur);
        return;
      }
      const page = Math.max(1, height - 8);
      if (key.escape || key.backspace || key.delete || inp === 'h') return back();
      if (inp === '/') {
        // filter from anywhere: straight back to the list, typing
        setStack([]);
        setFlow(undefined);
        setFiltering(true);
        return;
      }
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
      const panes: Col[] = insideIds.length ? ['in', 'out', 'inside'] : ['in', 'out'];
      if (key.tab) setCol((c) => panes[(panes.indexOf(c) + (key.shift ? panes.length - 1 : 1)) % panes.length]);
      else if (key.leftArrow) setCol('in');
      else if (key.rightArrow) setCol('out');
      else if (key.upArrow || inp === 'k') col === 'in' ? setSelIn((s) => Math.max(0, s - 1)) : col === 'out' ? setSelOut((s) => Math.max(0, s - 1)) : setSelInside((s) => Math.max(0, s - 1));
      else if (key.downArrow || inp === 'j')
        col === 'in' ? setSelIn((s) => Math.min(callers.length - 1, s + 1)) : col === 'out' ? setSelOut((s) => Math.min(callees.length - 1, s + 1)) : setSelInside((s) => Math.min(insideIds.length - 1, s + 1));
      else if (key.return) {
        const id = col === 'in' ? callers[selIn]?.id : col === 'out' ? callees[selOut]?.id : insideIds[selInside];
        if (id) void open(id);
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
        <Hints msg={msg} items={[['↑↓', 'step'], ['Enter', 'open'], ['r', 'reverse'], ['Esc', 'back']]} />
      </Box>
    );
  }

  // ---------- node: neighbourhood + facts + details ----------
  if (detail) {
    const n = detail.node;
    const narrow = width < 80;
    const colW = Math.max(18, Math.floor((width - 12) / 3));
    const facts = [...roleLine(detail), ...structuralSummary(detail)].flatMap((l) => wrap(l, width - 4));
    const aiLines = detail.summary ? summaryLines(detail.summary, aiState).flatMap((l) => wrap(l, width - 2)).slice(0, height < 30 ? 6 : 12) : [];
    // the neighbour boxes shrink on short screens so the whole view always fits
    const fixedH = 1 + (n.signature ? 1 : 0) + (stack.length > 1 ? 1 : 0) + facts.length + aiLines.length + 1 + 3 + 3;
    const rows = Math.max(1, Math.min(7, Math.max(2, callers.length, callees.length), height - fixedH));
    let at = -1;
    const lines: DLine[] = details.map((l) => {
      if (!l.id) return l;
      at++;
      return col === 'inside' && at === selInside ? { ...l, inverse: true, bold: true, color: 'white', text: `▸${l.text.slice(1)}` } : l;
    });
    const selLine = col === 'inside' ? lines.findIndex((l) => l.inverse) : -1;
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
        {narrow ? (
          // phone-width terminal: one side at a time, full width, so names stay readable
          <Neighbours
            title={col === 'in' ? `comes in from (${callers.length})  · → out ${callees.length}` : `goes out to (${callees.length})  · ← in ${callers.length}`}
            bare
            refs={col === 'in' ? callers : callees}
            sel={col === 'in' ? selIn : selOut}
            focused={col !== 'inside'}
            width={width}
            rows={rows}
          />
        ) : (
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
        )}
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
        <Scroll lines={lines} height={restH} offset={selLine >= 0 ? selLine - Math.floor(restH / 3) : scroll} />
        <Hints
          msg={msg}
          items={[['←→↑↓', 'pick'], ['Enter', 'go'], ['Esc', 'back'], ['f', 'flow'], ...(ai ? ([['s', 'explain']] as [string, string][]) : [])]}
        />
      </Box>
    );
  }

  // ---------- browse: everything listed, live preview of the highlighted row ----------
  const split = width >= 96;
  const listW = split ? Math.max(30, Math.min(54, Math.floor(width * 0.4))) : width;
  const filterBar = filtering || !!query;
  const listH = height - 1 - (filterBar ? 1 : 0);
  // window the rows around the highlighted node
  const curRow = cur ? rows.findIndex((r) => 'node' in r && r.node.id === cur.id) : 0;
  const start = Math.max(0, Math.min(curRow - Math.floor(listH / 2), rows.length - listH));
  return (
    <Box flexDirection="column">
      {filterBar ? (
        <Text wrap="truncate">
          <Text color={THEME.accent} bold>/ </Text>
          <InputText value={query} cursor={li.cursor} active={filtering && active} placeholder="a name, route (/api/…), table or env var" />
          {!filtering ? <Text color={THEME.muted}>   Esc clears · / edits</Text> : <Text color={THEME.muted}>   {pickable.length} found</Text>}
        </Text>
      ) : null}
      <Box height={listH}>
        <Box flexDirection="column" width={listW} height={listH}>
          {rows.slice(start, start + listH).map((r, i) =>
            'head' in r ? (
              <Text key={`h${start + i}`} color={THEME.muted} bold wrap="truncate">
                {r.head.toUpperCase()} <Text bold={false}>({r.count})</Text>
              </Text>
            ) : (
              <BrowseItem key={r.node.id} n={r.node} on={r.node.id === cur?.id} width={listW - 1} />
            ),
          )}
          {!rows.length ? (
            <Text color={THEME.muted}>{query ? '  no matches' : all.length ? '  nothing to list' : '  loading…'}</Text>
          ) : null}
        </Box>
        {split ? (
          <Box flexDirection="column" width={width - listW - 1} marginLeft={1} borderStyle={BORDER} borderColor={THEME.border} borderTop={false} borderRight={false} borderBottom={false} paddingLeft={1}>
            {cur && preview?.node.id === cur.id ? <Preview d={preview} ai={aiState} width={width - listW - 4} height={listH} /> : <Text color={THEME.muted}>{cur ? '…' : ''}</Text>}
          </Box>
        ) : null}
      </Box>
      <Hints msg={msg} msgColor={THEME.err} items={filtering ? [['↑↓', 'pick'], ['Enter', 'open'], ['Esc', 'clear']] : [['/', 'filter'], ['Enter', 'open'], ['f', 'flow']]} />
    </Box>
  );
}

function BrowseItem({ n, on, width }: { n: GraphNode; on: boolean; width: number }) {
  const dir = n.kind === 'file' && n.file ? n.file.slice(0, n.file.length - (n.file.split('/').pop() ?? '').length) : '';
  const name = n.kind === 'file' && n.file ? n.file.split('/').pop()! : n.name;
  const where = n.kind !== 'file' && n.file ? `  ${n.file.split('/').pop()}` : '';
  return (
    <Text backgroundColor={on ? THEME.sel : undefined} wrap="truncate">
      <Text color={on ? THEME.accent : THEME.border}>{on ? '▸ ' : '  '}</Text>
      <Text color={isIo(n.kind) ? THEME.io : THEME.accent}>{KIND_GLYPH[n.kind]} </Text>
      {dir ? <Text color={THEME.muted}>{truncate(dir, Math.max(4, width - name.length - 6))}</Text> : null}
      <Text color={on ? 'white' : undefined} bold={on}>
        {name}
      </Text>
      <Text color={THEME.muted}>{where}</Text>
    </Text>
  );
}

/** What the highlighted node is, at a glance: where it lives, who uses it, what it uses, then its code. */
function Preview({ d, width, height, ai }: { d: NodeDetail; width: number; height: number; ai?: AiState }) {
  const n = d.node;
  const lines: Line[] = [];
  const push = (text: string, o: Partial<Line> = {}) => wrap(text, width).forEach((t) => lines.push({ text: t, ...o }));
  push(`${KIND_GLYPH[n.kind]} ${n.name}`, { bold: true, color: THEME.accent });
  push(`${n.kind}${n.file ? `  ${n.file}${n.startLine && n.kind !== 'file' ? `:${n.startLine}-${n.endLine}` : ''}` : ''}`, { color: THEME.muted });
  if (n.signature) push(n.signature, { color: THEME.muted });
  lines.push({ text: '' });
  const ins = uniqueRefs(d.callers);
  const outs = uniqueRefs(d.callees);
  const side = (label: string, refs: NodeRef[]) => {
    if (!refs.length) return lines.push({ text: `${label}  nothing`, color: THEME.muted });
    refs.slice(0, 4).forEach((r, i) => lines.push({ text: `${i ? ' '.repeat(label.length) : label}  ${refRow(r, width - label.length - 2)}` }));
    if (refs.length > 4) lines.push({ text: `${' '.repeat(label.length)}  +${refs.length - 4} more`, color: THEME.muted });
  };
  side('in  ←', ins);
  side('out →', outs);
  lines.push({ text: '' });
  [...roleLine(d), ...structuralSummary(d)].forEach((l) => push(`• ${l}`, { color: '#c9d1dc' }));
  if (d.summary) {
    lines.push({ text: '' });
    summaryLines(d.summary, ai).forEach((l) => push(l, { color: l.startsWith('⚠') ? THEME.warn : l.startsWith('—') ? THEME.muted : THEME.accent2 }));
  }
  if (d.source && n.kind !== 'dir' && lines.length < height - 2) {
    lines.push({ text: '' });
    const start = n.kind === 'file' ? 1 : (n.startLine ?? 1);
    d.source
      .split('\n')
      .slice(0, height - lines.length)
      .forEach((l, i) => lines.push({ text: clip(`${String(start + i).padStart(4)}  ${l}`, width), dim: true }));
  }
  return <Scroll lines={lines} height={height} offset={0} />;
}

/** Runtime, contents, tests, history and source of a node; contents and tests carry ids so they can be opened. */
/** An explanation as lines, with Jev's checks: claims it could not find in the code, or that it still matches changed code. */
function summaryLines(s: Summary, ai?: AiState): string[] {
  const out = explanationLines(s.text);
  for (const c of s.check?.unsupported ?? []) out.push(`⚠ not supported by the code (Jev): ${c}`);
  const kept = s.check?.revalidatedAt ? ' · still matches the code (Jev)' : '';
  out.push(`— ${providerLabel(s.provider, ai)}${s.stale ? ' · stale' : kept}`);
  return out;
}

/** Jev's role for a node, as a fact line */
function roleLine(d: Pick<NodeDetail, 'role'>): string[] {
  return d.role ? [`${ROLES[d.role.id].label} (Jev ${Math.round(d.role.p * 100)}%): ${ROLES[d.role.id].hint}`] : [];
}

function detailLines(detail: NodeDetail, width: number, ai?: AiState): DLine[] {
  const n = detail.node;
  const lines: DLine[] = [];
  const push = (text: string, o: Partial<DLine> = {}) => wrap(text, width - 2).forEach((t) => lines.push({ text: t, ...o }));
  if (detail.suggestions?.length) {
    push(`possible runtime links (Jev, ${detail.suggestions.length}) · not in the graph yet; Enter opens the other side`, { bold: true, color: THEME.accent });
    for (const x of detail.suggestions.slice(0, 12)) {
      const out = x.from === n.id;
      lines.push({ text: truncate(`  ${out ? '→' : '←'} ${out ? x.toName : x.fromName}  via "${x.value}"  ${Math.round(x.p * 100)}%`, width - 2), id: out ? x.to : x.from, color: THEME.accent2 });
    }
  }
  if (detail.runtime) push(`runtime  ${detail.runtime.count} calls · ${detail.runtime.errors} errors · avg ${detail.runtime.avgMs.toFixed(1)}ms · p95 ${detail.runtime.p95Ms.toFixed(1)}ms`, { color: THEME.ok });
  if (detail.children.length) {
    push(`contains (${detail.children.length})`, { bold: true, color: THEME.accent });
    detail.children.slice(0, 60).forEach((c) => lines.push({ text: truncate(`  ${refLabel(c)}`, width - 2), id: c.id }));
  }
  if (detail.tests.length) {
    push(`tests (${detail.tests.length})`, { bold: true, color: THEME.accent });
    detail.tests.slice(0, 20).forEach((t) => lines.push({ text: truncate(`  ${refLabel(t)}`, width - 2), color: 'green', id: t.id }));
  }
  if (detail.history.length) {
    push('history', { bold: true, color: THEME.accent });
    detail.history.slice(0, 5).forEach((c) => push(`  ${c.hash} ${c.date} ${c.author}: ${c.subject}`, { dim: true }));
  }
  if (detail.source && n.kind !== 'dir') {
    push('source', { bold: true, color: THEME.accent });
    const start = n.kind === 'file' ? 1 : (n.startLine ?? 1);
    detail.source.split('\n').forEach((l, i) => lines.push({ text: clip(`${String(start + i).padStart(5)}  ${l}`, width - 2) }));
  }
  return lines;
}

function Neighbours({ title, refs, sel, focused, width, rows, bare }: { title: string; refs: NodeRef[]; sel: number; focused: boolean; width: number; rows: number; bare?: boolean }) {
  const start = Math.max(0, Math.min(sel - Math.floor(rows / 2), refs.length - rows));
  const shown = refs.slice(start, start + rows);
  return (
    <Box borderStyle={BORDER} borderColor={focused ? THEME.accent : THEME.border} width={width} height={rows + 3} flexDirection="column" paddingX={1}>
      <Text color={THEME.muted} wrap="truncate">
        {title}{bare ? '' : ` (${refs.length})`}{start > 0 ? ' ↑' : ''}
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

