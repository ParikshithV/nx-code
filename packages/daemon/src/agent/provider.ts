import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent, ProviderId, ProviderInfo } from '@flocode/protocol';

export interface TurnInput {
  prompt: string;
  /** provider-side conversation id from the previous turn, to resume */
  resumeId?: string;
  cwd: string;
  systemPrompt: string;
  /** the daemon's MCP endpoint for this session (graph tools) */
  mcpUrl: string;
  mcpToken: string;
  signal: AbortSignal;
  model?: string;
  emit(e: AgentEvent): void;
  setResumeId(id: string): void;
}

export interface Provider {
  id: ProviderId;
  info(): ProviderInfo;
  runTurn(t: TurnInput): Promise<{ costUsd?: number }>;
  /** one-shot, tool-less completion (node summaries) */
  complete(prompt: string, opts: { cwd: string; signal?: AbortSignal; model?: string }): Promise<string>;
}

/** Environment variables that hold API keys; never handed to child processes. */
export const SECRET_ENV = new Set<string>();

/** The daemon's environment minus API-key variables, for the claude / codex CLIs. */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !SECRET_ENV.has(k)) env[k] = v;
  return { ...env, ...extra };
}

/** Finds a CLI on PATH or in the usual per-user install locations. */
export function findCli(name: string, envVar: string): string | undefined {
  const fromEnv = process.env[envVar];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  try {
    const p = execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')[0]
      .trim();
    if (p) return p;
  } catch {}
  const home = os.homedir();
  for (const c of [
    path.join(home, '.local', 'bin', name),
    path.join(home, `.${name}`, 'local', name),
    path.join(home, '.npm-global', 'bin', name),
    `/usr/local/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
  ]) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

export function truncateOutput(s: string, n = 4000): string {
  return s.length > n ? s.slice(0, n) + `\n…(${s.length - n} more chars)` : s;
}
