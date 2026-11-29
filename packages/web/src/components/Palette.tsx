import { useEffect, useMemo, useRef, useState } from 'react';
import type { GraphNode } from '@flocode/protocol';
import { KIND_COLOR, KIND_LABEL } from '../graphView';
import { Icon } from '../icons';
import {
  addToAgentContext,
  closePalette,
  expandToLevel,
  goToNode,
  navBack,
  navForward,
  openCode,
  reindex,
  select,
  setCenterView,
  setFocus,
  showLeftView,
  showOnMap,
  switchProject,
  toggleAi,
  traceFlow,
  useStore,
  type LeftView,
} from '../store';

interface Command {
  id: string;
  title: string;
  group: string;
  icon: string;
  keys?: string;
  run(): void;
}

function score(n: GraphNode, q: string): number {
  const name = n.name.toLowerCase();
  if (name === q) return 100;
  if (name.startsWith(q)) return 80;
  if (name.includes(q)) return 60;
  if ((n.file ?? '').toLowerCase().includes(q)) return 25;
  return 0;
}

/** every word of the query appears in the title, in any order */
const matches = (title: string, q: string) => q.split(/\s+/).every((w) => title.toLowerCase().includes(w));

/** The commands that make sense right now. Everything the toolbars do is also here. */
function useCommands(): Command[] {
  const s = useStore();
  return useMemo(() => {
    const out: Command[] = [];
    const add = (group: string, icon: string, title: string, run: () => void, keys?: string) => out.push({ id: `${group}:${title}`, group, icon, title, run, keys });
    const sel = s.selectedId ? s.byId.get(s.selectedId) : undefined;
    const aiOn = !!s.ai?.active;

    if (s.nav.back) add('Go', 'back', 'Go back', navBack, 'Alt ←');
    if (s.nav.forward) add('Go', 'forward', 'Go forward', navForward, 'Alt →');
    if (s.centerView !== 'map') add('Go', 'map', 'Show the map', () => setCenterView('map'));
    if (s.centerView !== 'code' && s.activeFile) add('Go', 'code', 'Show the code reader', () => setCenterView('code'));

    if (sel) {
      add('Selection', 'flow', `Trace what ${sel.name} leads to`, () => void traceFlow(sel.id, 'down'));
      add('Selection', 'up', `Trace what leads to ${sel.name}`, () => void traceFlow(sel.id, 'up'));
      if (sel.file && sel.kind !== 'dir') add('Selection', 'code', `Open ${sel.name} in the code reader`, () => openCode(sel.file!, sel.kind === 'file' ? undefined : sel.startLine, sel.kind === 'file' ? undefined : sel.endLine));
      add('Selection', 'map', `Show ${sel.name} on the map`, () => showOnMap(sel.id));
      if (aiOn) add('Selection', 'spark', `Ask the agent about ${sel.name}`, () => addToAgentContext(sel.id));
      add('Selection', 'x', 'Clear the selection', () => void select(undefined), 'Esc');
    }

    if (s.focus) add('Map', 'x', 'Back to the full map', () => setFocus(undefined), 'Esc');
    add('Map', 'dir', 'Open the map to folders', () => expandToLevel('dirs'));
    add('Map', 'file', 'Open the map to files', () => expandToLevel('files'));
    add('Map', 'function', 'Open the map to symbols', () => expandToLevel('symbols'));
    add('Map', 'test', `${s.showTests ? 'Hide' : 'Show'} tests`, () => useStore.setState({ showTests: !s.showTests }));
    add('Map', 'imports', `${s.showImports ? 'Hide' : 'Show'} imports`, () => useStore.setState({ showImports: !s.showImports }));
    add('Map', 'pulse', `${s.showRuntime ? 'Hide' : 'Show'} live runtime data`, () => useStore.setState({ showRuntime: !s.showRuntime }));

    const views: [LeftView, string, string][] = [
      ['files', 'file', 'Files'],
      ['io', 'route', 'I/O: routes, tables, services, env'],
      ['edits', 'edit', 'Changes waiting for review'],
      ['run', 'play', 'Run: container and runtime traces'],
    ];
    for (const [v, icon, label] of views) add('View', icon, `Show ${label}`, () => showLeftView(v));
    add('View', 'sidebar', s.leftView ? 'Hide the sidebar' : 'Show the sidebar', () => useStore.setState({ leftView: s.leftView ? null : 'files' }), 'Ctrl B');

    for (const p of s.projects) if (p.id !== s.projectId) add('Project', 'dir', `Switch to ${p.name}`, () => void switchProject(p.id));
    add('Project', 'plus', 'Open another project…', () => useStore.setState({ addingProject: true }));
    add('Project', 'history', 'Re-index this project', reindex);

    if (s.ai && !s.ai.locked) {
      add('AI', 'spark', !s.ai.configured || !s.ai.providers.length ? 'Set up AI…' : aiOn ? 'Turn AI off' : 'Turn AI on', () => void toggleAi());
      add('AI', 'gear', 'AI settings…', () => useStore.setState({ showAiSetup: true }));
    }
    if (aiOn) add('AI', 'spark', 'New agent conversation', () => useStore.setState({ sessionId: undefined, events: [], rightTab: 'agent' }));
    return out;
  }, [s]);
}

type Item = { kind: 'node'; node: GraphNode } | { kind: 'cmd'; cmd: Command };

/** Ctrl+K / Ctrl+P / `/`: find any file or symbol by name; start with `>` to run a command. */
export function Palette() {
  const text = useStore((s) => s.palette);
  if (text === null) return null;
  return <PaletteBox initial={text} />;
}

function PaletteBox({ initial }: { initial: string }) {
  const graph = useStore((s) => s.graph);
  const openFiles = useStore((s) => s.openFiles);
  const byId = useStore((s) => s.byId);
  const commands = useCommands();
  const [q, setQ] = useState(initial);
  const [cur, setCur] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const isCmd = q.startsWith('>');
  const term = (isCmd ? q.slice(1) : q).trim().toLowerCase();

  const items = useMemo((): Item[] => {
    if (isCmd) return commands.filter((c) => !term || matches(`${c.group} ${c.title}`, term)).map((cmd) => ({ kind: 'cmd', cmd }));
    if (!term) {
      // nothing typed yet: the files already open
      const files = [...openFiles].reverse().map((f) => byId.get(`file:${f}`)).filter((n): n is GraphNode => !!n);
      return files.map((node) => ({ kind: 'node', node }));
    }
    return (graph?.nodes ?? [])
      .map((n) => [score(n, term) - (n.test ? 5 : 0) - (n.kind === 'dir' ? 10 : 0), n] as const)
      .filter(([sc]) => sc > 0)
      .sort((a, b) => b[0] - a[0] || a[1].name.length - b[1].name.length)
      .slice(0, 60)
      .map(([, node]) => ({ kind: 'node', node }));
  }, [isCmd, term, commands, graph, openFiles, byId]);

  useEffect(() => setCur(0), [q]);
  useEffect(() => {
    list.current?.querySelector('.pal-item.on')?.scrollIntoView({ block: 'nearest' });
  }, [cur]);

  const pick = (it: Item | undefined) => {
    if (!it) return;
    closePalette();
    if (it.kind === 'cmd') it.cmd.run();
    else goToNode(it.node);
  };

  let lastGroup = '';
  return (
    <div className="pal-backdrop" onMouseDown={closePalette}>
      <div className="pal glass" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Command palette">
        <div className="pal-input">
          <Icon name={isCmd ? 'chevron' : 'search'} size={14} />
          <input
            autoFocus
            value={q}
            spellCheck={false}
            placeholder="Find a file or symbol · type > for commands"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') closePalette();
              else if (e.key === 'ArrowDown') (e.preventDefault(), setCur((c) => Math.min(items.length - 1, c + 1)));
              else if (e.key === 'ArrowUp') (e.preventDefault(), setCur((c) => Math.max(0, c - 1)));
              else if (e.key === 'Enter') (e.preventDefault(), pick(items[cur]));
            }}
          />
        </div>
        <div className="pal-list" ref={list}>
          {!items.length ? (
            <div className="pal-empty">
              {isCmd ? 'No matching command' : term ? 'No matching file or symbol' : (
                <>
                  Type a name to find it · <kbd>&gt;</kbd> for commands · <kbd>Alt ←</kbd> to go back
                </>
              )}
            </div>
          ) : null}
          {items.map((it, i) => {
            const head = it.kind === 'cmd' && it.cmd.group !== lastGroup ? (lastGroup = it.cmd.group) : null;
            return (
              <div key={it.kind === 'cmd' ? it.cmd.id : it.node.id}>
                {head ? <div className="pal-group">{head}</div> : null}
                <button className={`pal-item${i === cur ? ' on' : ''}`} onMouseMove={() => setCur(i)} onClick={() => pick(it)}>
                  {it.kind === 'cmd' ? (
                    <>
                      <Icon name={it.cmd.icon} size={14} />
                      <span className="nm">{it.cmd.title}</span>
                      {it.cmd.keys ? <kbd>{it.cmd.keys}</kbd> : null}
                    </>
                  ) : (
                    <>
                      <Icon name={it.node.kind} size={14} style={{ color: KIND_COLOR[it.node.kind] }} />
                      <span className="nm">{it.node.name}</span>
                      <span className="sub">{it.node.file && it.node.kind !== 'file' ? `${it.node.file}${it.node.startLine ? `:${it.node.startLine}` : ''}` : it.node.file ?? KIND_LABEL[it.node.kind]}</span>
                    </>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
