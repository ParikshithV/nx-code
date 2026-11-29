import { useState } from 'react';
import type { EditProposal } from '@flocode/protocol';
import { client, nodeAt, select, setError, useStore } from '../store';

export function EditsPanel() {
  const edits = useStore((s) => s.edits);
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');
  const list = filter === 'pending' ? edits.filter((e) => e.status === 'pending') : edits;
  return (
    <div className="edits">
      <div className="edits-head">
        <div className="seg">
          <button className={filter === 'pending' ? 'on' : ''} onClick={() => setFilter('pending')}>
            Waiting ({edits.filter((e) => e.status === 'pending').length})
          </button>
          <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>
            All
          </button>
        </div>
      </div>
      <div className="edits-list">
        {!list.length ? (
          <div className="panel-empty">
            <h3>{filter === 'pending' ? 'Nothing to review' : 'No edits yet'}</h3>
            <p>Agent changes appear here as diffs to apply or reject.</p>
          </div>
        ) : null}
        {list.map((e) => (
          <EditCard key={e.id} edit={e} />
        ))}
      </div>
    </div>
  );
}

function EditCard({ edit }: { edit: EditProposal }) {
  const [busy, setBusy] = useState(false);
  const act = async (m: 'edits.approve' | 'edits.reject') => {
    setBusy(true);
    try {
      await client.call(m, { editId: edit.id });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const lines = edit.diff.split('\n').filter((l) => !/^(={3,}|-{3} |\+{3} |Index: )/.test(l));
  const file = nodeAt(edit.path);
  return (
    <div className={`edit-card st-${edit.status}`}>
      <div className="edit-top">
        <a className="path" onClick={() => file && void select(file.id, { reveal: true })}>
          {edit.path}
        </a>
        <span className={`status ${edit.status}`}>{edit.kind === 'create' ? 'new file · ' : ''}{edit.status}</span>
      </div>
      <div className="reason">{edit.reason}</div>
      <Review edit={edit} />
      {edit.error ? <div className="err small">{edit.error}</div> : null}
      <pre className="diff">
        {lines.map((l, i) => (
          <div key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}>
            {l || ' '}
          </div>
        ))}
      </pre>
      {edit.status === 'pending' ? (
        <div className="edit-actions">
          <button className="primary" disabled={busy} onClick={() => void act('edits.approve')}>
            Apply
          </button>
          <button disabled={busy} onClick={() => void act('edits.reject')}>
            Reject
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Jev's quick review of the diff: what to look at first. It informs; it never blocks or applies anything. */
function Review({ edit }: { edit: EditProposal }) {
  const judge = useStore((s) => !!s.ai?.judge.active && s.projects.find((p) => p.id === s.projectId)?.settings.judge !== false);
  const [busy, setBusy] = useState(false);
  const r = edit.review;
  if (!r) {
    if (!judge) return null;
    return (
      <div className="review muted">
        <button
          className="ghost xs"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            client
              .call('edits.review', { editId: edit.id })
              .catch(setError)
              .finally(() => setBusy(false));
          }}
        >
          {busy ? 'Asking Jev…' : 'Check with Jev'}
        </button>
      </div>
    );
  }
  if (r.error) return <div className="review muted small" title={r.error}>Jev could not check this change</div>;
  const flags = r.checks.filter((c) => c.p >= 0.5).sort((a, b) => b.p - a.p);
  if (!flags.length) return <div className="review ok small" title={`${r.model}: none of the checks fired`}>Jev: nothing stood out</div>;
  return (
    <div className="review" title={`${r.model}: checks are hints for your review, not verdicts`}>
      {flags.map((f) => (
        <span key={f.id} className="flag">
          {f.label} <b>{Math.round(f.p * 100)}%</b>
        </span>
      ))}
    </div>
  );
}
