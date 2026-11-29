import { create } from 'zustand';
import { GROUP_OPEN_MAX, groupId } from './graphView';
import {
  BOUNDARY_KINDS,
  NxClient,
  type AgentEvent,
  type AgentSessionInfo,
  type AiState,
  type ContainerStatus,
  type EditProposal,
  type Graph,
  type GraphNode,
  type NodeDetail,
  type ProjectInfo,
  type ProviderId,
  type RuntimeEdgeStats,
  type RuntimeNodeStats,
} from '@flocode/protocol';

// ---------- connection ----------

const hash = new URLSearchParams(location.hash.slice(1));
const hashToken = hash.get('token');
if (hashToken) localStorage.setItem('nx-token', hashToken);
/** one-time link code from the terminal (`w` in the TUI, `flocode web`) */
const linkCode = hash.get('k');
const initialProject = hash.get('project') ?? localStorage.getItem('nx-project') ?? undefined;
// keep secrets out of the address bar / history
if (hashToken || linkCode) history.replaceState(null, '', `${location.pathname}${initialProject ? `#project=${encodeURIComponent(initialProject)}` : ''}`);

export let token = hashToken ?? localStorage.getItem('nx-token') ?? '';
export const client = new NxClient({
  url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/rpc`,
  token,
  onState: (s) => useStore.setState({ conn: s }),
});

/** What a terminal link points at: applied once the project is open. */
let linkTarget: { node?: string; flow?: 'down' | 'up' } | undefined;

async function redeemLink(code: string): Promise<string | undefined> {
  try {
    const r = await fetch('/api/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ k: code }) });
    if (!r.ok) return undefined;
    const j = (await r.json()) as { token: string; project?: string; node?: string; flow?: 'down' | 'up' };
    token = j.token;
    localStorage.setItem('nx-token', j.token);
    client.setToken(j.token);
    if (j.project) useStore.setState({ projectId: j.project });
    linkTarget = { node: j.node, flow: j.flow };
    return j.project;
  } catch {
    return undefined;
  }
}

/** right panel: about the selection */
export type RightTab = 'inspect' | 'agent';
/** left sidebar views, picked in the activity bar: project-wide tools */
export type LeftView = 'files' | 'io' | 'edits' | 'run';
/** on a phone only one pane shows at a time: the left views, the map/code, or the selection's details */
export type MobilePane = 'side' | 'center' | 'right';
export type CenterView = 'map' | 'code';

export interface Focus {
  nodeIds: string[];
  edgeIds?: string[];
  note?: string;
  /** flow focus keeps the order/direction; highlight is from an agent */
  kind: 'flow' | 'highlight' | 'neighbours';
}

interface State {
  conn: 'connecting' | 'open' | 'closed';
  error?: string;
  projects: ProjectInfo[];
  projectId?: string;
  /** AI switch and providers; undefined until connected */
  ai?: AiState;
  /** AI setup dialog (first run, or from the AI button) */
  showAiSetup: boolean;
  containerRuntime: string | null;
  graph?: Graph;
  byId: Map<string, GraphNode>;
  runtime: { nodes: Record<string, RuntimeNodeStats>; edges: RuntimeEdgeStats[]; ingestUrl: string };
  showRuntime: boolean;
  showTests: boolean;
  showImports: boolean;
  expanded: Set<string>;
  selectedId?: string;
  detail?: NodeDetail;
  focus?: Focus;
  rightTab: RightTab;
  /** the open left view; null when the sidebar is collapsed */
  leftView: LeftView | null;
  /** the command palette: closed, or open with this starting text ('>' = commands) */
  palette: string | null;
  /** the "open another project" path form in the title bar */
  addingProject: boolean;
  mobilePane: MobilePane;
  edits: EditProposal[];
  sessions: AgentSessionInfo[];
  sessionId?: string;
  events: AgentEvent[];
  agentContext: string[];
  container?: ContainerStatus;
  /** bumps when the graph view should re-fit */
  fitTick: number;
  /** center pane: the graph or the code reader */
  centerView: CenterView;
  /** file tabs in the code reader */
  openFiles: string[];
  activeFile?: string;
  /** where the code reader should scroll to; tick re-triggers the same target */
  codeTarget?: { line: number; endLine?: number; tick: number };
  /** whether back / forward navigation has somewhere to go */
  nav: { back: boolean; forward: boolean };
}

export const useStore = create<State>(() => ({
  conn: 'connecting',
  projects: [],
  projectId: initialProject,
  showAiSetup: false,
  containerRuntime: null,
  byId: new Map(),
  runtime: { nodes: {}, edges: [], ingestUrl: '' },
  showRuntime: true,
  showTests: false,
  showImports: false,
  expanded: new Set(),
  rightTab: 'inspect',
  leftView: 'files',
  palette: null,
  addingProject: false,
  mobilePane: 'center',
  edits: [],
  sessions: [],
  events: [],
  agentContext: [],
  fitTick: 0,
  centerView: 'map',
  openFiles: [],
  nav: { back: false, forward: false },
}));

const set = useStore.setState;
const get = useStore.getState;

export function setError(e: unknown) {
  set({ error: e ? (e instanceof Error ? e.message : String(e)) : undefined });
}

// ---------- actions ----------

export async function boot() {
  if (linkCode && !(await redeemLink(linkCode)) && !token) {
    set({ conn: 'closed', error: 'This link has expired or was already used. Press w in the flocode terminal UI (or run `flocode web`) for a fresh one.' });
    return;
  }
  if (!token) {
    set({ conn: 'closed', error: 'Not signed in. Open the link from the flocode terminal UI (press w) or run `flocode web`.' });
    return;
  }
  try {
    await client.connect();
  } catch (e) {
    setError(e);
    return;
  }
  const [info, projects] = await Promise.all([client.call('daemon.info', {}), client.call('projects.list', {})]);
  set({ ai: info.ai, showAiSetup: !info.ai.configured && !info.ai.locked, containerRuntime: info.containerRuntime, projects });
  const pid = get().projectId && projects.some((p) => p.id === get().projectId) ? get().projectId : projects[0]?.id;
  if (pid) await openProject(pid);
  initNav(!linkTarget?.node);
  if (linkTarget?.node) void applyLinkTarget(linkTarget.node, linkTarget.flow);

  client.on('project.updated', (p) => set((s) => ({ projects: s.projects.some((x) => x.id === p.id) ? s.projects.map((x) => (x.id === p.id ? p : x)) : [...s.projects, p] })));
  client.on('index.updated', ({ projectId }) => {
    if (projectId === get().projectId) void loadGraph();
  });
  client.on('edits.updated', (e) => {
    if (e.projectId !== get().projectId) return;
    set((s) => ({ edits: s.edits.some((x) => x.id === e.id) ? s.edits.map((x) => (x.id === e.id ? e : x)) : [e, ...s.edits] }));
  });
  client.on('agent.session', (info) => {
    if (info.projectId !== get().projectId) return;
    set((s) => ({ sessions: s.sessions.some((x) => x.id === info.id) ? s.sessions.map((x) => (x.id === info.id ? { ...x, status: info.status, title: info.title } : x)) : [info, ...s.sessions] }));
  });
  client.on('agent.event', ({ sessionId, event }) => {
    if (sessionId !== get().sessionId) return;
    set((s) => {
      const last = s.events[s.events.length - 1];
      if (event.type === 'text' && last?.type === 'text') return { events: [...s.events.slice(0, -1), { ...last, delta: last.delta + event.delta }] };
      return { events: [...s.events, event] };
    });
    if (event.type === 'highlight' && event.nodeIds.length && get().ai?.agents) setFocus({ nodeIds: event.nodeIds, note: event.note, kind: 'highlight' });
  });
  client.on('ai.updated', (ai) => {
    const prev = get().ai;
    const flipped = ai.active !== !!prev?.active || ai.agents !== !!prev?.agents || ai.judge.active !== !!prev?.judge.active;
    set({ ai });
    if (!flipped) return; // e.g. provider availability refreshed
    set((s) => ({
      rightTab: !ai.agents && s.rightTab === 'agent' ? 'inspect' : s.rightTab,
      agentContext: ai.agents ? s.agentContext : [],
      // an agent's highlight is AI output: drop it with AI
      focus: !ai.active && s.focus?.kind === 'highlight' ? undefined : s.focus,
    }));
    const sel = get().selectedId;
    if (sel) void select(sel, { keepTab: true, followCode: false }); // summaries appear/disappear with AI
    void loadSessions();
    void loadEdits().catch(() => {}); // Jev's reviews appear/disappear with AI
  });
  client.on('container.updated', ({ projectId, status }) => projectId === get().projectId && set({ container: status }));
  client.on('runtime.updated', ({ projectId }) => projectId === get().projectId && void loadRuntime());
  // reconnect: reload state
  let wasOpen = true;
  useStore.subscribe((s) => {
    if (s.conn === 'open' && !wasOpen) {
      const id = get().projectId;
      if (id) void openProject(id);
    }
    wasOpen = s.conn === 'open';
  });
}

export async function openProject(projectId: string) {
  localStorage.setItem('nx-project', projectId);
  // once navigation history runs, it owns the address (each entry carries its project)
  if (!navReady) history.replaceState(history.state, '', projectUrl(projectId));
  set({ projectId, graph: undefined, byId: new Map(), selectedId: undefined, detail: undefined, focus: undefined, expanded: new Set(), events: [], sessionId: undefined, openFiles: [], activeFile: undefined, centerView: 'map' });
  await Promise.all([loadGraph(), loadEdits(), loadSessions(), loadRuntime(), client.call('container.status', { projectId }).then((c) => set({ container: c }), () => {})]);
}

export async function loadGraph() {
  const projectId = get().projectId;
  if (!projectId) return;
  try {
    const graph = await client.call('graph.get', { projectId });
    const first = !get().graph;
    set({ graph, byId: new Map(graph.nodes.map((n) => [n.id, n])) });
    if (first) set({ expanded: defaultExpanded(graph) });
    const sel = get().selectedId;
    if (sel && graph.nodes.some((n) => n.id === sel)) void select(sel, { keepTab: true, followCode: false });
    setError(undefined);
  } catch (e) {
    // 409 while the first index runs; index.updated will retry
    if (!String((e as Error).message).includes('indexed')) setError(e);
  }
}

/** Expand single-child directory chains (src/ → src/app/) so the first view is useful. */
function defaultExpanded(g: Graph): Set<string> {
  const children = new Map<string, string[]>();
  for (const e of g.edges) if (e.kind === 'contains') (children.get(e.from) ?? children.set(e.from, []).get(e.from)!).push(e.to);
  const exp = new Set<string>(['dir:.']);
  for (const kind of BOUNDARY_KINDS) if (g.nodes.filter((n) => n.kind === kind).length <= GROUP_OPEN_MAX) exp.add(groupId(kind));
  let cur = 'dir:.';
  for (let i = 0; i < 6; i++) {
    const kids = (children.get(cur) ?? []).filter((k) => k.startsWith('dir:'));
    const files = (children.get(cur) ?? []).filter((k) => k.startsWith('file:'));
    if (kids.length === 1 && files.length <= 2) {
      exp.add(kids[0]);
      cur = kids[0];
    } else break;
  }
  return exp;
}

export async function loadEdits() {
  const projectId = get().projectId;
  if (projectId) set({ edits: await client.call('edits.list', { projectId }) });
}

export async function loadSessions() {
  const projectId = get().projectId;
  if (!projectId || !get().ai?.agents) return set({ sessions: [], sessionId: undefined, events: [] });
  const sessions = await client.call('agent.list', { projectId });
  set({ sessions });
  if (!get().sessionId && sessions[0]) await openSession(sessions[0].id);
}

export async function loadRuntime() {
  const projectId = get().projectId;
  if (projectId) set({ runtime: await client.call('runtime.get', { projectId }) });
}

export async function openSession(id: string) {
  const s = await client.call('agent.get', { sessionId: id });
  set({ sessionId: id, events: s.events });
}

export async function newSession(provider?: ProviderId) {
  const projectId = get().projectId!;
  const s = await client.call('agent.start', { projectId, provider });
  set((st) => ({ sessionId: s.id, events: [], sessions: [s, ...st.sessions.filter((x) => x.id !== s.id)] }));
  return s;
}

export async function sendToAgent(text: string) {
  let id = get().sessionId;
  if (!id) id = (await newSession()).id;
  await client.call('agent.send', { sessionId: id, text, focusNodeIds: get().agentContext });
  set({ agentContext: [] });
}

export async function select(nodeId: string | undefined, opts: { keepTab?: boolean; reveal?: boolean; followCode?: boolean } = {}) {
  if (!nodeId) {
    set({ selectedId: undefined, detail: undefined });
    recordNav();
    return;
  }
  set({ selectedId: nodeId, ...(opts.keepTab ? {} : { rightTab: 'inspect' as RightTab }) });
  recordNav();
  if (opts.reveal) reveal([nodeId]);
  // while reading code, picking a node elsewhere jumps the reader to it
  if (opts.followCode !== false && get().centerView === 'code') {
    const n = get().byId.get(nodeId);
    // the reader follows quietly: on a phone, stay on the pane the user is reading
    if (n?.file && n.kind !== 'dir') openCode(n.file, n.kind === 'file' ? undefined : n.startLine, n.kind === 'file' ? undefined : n.endLine, { keepPane: true });
  }
  const projectId = get().projectId!;
  try {
    const detail = await client.call('node.inspect', { projectId, nodeId });
    if (get().selectedId === nodeId) set({ detail });
  } catch (e) {
    setError(e);
  }
}

/** Expand ancestors so the given nodes are visible on the canvas. */
export function reveal(ids: string[]) {
  const { byId } = get();
  const exp = new Set(get().expanded);
  for (const id of ids) {
    const k = byId.get(id)?.kind;
    if (k && BOUNDARY_KINDS.includes(k)) exp.add(groupId(k));
    let p = byId.get(id)?.parent;
    while (p) {
      exp.add(p);
      p = byId.get(p)?.parent;
    }
  }
  set({ expanded: exp, fitTick: get().fitTick + 1 });
}

export function toggleExpand(id: string) {
  const exp = new Set(get().expanded);
  if (exp.has(id)) {
    // collapse this node and everything below it
    for (const e of [...exp]) if (e === id || isDescendant(e, id)) exp.delete(e);
  } else exp.add(id);
  set({ expanded: exp });
}

function isDescendant(id: string, ancestor: string) {
  const { byId } = get();
  let p = byId.get(id)?.parent;
  while (p) {
    if (p === ancestor) return true;
    p = byId.get(p)?.parent;
  }
  return false;
}

export function expandToLevel(level: 'dirs' | 'files' | 'symbols') {
  const { graph } = get();
  if (!graph) return;
  const exp = new Set<string>();
  for (const n of graph.nodes) {
    if (n.kind === 'dir') exp.add(n.id);
    if (level === 'symbols' && (n.kind === 'file' || n.kind === 'class')) exp.add(n.id);
  }
  if (level === 'dirs') {
    // only top two levels of directories
    for (const id of [...exp]) if ((id.match(/\//g) ?? []).length > 0) exp.delete(id);
  }
  for (const g of get().expanded) if (g.startsWith('group:')) exp.add(g);
  set({ expanded: exp, focus: undefined, fitTick: get().fitTick + 1 });
  recordNav('replace');
}

export function setFocus(f: Focus | undefined) {
  set({ focus: f, fitTick: get().fitTick + 1, ...(f ? { centerView: 'map' as CenterView, mobilePane: 'center' as MobilePane } : {}) });
  recordNav();
}

/** Activity bar: open a view, or collapse the sidebar when it is already showing. */
export function toggleLeftView(v: LeftView) {
  set((s) => ({ leftView: s.leftView === v ? null : v }));
}

export function showLeftView(v: LeftView) {
  set({ leftView: v, mobilePane: 'side' });
}

/** The AI switch: one action turns every AI feature off (or on). Not set up yet → opens setup. */
export async function toggleAi() {
  const ai = get().ai;
  if (!ai || ai.locked) return;
  if (!ai.configured || (!ai.providers.length && !ai.judge.configured)) return set({ showAiSetup: true });
  try {
    await client.call('ai.setEnabled', { enabled: !ai.enabled });
  } catch (e) {
    setError(e);
  }
}

export function reindex() {
  const projectId = get().projectId;
  if (projectId) void client.call('index.rebuild', { projectId }).catch(setError);
}

/** Pick a node from a list (palette, tree): files open in the reader, the rest show on the map. */
export function goToNode(n: GraphNode) {
  if (n.kind === 'file' && n.file) {
    void select(n.id, { followCode: false });
    openCode(n.file);
  } else {
    void select(n.id, { reveal: true });
    set({ mobilePane: 'right' }); // picked from a list: show what it is
  }
}

export function openPalette(text = '') {
  set({ palette: text });
}

export function closePalette() {
  set({ palette: null });
}

export function setCenterView(v: CenterView) {
  set({ centerView: v, mobilePane: 'center' });
  recordNav();
}

const MAX_TABS = 8;

/** Open a file in the code reader (as a tab), optionally scrolled to a line range. */
export function openCode(path: string, line?: number, endLine?: number, opts: { keepPane?: boolean } = {}) {
  set((s) => {
    let tabs = s.openFiles.includes(path) ? s.openFiles : [...s.openFiles, path];
    if (tabs.length > MAX_TABS) tabs = tabs.slice(tabs.length - MAX_TABS); // drop the oldest; `path` is last
    return { openFiles: tabs, activeFile: path, centerView: 'code', ...(opts.keepPane ? {} : { mobilePane: 'center' as MobilePane }), codeTarget: { line: line ?? 1, endLine, tick: (s.codeTarget?.tick ?? 0) + 1 } };
  });
  recordNav();
}

export function closeFile(path: string) {
  set((s) => {
    const i = s.openFiles.indexOf(path);
    const tabs = s.openFiles.filter((t) => t !== path);
    if (s.activeFile !== path) return { openFiles: tabs };
    const next = tabs[Math.min(i, tabs.length - 1)];
    return { openFiles: tabs, activeFile: next, centerView: next ? s.centerView : 'map' };
  });
  recordNav('replace');
}

export function showOnMap(nodeId: string) {
  set({ centerView: 'map', focus: undefined, mobilePane: 'center' });
  void select(nodeId, { reveal: true, keepTab: true, followCode: false });
}

/** Opened from the terminal: show the node (and its flow) the user was looking at there. */
async function applyLinkTarget(node: string, flow?: 'down' | 'up') {
  for (let i = 0; i < 50 && !get().graph; i++) await new Promise((r) => setTimeout(r, 200)); // first index may still run
  if (!get().byId.has(node)) return;
  await select(node, { reveal: true });
  if (flow) await traceFlow(node, flow);
}

export async function traceFlow(nodeId: string, direction: 'down' | 'up') {
  const projectId = get().projectId!;
  const f = await client.call('flow.trace', { projectId, nodeId, direction, depth: 6 });
  setFocus({ nodeIds: f.nodeIds, edgeIds: f.edgeIds, kind: 'flow', note: `${direction === 'down' ? 'flow from' : 'what leads to'} ${f.entry.name}` });
}

export function addToAgentContext(id: string) {
  set((s) => ({ agentContext: s.agentContext.includes(id) ? s.agentContext : [...s.agentContext, id], rightTab: 'agent', mobilePane: 'right' }));
}

/** Map "path/to/file.ts:42" to the innermost node there. */
export function nodeAt(file: string, line?: number): GraphNode | undefined {
  const { graph } = get();
  if (!graph) return undefined;
  let best: GraphNode | undefined;
  for (const n of graph.nodes) {
    if (!n.file || (n.file !== file && !file.endsWith('/' + n.file) && !n.file.endsWith(file))) continue;
    if (n.kind === 'dir') continue;
    if (line === undefined) {
      if (n.kind === 'file') return n;
      continue;
    }
    if ((n.startLine ?? 0) <= line && line <= (n.endLine ?? Infinity)) {
      if (!best || (n.endLine ?? 1e9) - (n.startLine ?? 0) < (best.endLine ?? 1e9) - (best.startLine ?? 0)) best = n;
    }
  }
  return best;
}

// ---------- navigation history (back / forward) ----------
//
// Each place the user lands (selected node, map vs code, open file + line, flow focus) becomes a
// browser history entry. Going back is then plain browser navigation, so the mouse's back/forward
// buttons, Alt+←/→ and trackpad swipes all work, as does the toolbar's ←/→.

interface NavLoc {
  projectId: string;
  selectedId?: string;
  centerView: CenterView;
  activeFile?: string;
  line?: number;
  endLine?: number;
  focus?: Focus;
}
interface NavState {
  nav: { idx: number; loc: NavLoc };
}

const NAV_MAX_KEY = 'nx-nav-max';
let navReady = false;
let restoring = false;
let navIdx = 0;
/** furthest entry reachable by forward: kept across reloads of this tab */
let navMax = 0;
let pending: 'push' | 'replace' | undefined;

function projectUrl(projectId: string) {
  return `${location.pathname}#project=${encodeURIComponent(projectId)}`;
}

function currentLoc(): NavLoc | undefined {
  const s = get();
  if (!s.projectId) return undefined;
  return {
    projectId: s.projectId,
    selectedId: s.selectedId,
    centerView: s.centerView,
    activeFile: s.activeFile,
    line: s.centerView === 'code' ? s.codeTarget?.line : undefined,
    endLine: s.centerView === 'code' ? s.codeTarget?.endLine : undefined,
    focus: s.focus,
  };
}

function navState(): NavState['nav'] | undefined {
  const st = history.state as Partial<NavState> | null;
  return st?.nav && typeof st.nav.idx === 'number' ? st.nav : undefined;
}

function syncNav() {
  sessionStorage.setItem(NAV_MAX_KEY, String(navMax));
  set({ nav: { back: navIdx > 0, forward: navIdx < navMax } });
}

/**
 * Record where the user is now. Several changes in one tick (select + open code) make one entry;
 * 'replace' updates the current entry instead of adding one (closing a tab, clearing focus).
 */
function recordNav(mode: 'push' | 'replace' = 'push') {
  if (!navReady || restoring) return;
  if (!pending) setTimeout(commitNav, 0);
  if (mode === 'push' || !pending) pending = mode;
}

function commitNav() {
  const mode = pending;
  pending = undefined;
  if (!mode || restoring) return;
  const loc = currentLoc();
  if (!loc) return;
  const cur = navState();
  if (cur && JSON.stringify(cur.loc) === JSON.stringify(loc)) return; // nothing moved
  if (mode === 'push' && cur) {
    navIdx = cur.idx + 1;
    navMax = navIdx; // a new branch drops the old forward entries
    history.pushState({ nav: { idx: navIdx, loc } } satisfies NavState, '', projectUrl(loc.projectId));
  } else {
    history.replaceState({ nav: { idx: navIdx, loc } } satisfies NavState, '', projectUrl(loc.projectId));
  }
  syncNav();
}

async function restoreNav(loc: NavLoc) {
  restoring = true;
  pending = undefined;
  try {
    if (loc.projectId !== get().projectId) {
      if (!get().projects.some((p) => p.id === loc.projectId)) return;
      await openProject(loc.projectId);
    }
    const s = get();
    if (loc.centerView === 'code' && loc.activeFile) openCode(loc.activeFile, loc.line, loc.endLine);
    else set({ centerView: loc.centerView, ...(loc.activeFile && s.openFiles.includes(loc.activeFile) ? { activeFile: loc.activeFile } : {}) });
    if (JSON.stringify(loc.focus) !== JSON.stringify(get().focus)) set({ focus: loc.focus, fitTick: get().fitTick + 1 });
    const id = loc.selectedId && get().byId.has(loc.selectedId) ? loc.selectedId : undefined;
    if (id !== get().selectedId) void select(id, { reveal: !loc.focus, followCode: false });
  } finally {
    restoring = false;
  }
}

function initNav(restoreFromHistory: boolean) {
  const cur = navState();
  navMax = Number(sessionStorage.getItem(NAV_MAX_KEY)) || 0;
  if (cur && cur.loc.projectId === get().projectId) {
    // reload: keep our place in this tab's history and reopen what was showing
    navIdx = cur.idx;
    navMax = Math.max(navMax, navIdx);
    if (restoreFromHistory) void restoreNav(cur.loc);
  } else {
    navIdx = cur?.idx ?? 0;
    navMax = Math.max(navMax, navIdx);
    const loc = currentLoc();
    if (loc) history.replaceState({ nav: { idx: navIdx, loc } } satisfies NavState, '', projectUrl(loc.projectId));
  }
  navReady = true;
  syncNav();
  // the mouse's back button on the first entry would leave flocode: keep the user here
  window.addEventListener('mouseup', (e) => {
    if (e.button === 3 && navIdx === 0) e.preventDefault();
  });
  window.addEventListener('popstate', (e) => {
    const nav = (e.state as Partial<NavState> | null)?.nav;
    if (!nav) return;
    navIdx = nav.idx;
    syncNav();
    void restoreNav(nav.loc);
  });
}

export function navBack() {
  if (navIdx > 0) history.back();
}

export function navForward() {
  if (navIdx < navMax) history.forward();
}

/** Switch projects from the UI: a navigation step like any other. */
export async function switchProject(projectId: string) {
  await openProject(projectId);
  recordNav();
}
