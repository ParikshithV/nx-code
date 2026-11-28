import { execFile, spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import type { ContainerConfig, ContainerRuntime, ContainerStatus, ExecResult } from '@flocode/protocol';

let detected: ContainerRuntime | null | undefined;

/** docker or podman, whichever answers first (FLOCODE_CONTAINER_RUNTIME overrides). */
export function containerRuntime(): ContainerRuntime | null {
  if (detected !== undefined) return detected;
  const prefer = process.env.FLOCODE_CONTAINER_RUNTIME as ContainerRuntime | undefined;
  for (const rt of prefer ? [prefer] : (['docker', 'podman'] as const)) {
    const r = spawnSync(rt, ['version', '--format', '{{.Client.Version}}'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0) return (detected = rt);
  }
  return (detected = null);
}

function exec(cmd: string, args: string[], timeoutMs = 120_000, input?: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      resolve({
        code: e ? (typeof e.code === 'number' ? e.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (e && typeof e.code !== 'number' ? e.message : ''),
        timedOut: e?.killed || undefined,
      });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

const APP_LOG = '/tmp/nx-app.log';
const APP_PID = '/tmp/nx-app.pid';

/**
 * One long-lived container per project. The project directory is mounted at
 * /workspace, so the agent, the editor and the running app all see the same
 * files; the "end product" runs inside with its ports published on 127.0.0.1.
 */
export class ContainerManager {
  readonly name: string;
  private readonly image: string;

  constructor(
    private projectId: string,
    private root: string,
    private config: () => ContainerConfig,
    private daemonPort: () => number,
    private ingestPath: () => string,
  ) {
    this.name = `flocode-${projectId}`;
    this.image = `flocode/${projectId}`;
  }

  private rt(): ContainerRuntime {
    const r = containerRuntime();
    if (!r) throw new Error('No container runtime found. Install Docker or Podman to use container mode.');
    return r;
  }

  async status(): Promise<ContainerStatus> {
    const rt = containerRuntime();
    const base: ContainerStatus = { runtime: rt, state: 'unavailable', name: this.name, ports: [] };
    if (!rt) return { ...base, error: 'Docker or Podman is not installed.' };
    const r = await exec(rt, ['inspect', '--format', '{{.State.Running}}|{{.Config.Image}}', this.name], 15_000);
    if (r.code !== 0) return { ...base, state: 'missing' };
    const [running, image] = r.stdout.trim().split('|');
    const st: ContainerStatus = { ...base, state: running === 'true' ? 'running' : 'stopped', image };
    if (st.state === 'running') {
      st.ports = await this.ports();
      const pid = await exec(rt, ['exec', this.name, 'sh', '-c', `test -f ${APP_PID} && kill -0 $(cat ${APP_PID}) 2>/dev/null && echo up`], 10_000);
      st.appRunning = pid.stdout.includes('up');
    }
    return st;
  }

  private async ports(): Promise<{ container: number; host: number }[]> {
    const r = await exec(this.rt(), ['port', this.name], 10_000);
    const out: { container: number; host: number }[] = [];
    for (const line of r.stdout.split('\n')) {
      const m = /^(\d+)\/\w+\s*->\s*[^:]*:(\d+)/.exec(line.trim());
      if (m && !out.some((p) => p.container === +m[1])) out.push({ container: +m[1], host: +m[2] });
    }
    return out;
  }

  async start(): Promise<ContainerStatus> {
    const rt = this.rt();
    const st = await this.status();
    if (st.state === 'running') return st;
    if (st.state === 'stopped') {
      const r = await exec(rt, ['start', this.name]);
      if (r.code !== 0) throw new Error(r.stderr || 'container start failed');
      return this.status();
    }
    const cfg = this.config();
    let image = cfg.image ?? 'node:24-bookworm';
    if (cfg.dockerfile) {
      const df = path.resolve(this.root, cfg.dockerfile);
      if (!df.startsWith(path.resolve(this.root))) throw new Error('dockerfile must be inside the project');
      const b = await exec(rt, ['build', '-t', this.image, '-f', df, path.dirname(df)], 30 * 60_000);
      if (b.code !== 0) throw new Error(`image build failed:\n${(b.stderr || b.stdout).slice(-4000)}`);
      image = this.image;
    }
    const args = [
      'run',
      '-d',
      '--name',
      this.name,
      '--label',
      `flocode.project=${this.projectId}`,
      '-v',
      `${this.root}:/workspace${rt === 'podman' ? ':Z' : ''}`,
      '-w',
      '/workspace',
      '--add-host',
      'host.docker.internal:host-gateway',
      '-e',
      `OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:${this.daemonPort()}${this.ingestPath()}`,
      '-e',
      'OTEL_EXPORTER_OTLP_PROTOCOL=http/json',
      '-e',
      `OTEL_SERVICE_NAME=${this.projectId}`,
    ];
    for (const [k, v] of Object.entries(cfg.env ?? {})) args.push('-e', `${k}=${v}`);
    for (const p of cfg.ports ?? []) args.push('-p', `127.0.0.1::${p}`);
    args.push('--entrypoint', 'sh', image, '-c', 'trap "exit 0" TERM; while :; do sleep 3600 & wait $!; done');
    const r = await exec(rt, args, 30 * 60_000);
    if (r.code !== 0) throw new Error(r.stderr || 'container run failed');
    if (cfg.setup) {
      const s = await this.exec(cfg.setup, 30 * 60_000);
      if (s.code !== 0) throw new Error(`setup failed (exit ${s.code}):\n${(s.stderr || s.stdout).slice(-4000)}`);
    }
    return this.status();
  }

  async stop(remove = false): Promise<ContainerStatus> {
    const rt = this.rt();
    await exec(rt, ['stop', '-t', '5', this.name], 60_000);
    if (remove) await exec(rt, ['rm', '-f', this.name], 60_000);
    return this.status();
  }

  async exec(command: string, timeoutMs = 120_000): Promise<ExecResult> {
    const st = await this.status();
    if (st.state !== 'running') throw new Error(`container is ${st.state}; start it first`);
    return exec(this.rt(), ['exec', '-w', '/workspace', this.name, 'sh', '-lc', command], timeoutMs);
  }

  async runApp(): Promise<ContainerStatus> {
    const cmd = this.config().run;
    if (!cmd) throw new Error('No run command configured. Set container.run in .flocode.json or the project settings.');
    await this.start();
    await this.stopApp();
    const script = `cd /workspace && (nohup sh -lc ${shq(cmd)} > ${APP_LOG} 2>&1 & echo $! > ${APP_PID})`;
    const r = await exec(this.rt(), ['exec', this.name, 'sh', '-c', script], 30_000);
    if (r.code !== 0) throw new Error(r.stderr || 'failed to start app');
    return this.status();
  }

  async stopApp(): Promise<ContainerStatus> {
    if (containerRuntime()) {
      await exec(this.rt(), ['exec', this.name, 'sh', '-c', `test -f ${APP_PID} && kill -TERM -$(cat ${APP_PID}) 2>/dev/null; kill $(cat ${APP_PID}) 2>/dev/null; rm -f ${APP_PID}`], 15_000);
    }
    return this.status();
  }

  async logs(lines = 200): Promise<string> {
    const r = await exec(this.rt(), ['exec', this.name, 'sh', '-c', `tail -n ${Math.max(1, Math.min(5000, lines))} ${APP_LOG} 2>/dev/null`], 15_000);
    return r.stdout;
  }

  /** follow the app log; returns a stop function */
  follow(onData: (chunk: string) => void): () => void {
    const child = spawn(this.rt(), ['exec', this.name, 'sh', '-c', `touch ${APP_LOG}; tail -n 0 -F ${APP_LOG}`]);
    child.stdout.on('data', (d) => onData(String(d)));
    child.on('error', () => {});
    return () => child.kill();
  }
}

function shq(s: string) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
