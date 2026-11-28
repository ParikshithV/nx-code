import fs from 'node:fs';
import type { AiConfigureInput, AiState, McpState, OpenAiCompatInput, ProviderId, ProviderInfo } from '@flocode/protocol';
import { RpcError } from '@flocode/protocol';
import { ensureHome, paths } from './config.js';
import { SECRET_ENV, type Provider } from './agent/provider.js';

export const PROVIDER_IDS: ProviderId[] = ['claude', 'codex', 'openai'];

/** ~/.flocode/config.json → ai. Never holds secrets. */
export interface AiConfig {
  configured: boolean;
  enabled: boolean;
  providers: ProviderId[];
  defaultProvider?: ProviderId;
  models: Partial<Record<ProviderId, string>>;
  openai?: { baseUrl: string; model: string; apiKeyEnv?: string };
}

/** ~/.flocode/secrets.json (mode 0600). Only the daemon process reads it. */
interface Secrets {
  openaiApiKey?: string;
}

const EMPTY: AiConfig = { configured: false, enabled: false, providers: [], models: {} };

// ---------- files ----------

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Write via a 0600 temp file + rename, so the content is never readable by others, even briefly. */
function writePrivate(file: string, data: unknown) {
  ensureHome();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.rmSync(tmp, { force: true });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function readAiConfig(): AiConfig {
  const raw = readJson<{ ai?: Partial<AiConfig> }>(paths.config)?.ai;
  if (!raw) return { ...EMPTY };
  return {
    configured: !!raw.configured,
    enabled: !!raw.enabled,
    providers: (raw.providers ?? []).filter((p): p is ProviderId => PROVIDER_IDS.includes(p)),
    defaultProvider: raw.defaultProvider && PROVIDER_IDS.includes(raw.defaultProvider) ? raw.defaultProvider : undefined,
    models: cleanModels(raw.models),
    openai: raw.openai?.baseUrl && raw.openai.model ? { baseUrl: raw.openai.baseUrl, model: raw.openai.model, apiKeyEnv: raw.openai.apiKeyEnv || undefined } : undefined,
  };
}

/** external MCP access; on unless the user turned it off */
export function readMcpEnabled(): boolean {
  return readJson<{ mcp?: { enabled?: boolean } }>(paths.config)?.mcp?.enabled !== false;
}

function writeMcpEnabled(enabled: boolean) {
  const all = readJson<Record<string, unknown>>(paths.config) ?? {};
  writePrivate(paths.config, { ...all, mcp: { enabled } });
}

function writeAiConfig(ai: AiConfig) {
  const all = readJson<Record<string, unknown>>(paths.config) ?? {};
  writePrivate(paths.config, { ...all, ai });
}

function readSecrets(): Secrets {
  try {
    const st = fs.statSync(paths.secrets);
    // tighten permissions if someone loosened them
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) fs.chmodSync(paths.secrets, 0o600);
  } catch {
    return {};
  }
  return readJson<Secrets>(paths.secrets) ?? {};
}

function writeSecrets(s: Secrets) {
  if (!s.openaiApiKey) {
    fs.rmSync(paths.secrets, { force: true });
    return;
  }
  writePrivate(paths.secrets, s);
}

// ---------- validation ----------

function cleanModels(m: unknown): Partial<Record<ProviderId, string>> {
  const out: Partial<Record<ProviderId, string>> = {};
  if (!m || typeof m !== 'object') return out;
  for (const id of ['claude', 'codex'] as const) {
    const v = (m as Record<string, unknown>)[id];
    if (typeof v !== 'string' || !v.trim()) continue;
    if (!/^[A-Za-z0-9._:/@-]{1,120}$/.test(v.trim())) throw new RpcError(400, `Not a valid model name: ${v}`);
    out[id] = v.trim();
  }
  return out;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** The key must never travel in cleartext: https only, except to a server on this machine (Ollama, LM Studio…). */
export function checkBaseUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new RpcError(400, `Not a valid URL: ${raw}`);
  }
  if (u.username || u.password) throw new RpcError(400, 'Put the API key in the key field, not in the URL.');
  if (u.search || u.hash) throw new RpcError(400, 'The base URL must not contain a query string or fragment.');
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && LOOPBACK.has(u.hostname)) return u;
  throw new RpcError(400, 'The base URL must use https:// (plain http:// is only allowed for localhost), so the API key is never sent in cleartext.');
}

function checkKey(k: string): string {
  const key = k.trim();
  if (key.length < 8 || key.length > 4096 || /\s/.test(key)) throw new RpcError(400, 'That does not look like an API key.');
  return key;
}

function checkEnvName(n: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(n)) throw new RpcError(400, `Not a valid environment variable name: ${n}`);
  return n;
}

// ---------- manager ----------

/**
 * Owns the AI switch: what the user set up, whether AI is on, and the providers.
 * Providers are created lazily, so with AI off the daemon never looks for or
 * starts a CLI and never loads an agent SDK.
 */
export class AiManager {
  private cfg: AiConfig = readAiConfig();
  private loaded = new Map<ProviderId, Provider>();
  readonly locked: AiState['locked'];
  /** called whenever the state changes (hub broadcasts it) */
  onChange?: (s: AiState) => void;
  private mcpOn = readMcpEnabled();

  constructor(opts: { noAi?: boolean } = {}) {
    const env = (process.env.FLOCODE_AI ?? '').toLowerCase();
    this.locked = opts.noAi ? 'flag' : ['off', '0', 'false', 'no'].includes(env) ? 'env' : undefined;
    this.syncSecretEnv();
  }

  private syncSecretEnv() {
    SECRET_ENV.clear();
    if (this.cfg.openai?.apiKeyEnv) SECRET_ENV.add(this.cfg.openai.apiKeyEnv);
  }

  get config(): Readonly<AiConfig> {
    return this.cfg;
  }

  /** for tests: providers actually instantiated */
  get loadedProviders(): ProviderId[] {
    return [...this.loaded.keys()];
  }

  get active(): boolean {
    return !this.locked && this.cfg.configured && this.cfg.enabled && this.cfg.providers.length > 0;
  }

  state(): AiState {
    const s: AiState = {
      active: this.active,
      configured: this.cfg.configured,
      enabled: this.cfg.enabled,
      locked: this.locked,
      providers: this.cfg.providers.map((id) => this.loaded.get(id)?.info() ?? { id, available: true }),
      defaultProvider: this.defaultProvider(),
      models: { ...this.cfg.models },
    };
    if (this.cfg.openai) s.openai = { ...this.cfg.openai, hasKey: !!readSecrets().openaiApiKey };
    return s;
  }

  defaultProvider(projectDefault?: ProviderId): ProviderId | undefined {
    const ps = this.cfg.providers;
    if (projectDefault && ps.includes(projectDefault)) return projectDefault;
    if (this.cfg.defaultProvider && ps.includes(this.cfg.defaultProvider)) return this.cfg.defaultProvider;
    return ps[0];
  }

  /** model to ask for: the user's choice per provider, else the provider's own default */
  model(id: ProviderId): string | undefined {
    return id === 'openai' ? this.cfg.openai?.model : this.cfg.models[id];
  }

  requireActive() {
    if (this.active) return;
    if (this.locked) throw new RpcError(423, `AI is turned off for this daemon (${this.locked === 'flag' ? '--no-ai' : 'FLOCODE_AI=off'}).`);
    if (!this.cfg.configured || !this.cfg.providers.length) throw new RpcError(423, 'AI is not set up. Run `flocode ai setup` or use the AI button in the web app.');
    throw new RpcError(423, 'AI is switched off. Turn it on with `flocode ai on` or the AI button.');
  }

  /** A ready provider. Throws unless AI is active and the provider was set up. */
  async provider(id?: ProviderId): Promise<Provider> {
    this.requireActive();
    const pid = id ?? this.defaultProvider();
    if (!pid || !this.cfg.providers.includes(pid)) throw new RpcError(400, `${pid ?? 'That provider'} is not set up. Set it up in flocode's AI settings.`);
    const p = await this.load(pid);
    const info = p.info();
    if (!info.available) throw new RpcError(412, info.reason ?? `${pid} is not available`);
    return p;
  }

  private async load(id: ProviderId): Promise<Provider> {
    let p = this.loaded.get(id);
    if (p) return p;
    if (id === 'claude') p = new (await import('./agent/claude.js')).ClaudeProvider();
    else if (id === 'codex') {
      const c = new (await import('./agent/codex.js')).CodexProvider();
      await c.probe();
      p = c;
    } else p = new (await import('./agent/openai.js')).OpenAiProvider(() => this.openaiEndpoint());
    this.loaded.set(id, p);
    return p;
  }

  /** Resolved endpoint for the OpenAI-compatible provider. The only place the key is read. */
  private openaiEndpoint(): { baseUrl: string; model: string; apiKey?: string; missing?: string } | undefined {
    const o = this.cfg.openai;
    if (!o) return undefined;
    if (o.apiKeyEnv) {
      const k = process.env[o.apiKeyEnv];
      return { baseUrl: o.baseUrl, model: o.model, apiKey: k || undefined, missing: k ? undefined : `environment variable ${o.apiKeyEnv} is not set for the flocode daemon` };
    }
    return { baseUrl: o.baseUrl, model: o.model, apiKey: readSecrets().openaiApiKey };
  }

  /** Onboarding: which providers could work on this machine. Only runs when asked. */
  async detect(): Promise<ProviderInfo[]> {
    const out: ProviderInfo[] = [];
    for (const id of PROVIDER_IDS) {
      if (id === 'openai' && !this.cfg.openai) {
        out.push({ id, available: true, reason: 'needs a base URL, model and API key' });
        continue;
      }
      out.push((await this.load(id)).info());
    }
    return out;
  }

  /**
   * Save the user's AI setup. `loopback` is false when the request came from
   * another machine: then an API key is refused, because the RPC socket is
   * plain ws:// and the key would cross the network unencrypted.
   */
  configure(input: AiConfigureInput, ctx: { loopback: boolean }): AiState {
    const providers = [...new Set((input.providers ?? []).filter((p) => PROVIDER_IDS.includes(p)))];
    const secrets = readSecrets();
    let openai = this.cfg.openai;

    if (providers.includes('openai')) {
      const o: OpenAiCompatInput | undefined = input.openai;
      if (!o && !openai) throw new RpcError(400, 'The OpenAI-compatible provider needs a base URL and a model.');
      if (o) {
        const url = checkBaseUrl(o.baseUrl);
        const model = String(o.model ?? '').trim();
        if (!model || model.length > 200) throw new RpcError(400, 'Enter the model name, e.g. the id your provider lists.');
        const baseUrl = url.toString().replace(/\/+$/, '');
        // a stored key is bound to its host: pointing it somewhere else requires entering it again
        if (openai && secrets.openaiApiKey && new URL(openai.baseUrl).host !== url.host && !o.apiKey) delete secrets.openaiApiKey;
        const apiKeyEnv = o.apiKeyEnv?.trim() ? checkEnvName(o.apiKeyEnv.trim()) : undefined;
        if (o.apiKey !== undefined) {
          if (o.apiKey === '') delete secrets.openaiApiKey;
          else {
            if (!ctx.loopback) throw new RpcError(403, 'For safety an API key can only be entered on the machine running flocode (run `flocode ai setup` there), or use an environment variable.');
            secrets.openaiApiKey = checkKey(o.apiKey);
          }
        }
        if (apiKeyEnv) delete secrets.openaiApiKey; // one source of truth
        openai = { baseUrl, model, apiKeyEnv };
      }
    } else {
      // provider removed: forget its key too
      openai = undefined;
      delete secrets.openaiApiKey;
    }

    const def = input.defaultProvider && providers.includes(input.defaultProvider) ? input.defaultProvider : providers[0];
    const models = input.models === undefined ? this.cfg.models : cleanModels(input.models);
    this.cfg = { configured: true, enabled: input.enabled ?? providers.length > 0, providers, defaultProvider: def, models, openai };
    writeSecrets(secrets);
    writeAiConfig(this.cfg);
    this.syncSecretEnv();
    // drop instances of providers no longer used (and the OpenAI one, whose endpoint may have changed)
    for (const id of [...this.loaded.keys()]) if (!providers.includes(id) || id === 'openai') this.loaded.delete(id);
    return this.changed();
  }

  setEnabled(enabled: boolean): AiState {
    if (enabled && this.locked) throw new RpcError(423, `AI is locked off for this daemon (${this.locked === 'flag' ? '--no-ai' : 'FLOCODE_AI=off'}). Restart it without that to turn AI on.`);
    if (enabled && !this.cfg.providers.length) throw new RpcError(412, 'Set up an AI provider first (`flocode ai setup`).');
    this.cfg = { ...this.cfg, configured: true, enabled };
    writeAiConfig(this.cfg);
    return this.changed();
  }

  // ---- external MCP access (separate switch; --no-ai closes it too) ----

  mcpState(): McpState {
    return { enabled: this.mcpOn, locked: !!this.locked };
  }

  get mcpOpen(): boolean {
    return this.mcpOn && !this.locked;
  }

  setMcpEnabled(enabled: boolean): McpState {
    if (enabled && this.locked) throw new RpcError(423, 'MCP is closed because AI is locked off for this daemon (--no-ai / FLOCODE_AI=off).');
    this.mcpOn = enabled;
    writeMcpEnabled(enabled);
    return this.mcpState();
  }

  /** Probe the configured providers in the background (only while AI is active), then broadcast real availability. */
  warm() {
    if (!this.active) return;
    void Promise.all(this.cfg.providers.map((id) => this.load(id).catch(() => undefined))).then(() => this.onChange?.(this.state()));
  }

  private changed(): AiState {
    const s = this.state();
    this.onChange?.(s);
    this.warm();
    return s;
  }
}
