import { useState } from 'react';
import { providerLabel } from '@flocode/protocol';
import { Icon } from '../icons';
import { Logo } from '../Logo';
import { client, navBack, navForward, openPalette, setError, switchProject, toggleAi, useStore } from '../store';

/** Title bar: which project, where you are going (back/forward + find anything), and the AI switch. Status lives in the status bar. */
export function TopBar() {
  const projects = useStore((s) => s.projects);
  const projectId = useStore((s) => s.projectId);
  const ai = useStore((s) => s.ai);
  const nav = useStore((s) => s.nav);
  const adding = useStore((s) => s.addingProject);
  const indexing = useStore((s) => !!s.projects.find((p) => p.id === s.projectId)?.indexing);
  const [path, setPath] = useState('');
  const setAdding = (v: boolean) => useStore.setState({ addingProject: v });

  const add = async () => {
    try {
      const p = await client.call('projects.add', { root: path.trim() });
      setAdding(false);
      setPath('');
      await switchProject(p.id);
    } catch (e) {
      setError(e);
    }
  };

  return (
    <header className="topbar">
      <div className="brand">
        <Logo size={22} animated={indexing} />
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
          <input autoFocus value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setAdding(false)} placeholder="/absolute/path/to/project on the flocode machine" spellCheck={false} />
          <button className="primary" type="submit" disabled={!path.trim()}>
            Open
          </button>
          <button type="button" onClick={() => setAdding(false)}>
            Cancel
          </button>
        </form>
      ) : (
        <select className="project-select" value={projectId ?? ''} onChange={(e) => (e.target.value === '__add' ? setAdding(true) : void switchProject(e.target.value))} title="Project">
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          <option value="__add">+ Open another project…</option>
        </select>
      )}

      <div className="command-center">
        <button className="ghost x" disabled={!nav.back} onClick={navBack} title="Go back (Alt+←, mouse back button)" aria-label="Go back">
          <Icon name="back" size={15} />
        </button>
        <button className="ghost x" disabled={!nav.forward} onClick={navForward} title="Go forward (Alt+→, mouse forward button)" aria-label="Go forward">
          <Icon name="forward" size={15} />
        </button>
        <button className="find" onClick={() => openPalette()} title="Find a file or symbol, or type > for commands">
          <Icon name="search" size={13} />
          <span>Find anything or run a command</span>
          <kbd>Ctrl K</kbd>
        </button>
      </div>

      {ai ? <AiSwitch /> : <span className="topbar-end" />}
    </header>
  );
}

function AiSwitch() {
  const ai = useStore((s) => s.ai)!;
  const [busy, setBusy] = useState(false);
  const unavailable = ai.providers.filter((p) => !p.available);
  const unset = !ai.configured || (!ai.providers.length && !ai.judge.configured);
  const parts = [...ai.providers.map((p) => providerLabel(p.id, ai) + (p.available ? '' : ' (unavailable)')), ...(ai.judge.configured ? ['Jev'] : [])];
  const title = ai.locked
    ? `AI is locked off for this daemon (${ai.locked === 'flag' ? '--no-ai' : 'FLOCODE_AI=off'})`
    : unset
      ? 'AI is not set up. flocode works fully without it. Click to set it up.'
      : `${ai.active ? 'AI on' : 'AI off'} · ${parts.join(', ')} · click to turn ${ai.active ? 'off' : 'on'}`;
  return (
    <span className="topbar-end">
      <button
        className={`switch ${ai.active ? 'on' : ''}${unavailable.length && ai.active ? ' warn' : ''}`}
        role="switch"
        aria-checked={ai.active}
        disabled={busy || !!ai.locked}
        onClick={() => {
          setBusy(true);
          void toggleAi().finally(() => setBusy(false));
        }}
        title={title}
      >
        <i />
        <span className="switch-label">{ai.locked ? 'AI locked off' : unset ? 'No AI' : ai.active ? 'AI on' : 'AI off'}</span>
        <span className="switch-short">AI</span>
      </button>
    </span>
  );
}
