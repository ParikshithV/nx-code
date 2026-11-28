import { useState } from 'react';
import { PROVIDER_LABEL } from '@flocode/protocol';
import { Logo } from '../Logo';
import { client, openProject, setError, useStore } from '../store';

export function TopBar() {
  const projects = useStore((s) => s.projects);
  const projectId = useStore((s) => s.projectId);
  const conn = useStore((s) => s.conn);
  const ai = useStore((s) => s.ai);
  const project = projects.find((p) => p.id === projectId);
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState('');

  const add = async () => {
    try {
      const p = await client.call('projects.add', { root: path.trim() });
      setAdding(false);
      setPath('');
      await openProject(p.id);
    } catch (e) {
      setError(e);
    }
  };

  return (
    <header className="topbar">
      <div className="brand">
        <Logo size={22} animated={!!project?.indexing} />
        <span>flocode</span>
      </div>
      {adding ? (
        <form
          className="add-project"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <input autoFocus value={path} onChange={(e) => setPath(e.target.value)} placeholder="/absolute/path/to/project on the flocode machine" spellCheck={false} />
          <button className="primary" type="submit" disabled={!path.trim()}>
            Open
          </button>
          <button type="button" onClick={() => setAdding(false)}>
            Cancel
          </button>
        </form>
      ) : (
        <>
          <select className="project-select" value={projectId ?? ''} onChange={(e) => (e.target.value === '__add' ? setAdding(true) : void openProject(e.target.value))}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value="__add">+ Open another project…</option>
          </select>
          {project ? (
            <>
              {project.settings.mode === 'container' ? <span className="mode-badge container">container</span> : null}
              {project.indexing ? (
                <span className="stat-chip indexing">
                  <span className="loader xs" /> indexing
                </span>
              ) : project.stats ? (
                <span className="stat-chip" title={`${project.root}\n${project.stats.files} files · ${project.stats.nodes} nodes · ${project.stats.edges} links`}>
                  <b>{project.stats.files}</b> files <i /> <b>{project.stats.nodes}</b> nodes
                </span>
              ) : null}
            </>
          ) : null}
        </>
      )}
      <span className="spacer" />
      {ai ? <AiSwitch /> : null}
      <span className={`conn ${conn}`} title={`daemon ${conn}`}>
        <i />
        {conn === 'open' ? '' : conn}
      </span>
    </header>
  );
}

/** The AI switch: one click turns every AI feature off (or on). Unset → opens setup. */
function AiSwitch() {
  const ai = useStore((s) => s.ai)!;
  const [busy, setBusy] = useState(false);
  const flip = async () => {
    if (!ai.configured || !ai.providers.length) return useStore.setState({ showAiSetup: true });
    setBusy(true);
    try {
      await client.call('ai.setEnabled', { enabled: !ai.enabled });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const unavailable = ai.providers.filter((p) => !p.available);
  const title = ai.locked
    ? `AI is locked off for this daemon (${ai.locked === 'flag' ? '--no-ai' : 'FLOCODE_AI=off'})`
    : !ai.configured || !ai.providers.length
      ? 'AI is not set up. flocode works fully without it. Click to set it up.'
      : `${ai.active ? 'AI on' : 'AI off'} · ${ai.providers.map((p) => PROVIDER_LABEL[p.id] + (p.available ? '' : ' (unavailable)')).join(', ')} · click to turn ${ai.active ? 'off' : 'on'}`;
  return (
    <span className="ai-switch">
      <button
        className={`switch ${ai.active ? 'on' : ''}${unavailable.length && ai.active ? ' warn' : ''}`}
        role="switch"
        aria-checked={ai.active}
        disabled={busy || !!ai.locked}
        onClick={() => void flip()}
        title={title}
      >
        <i />
        {ai.locked ? 'AI locked off' : !ai.configured || !ai.providers.length ? 'No AI' : ai.active ? 'AI on' : 'AI off'}
      </button>
      {!ai.locked ? (
        <button className="icon" title="AI setup" aria-label="AI setup" onClick={() => useStore.setState({ showAiSetup: true })}>
          ⚙
        </button>
      ) : null}
    </span>
  );
}
