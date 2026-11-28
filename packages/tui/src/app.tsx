import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import {
  KIND_GLYPH,
  PROVIDER_LABEL,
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
import { Scroll, useLineInput, useSize, wrap } from './ui.js';
import { COMMAND_HELP, parseCommand } from './views.js';

type Tab = 'explore' | 'agent' | 'edits' | 'container';
/** Explore is home; the agent tab exists only while AI is on */
const tabsFor = (ai?: AiState): Tab[] => (ai?.active ? ['explore', 'agent', 'edits', 'container'] : ['explore', 'edits', 'container']);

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
      for (const l of wrap(`› ${e.text}`, width)) lines.push({ text: l, color: 'cyan', bold: true });
    } else if (e.type === 'text') for (const l of wrap(e.delta, width)) lines.push({ text: l });
    else if (e.type === 'tool_call') lines.push({ text: truncate(`  ⚙ ${e.name} ${JSON.stringify(e.input)}`, width), color: 'yellow', dim: true });
    else if (e.type === 'tool_result') {
      const first = e.output.split('\n').find((x) => x.trim()) ?? '';
      lines.push({ text: truncate(`    ↳ ${first}`, width), color: e.isError ? 'red' : 'gray', dim: !e.isError });
    } else if (e.type === 'highlight') lines.push({ text: truncate(`  ◎ highlighted ${e.nodeIds.length} node(s)${e.note ? `: ${e.note}` : ''}`, width), color: 'magenta', dim: true });
    else if (e.type === 'edit_proposed') lines.push({ text: `  ✎ edit proposed for ${e.path} — review in the Edits tab (3)`, color: 'green' });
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
  providers,
  defaultProvider,
  active,
  height,
  width,
  focus,
  clearFocus,
  onCommand,
}: {
  client: NxClient;
  project: ProjectInfo;
  providers: ProviderInfo[];
  defaultProvider?: ProviderId;
  active: boolean;
  height: number;
  width: number;
  focus: GraphNode[];
  clearFocus(): void;
  onCommand(line: string): void;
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

  const [input] = useLineInput(active, (v) => (v.startsWith('/') && v.trim() !== '/new' ? onCommand(v) : void send(v)));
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
        {session ? truncate(session.title, width - 40) : 'new session'} · agent: <Text color="cyan">{provider ? PROVIDER_LABEL[provider] : '—'}</Text>
        {status === 'running' ? <Text color="yellow"> · working… (Esc to interrupt)</Text> : status === 'error' ? <Text color="red"> · error</Text> : null}
      </Text>
      {lines.length ? (
        <Scroll lines={lines} height={bodyH} offset={offset} />
      ) : (
        <Box height={bodyH} flexDirection="column">
          <Text dimColor>Ask about the code: "what happens when a request hits /api/login?", "where is the config loaded?",</Text>
          <Text dimColor>"add input validation to createUser". Proposed changes show up in the Edits tab for approval.</Text>
          <Text dimColor>Inspect a node in Explore and press a to give the agent context. Lines starting with / are commands.</Text>
        </Box>
      )}
      {focus.length ? <Text color="magenta" wrap="truncate">context: {focus.map((n) => `${KIND_GLYPH[n.kind]} ${n.name}`).join(', ')}</Text> : null}
      {error ? <Text color="red" wrap="truncate">{error}</Text> : null}
      <Box borderStyle="round" borderColor={active ? 'cyan' : 'gray'} paddingX={1}>
        <Text wrap="truncate">
          {input}
          <Text inverse> </Text>
        </Text>
      </Box>
    </Box>
  );
}

// ---------- edits tab ----------

function EditsTab({ client, project, active, height, width }: { client: NxClient; project: ProjectInfo; active: boolean; height: number; width: number }) {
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
      if (key.upArrow) view ? setScroll((s) => Math.max(0, s - 1)) : setSel((s) => Math.max(0, s - 1));
      else if (key.downArrow) view ? setScroll((s) => s + 1) : setSel((s) => Math.min(edits.length - 1, s + 1));
      else if (key.pageDown) setScroll((s) => s + height - 4);
      else if (key.pageUp) setScroll((s) => Math.max(0, s - height + 4));
      else if (key.return) {
        setView(true);
        setScroll(0);
      } else if (key.escape) setView(false);
      else if (cur && cur.status === 'pending' && (inp === 'a' || inp === 'r')) {
        client.call(inp === 'a' ? 'edits.approve' : 'edits.reject', { editId: cur.id }).then(
          (e) => setMsg(`${e.path}: ${e.status}${e.error ? ` — ${e.error}` : ''}`),
          (e) => setMsg(e.message),
        );
      }
    },
    { isActive: active },
  );

  const color = (s: EditProposal['status']) => (s === 'pending' ? 'yellow' : s === 'applied' ? 'green' : s === 'conflict' ? 'red' : 'gray');
  if (view && cur) {
    const lines = cur.diff.split('\n').map((l) => ({
      text: truncate(l, width - 2),
      color: l.startsWith('+') && !l.startsWith('+++') ? 'green' : l.startsWith('-') && !l.startsWith('---') ? 'red' : l.startsWith('@@') ? 'cyan' : undefined,
    }));
    return (
      <Box flexDirection="column">
        <Text bold wrap="truncate">
          {cur.path} <Text color={color(cur.status)}>[{cur.status}]</Text> — {cur.reason}
        </Text>
        <Scroll lines={lines} height={height - 3} offset={scroll} />
        <Text dimColor>{msg ? <Text color="yellow">{msg} · </Text> : null}a approve · r reject · ↑↓ scroll · Esc back</Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" height={height - 1}>
        {edits.length ? (
          edits.slice(0, height - 1).map((e, i) => (
            <Text key={e.id} inverse={i === sel} wrap="truncate">
              <Text color={color(e.status)}>{e.status.padEnd(9)}</Text> {e.path} <Text dimColor>— {e.reason}</Text>
            </Text>
          ))
        ) : (
          <Text dimColor>No edits. Changes an AI agent proposes appear here for you to approve or reject.</Text>
        )}
      </Box>
      <Text dimColor>{msg ? <Text color="yellow">{msg} · </Text> : null}↑↓ select · Enter view diff · a approve · r reject</Text>
    </Box>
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
    (inp) => {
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
        <Text>This project is in IDE mode: flocode maps and explains the code, nothing runs.</Text>
        <Text dimColor>Container mode gives the project its own Docker/Podman container (project mounted at /workspace),</Text>
        <Text dimColor>runs the app there with its ports published, and lets agents run tests and commands inside it.</Text>
        <Text dimColor>Configure image/setup/run/ports in .flocode.json. Runtime: {st?.runtime ?? 'not found'}.</Text>
        <Text> </Text>
        <Text color="cyan">c — switch to container mode</Text>
        {msg ? <Text color="yellow">{msg}</Text> : null}
      </Box>
    );
  }
  const c = project.settings.container;
  const logLines = logs.split('\n').slice(-(height - 8)).map((l) => ({ text: truncate(l, width - 2) }));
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
      <Text dimColor>── app log ──</Text>
      <Scroll lines={logLines} height={Math.max(1, height - 8)} offset={0} />
      <Text dimColor>{msg ? <Text color="yellow">{msg} · </Text> : null}s start · x stop · r run app · k stop app · i IDE mode</Text>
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
  const [notice, setNotice] = useState<{ title: string; lines: string[]; color?: string }>();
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

  const say = (title: string, lines: string[], color?: string) => setNotice({ title, lines, color });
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
        say(c.nodeName ? `web graph · ${c.nodeName}${c.flow ? ` · flow ${c.flow}` : ''}` : 'web graph', lines, 'cyan');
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
            !a ? '…' : a.locked ? 'Locked off for this daemon (--no-ai).' : a.active ? `On · ${a.providers.map((p) => PROVIDER_LABEL[p.id]).join(', ')}` : a.providers.length ? 'Off · /ai on' : 'Not set up · flocode ai setup',
            'Nothing in flocode needs AI: explore, flows, edits and the web graph are deterministic.',
          ]);
        }
        case 'agent':
          if (!ai?.active) return say('agent', ['AI is off. /ai on, or set it up with `flocode ai setup`.'], 'yellow');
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
          return say('commands (Ctrl+K)', COMMAND_HELP);
        case 'quit':
          return exit();
        default:
          return say('command', [`unknown: /${raw}`, ...COMMAND_HELP], 'yellow');
      }
    },
    [client, ai, mcp, conn, web, exit],
  );

  const [cmd, setCmd] = useLineInput(cmdOpen, (v) => {
    setCmdOpen(false);
    void runCommand(v.startsWith('/') ? v : `/${v}`);
  });

  useInput((input, key) => {
    if (key.ctrl && input === 'c') return exit();
    if (cmdOpen) {
      if (key.escape) {
        setCmdOpen(false);
        setCmd('');
      }
      return;
    }
    if (key.ctrl && input === 'k') {
      setNotice(undefined);
      return setCmdOpen(true);
    }
    if (notice && key.escape) return setNotice(undefined);
    if (key.tab) setTab((t) => tabs[(tabs.indexOf(t) + (key.shift ? tabs.length - 1 : 1)) % tabs.length]);
    else if (key.meta && /^[1-9]$/.test(input) && tabs[Number(input) - 1]) setTab(tabs[Number(input) - 1]);
    else if (key.ctrl && input === 'o') setTab('explore');
  });

  if (!project || !ai) return <Text>connecting…</Text>;
  const noticeLines = notice ? notice.lines.flatMap((l) => (l.startsWith('http') ? [l] : wrap(l, cols - 4))).slice(0, 14) : [];
  const bodyH = Math.max(6, rows - 2 - (cmdOpen ? 1 : 0) - (notice ? noticeLines.length + 3 : 0));
  const where = conn.remote ? `⇄ ${conn.remote.host}` : conn.tunnelHint ? '⇄ remote (ssh)' : 'local';
  const aiLabel = ai.locked ? 'AI locked off' : ai.active ? `AI ${ai.defaultProvider ? PROVIDER_LABEL[ai.defaultProvider] : 'on'}` : ai.providers.length ? 'AI off' : 'no AI';
  const mcpLabel = mcp?.locked || !mcp?.enabled ? 'MCP off' : 'MCP on';
  return (
    <Box flexDirection="column" height={rows} width={cols}>
      <Box justifyContent="space-between">
        <Text wrap="truncate">
          <Text bold color="cyan">
            flocode
          </Text>{' '}
          {project.name} <Text dimColor>[{project.settings.mode}]</Text>
          {project.indexing ? <Text color="yellow"> indexing…</Text> : null}
        </Text>
        <Text>
          {tabs.map((t, i) => (
            <Text key={t} inverse={t === tab} color={t === tab ? 'cyan' : undefined}>
              {' '}
              {i + 1} {t}
              {t === 'edits' && pending ? ` (${pending})` : ''}{' '}
            </Text>
          ))}
        </Text>
      </Box>
      <Box flexDirection="column" height={bodyH}>
        {ai.active ? (
          <Box display={tab === 'agent' ? 'flex' : 'none'} flexDirection="column">
            <AgentTab
              client={client}
              project={project}
              providers={ai.providers}
              defaultProvider={ai.defaultProvider}
              active={tab === 'agent' && !cmdOpen}
              height={bodyH}
              width={cols}
              focus={focus}
              clearFocus={() => setFocus([])}
              onCommand={(l) => void runCommand(l)}
            />
          </Box>
        ) : null}
        <Box display={tab === 'explore' ? 'flex' : 'none'} flexDirection="column">
          <ExploreTab
            client={client}
            project={project}
            active={tab === 'explore' && !cmdOpen}
            height={bodyH}
            width={cols}
            ai={ai.active}
            request={request}
            onContext={onContext}
            onWeb={(c) => void web(c)}
            onAsk={(n) => {
              setFocus((f) => (f.some((x) => x.id === n.id) ? f : [...f, n]));
              setTab('agent');
            }}
          />
        </Box>
        {tab === 'edits' ? <EditsTab client={client} project={project} active={!cmdOpen} height={bodyH} width={cols} /> : null}
        {tab === 'container' ? <ContainerTab client={client} project={project} active={!cmdOpen} height={bodyH} width={cols} /> : null}
      </Box>
      {notice ? (
        <Box borderStyle="round" borderColor={notice.color ?? 'gray'} flexDirection="column" paddingX={1}>
          <Text bold color={notice.color}>
            {notice.title} <Text dimColor>(Esc to close)</Text>
          </Text>
          {noticeLines.map((l, i) => (
            <Text key={i} color={l.startsWith('http') ? 'cyan' : undefined} underline={l.startsWith('http')}>
              {l || ' '}
            </Text>
          ))}
        </Box>
      ) : null}
      {cmdOpen ? (
        <Text>
          <Text color="cyan">› /</Text>
          {cmd.replace(/^\//, '')}
          <Text inverse> </Text>
          <Text dimColor>   Enter run · Esc cancel · /help</Text>
        </Text>
      ) : null}
      <Box justifyContent="space-between">
        <Text wrap="truncate">
          <Text inverse color={conn.remote || conn.tunnelHint ? 'magenta' : undefined}> {where} </Text>
          <Text inverse color={ai.active ? 'green' : undefined}> {aiLabel} </Text>
          <Text inverse color={mcpLabel === 'MCP on' ? 'blue' : undefined}> {mcpLabel} </Text>
          {pending ? <Text inverse color="yellow"> {pending} edit{pending === 1 ? '' : 's'} to review </Text> : null}
          {!online ? <Text inverse color="red"> disconnected </Text> : null}
        </Text>
        <Text dimColor wrap="truncate">
          Ctrl+K commands · w web · Tab views · Ctrl+C quit
        </Text>
      </Box>
    </Box>
  );
}
