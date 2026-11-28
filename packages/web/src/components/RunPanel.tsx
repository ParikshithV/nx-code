import { useEffect, useState } from 'react';
import { PROVIDER_LABEL, type ContainerConfig, type ProjectSettings } from '@flocode/protocol';
import { client, loadRuntime, setError, useStore } from '../store';

export function RunPanel() {
  const projectId = useStore((s) => s.projectId);
  const project = useStore((s) => s.projects.find((p) => p.id === s.projectId));
  const container = useStore((s) => s.container);
  const runtimeAvailable = useStore((s) => s.containerRuntime);
  const runtime = useStore((s) => s.runtime);
  const ai = useStore((s) => s.ai);
  const [busy, setBusy] = useState('');
  const [logs, setLogs] = useState('');
  const [cfg, setCfg] = useState<ContainerConfig>(project?.settings.container ?? {});

  useEffect(() => setCfg(project?.settings.container ?? {}), [project?.settings.container]);
  useEffect(() => {
    if (container?.state !== 'running' || !projectId) return;
    const tick = () => client.call('container.logs', { projectId, lines: 400 }).then((r) => setLogs(r.text), () => {});
    tick();
    const t = setInterval(tick, 2000);
    return () => clearInterval(t);
  }, [container?.state, projectId]);

  if (!project || !projectId) return null;
  const s = project.settings;

  const update = async (settings: Partial<ProjectSettings>) => {
    try {
      await client.call('projects.update', { projectId, settings });
    } catch (e) {
      setError(e);
    }
  };
  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      setError(e);
    } finally {
      setBusy('');
    }
  };
  const field = (k: keyof ContainerConfig, label: string, placeholder: string) => (
    <label className="field">
      <span>{label}</span>
      <input
        value={k === 'ports' ? (cfg.ports ?? []).join(', ') : ((cfg[k] as string | undefined) ?? '')}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) =>
          setCfg((c) => ({
            ...c,
            [k]:
              k === 'ports'
                ? e.target.value
                    .split(/[ ,]+/)
                    .map(Number)
                    .filter((n) => n > 0 && n < 65536)
                : e.target.value || undefined,
          }))
        }
      />
    </label>
  );
  const host = location.hostname;

  return (
    <div className="run">
      <section>
        <div className="sec-title">Mode</div>
        <div className="seg wide">
          <button className={s.mode === 'ide' ? 'on' : ''} onClick={() => void update({ mode: 'ide' })}>
            IDE only
          </button>
          <button className={s.mode === 'container' ? 'on' : ''} onClick={() => void update({ mode: 'container' })}>
            Container
          </button>
        </div>
        <p className="muted small">
          {s.mode === 'ide'
            ? 'flocode maps and explains the code. Nothing is executed, and agents cannot run commands.'
            : 'This project gets its own container with the project mounted at /workspace. The app runs there with its ports published, and agents can run tests and commands inside it.'}
        </p>
      </section>

      {s.mode === 'container' ? (
        <section>
          <div className="sec-title">
            Container <span className={`dot ${container?.state ?? ''}`} /> <span className="muted">{container?.state ?? '…'}</span>
            {container?.state === 'running' ? <span className="muted"> · app {container.appRunning ? 'running' : 'stopped'}</span> : null}
          </div>
          {!runtimeAvailable ? <div className="err small">Docker or Podman isn't installed on the machine running flocode, so containers can't start.</div> : null}
          {field('image', 'Image', 'node:24-bookworm')}
          {field('dockerfile', 'Dockerfile (optional)', 'Dockerfile')}
          {field('setup', 'Setup (runs once)', 'npm ci')}
          {field('run', 'Run the app', 'npm start')}
          {field('ports', 'Ports', '3000, 8080')}
          <div className="row">
            <button onClick={() => void update({ container: cfg })} disabled={JSON.stringify(cfg) === JSON.stringify(s.container)}>
              Save settings
            </button>
            <span className="muted small">or commit them as .flocode.json</span>
          </div>
          <div className="row">
            {container?.state === 'running' ? (
              <>
                <button className="primary" disabled={!!busy} onClick={() => void act('run', () => client.call('container.runApp', { projectId }))}>
                  {container.appRunning ? 'Restart app' : 'Run app'}
                </button>
                {container.appRunning ? (
                  <button disabled={!!busy} onClick={() => void act('stopApp', () => client.call('container.stopApp', { projectId }))}>
                    Stop app
                  </button>
                ) : null}
                <button disabled={!!busy} onClick={() => void act('stop', () => client.call('container.stop', { projectId }))}>
                  Stop container
                </button>
              </>
            ) : (
              <>
                <button className="primary" disabled={!!busy || !runtimeAvailable} onClick={() => void act('start', () => client.call('container.start', { projectId }))}>
                  {busy === 'start' ? 'Starting… (first start pulls the image)' : 'Start container'}
                </button>
                {container?.state === 'stopped' ? (
                  <button disabled={!!busy} onClick={() => void act('rm', () => client.call('container.stop', { projectId, remove: true }))}>
                    Remove
                  </button>
                ) : null}
              </>
            )}
          </div>
          {container?.ports.length ? (
            <div className="ports">
              {container.ports.map((p) => (
                <a key={p.container} href={`http://${host}:${p.host}`} target="_blank" rel="noreferrer">
                  :{p.container} → {host}:{p.host} ↗
                </a>
              ))}
            </div>
          ) : null}
          {container?.error ? <div className="err small">{container.error}</div> : null}
          {container?.state === 'running' ? <pre className="logs">{logs || 'No app output yet.'}</pre> : null}
        </section>
      ) : null}

      <section>
        <div className="sec-title">Runtime traces</div>
        <p className="muted small">
          Send OpenTelemetry traces (OTLP/HTTP JSON) here and flocode overlays real call counts, latency and sample data on the graph. Containers get this
          wired up automatically.
        </p>
        <code className="block">OTEL_EXPORTER_OTLP_ENDPOINT={runtime.ingestUrl}</code>
        <code className="block">OTEL_EXPORTER_OTLP_PROTOCOL=http/json</code>
        <div className="row">
          <span className="muted small">{Object.keys(runtime.nodes).length} nodes observed</span>
          <button onClick={() => void client.call('runtime.clear', { projectId }).then(loadRuntime)}>Clear</button>
        </div>
      </section>

      <section>
        <div className="sec-title">Project</div>
        {ai?.active && ai.providers.length > 1 ? (
          <label className="field">
            <span>Agent for this project</span>
            <select value={s.defaultProvider ?? ''} onChange={(e) => void update({ defaultProvider: (e.target.value || undefined) as ProjectSettings['defaultProvider'] })}>
              <option value="">Default ({ai.defaultProvider ? PROVIDER_LABEL[ai.defaultProvider] : '—'})</option>
              {ai.providers.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.available}>
                  {PROVIDER_LABEL[p.id]}
                  {p.available ? '' : ' — unavailable'}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {ai?.active
          ? ai.providers
              .filter((p) => !p.available)
              .map((p) => (
                <div key={p.id} className="muted small">
                  {PROVIDER_LABEL[p.id]}: {p.reason}
                </div>
              ))
          : null}
        <div className="row">
          <button onClick={() => void client.call('index.rebuild', { projectId })}>Re-index</button>
          <span className="muted small">{project.root}</span>
        </div>
      </section>
    </div>
  );
}
