import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectInfo, ProjectSettings } from '@flocode/protocol';

export const VERSION = '0.1.0';
export const DEFAULT_PORT = 7420;

/** Everything flocode keeps lives here (override with FLOCODE_HOME). */
export const HOME = process.env.FLOCODE_HOME ?? path.join(os.homedir(), '.flocode');

export const paths = {
  home: HOME,
  token: path.join(HOME, 'token'),
  daemon: path.join(HOME, 'daemon.json'),
  projects: path.join(HOME, 'projects.json'),
  /** user settings, e.g. the AI setup (no secrets) */
  config: path.join(HOME, 'config.json'),
  /** API keys; mode 0600, read only by the daemon */
  secrets: path.join(HOME, 'secrets.json'),
  log: path.join(HOME, 'daemon.log'),
  projectDir: (id: string) => path.join(HOME, 'projects', id),
};

export function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
}

export function getToken(): string {
  ensureHome();
  try {
    const t = fs.readFileSync(paths.token, 'utf8').trim();
    if (t) return t;
  } catch {}
  const t = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(paths.token, t + '\n', { mode: 0o600 });
  return t;
}

export interface DaemonFile {
  pid: number;
  port: number;
  host: string;
  version: string;
  startedAt: number;
}

export function readDaemonFile(): DaemonFile | undefined {
  try {
    return JSON.parse(fs.readFileSync(paths.daemon, 'utf8'));
  } catch {
    return undefined;
  }
}

export const DEFAULT_SETTINGS: ProjectSettings = {
  mode: 'ide',
  container: { image: 'node:24-bookworm', ports: [] },
  ignore: [],
};

interface Registry {
  projects: { id: string; root: string; name: string; settings?: Partial<ProjectSettings> }[];
}

export function readRegistry(): Registry {
  try {
    return JSON.parse(fs.readFileSync(paths.projects, 'utf8'));
  } catch {
    return { projects: [] };
  }
}

export function writeRegistry(r: Registry) {
  ensureHome();
  const tmp = paths.projects + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2));
  fs.renameSync(tmp, paths.projects);
}

export function projectIdFor(root: string): string {
  const slug = path
    .basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'project';
  const h = crypto.createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 6);
  return `${slug}-${h}`;
}

/** defaults ← <root>/.flocode.json ← settings changed from the UI */
export function resolveSettings(root: string, overrides?: Partial<ProjectSettings>): ProjectSettings {
  let file: Partial<ProjectSettings> = {};
  try {
    file = JSON.parse(fs.readFileSync(path.join(root, '.flocode.json'), 'utf8'));
  } catch {}
  return {
    ...DEFAULT_SETTINGS,
    ...file,
    ...overrides,
    container: { ...DEFAULT_SETTINGS.container, ...file.container, ...overrides?.container },
    ignore: [...(file.ignore ?? []), ...(overrides?.ignore ?? [])],
  };
}

export function toInfo(p: Registry['projects'][number]): ProjectInfo {
  return { id: p.id, name: p.name, root: p.root, settings: resolveSettings(p.root, p.settings) };
}
