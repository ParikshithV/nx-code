import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** What `flocode handshake` prints on the remote machine (last stdout line). */
export interface Handshake {
  flocode: 1;
  version: string;
  port: number;
  token: string;
  projectId: string;
  root: string;
  name: string;
}

export interface RemoteSession {
  /** where this machine reaches the remote daemon (an SSH tunnel on localhost) */
  url: string;
  token: string;
  projectId: string;
  root: string;
  host: string;
  version: string;
  close(): void;
}

/** POSIX single-quote a string for a remote shell. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const sshBin = () => process.env.FLOCODE_SSH ?? 'ssh';

/** One SSH connection is shared by the handshake and the tunnel, so you authenticate once. */
function controlOpts(): string[] {
  if (process.platform === 'win32') return [];
  const dir = path.join(os.tmpdir(), `flocode-ssh-${os.userInfo().uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return ['-o', 'ControlMaster=auto', '-o', `ControlPath=${path.join(dir, '%C')}`, '-o', 'ControlPersist=120'];
}

function freePort(prefer: number): Promise<number> {
  const tryPort = (p: number) =>
    new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(p, '127.0.0.1', () => {
        const got = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(got));
      });
    });
  return tryPort(prefer).catch(() => tryPort(0));
}

async function waitHealthy(url: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok && ((await r.json()) as { name?: string }).name === 'flocode') return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * `flocode connect [user@]host [dir]`: over SSH, make sure flocode runs on the
 * remote machine and has the project, then forward its port to localhost.
 * The token travels inside the SSH channel and is only kept in memory here.
 */
export async function connectRemote(target: string, dir: string | undefined, opts: { remoteCmd?: string; sshArgs?: string[]; log?: (s: string) => void } = {}): Promise<RemoteSession> {
  if (!/^[A-Za-z0-9._@:%[\]-]+$/.test(target) || target.startsWith('-')) throw new Error(`Not an SSH destination: ${target}`);
  const log = opts.log ?? ((s: string) => process.stderr.write(s + '\n'));
  const base = [...controlOpts(), ...(opts.sshArgs ?? [])];
  const remoteCmd = opts.remoteCmd ?? 'flocode';
  // a login shell, so PATH from the user's profile (nvm, ~/.local/bin…) applies
  const command = `sh -lc ${shq(`exec ${remoteCmd} handshake ${shq(dir ?? '.')}`)}`;
  log(`connecting to ${target}…`);
  const out = await new Promise<string>((resolve, reject) => {
    const p = spawn(sshBin(), [...base, target, command], { stdio: ['inherit', 'pipe', 'inherit'] });
    let buf = '';
    p.stdout.on('data', (d) => (buf += d));
    p.on('error', (e) => reject(new Error(`could not run ssh: ${e.message}`)));
    p.on('exit', (code) => (code === 0 ? resolve(buf) : reject(new Error(code === 127 ? `flocode was not found on ${target}. Install it there (npm i -g flocode) or pass --remote-cmd.` : `ssh exited with ${code}`))));
  });
  const line = out.trim().split('\n').reverse().find((l) => l.startsWith('{"flocode"'));
  if (!line) throw new Error(`unexpected answer from ${target}: ${out.trim().slice(-300) || '(nothing)'}`);
  const hs = JSON.parse(line) as Handshake;

  const localPort = await freePort(hs.port);
  const tunnel: ChildProcess = spawn(sshBin(), [...base, '-N', '-o', 'ExitOnForwardFailure=yes', '-L', `${localPort}:127.0.0.1:${hs.port}`, target], { stdio: ['ignore', 'ignore', 'inherit'] });
  let exited = false;
  tunnel.on('exit', () => (exited = true));
  const url = `http://127.0.0.1:${localPort}`;
  if (!(await waitHealthy(url, 15_000)) || exited) {
    tunnel.kill();
    throw new Error(`the SSH tunnel to ${target} did not come up`);
  }
  const close = () => {
    if (!exited) tunnel.kill();
    if (process.platform !== 'win32') spawn(sshBin(), [...base, '-O', 'exit', target], { stdio: 'ignore' }).on('error', () => {});
  };
  return { url, token: hs.token, projectId: hs.projectId, root: hs.root, host: target, version: hs.version, close };
}

/**
 * Running on a remote machine inside an SSH session: the localhost link only
 * works on this machine, so suggest the tunnel command for the user's laptop.
 */
export function sshTunnelHint(port: number): string | undefined {
  const conn = process.env.SSH_CONNECTION;
  if (!conn) return undefined;
  const serverIp = conn.split(' ')[2];
  const host = serverIp && !serverIp.startsWith('127.') && serverIp !== '::1' ? serverIp : os.hostname();
  const user = os.userInfo().username;
  return `ssh -N -L ${port}:127.0.0.1:${port} ${user}@${host}`;
}

export function inSshSession(): boolean {
  return !!process.env.SSH_CONNECTION;
}
