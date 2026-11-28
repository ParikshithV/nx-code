import { useState } from 'react';
import { PROVIDER_LABEL } from '@nx-code/protocol';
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
        <svg viewBox="0 0 32 32" width="20" height="20" aria-hidden>
          <circle cx="9" cy="16" r="4" fill="#59c2ff" />
          <circle cx="23" cy="9" r="4" fill="#c792ea" />
          <circle cx="23" cy="23" r="4" fill="#f78c6c" />
          <path d="M12.5 14.5 19.5 10.5M12.5 17.5 19.5 21.5" stroke="#8899aa" strokeWidth="2" />
        </svg>
        nx-code
      </div>
      {adding ? (
        <form
          className="add-project"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <input autoFocus value={path} onChange={(e) => setPath(e.target.value)} placeholder="/absolute/path/to/project on the nx-code machine" spellCheck={false} />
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
              <span className={`mode-badge ${project.settings.mode}`}>{project.settings.mode === 'container' ? 'container' : 'IDE'}</span>
              <span className="muted small root" title={project.root}>
                {project.root}
              </span>
              <span className="muted small">
                {project.indexing ? (
                  <span className="indexing">indexing…</span>
                ) : project.stats ? (
                  `${project.stats.files} files · ${project.stats.nodes} nodes · ${project.stats.edges} links`
                ) : null}
              </span>
            </>
          ) : null}
        </>
      )}
      <span className="spacer" />
      {ai ? <AiSwitch /> : null}
      <span className={`conn ${conn}`} title={`daemon ${conn}`}>
        <i />
        {conn === 'open' ? 'live' : conn}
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
    ? `AI is locked off for this daemon (${ai.locked === 'flag' ? '--no-ai' : 'NX_CODE_AI=off'})`
    : !ai.configured || !ai.providers.length
      ? 'AI is not set up. nx-code works fully without it. Click to set it up.'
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
