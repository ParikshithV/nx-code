import { useEffect, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { ActivityBar } from './components/ActivityBar';
import { AgentPanel } from './components/AgentPanel';
import { AiSetup } from './components/AiSetup';
import { CodeView, EditorTabs } from './components/CodeView';
import { GraphCanvas } from './components/GraphCanvas';
import { Inspector } from './components/Inspector';
import { Palette } from './components/Palette';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { TopBar } from './components/TopBar';
import { Icon } from './icons';
import { Logo } from './Logo';
import { KIND_COLOR } from './graphView';
import { boot, openPalette, select, setError, setFocus, useStore, type MobilePane } from './store';

const PHONE = '(max-width: 760px)';

/** true on phone-width screens, kept in sync with rotation and resizing */
function usePhone() {
  const [phone, setPhone] = useState(() => matchMedia(PHONE).matches);
  useEffect(() => {
    const m = matchMedia(PHONE);
    const on = () => setPhone(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return phone;
}

const typing = () => !!(document.activeElement as HTMLElement | null)?.closest?.('input,textarea,select,.cm-editor');

export function App() {
  const tab = useStore((s) => s.rightTab);
  const error = useStore((s) => s.error);
  const running = useStore((s) => s.sessions.some((x) => x.status === 'running'));
  const hasProject = useStore((s) => s.projects.length > 0);
  const conn = useStore((s) => s.conn);
  // the Agent tab needs an agent; Jev alone only adds checks to other views
  const aiOn = useStore((s) => !!s.ai?.agents);
  const showAiSetup = useStore((s) => s.showAiSetup);
  const centerView = useStore((s) => s.centerView);
  const leftView = useStore((s) => s.leftView);
  const pane = useStore((s) => s.mobilePane);
  const phone = usePhone();
  // the map was hidden while another pane showed: fit it again when it comes back
  useEffect(() => {
    if (phone && pane === 'center') useStore.setState((s) => ({ fitTick: s.fitTick + 1 }));
  }, [phone, pane]);

  useEffect(() => {
    void boot();
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && (k === 'k' || k === 'p')) {
        e.preventDefault();
        openPalette(e.shiftKey ? '>' : '');
      } else if (mod && k === 'b') {
        e.preventDefault();
        useStore.setState((s) => ({ leftView: s.leftView ? null : 'files' }));
      } else if (e.key === '/' && !mod && !typing()) {
        e.preventDefault();
        openPalette();
      } else if (e.key === 'Escape' && !typing() && useStore.getState().palette === null) {
        if (useStore.getState().focus) setFocus(undefined);
        else void select(undefined);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const wide = leftView === 'edits' || leftView === 'run';
  const cols = phone ? undefined : `44px ${leftView ? (wide ? '340px' : '260px') : ''} minmax(0, 1fr) 400px`;
  return (
    <div className={`app${phone ? ` phone pane-${pane}` : ''}`}>
      <TopBar />
      {showAiSetup ? <AiSetup /> : null}
      <Palette />
      {error ? (
        <div className="banner" onClick={() => setError(undefined)} title="Dismiss">
          <span>{error}</span>
          <Icon name="x" size={13} />
        </div>
      ) : null}
      {!hasProject && conn === 'open' ? (
        <div className="empty-state">
          <Logo size={48} />
          <b>No project open</b>
          <span>
            Run <code>flo</code> in a project folder, or open one from the menu above.
          </span>
        </div>
      ) : (
        <div className="main" style={{ gridTemplateColumns: cols }}>
          {phone ? null : <ActivityBar />}
          {phone ? (
            <div className="side-pane">
              <ActivityBar horizontal />
              <Sidebar view={leftView ?? 'files'} />
            </div>
          ) : leftView ? (
            <Sidebar view={leftView} />
          ) : null}
          <section className="center">
            <EditorTabs />
            <div className="center-body" style={{ display: centerView === 'map' ? 'flex' : 'none' }}>
              <ReactFlowProvider>
                <GraphCanvas />
              </ReactFlowProvider>
            </div>
            {centerView === 'code' ? <CodeView /> : null}
            {phone && centerView === 'map' ? <Peek /> : null}
          </section>
          <section className="right">
            {aiOn ? (
              <nav className="tabs">
                <button className={tab === 'inspect' ? 'on' : ''} onClick={() => useStore.setState({ rightTab: 'inspect' })}>
                  Inspect
                </button>
                <button className={tab === 'agent' ? 'on' : ''} onClick={() => useStore.setState({ rightTab: 'agent' })}>
                  Agent
                  {running ? <span className="pulse" /> : null}
                </button>
              </nav>
            ) : null}
            <div className="tab-body">
              {tab === 'inspect' || !aiOn ? <Inspector /> : null}
              {aiOn ? (
                <div style={{ display: tab === 'agent' ? 'contents' : 'none' }}>
                  <AgentPanel />
                </div>
              ) : null}
            </div>
          </section>
        </div>
      )}
      {hasProject ? phone ? <BottomNav pane={pane} /> : <StatusBar /> : null}
    </div>
  );
}

const PANES: { id: MobilePane; icon: string; label: string }[] = [
  { id: 'side', icon: 'layers', label: 'Browse' },
  { id: 'center', icon: 'map', label: 'Map' },
  { id: 'right', icon: 'target', label: 'Details' },
];

/** Phone: the three panes as a bottom bar, in thumb reach. */
function BottomNav({ pane }: { pane: MobilePane }) {
  const pending = useStore((s) => s.edits.filter((e) => e.status === 'pending').length);
  const selected = useStore((s) => !!s.selectedId);
  const running = useStore((s) => s.sessions.some((x) => x.status === 'running'));
  const code = useStore((s) => s.centerView === 'code');
  return (
    <nav className="bottomnav">
      {PANES.map((p) => (
        <button key={p.id} className={pane === p.id ? 'on' : ''} onClick={() => useStore.setState({ mobilePane: p.id })} aria-pressed={pane === p.id}>
          <span className="bn-ico">
            <Icon name={p.id === 'center' && code ? 'code' : p.icon} size={20} />
            {p.id === 'side' && pending ? <span className="ab-badge">{pending}</span> : null}
            {p.id === 'right' && (running || selected) ? <span className={running ? 'pulse bn-dot' : 'bn-dot'} /> : null}
          </span>
          {p.id === 'center' && code ? 'Code' : p.label}
        </button>
      ))}
    </nav>
  );
}

/** Phone: what is selected on the map, one tap from its details. */
function Peek() {
  const n = useStore((s) => (s.selectedId ? s.byId.get(s.selectedId) : undefined));
  if (!n) return null;
  return (
    <button className="peek glass" onClick={() => useStore.setState({ mobilePane: 'right', rightTab: 'inspect' })}>
      <Icon name={n.kind} size={15} style={{ color: KIND_COLOR[n.kind] }} />
      <span className="nm">{n.name}</span>
      <span className="sub">{n.file?.split('/').pop() ?? n.kind}</span>
      <span className="go">
        Details <Icon name="chevron" size={12} />
      </span>
    </button>
  );
}
