import fs from 'node:fs';
import type { AiConfigureInput, AiState, EndpointInfo, EndpointInput, McpState, ProviderId, ProviderInfo } from '@flocode/protocol';
import { RpcError, isEndpointId } from '@flocode/protocol';
import { ensureHome, paths } from './config.js';
import { SECRET_ENV, type Provider } from './agent/provider.js';
import type { OpenAiEndpoint } from './agent/openai.js';
import { JEV_BASE_URL, JEV_MODEL, type Judge } from './judge/index.js';

export const CLI_PROVIDERS = ['claude', 'codex'] as const;
type CliId = (typeof CLI_PROVIDERS)[number];
const isCli = (id: string): id is CliId => (CLI_PROVIDERS as readonly string[]).includes(id);

export interface EndpointConfig {
  id: ProviderId;
  name: string;
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
  allowDataCollection?: boolean;
}

/** ~/.flocode/config.json → ai. Never holds secrets. */
export interface AiConfig {
  configured: boolean;
  enabled: boolean;
  providers: ProviderId[];
  defaultProvider?: ProviderId;
  explainProvider?: ProviderId;
  models: Partial<Record<CliId, string>>;
  endpoints: EndpointConfig[];
}

/** ~/.flocode/secrets.json (mode 0600). Only the daemon process reads it. */
interface Secrets {
  /** endpoint id → key and the host it was entered for (a key is never sent to another host) */
  endpoints?: Record<string, { key: string; host: string }>;
  /** Typesafe (Jev) API key */
  jev?: string;
  /** v0.2: the single OpenAI-compatible endpoint's key */
  openaiApiKey?: string;
}

const EMPTY: AiConfig = { configured: false, enabled: false, providers: [], models: {}, endpoints: [] };
/** the endpoint a v0.2 config's single "openai" provider becomes */
const LEGACY_ID = 'ep:openai' as ProviderId;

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

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

/** A friendly default name for an endpoint, from its host. */
export function nameForUrl(url: string): string {
  const h = hostOf(url).replace(/:\d+$/, '');
  if (/(^|\.)openrouter\.ai$/.test(h)) return 'OpenRouter';
  if (/(^|\.)openai\.com$/.test(h)) return 'OpenAI';
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return 'Local';
  return h || 'Endpoint';
}

function cleanEndpoint(raw: Partial<EndpointConfig> | undefined): EndpointConfig | undefined {
  if (!raw?.id || !isEndpointId(raw.id) || !raw.baseUrl || !raw.model) return undefined;
  return {
    id: raw.id,
    name: String(raw.name || nameForUrl(raw.baseUrl)).slice(0, 40),
    baseUrl: raw.baseUrl,
    model: raw.model,
    apiKeyEnv: raw.apiKeyEnv || undefined,
    allowDataCollection: raw.allowDataCollection || undefined,
  };
}

/** Old ids ("openai") map to the endpoint they became. */
export function normalizeProviderId(id: string | undefined): ProviderId | undefined {
  if (!id) return undefined;
  if (id === 'openai') return LEGACY_ID;
  return id as ProviderId;
}

export function readAiConfig(): AiConfig {
  const raw = readJson<{ ai?: Partial<AiConfig> & { openai?: { baseUrl?: string; model?: string; apiKeyEnv?: string } } }>(paths.config)?.ai;
  if (!raw) return { ...EMPTY, endpoints: [] };
  const endpoints = (Array.isArray(raw.endpoints) ? raw.endpoints : []).map(cleanEndpoint).filter((e): e is EndpointConfig => !!e);
  // v0.2 had one OpenAI-compatible endpoint under ai.openai
  if (raw.openai?.baseUrl && raw.openai.model && !endpoints.some((e) => e.id === LEGACY_ID)) {
    endpoints.unshift({ id: LEGACY_ID, name: nameForUrl(raw.openai.baseUrl), baseUrl: raw.openai.baseUrl, model: raw.openai.model, apiKeyEnv: raw.openai.apiKeyEnv || undefined });
  }
  const known = (id: string | undefined): id is ProviderId => !!id && (isCli(id) || endpoints.some((e) => e.id === id));
  const providers = [...new Set((raw.providers ?? []).map((p) => normalizeProviderId(p)!))].filter(known);
  for (const e of endpoints) if (!providers.includes(e.id)) providers.push(e.id);
  const def = normalizeProviderId(raw.defaultProvider);
  const explain = normalizeProviderId(raw.explainProvider);
  return {
    configured: !!raw.configured,
    enabled: !!raw.enabled,
    providers,
    defaultProvider: known(def) ? def : undefined,
    explainProvider: known(explain) ? explain : undefined,
    models: cleanModels(raw.models, false),
    endpoints,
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
  const s = readJson<Secrets>(paths.secrets) ?? {};
  if (s.openaiApiKey) {
    // v0.2: bind the single key to the host its endpoint pointed at
    const legacy = readJson<{ ai?: { openai?: { baseUrl?: string } } }>(paths.config)?.ai?.openai;
    s.endpoints ??= {};
    if (legacy?.baseUrl && !s.endpoints[LEGACY_ID]) s.endpoints[LEGACY_ID] = { key: s.openaiApiKey, host: hostOf(legacy.baseUrl) };
    delete s.openaiApiKey;
  }
  return s;
}

function writeSecrets(s: Secrets) {
  const eps = Object.fromEntries(Object.entries(s.endpoints ?? {}).filter(([, v]) => v?.key));
  const out: Secrets = {};
  if (Object.keys(eps).length) out.endpoints = eps;
  if (s.jev) out.jev = s.jev;
  if (!out.endpoints && !out.jev) {
    fs.rmSync(paths.secrets, { force: true });
    return;
  }
  writePrivate(paths.secrets, out);
}

// ---------- validation ----------

function cleanModels(m: unknown, strict = true): Partial<Record<CliId, string>> {
  const out: Partial<Record<CliId, string>> = {};
  if (!m || typeof m !== 'object') return out;
  for (const id of CLI_PROVIDERS) {
    const v = (m as Record<string, unknown>)[id];
    if (typeof v !== 'string' || !v.trim()) continue;
    if (!/^[A-Za-z0-9._:/@-]{1,120}$/.test(v.trim())) {
      if (strict) throw new RpcError(400, `Not a valid model name: ${v}`);
      continue;
    }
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

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'endpoint'
  );
}

const keyEntryRefused = () =>
  new RpcError(403, 'For safety an API key can only be entered on the machine running flocode (run `flocode ai setup` there), or use an environment variable.');

// ---------- manager ----------

/**
 * Owns the AI switch: what the user set up, whether AI is on, the agent
 * providers and the Jev judge. Providers are created lazily, so with AI off the
 * daemon never looks for or starts a CLI and never loads an AI SDK.
 */
export class AiManager {
  private cfg: AiConfig = readAiConfig();
  private loaded = new Map<ProviderId, Provider>();
  private jevKey = !!readSecrets().jev;
  private judgeInstance?: Judge;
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
    for (const e of this.cfg.endpoints) if (e.apiKeyEnv) SECRET_ENV.add(e.apiKeyEnv);
  }

  get config(): Readonly<AiConfig> {
    return this.cfg;
  }

  /** for tests: providers actually instantiated */
  get loadedProviders(): ProviderId[] {
    return [...this.loaded.keys()];
  }

  /** AI is on: something is set up, the switch is on and nothing locks it off */
  get active(): boolean {
    return !this.locked && this.cfg.configured && this.cfg.enabled && (this.cfg.providers.length > 0 || this.jevKey);
  }

  /** agent chat and explanations are usable */
  get agents(): boolean {
    return this.active && this.cfg.providers.length > 0;
  }

  /** Jev judgments are usable (each project can still opt out) */
  get judgeActive(): boolean {
    return this.active && this.jevKey;
  }

  state(): AiState {
    const secrets = readSecrets();
    return {
      active: this.active,
      agents: this.agents,
      configured: this.cfg.configured,
      enabled: this.cfg.enabled,
      locked: this.locked,
      providers: this.cfg.providers.map((id) => this.loaded.get(id)?.info() ?? { id, available: true }),
      defaultProvider: this.defaultProvider(),
      explainProvider: this.cfg.explainProvider && this.cfg.providers.includes(this.cfg.explainProvider) ? this.cfg.explainProvider : undefined,
      models: { ...this.cfg.models },
      endpoints: this.cfg.endpoints.map((e): EndpointInfo => ({ ...e, hasKey: !e.apiKeyEnv && storedKey(secrets, e) !== undefined })),
      judge: { configured: this.jevKey, active: this.judgeActive, model: JEV_MODEL },
    };
  }

  defaultProvider(projectDefault?: string): ProviderId | undefined {
    const ps = this.cfg.providers;
    const pd = normalizeProviderId(projectDefault);
    if (pd && ps.includes(pd)) return pd;
    if (this.cfg.defaultProvider && ps.includes(this.cfg.defaultProvider)) return this.cfg.defaultProvider;
    return ps[0];
  }

  /** provider for "Explain": the user's choice for explanations, else the default */
  explainProvider(projectDefault?: string): ProviderId | undefined {
    const e = this.cfg.explainProvider;
    if (e && this.cfg.providers.includes(e)) return e;
    return this.defaultProvider(projectDefault);
  }

  /** model to ask for: the user's choice per provider, else the provider's own default */
  model(id: ProviderId): string | undefined {
    if (isCli(id)) return this.cfg.models[id];
    return this.cfg.endpoints.find((e) => e.id === id)?.model;
  }

  requireActive() {
    if (this.agents) return;
    if (this.locked) throw new RpcError(423, `AI is turned off for this daemon (${this.locked === 'flag' ? '--no-ai' : 'FLOCODE_AI=off'}).`);
    if (!this.cfg.configured || (!this.cfg.providers.length && !this.jevKey)) throw new RpcError(423, 'AI is not set up. Run `flocode ai setup` or use the AI button in the web app.');
    if (!this.cfg.enabled) throw new RpcError(423, 'AI is switched off. Turn it on with `flocode ai on` or the AI button.');
    throw new RpcError(412, 'No agent is set up (Jev only answers quick checks). Add Claude, Codex or an endpoint in the AI settings.');
  }

  /** A ready provider. Throws unless AI is active and the provider was set up. */
  async provider(id?: string): Promise<Provider> {
    this.requireActive();
    const pid = normalizeProviderId(id) ?? this.defaultProvider();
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
    } else p = new (await import('./agent/openai.js')).OpenAiProvider(id, () => this.endpoint(id));
    this.loaded.set(id, p);
    return p;
  }

  /** Resolved endpoint with its key. The only place an endpoint key is read. */
  private endpoint(id: ProviderId): OpenAiEndpoint | undefined {
    const e = this.cfg.endpoints.find((x) => x.id === id);
    if (!e) return undefined;
    const base = { name: e.name, baseUrl: e.baseUrl, model: e.model, allowDataCollection: !!e.allowDataCollection };
    if (e.apiKeyEnv) {
      const k = process.env[e.apiKeyEnv];
      return { ...base, apiKey: k || undefined, missing: k ? undefined : `environment variable ${e.apiKeyEnv} is not set for the flocode daemon` };
    }
    return { ...base, apiKey: storedKey(readSecrets(), e) };
  }

  /** The Jev judge. Throws unless AI is on and a Jev key is stored. Loads the SDK on first use. */
  async judge(): Promise<Judge> {
    if (!this.judgeActive) {
      if (!this.jevKey) throw new RpcError(412, 'Jev is not set up. Add your Typesafe API key in the AI settings.');
      this.requireActive();
      throw new RpcError(423, 'AI is switched off.');
    }
    if (!this.judgeInstance) {
      const { JevJudge } = await import('./judge/jev.js');
      this.judgeInstance = new JevJudge(() => readSecrets().jev, jevBaseUrl());
    }
    return this.judgeInstance;
  }

  /** Onboarding: which providers could work on this machine. Only runs when asked. */
  async detect(): Promise<ProviderInfo[]> {
    const out: ProviderInfo[] = [];
    for (const id of CLI_PROVIDERS) out.push((await this.load(id)).info());
    for (const e of this.cfg.endpoints) out.push((await this.load(e.id)).info());
    return out;
  }

  /**
   * Save the user's AI setup. `loopback` is false when the request came from
   * another machine: then an API key is refused, because the RPC socket is
   * plain ws:// and the key would cross the network unencrypted.
   */
  configure(input: AiConfigureInput, ctx: { loopback: boolean }): AiState {
    const secrets = readSecrets();
    secrets.endpoints ??= {};
    let endpoints = this.cfg.endpoints;

    if (input.endpoints !== undefined) {
      if (!Array.isArray(input.endpoints) || input.endpoints.length > 20) throw new RpcError(400, 'endpoints must be a list (at most 20).');
      const next: EndpointConfig[] = [];
      const used = new Set<string>();
      // ids of kept endpoints are reserved, so a new endpoint never takes one
      const reserved = new Set<string>(input.endpoints.map((e) => e?.id).filter((id): id is ProviderId => !!id && this.cfg.endpoints.some((x) => x.id === id)));
      for (const raw of input.endpoints) next.push(this.checkEndpoint(raw, secrets, used, reserved, ctx));
      // removed endpoints take their keys with them
      for (const id of Object.keys(secrets.endpoints)) if (!next.some((e) => e.id === id)) delete secrets.endpoints[id];
      endpoints = next;
    }

    if (input.jevKey !== undefined) {
      if (input.jevKey === '') delete secrets.jev;
      else {
        if (!ctx.loopback) throw keyEntryRefused();
        secrets.jev = checkKey(input.jevKey);
      }
    }

    const cli = [...new Set((input.providers ?? []).filter(isCli))];
    const order = (input.providers ?? []).map((p) => normalizeProviderId(p)!);
    const providers: ProviderId[] = [...order.filter((p) => cli.includes(p as CliId) || endpoints.some((e) => e.id === p))];
    for (const e of endpoints) if (!providers.includes(e.id)) providers.push(e.id);
    const uniq = [...new Set(providers)];
    const pick = (id: string | undefined) => {
      const n = normalizeProviderId(id);
      return n && uniq.includes(n) ? n : undefined;
    };
    const models = input.models === undefined ? this.cfg.models : cleanModels(input.models);
    this.jevKey = !!secrets.jev;
    this.cfg = {
      configured: true,
      enabled: input.enabled ?? (uniq.length > 0 || this.jevKey),
      providers: uniq,
      defaultProvider: pick(input.defaultProvider) ?? uniq[0],
      explainProvider: pick(input.explainProvider),
      models,
      endpoints,
    };
    writeSecrets(secrets);
    writeAiConfig(this.cfg);
    this.syncSecretEnv();
    this.judgeInstance = undefined;
    // drop instances of providers no longer used, and endpoint ones (their settings may have changed)
    for (const id of [...this.loaded.keys()]) if (!uniq.includes(id) || isEndpointId(id)) this.loaded.delete(id);
    return this.changed();
  }

  private checkEndpoint(raw: EndpointInput, secrets: Secrets, used: Set<string>, reserved: Set<string>, ctx: { loopback: boolean }): EndpointConfig {
    if (!raw || typeof raw !== 'object') throw new RpcError(400, 'Each endpoint needs a base URL and a model.');
    const url = checkBaseUrl(String(raw.baseUrl ?? ''));
    const baseUrl = url.toString().replace(/\/+$/, '');
    const model = String(raw.model ?? '').trim();
    if (!model || model.length > 200) throw new RpcError(400, `Enter the model for ${url.host}, e.g. the id your provider lists.`);
    const name = (String(raw.name ?? '').trim() || nameForUrl(baseUrl)).slice(0, 40);
    const prev = raw.id ? this.cfg.endpoints.find((e) => e.id === raw.id) : undefined;
    const map = secrets.endpoints!;
    let id = prev?.id;
    if (!id) {
      const base = slug(name);
      let n = 1;
      let cand = `ep:${base}`;
      while (used.has(cand) || reserved.has(cand)) cand = `ep:${base}-${++n}`;
      id = cand as ProviderId;
      delete map[id]; // never inherit the key of a removed endpoint that had this id
    }
    if (used.has(id)) throw new RpcError(400, `Two endpoints share the id ${id}.`);
    used.add(id);
    // a stored key is bound to its host: pointing it somewhere else requires entering it again
    if (map[id] && map[id].host !== url.host && !raw.apiKey) delete map[id];
    const apiKeyEnv = raw.apiKeyEnv?.trim() ? checkEnvName(raw.apiKeyEnv.trim()) : undefined;
    if (raw.apiKey !== undefined) {
      if (raw.apiKey === '') delete map[id];
      else {
        if (!ctx.loopback) throw keyEntryRefused();
        map[id] = { key: checkKey(raw.apiKey), host: url.host };
      }
    }
    if (apiKeyEnv) delete map[id]; // one source of truth
    const openrouter = /(^|\.)openrouter\.ai$/.test(url.hostname);
    return { id, name, baseUrl, model, apiKeyEnv, allowDataCollection: openrouter && raw.allowDataCollection ? true : undefined };
  }

  setEnabled(enabled: boolean): AiState {
    if (enabled && this.locked) throw new RpcError(423, `AI is locked off for this daemon (${this.locked === 'flag' ? '--no-ai' : 'FLOCODE_AI=off'}). Restart it without that to turn AI on.`);
    if (enabled && !this.cfg.providers.length && !this.jevKey) throw new RpcError(412, 'Set up an AI provider or Jev first (`flocode ai setup`).');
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
    if (!this.agents) return;
    void Promise.all(this.cfg.providers.map((id) => this.load(id).catch(() => undefined))).then(() => this.onChange?.(this.state()));
  }

  private changed(): AiState {
    const s = this.state();
    this.onChange?.(s);
    this.warm();
    return s;
  }
}

/** The stored key for an endpoint, only if it was entered for the endpoint's current host. */
function storedKey(s: Secrets, e: EndpointConfig): string | undefined {
  const k = s.endpoints?.[e.id];
  return k && k.host === hostOf(e.baseUrl) ? k.key : undefined;
}

/** Jev's API root. FLOCODE_JEV_BASE_URL is for tests and proxies; it must pass the same https rule. */
function jevBaseUrl(): string {
  const o = process.env.FLOCODE_JEV_BASE_URL?.trim();
  return o ? checkBaseUrl(o).toString().replace(/\/+$/, '') : JEV_BASE_URL;
}
