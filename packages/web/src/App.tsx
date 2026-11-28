import { useEffect } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { AgentPanel } from './components/AgentPanel';
import { AiSetup } from './components/AiSetup';
import { EditsPanel } from './components/EditsPanel';
import { CodeView, FileTabs } from './components/CodeView';
import { GraphCanvas } from './components/GraphCanvas';
import { Inspector } from './components/Inspector';
import { RunPanel } from './components/RunPanel';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { Icon } from './icons';
import { Logo } from './Logo';
import { boot, select, setError, setFocus, useStore, type RightTab } from './store';

const TABS: { id: RightTab; label: string }[] = [
  { id: 'inspect', label: 'Inspect' },
  { id: 'agent', label: 'Agent' },
  { id: 'edits', label: 'Edits' },
  { id: 'run', label: 'Run' },
];

export function App() {
  const tab = useStore((s) => s.rightTab);
  const error = useStore((s) => s.error);
  const pending = useStore((s) => s.edits.filter((e) => e.status === 'pending').length);
  const running = useStore((s) => s.sessions.some((x) => x.status === 'running'));
  const hasProject = useStore((s) => s.projects.length > 0);
  const conn = useStore((s) => s.conn);
  const aiOn = useStore((s) => !!s.ai?.active);
  const showAiSetup = useStore((s) => s.showAiSetup);
  const centerView = useStore((s) => s.centerView);
  const openFiles = useStore((s) => s.openFiles.length);
  // without AI there is no agent tab: the IDE is fully deterministic
  const tabs = TABS.filter((t) => aiOn || t.id !== 'agent');

  useEffect(() => {
    void boot();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(document.activeElement as HTMLElement)?.closest?.('input,textarea,.cm-editor')) {
        if (useStore.getState().focus) setFocus(undefined);
        else void select(undefined);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="app">
      <TopBar />
      {showAiSetup ? <AiSetup /> : null}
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
        <div className="main">
          <Sidebar />
          <section className="center">
            <div className="center-head">
            <nav className="view-switch seg">
              <button className={centerView === 'map' ? 'on' : ''} onClick={() => useStore.setState({ centerView: 'map' })}>
                <Icon name="map" size={14} /> Map
              </button>
              <button className={centerView === 'code' ? 'on' : ''} onClick={() => useStore.setState({ centerView: 'code' })}>
                <Icon name="code" size={14} /> Code{openFiles ? <span className="count">{openFiles}</span> : null}
              </button>
            </nav>
            {centerView === 'code' ? <FileTabs /> : null}
            </div>
            <div className="center-body" style={{ display: centerView === 'map' ? 'flex' : 'none' }}>
              <ReactFlowProvider>
                <GraphCanvas />
              </ReactFlowProvider>
            </div>
            {centerView === 'code' ? <CodeView /> : null}
          </section>
          <section className="right">
            <nav className="tabs">
              {tabs.map((t) => (
                <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => useStore.setState({ rightTab: t.id })}>
                  {t.label}
                  {t.id === 'edits' && pending ? <span className="badge">{pending}</span> : null}
                  {t.id === 'agent' && running ? <span className="pulse" /> : null}
                </button>
              ))}
            </nav>
            <div className="tab-body">
              {tab === 'inspect' ? <Inspector /> : null}
              {aiOn ? (
                <div style={{ display: tab === 'agent' ? 'contents' : 'none' }}>
                  <AgentPanel />
                </div>
              ) : null}
              {tab === 'edits' ? <EditsPanel /> : null}
              {tab === 'run' ? <RunPanel /> : null}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
