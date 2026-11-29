import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import {
  KIND_GLYPH,
  providerLabel,
  truncate,
  type AgentEvent,
  type AgentSessionInfo,
  type AiState,
  type ContainerStatus,
  type EditProposal,
  type GraphNode,
  type McpState,
  type NxClient,
  type ProjectInfo,
  type ProviderId,
  type ProviderInfo,
} from '@flocode/protocol';
import { ExploreTab, type ExploreContext, type ExploreRequest } from './explore.js';
import { CommandBar, paletteHeight } from './command.js';
import { BORDER, Hints, InputText, Scroll, THEME, clip, useLineInput, useSize, wrap } from './ui.js';
import { COMMAND_HELP, parseCommand } from './views.js';

type Tab = 'explore' | 'agent' | 'edits' | 'container';
/** Explore is home; the agent tab exists only while AI is on, and comes last so the other numbers never move */
const tabsFor = (ai?: AiState): Tab[] => (ai?.agents ? ['explore', 'edits', 'container', 'agent'] : ['explore', 'edits', 'container']);
const TAB_LABEL: Record<Tab, string> = { explore: 'explore', edits: 'edits', container: 'run', agent: 'agent' };

/** How this terminal reaches the daemon: for links and the status bar. */
export interface Connection {
  /** base URL the daemon is reached at from here (localhost, or an SSH tunnel) */
  url: string;
  /** set when working on another machine (flocode connect / --url) */
  remote?: { host: string; root: string };
  /** running on a remote machine inside SSH: how to forward the web port from the laptop */
  tunnelHint?: string;
}

// ---------- agent tab ----------

function eventLines(events: AgentEvent[], width: number) {
  const lines: { text: string; color?: string; dim?: boolean; bold?: boolean }[] = [];
  for (const e of events) {
    if (e.type === 'user') {
      lines.push({ text: '' });
      for (const l of wrap(`› ${e.text}`, width)) lines.push({ text: l, color: THEME.accent, bold: true });
    } else if (e.type === 'text') for (const l of wrap(e.delta, width)) lines.push({ text: l });
    else if (e.type === 'tool_call') lines.push({ text: truncate(`  ⚙ ${e.name} ${JSON.stringify(e.input)}`, width), color: 'yellow', dim: true });
    else if (e.type === 'tool_result') {
      const first = e.output.split('\n').find((x) => x.trim()) ?? '';
      lines.push({ text: truncate(`    ↳ ${first}`, width), color: e.isError ? 'red' : 'gray', dim: !e.isError });
    } else if (e.type === 'highlight') lines.push({ text: truncate(`  ◎ highlighted ${e.nodeIds.length} node(s)${e.note ? `: ${e.note}` : ''}`, width), color: THEME.io, dim: true });
    else if (e.type === 'edit_proposed') lines.push({ text: `  ✎ edit proposed for ${e.path} — press 2 to review`, color: 'green' });
    else if (e.type === 'done') {
      if (e.error) lines.push({ text: `  ✗ ${e.error}`, color: 'red' });
      else if (e.costUsd) lines.push({ text: `  ✓ done ($${e.costUsd.toFixed(4)})`, dim: true });
    }
  }
  return lines;
}

function AgentTab({
  client,
  project,
  ai,
  providers,
  defaultProvider,
  active,
  height,
  width,
  focus,
  clearFocus,
  onCommand,
  openCommands,
}: {
  client: NxClient;
  project: ProjectInfo;
  ai: AiState;
  providers: ProviderInfo[];
  defaultProvider?: ProviderId;
  active: boolean;
  height: number;
  width: number;
  focus: GraphNode[];
  clearFocus(): void;
  onCommand(line: string): void;
  /** `/` on an empty prompt opens the command palette */
  openCommands(): void;
}) {
  const [session, setSession] = useState<AgentSessionInfo>();
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [error, setError] = useState('');
  const [scrollBack, setScrollBack] = useState(0);
  const [provider, setProvider] = useState<ProviderId | undefined>(project.settings.defaultProvider ?? defaultProvider);
  const sessionRef = useRef<AgentSessionInfo>(undefined);
  sessionRef.current = session;

  useEffect(() => {
    void (async () => {
      const list = await client.call('agent.list', { projectId: project.id });
      if (list[0]) {
        const s = await client.call('agent.get', { sessionId: list[0].id });
        setSession(s);
        setEvents(s.events);
        setProvider(s.provider);
      }
    })().catch((e) => setError(e.message));
    const offEv = client.on('agent.event', ({ sessionId, event }) => {
      if (sessionId !== sessionRef.current?.id) return;
      setEvents((prev) => {
        const last = prev[prev.length - 1];
        if (event.type === 'text' && last?.type === 'text') return [...prev.slice(0, -1), { ...last, delta: last.delta + event.delta }];
        return [...prev, event];
      });
    });
    const offS = client.on('agent.session', (s) => {
      if (s.id === sessionRef.current?.id) setSession((cur) => (cur ? { ...cur, status: s.status, title: s.title } : cur));
    });
    return () => {
      offEv();
      offS();
    };
  }, [client, project.id]);

  const send = useCallback(
    async (text: string) => {
      setError('');
      setScrollBack(0);
      try {
        let s = sessionRef.current;
        if (!s || text === '/new') {
          s = await client.call('agent.start', { projectId: project.id, provider });
          setSession(s);
          setEvents([]);
          if (text === '/new') return;
        }
        await client.call('agent.send', { sessionId: s.id, text, focusNodeIds: focus.map((n) => n.id) });
        clearFocus();
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [client, project.id, provider, focus, clearFocus],
  );

  const [input, , li] = useLineInput(
    active,
    (v) => (v.startsWith('/') && v.trim() !== '/new' ? onCommand(v) : void send(v)),
    (inp, _key, cur) => {
      if ((inp === '/' || inp === ':') && !cur.value) {
        openCommands();
        return true;
      }
      return false;
    },
  );
  useInput(
    (inp, key) => {
      if (key.escape && session?.status === 'running') void client.call('agent.interrupt', { sessionId: session.id });
      else if (key.ctrl && inp === 'n') {
        setSession(undefined);
        setEvents([]);
      } else if (key.ctrl && inp === 'p') {
        const avail = providers.filter((p) => p.available).map((p) => p.id);
        if (avail.length) setProvider((cur) => avail[(avail.indexOf(cur ?? avail[0]) + 1) % avail.length]);
      } else if (key.pageUp || (key.upArrow && key.shift)) setScrollBack((s) => s + Math.max(1, height - 6));
      else if (key.pageDown || (key.downArrow && key.shift)) setScrollBack((s) => Math.max(0, s - Math.max(1, height - 6)));
    },
    { isActive: active },
  );

  const lines = useMemo(() => eventLines(events, width - 2), [events, width]);
  const bodyH = Math.max(3, height - 4 - (focus.length ? 1 : 0));
  const offset = Math.max(0, lines.length - bodyH - scrollBack);
  const status = session?.status ?? 'idle';

  return (
    <Box flexDirection="column">
      <Text dimColor wrap="truncate">
        {session ? truncate(session.title, width - 40) : 'new session'} · agent: <Text color={THEME.accent}>{providerLabel(provider, ai)}</Text>
        {status === 'running' ? <Text color="yellow"> · working… (Esc to interrupt)</Text> : status === 'error' ? <Text color="red"> · error</Text> : null}
      </Text>
      {lines.length ? (
        <Scroll lines={lines} height={bodyH} offset={offset} />
      ) : (
        <Box height={bodyH} flexDirection="column">
          <Text color={THEME.muted}>Ask about the code, e.g. "what happens when a request hits /api/login?"</Text>
          <Text color={THEME.muted}>Proposed changes land in edits (press 2 from any other view). / opens commands.</Text>
        </Box>
      )}
      {focus.length ? <Text color={THEME.io} wrap="truncate">context: {focus.map((n) => `${KIND_GLYPH[n.kind]} ${n.name}`).join(', ')}</Text> : null}
      {error ? <Text color="red" wrap="truncate">{error}</Text> : null}
      <Box borderStyle={BORDER} borderColor={active ? THEME.accent : THEME.border} paddingX={1}>
        <Text wrap="truncate">
          <Text color={THEME.accent}>› </Text>
          <InputText value={input} cursor={li.cursor} active={active} placeholder="ask the agent…  (: or / for commands)" />
        </Text>
      </Box>
    </Box>
  );
}

// ---------- edits tab ----------

function EditsTab({ client, project, judge, active, height, width }: { client: NxClient; project: ProjectInfo; judge: boolean; active: boolean; height: number; width: number }) {
  const [edits, setEdits] = useState<EditProposal[]>([]);
  const [sel, setSel] = useState(0);
  const [view, setView] = useState(false);
  const [scroll, setScroll] = useState(0);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    client.call('edits.list', { projectId: project.id }).then(setEdits, (e) => setMsg(e.message));
  }, [client, project.id]);
  useEffect(() => {
    load();
    return client.on('edits.updated', (e) => e.projectId === project.id && load());
  }, [client, project.id, load]);

  const cur = edits[sel];
  useInput(
    (inp, key) => {
      if (key.upArrow || inp === 'k') view ? setScroll((s) => Math.max(0, s - 1)) : (setSel((s) => Math.max(0, s - 1)), setScroll(0));
      else if (key.downArrow || inp === 'j') view ? setScroll((s) => s + 1) : (setSel((s) => Math.min(edits.length - 1, s + 1)), setScroll(0));
      else if (key.pageDown) setScroll((s) => s + height - 4);
      else if (key.pageUp) setScroll((s) => Math.max(0, s - height + 4));
      else if (key.return) {
        setView(true);
        setScroll(0);
      } else if (key.escape) setView(false);
      else if (cur && judge && !key.ctrl && !key.meta && inp === 'c') {
        setMsg('asking Jev…');
        client.call('edits.review', { editId: cur.id }).then(
          () => setMsg(''),
          (e) => setMsg(e.message),
        );
      } else if (cur && cur.status === 'pending' && !key.ctrl && !key.meta && (inp === 'a' || inp === 'r')) {
        client.call(inp === 'a' ? 'edits.approve' : 'edits.reject', { editId: cur.id }).then(
          (e) => setMsg(`${e.path}: ${e.status}${e.error ? ` — ${e.error}` : ''}`),
          (e) => setMsg(e.message),
        );
      }
    },
    { isActive: active },
  );

  const color = (s: EditProposal['status']) => (s === 'pending' ? 'yellow' : s === 'applied' ? 'green' : s === 'conflict' ? 'red' : 'gray');
  const diffLines = (e: EditProposal, w: number) =>
    e.diff
      .split('\n')
      .filter((l) => !/^(={3,}|-{3} |\+{3} |Index: )/.test(l))
      .map((l) => ({
        text: clip(l, w),
        color: l.startsWith('+') ? 'green' : l.startsWith('-') ? 'red' : l.startsWith('@@') ? THEME.accent : undefined,
      }));
  const keys: [string, string][] = cur?.status === 'pending' ? [['a', 'apply'], ['r', 'reject']] : [];
  if (cur && judge && !cur.review) keys.push(['c', 'check with Jev']);
  if (view && cur) {
    return (
      <Box flexDirection="column">
        <Text bold wrap="truncate">
          {cur.path} <Text color={color(cur.status)}>[{cur.status}]</Text> — {cur.reason}
        </Text>
        <ReviewLine e={cur} width={width} />
        <Scroll lines={diffLines(cur, width - 2)} height={height - 4} offset={scroll} />
        <Hints msg={msg} items={[...keys, ['↑↓', 'scroll'], ['Esc', 'back']]} />
      </Box>
    );
  }
  if (!edits.length) {
    return (
      <Box flexDirection="column">
        <Box height={height - 1} flexDirection="column">
          <Text>Nothing to review.</Text>
          <Text color={THEME.muted}>When the agent proposes a change, it shows up here as a diff. Press a to apply it or r to reject it. Nothing is written until you do.</Text>
        </Box>
        <Hints msg={msg} items={[]} />
      </Box>
    );
  }
  // the list and the highlighted edit's diff, together: no extra step to read it
  const split = width >= 100;
  const listW = split ? Math.max(30, Math.floor(width * 0.36)) : width;
  const listH = split ? height - 1 : Math.min(edits.length, Math.max(3, Math.floor((height - 1) / 3)));
  const diffH = split ? height - 2 : height - listH - 3;
  const diffW = split ? width - listW - 3 : width - 2;
  const lstart = Math.max(0, Math.min(sel - Math.floor(listH / 2), edits.length - listH));
  return (
    <Box flexDirection="column">
      <Box flexDirection={split ? 'row' : 'column'} height={height - 1}>
        <Box flexDirection="column" width={listW} height={listH}>
          {edits.slice(lstart, lstart + listH).map((e, i) => (
            <Text key={e.id} backgroundColor={lstart + i === sel ? THEME.sel : undefined} wrap="truncate">
              <Text color={lstart + i === sel ? THEME.accent : THEME.border}>{lstart + i === sel ? '▸ ' : '  '}</Text>
              <Text color={color(e.status)}>{e.status.padEnd(9)}</Text>
              <Text bold={lstart + i === sel}>{e.path}</Text>
              {flagsOf(e).length ? <Text color={THEME.warn}> ⚑{flagsOf(e).length}</Text> : null}
            </Text>
          ))}
        </Box>
        {cur ? (
          <Box flexDirection="column" marginLeft={split ? 1 : 0} paddingLeft={split ? 1 : 0} borderStyle={split ? BORDER : undefined} borderColor={THEME.border} borderTop={false} borderRight={false} borderBottom={false}>
            <Text wrap="truncate" color={THEME.muted}>
              {cur.reason}
            </Text>
            <ReviewLine e={cur} width={diffW} />
            <Scroll lines={diffLines(cur, diffW)} height={Math.max(2, diffH - 1)} offset={scroll} />
          </Box>
        ) : null}
      </Box>
      <Hints msg={msg} items={[['↑↓', 'pick'], ...keys, ['Enter', 'full screen']]} />
    </Box>
  );
}

const flagsOf = (e: EditProposal) => e.review?.checks.filter((c) => c.p >= 0.5) ?? [];

/** Jev's review of a diff in one line: what it flagged, or that nothing stood out. */
function ReviewLine({ e, width }: { e: EditProposal; width: number }) {
  if (!e.review) return <Text> </Text>;
  if (e.review.error) return <Text color={THEME.muted} wrap="truncate">Jev: could not check ({truncate(e.review.error, width - 24)})</Text>;
  const flags = flagsOf(e);
  if (!flags.length) return <Text color={THEME.ok} wrap="truncate">Jev: nothing stood out</Text>;
  return (
    <Text wrap="truncate" color={THEME.warn}>
      Jev ⚑ {flags.map((f) => `${f.label} ${Math.round(f.p * 100)}%`).join(' · ')}
    </Text>
  );
}

// ---------- container tab ----------

function ContainerTab({ client, project, active, height, width }: { client: NxClient; project: ProjectInfo; active: boolean; height: number; width: number }) {
  const [st, setSt] = useState<ContainerStatus>();
  const [logs, setLogs] = useState('');
  const [msg, setMsg] = useState('');
  const refresh = useCallback(() => {
    client.call('container.status', { projectId: project.id }).then(setSt, (e) => setMsg(e.message));
  }, [client, project.id]);
  useEffect(() => {
    refresh();
    return client.on('container.updated', (u) => u.projectId === project.id && setSt(u.status));
  }, [client, project.id, refresh]);
  useEffect(() => {
    if (st?.state !== 'running') return;
    const t = setInterval(() => client.call('container.logs', { projectId: project.id, lines: 300 }).then((r) => setLogs(r.text), () => {}), 2000);
    return () => clearInterval(t);
  }, [st?.state, client, project.id]);

  const act = (label: string, p: Promise<unknown>) => {
    setMsg(`${label}…`);
    p.then(
      () => {
        setMsg(`${label}: done`);
        refresh();
      },
      (e) => setMsg(`${label}: ${(e as Error).message}`),
    );
  };
  useInput(
    (inp, key) => {
      if (key.ctrl || key.meta) return; // Ctrl+C arrives as "c": never let it switch modes
      if (project.settings.mode !== 'container') {
        if (inp === 'c') act('switching to container mode', client.call('projects.update', { projectId: project.id, settings: { mode: 'container' } }));
        return;
      }
      if (inp === 's') act('starting container', client.call('container.start', { projectId: project.id }));
      else if (inp === 'x') act('stopping container', client.call('container.stop', { projectId: project.id }));
      else if (inp === 'r') act('starting app', client.call('container.runApp', { projectId: project.id }));
      else if (inp === 'k') act('stopping app', client.call('container.stopApp', { projectId: project.id }));
      else if (inp === 'i') act('switching to IDE mode', client.call('projects.update', { projectId: project.id, settings: { mode: 'ide' } }));
    },
    { isActive: active },
  );

  if (project.settings.mode !== 'container') {
    return (
      <Box flexDirection="column">
        <Text>IDE mode: nothing runs.</Text>
        <Text color={THEME.muted}>Container mode runs the app in Docker/Podman (project at /workspace) and lets agents run tests there.</Text>
        <Text color={THEME.muted}>Configure in .flocode.json · runtime: {st?.runtime ?? 'not found'}</Text>
        <Text> </Text>
        <Hints items={[['c', 'switch to container mode']]} />
        {msg ? <Text color="yellow">{msg}</Text> : null}
      </Box>
    );
  }
  const c = project.settings.container;
  const logLines = logs.split('\n').slice(-(height - 8)).map((l) => ({ text: clip(l, width - 2) }));
  return (
    <Box flexDirection="column">
      <Text>
        container <Text bold>{st?.name}</Text> ·{' '}
        <Text color={st?.state === 'running' ? 'green' : st?.state === 'unavailable' ? 'red' : 'yellow'}>{st?.state ?? '…'}</Text>
        {st?.state === 'running' ? <Text> · app {st.appRunning ? <Text color="green">running</Text> : <Text color="gray">stopped</Text>}</Text> : null}
      </Text>
      <Text dimColor wrap="truncate">
        image {c.dockerfile ? `Dockerfile ${c.dockerfile}` : c.image} · setup: {c.setup ?? '—'} · run: {c.run ?? '— (set container.run)'}
      </Text>
      <Text wrap="truncate">ports: {st?.ports.length ? st.ports.map((p) => `${p.container} → http://127.0.0.1:${p.host}`).join('  ') : '—'}</Text>
      {st?.error ? <Text color="red">{st.error}</Text> : null}
      <Text color={THEME.border}>── app log ──</Text>
      <Scroll lines={logLines} height={Math.max(1, height - 8)} offset={0} />
      <Hints msg={msg} items={st?.state === 'running' ? [['r', st.appRunning ? 'restart app' : 'run app'], ...(st.appRunning ? ([['k', 'stop app']] as [string, string][]) : []), ['x', 'stop container']] : [['s', 'start container'], ['i', 'IDE mode']]} />
    </Box>
  );
}

// ---------- shell ----------

export function App({ client, projectId, conn }: { client: NxClient; projectId: string; conn: Connection }) {
  const { exit } = useApp();
  const { cols, rows } = useSize();
  const [tab, setTab] = useState<Tab>('explore');
  const [project, setProject] = useState<ProjectInfo>();
  const [ai, setAi] = useState<AiState>();
  const [mcp, setMcp] = useState<McpState>();
  const tabs = tabsFor(ai);
  const [online, setOnline] = useState(true);
  const [focus, setFocus] = useState<GraphNode[]>([]);
  const [pending, setPending] = useState(0);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  /** a message box under the view; `full` ones (key help) take the view's place instead */
  const [notice, setNotice] = useState<{ title: string; lines: string[]; color?: string; full?: boolean }>();
  const [noticeTop, setNoticeTop] = useState(0);
  useEffect(() => setNoticeTop(0), [notice]);
  const [request, setRequest] = useState<ExploreRequest>();
  const ctx = useRef<ExploreContext>({});
  const seq = useRef(0);

  useEffect(() => {
    client.call('projects.list', {}).then((ps) => setProject(ps.find((p) => p.id === projectId)));
    client.call('daemon.info', {}).then((i) => {
      setAi(i.ai);
      setMcp(i.mcp);
    });
    const loadPending = () => client.call('edits.list', { projectId, status: 'pending' }).then((e) => setPending(e.length), () => {});
    loadPending();
    const offs = [
      client.on('project.updated', (p) => p.id === projectId && setProject(p)),
      client.on('edits.updated', (e) => e.projectId === projectId && loadPending()),
      client.on('mcp.updated', setMcp),
      client.on('ai.updated', (s) => {
        setAi(s);
        if (!s.active) setTab((t) => (t === 'agent' ? 'explore' : t));
      }),
    ];
    return () => offs.forEach((o) => o());
  }, [client, projectId]);
  useEffect(() => {
    const t = setInterval(() => client.call('daemon.info', {}).then(() => setOnline(true), () => setOnline(false)), 5000);
    return () => clearInterval(t);
  }, [client]);

  const say = (title: string, lines: string[], color?: string, full?: boolean) => setNotice({ title, lines, color, full });
  const onContext = useCallback((c: ExploreContext) => (ctx.current = c), []);

  /** "open in web, here": a short one-time link to exactly what the terminal shows */
  const web = useCallback(
    async (c: ExploreContext) => {
      try {
        const { path } = await client.call('web.link', { projectId, nodeId: c.nodeId, flow: c.flow });
        const lines = [`${conn.url}${path}`];
        if (conn.tunnelHint) lines.push('', 'This machine is remote. On your laptop, first run:', `  ${conn.tunnelHint}`, 'or connect in one step from the laptop:  flocode connect <this-host> <dir>');
        else if (conn.remote) lines.push(`(reaches ${conn.remote.host} through the SSH tunnel)`);
        lines.push('', 'Click (or Ctrl/Cmd+click) to open. The link works once, for 10 minutes.');
        say(c.nodeName ? `web graph · ${c.nodeName}${c.flow ? ` · flow ${c.flow}` : ''}` : 'web graph', lines, THEME.accent);
      } catch (e) {
        say('web', [(e as Error).message], 'red');
      }
    },
    [client, projectId, conn],
  );

  const runCommand = useCallback(
    async (line: string) => {
      const { name, raw, args } = parseCommand(line);
      const rest = args.join(' ');
      setNotice(undefined);
      switch (name) {
        case 'search':
          setTab('explore');
          setRequest({ seq: ++seq.current, kind: 'search', query: rest });
          return;
        case 'open':
        case 'trace': {
          const dir = name === 'trace' ? (args[0] === 'up' ? 'up' : 'down') : undefined;
          const target = name === 'trace' && (args[0] === 'up' || args[0] === 'down') ? args.slice(1).join(' ') : rest;
          if (!target && !ctx.current.nodeId) return say(name, ['Give a name, e.g. /trace POST /login'], 'yellow');
          setTab('explore');
          setRequest({ seq: ++seq.current, kind: 'open', target: target || ctx.current.nodeId!, flow: dir });
          return;
        }
        case 'web':
          return web(ctx.current);
        case 'mcp': {
          if (args[0] === 'on' || args[0] === 'off') {
            try {
              setMcp(await client.call('mcp.setEnabled', { enabled: args[0] === 'on' }));
            } catch (e) {
              return say('MCP', [(e as Error).message], 'red');
            }
          }
          const m = args[0] === 'on' || args[0] === 'off' ? { enabled: args[0] === 'on', locked: false } : mcp;
          return say('MCP — the graph in your own agent', [
            m?.locked ? 'Closed: this daemon runs with AI locked off (--no-ai).' : m?.enabled ? 'On: Claude Code, Codex and other MCP clients can use the graph tools.' : 'Off: /mcp on to allow your MCP clients.',
            '',
            'Set up once, in a shell:   flocode mcp install',
            'Then, in this project:     claude   (or codex) — they get graph_search, flow_trace, node_inspect…',
            'flocode\'s own AI is separate: /ai',
          ]);
        }
        case 'ai': {
          if (args[0] === 'on' || args[0] === 'off') {
            try {
              setAi(await client.call('ai.setEnabled', { enabled: args[0] === 'on' }));
              return;
            } catch (e) {
              return say('AI', [(e as Error).message], 'red');
            }
          }
          if (args[0] === 'setup') return say('AI setup', ['Quit (Ctrl+C) and run:  flocode ai setup', 'or use the ⚙ in the web graph (/web).']);
          const a = ai;
          return say('AI', [
            !a
              ? '…'
              : a.locked
                ? 'Locked off for this daemon (--no-ai).'
                : a.active
                  ? `On · ${[...a.providers.map((p) => providerLabel(p.id, a)), ...(a.judge.active ? [`Jev (quick checks)`] : [])].join(', ')}`
                  : a.providers.length || a.judge.configured
                    ? 'Off · /ai on'
                    : 'Not set up · flocode ai setup',
            'Nothing in flocode needs AI: explore, flows, edits and the web graph are deterministic.',
          ]);
        }
        case 'agent':
          if (!ai?.agents) return say('agent', [ai?.active ? 'No agent is set up (Jev only answers quick checks). Add one with `flocode ai setup`.' : 'AI is off. /ai on, or set it up with `flocode ai setup`.'], 'yellow');
          return setTab('agent');
        case 'explore':
        case 'edits':
        case 'container':
          return setTab(name);
        case 'connect':
          return say('remote projects', conn.remote
            ? [`Connected to ${conn.remote.host}:${conn.remote.root} through SSH.`, 'Everything here (and /web links) runs on that machine.']
            : [
                'From your laptop, work on a project on another machine:',
                '  flocode connect user@host ~/path/to/project',
                'It starts flocode there over SSH if needed, tunnels it, and opens this UI locally;',
                '/web links then work on your laptop. Or just ssh in and run flocode there.',
              ]);
        case 'help':
          return say('commands  (: or Ctrl+K opens the palette)', COMMAND_HELP);
        case 'quit':
          return exit();
        default:
          return say('command', [`unknown: /${raw}`, ...COMMAND_HELP], 'yellow');
      }
    },
    [client, ai, mcp, conn, web, exit],
  );

  const openCommands = useCallback(() => {
    setNotice(undefined);
    setCmdOpen(true);
  }, []);
  const runFromPalette = (line: string) => {
    setCmdOpen(false);
    const l = line.startsWith('/') ? line : `/${line}`;
    // keep what people typed (not resolved node ids) in the history
    if (!/\s\S*:\S/.test(l)) setHistory((h) => [...h.filter((x) => x !== l), l].slice(-20));
    void runCommand(l);
  };

  useInput((input, key) => {
    if (key.ctrl && input === 'c') return exit();
    if (cmdOpen) return;
    if (key.ctrl && input === 'k') return openCommands();
    if (notice && (key.escape || input === '?')) return setNotice(undefined);
    if (notice?.full && (key.upArrow || key.downArrow || input === 'j' || input === 'k')) return setNoticeTop((t) => Math.max(0, t + (key.upArrow || input === 'k' ? -1 : 1)));
    // Alt+number works even while typing
    if (key.meta && /^[1-9]$/.test(input) && tabs[Number(input) - 1]) return setTab(tabs[Number(input) - 1]);
    const typing = tab === 'agent' || (tab === 'explore' && !!ctx.current.typing);
    if (typing) return;
    // single keys, wherever nothing is being typed
    if (input === ':' || (input === '/' && tab !== 'explore')) return openCommands();
    if (/^[1-9]$/.test(input) && tabs[Number(input) - 1]) return setTab(tabs[Number(input) - 1]);
    if (input === '?') return say(`keys · ${TAB_LABEL[tab]}`, keyHelp(tab, !!ai?.agents, !!ctx.current.nodeId), undefined, true);
    if (input === 'q') return exit();
    if (key.tab && !(tab === 'explore' && ctx.current.ownsTab)) setTab((t) => tabs[(tabs.indexOf(t) + (key.shift ? tabs.length - 1 : 1)) % tabs.length]);
    else if (key.ctrl && input === 'o') setTab('explore');
  });

  if (!project || !ai) return <Text color={THEME.muted}>connecting…</Text>;
  const narrow = cols < 80;
  // "keys\tdescription" lines: keys in a column, descriptions wrap under themselves, not under the keys
  const keyW = cols < 64 ? 9 : 14;
  const allNotice = notice
    ? notice.lines.flatMap((l) => {
        if (l.startsWith('http')) return [l];
        if (!l.includes('\t')) return wrap(l, cols - 4);
        const [keys, what] = l.split('\t');
        const desc = wrap(what, cols - 6 - keyW).map((x, i) => `${i || keys.length >= keyW ? ' '.repeat(keyW + 2) : `  ${keys.padEnd(keyW)}`}${x}`);
        return keys.length >= keyW ? [`  ${keys}`, ...desc] : desc; // long keys get their own line
      })
    : [];
  const noticeRoom = notice?.full ? Math.max(3, rows - 6) : Math.max(6, rows - 10);
  const top = Math.min(noticeTop, Math.max(0, allNotice.length - noticeRoom));
  const noticeLines = allNotice.slice(top, top + noticeRoom);
  const noticeMore = top + noticeRoom < allNotice.length;
  const palRows = Math.max(3, Math.min(8, rows - 14));
  const full = !!notice?.full;
  const bodyH = Math.max(6, rows - 2 - (cmdOpen ? paletteHeight(palRows) : 0) - (notice && !full ? noticeLines.length + 3 : 0));
  const where = conn.remote ? `⇄ ${conn.remote.host}` : conn.tunnelHint ? '⇄ remote (ssh)' : 'local';
  const aiLabel = ai.locked
    ? 'AI locked off'
    : ai.active
      ? `AI ${ai.agents ? providerLabel(ai.defaultProvider, ai) : 'on'}${ai.judge.active ? ' + Jev' : ''}`
      : ai.providers.length || ai.judge.configured
        ? 'AI off'
        : 'no AI';
  const mcpLabel = mcp?.locked || !mcp?.enabled ? 'MCP off' : 'MCP on';
  return (
    <Box flexDirection="column" height={rows} width={cols} backgroundColor={THEME.bg}>
      <Box justifyContent="space-between" height={1}>
        <Box flexShrink={1} minWidth={0}>
          <Text wrap="truncate">
            <Text bold color={THEME.accent}>
              ◆{cols >= 60 ? ' flocode' : ''}
            </Text>
            {cols >= 60 ? <Text color={THEME.border}> │</Text> : null}
            <Text bold> {project.name}</Text>
            {project.settings.mode === 'container' ? <Text color={THEME.io}> container</Text> : null}
            {project.indexing ? <Text color={THEME.warn}> indexing…</Text> : project.stats && cols >= 100 ? <Text color={THEME.muted}>  {project.stats.files} files · {project.stats.nodes} nodes</Text> : null}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text>
            {tabs.map((t, i) => (
              <Text key={t} backgroundColor={t === tab ? THEME.sel : undefined} color={t === tab ? 'white' : THEME.muted} bold={t === tab}>
                {' '}
                <Text color={t === tab ? THEME.accent : THEME.muted}>{i + 1}</Text>
                {/* on a narrow screen only the open view is named; the rest are numbers */}
                {!narrow || t === tab ? ` ${TAB_LABEL[t]}` : ''}
                {t === 'edits' && pending ? <Text color={THEME.warn}> {pending}</Text> : ''}{' '}
              </Text>
            ))}
          </Text>
        </Box>
      </Box>
      <Box flexDirection="column" height={bodyH} display={full ? 'none' : 'flex'}>
        {ai.agents ? (
          <Box display={tab === 'agent' ? 'flex' : 'none'} flexDirection="column">
            <AgentTab
              client={client}
              project={project}
              ai={ai}
              providers={ai.providers}
              defaultProvider={ai.defaultProvider}
              active={tab === 'agent' && !cmdOpen && !full}
              height={bodyH}
              width={cols}
              focus={focus}
              clearFocus={() => setFocus([])}
              onCommand={(l) => void runCommand(l)}
              openCommands={openCommands}
            />
          </Box>
        ) : null}
        <Box display={tab === 'explore' ? 'flex' : 'none'} flexDirection="column">
          <ExploreTab
            client={client}
            project={project}
            active={tab === 'explore' && !cmdOpen && !full}
            height={bodyH}
            width={cols}
            ai={ai.agents}
            aiState={ai}
            request={request}
            onContext={onContext}
            onWeb={(c) => void web(c)}
            openCommands={openCommands}
            onAsk={(n) => {
              setFocus((f) => (f.some((x) => x.id === n.id) ? f : [...f, n]));
              setTab('agent');
            }}
          />
        </Box>
        {tab === 'edits' ? <EditsTab client={client} project={project} judge={!!ai?.judge.active && project.settings.judge !== false} active={!cmdOpen && !full} height={bodyH} width={cols} /> : null}
        {tab === 'container' ? <ContainerTab client={client} project={project} active={!cmdOpen && !full} height={bodyH} width={cols} /> : null}
      </Box>
      {notice ? (
        <Box borderStyle={BORDER} borderColor={notice.color ?? THEME.border} flexDirection="column" paddingX={1} height={full ? bodyH : undefined}>
          <Text bold color={notice.color} wrap="truncate">
            {notice.title} <Text color={THEME.muted}>· Esc to close{top > 0 || noticeMore ? ` · ↑↓ scroll${noticeMore ? ' (more below)' : ''}` : ''}</Text>
          </Text>
          {noticeLines.map((l, i) => (
            <Text key={i} color={l.startsWith('http') ? THEME.accent : undefined} underline={l.startsWith('http')}>
              {l || ' '}
            </Text>
          ))}
        </Box>
      ) : null}
      {cmdOpen ? <CommandBar client={client} projectId={projectId} width={cols} rows={palRows} history={history} onRun={runFromPalette} onClose={() => setCmdOpen(false)} /> : null}
      <Box justifyContent="space-between" height={1}>
        <Box flexShrink={1} minWidth={0}>
        <Text wrap="truncate">
          {where !== 'local' ? <Pill color={THEME.io}>{narrow ? (conn.remote ? '⇄ remote' : '⇄ ssh') : where}</Pill> : null}
          <Pill color={ai.active ? THEME.ok : THEME.muted}>{narrow ? (ai.active ? 'AI' : 'AI off') : aiLabel}</Pill>
          {mcpLabel === 'MCP on' ? <Pill color={THEME.accent}>{mcpLabel}</Pill> : null}
          {pending ? <Pill color={THEME.warn}>{narrow ? `${pending} to review` : `${pending} edit${pending === 1 ? '' : 's'} to review`}</Pill> : null}
          {!online ? <Pill color={THEME.err}>{narrow ? 'offline' : 'disconnected'}</Pill> : null}
        </Text>
        </Box>
        <Box flexShrink={0}>
          <Hints items={narrow ? [['?', 'keys']] : [['?', 'all keys'], ['q', 'quit']]} />
        </Box>
      </Box>
    </Box>
  );
}

/** a status-bar item: coloured dot and label on a quiet panel */
function Pill({ color, children }: { color: string; children: string }) {
  return (
    <Text backgroundColor={THEME.panel}>
      {' '}
      <Text color={color}>●</Text> <Text color={color === THEME.muted ? THEME.muted : 'white'}>{children}</Text>{' '}
      <Text backgroundColor={THEME.bg}> </Text>
    </Text>
  );
}

/** Everything you can press in a view, on one screen (`?`). Grouped so it reads at a glance. */
function keyHelp(tab: Tab, ai: boolean, inNode: boolean): string[] {
  const k = (keys: string, what: string) => `${keys}\t${what}`;
  const view: Record<Tab, string[]> = {
    explore: inNode
      ? [
          'In a node',
          k('← →', 'pick a side: what comes in / what goes out'),
          k('↑ ↓  j k', 'pick a neighbour'),
          k('Tab', 'move to its contents and tests, and back'),
          k('Enter', 'walk to what you picked'),
          k('Esc  h', 'walk back'),
          k('f / u', 'flow from here / what leads here'),
          k('r', 'reverse the flow (while in one)'),
          k('PgUp PgDn', 'scroll the details'),
          k('w', 'link to this in the web graph'),
          ...(ai ? [k('s / S', 'AI explanation / refresh it'), k('a', 'ask the agent about this')] : []),
        ]
      : [
          'Browsing',
          k('/', 'filter by name, route, table, env var'),
          k('↑ ↓  j k', 'move · the right side previews it'),
          k('g / G', 'top / bottom'),
          k('Enter  →', 'open it'),
          k('f / u', 'open its flow / what leads to it'),
          k('w', 'link to it in the web graph'),
          ...(ai ? [k('a', 'ask the agent about it')] : []),
          k('Esc', 'clear the filter'),
        ],
    edits: ['Edits', k('↑ ↓', 'pick an edit · its diff shows beside it'), k('a / r', 'apply / reject'), k('c', 'ask Jev to check the change (when Jev is on)'), k('PgUp PgDn', 'scroll the diff'), k('Enter / Esc', 'full-screen diff / back')],
    container: ['Run', k('s / x', 'start / stop the container'), k('r / k', 'run / stop the app'), k('c / i', 'container mode / IDE mode')],
    agent: ['Agent', k('type, Enter', 'ask'), k('Esc', 'interrupt'), k('Ctrl+N', 'new conversation'), k('Ctrl+P', 'switch agent'), k('PgUp PgDn', 'scroll'), k('/ (empty)', 'commands')],
  };
  return [
    ...view[tab],
    '',
    'Anywhere',
    k('1 2 3 4', 'explore · edits · run · agent (Alt+number while typing)'),
    k(':  Ctrl+K', 'commands: search, open, trace, web, mcp, ai, connect…'),
    k('?', 'this list (again to close)'),
    k('q  Ctrl+C', 'quit'),
  ];
}
