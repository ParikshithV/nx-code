import { useState } from 'react';
import type { EditProposal } from '@nx-code/protocol';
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
            <p>Changes proposed by an AI agent show up here as diffs for you to apply or reject — agents can't write files on their own. You can always edit code yourself in the Inspector's Code tab.</p>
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
