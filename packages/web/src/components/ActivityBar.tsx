import { Icon } from '../icons';
import { showLeftView, toggleLeftView, useStore, type LeftView } from '../store';

const VIEWS: { id: LeftView; icon: string; label: string }[] = [
  { id: 'files', icon: 'file', label: 'Files' },
  { id: 'io', icon: 'route', label: 'I/O: routes, tables, services, env' },
  { id: 'edits', icon: 'edit', label: 'Changes to review' },
  { id: 'run', icon: 'play', label: 'Run: container and runtime traces' },
];

/** Picks the left view; clicking the open one collapses the sidebar (Ctrl+B). */
export function ActivityBar({ horizontal }: { horizontal?: boolean }) {
  const view = useStore((s) => s.leftView);
  const pending = useStore((s) => s.edits.filter((e) => e.status === 'pending').length);
  const live = useStore((s) => s.container?.state === 'running');
  return (
    <nav className={`activitybar${horizontal ? ' horizontal' : ''}`} aria-label="Views">
      {VIEWS.map((v) => (
        <button key={v.id} className={view === v.id || (horizontal && !view && v.id === 'files') ? 'on' : ''} onClick={() => (horizontal ? showLeftView(v.id) : toggleLeftView(v.id))} title={view === v.id ? `${v.label} · click to hide (Ctrl+B)` : v.label} aria-label={v.label} aria-pressed={view === v.id}>
          <Icon name={v.icon} size={19} />
          {horizontal ? <span className="ab-label">{v.label.split(':')[0]}</span> : null}
          {v.id === 'edits' && pending ? <span className="ab-badge">{pending}</span> : null}
          {v.id === 'run' && live ? <span className="ab-dot" /> : null}
        </button>
      ))}
    </nav>
  );
}
