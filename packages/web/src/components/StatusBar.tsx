import { providerLabel } from '@flocode/protocol';
import { Icon } from '../icons';
import { showLeftView, useStore } from '../store';

/** Ambient state, out of the way: connection, index, container, runtime, review queue, AI. Each item opens where it is managed. */
export function StatusBar() {
  const conn = useStore((s) => s.conn);
  const project = useStore((s) => s.projects.find((p) => p.id === s.projectId));
  const container = useStore((s) => s.container);
  const observed = useStore((s) => Object.keys(s.runtime.nodes).length);
  const pending = useStore((s) => s.edits.filter((e) => e.status === 'pending').length);
  const running = useStore((s) => s.sessions.some((x) => x.status === 'running'));
  const ai = useStore((s) => s.ai);
  const provider = ai?.agents ? (ai.defaultProvider ?? ai.providers[0]?.id) : undefined;
  const judging = project?.judge;

  return (
    <footer className="statusbar">
      <span className={`sb-item conn ${conn}`} title={`daemon ${conn}`}>
        <i />
        {conn === 'open' ? 'connected' : conn}
      </span>
      {project ? (
        project.indexing ? (
          <span className="sb-item warn">
            <span className="loader xs" /> indexing
          </span>
        ) : project.stats ? (
          <span className="sb-item" title={`${project.root}\n${project.stats.files} files · ${project.stats.nodes} nodes · ${project.stats.edges} links`}>
            {project.stats.files} files · {project.stats.nodes} nodes
          </span>
        ) : null
      ) : null}
      {project?.settings.mode === 'container' ? (
        <button className="sb-item" onClick={() => showLeftView('run')} title="Container: open Run">
          <span className={`dot ${container?.state ?? ''}`} />
          container {container?.state ?? '…'}
          {container?.state === 'running' && container.appRunning ? ' · app running' : ''}
        </button>
      ) : null}
      {observed ? (
        <button className="sb-item" onClick={() => showLeftView('run')} title="Nodes seen in runtime traces: open Run">
          <Icon name="pulse" size={12} /> {observed} live
        </button>
      ) : null}
      <span className="spacer" />
      {pending ? (
        <button className="sb-item attn" onClick={() => showLeftView('edits')} title="Changes waiting for your review">
          <Icon name="edit" size={12} /> {pending} to review
        </button>
      ) : null}
      {running ? (
        <button className="sb-item" onClick={() => useStore.setState({ rightTab: 'agent' })} title="The agent is working">
          <span className="pulse" /> agent working
        </button>
      ) : null}
      {judging?.running ? (
        <button className="sb-item" onClick={() => showLeftView('run')} title={judging.phase === 'roles' ? 'Jev is tagging what each part of the code is for' : judging.phase === 'links' ? 'Jev is looking for runtime links the analysis can\'t see' : 'Jev is resolving ambiguous calls'}>
          <span className="pulse" /> Jev{' '}
          {judging.phase === 'roles' ? `roles ${judging.roles.done}/${judging.roles.total}` : judging.phase === 'links' ? 'links…' : `calls ${judging.judged}/${judging.ambiguous}`}
        </button>
      ) : null}
      {ai && !ai.locked ? (
        <button className="sb-item" onClick={() => useStore.setState({ showAiSetup: true })} title="AI settings">
          <Icon name="spark" size={12} />
          {ai.active ? [provider ? providerLabel(provider, ai) : '', ai.judge.active ? 'Jev' : ''].filter(Boolean).join(' + ') || 'AI on' : ai.configured ? 'AI off' : 'No AI'}
        </button>
      ) : null}
    </footer>
  );
}
