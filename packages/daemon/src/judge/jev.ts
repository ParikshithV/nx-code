import type { Logger, Questions, TypeSafeClient } from '@typesafe-ai/sdk';
import { redact } from '../agent/openai.js';
import { JEV_BASE_URL, JEV_MODEL, MAX_STATE_CHARS, type Answers, type Judge, type JudgeQuestion } from './index.js';

/**
 * Jev through the official SDK, configured so nothing comes from the
 * environment by accident:
 * - every option is explicit (the SDK would otherwise fall back to TYPESAFE_API_KEY,
 *   TYPESAFE_BASE_URL, TYPESAFE_DEFAULT_MODEL and TYPESAFE_LOG_LEVEL);
 * - logs go to the daemon's stderr at warn level, never stdout (that is the MCP
 *   stdio channel) and never at debug (debug logs request bodies: your code);
 * - redirects are refused, so the key is never forwarded to another host;
 * - zstd request compression only for Typesafe's own API, which accepts it.
 */
type Sdk = typeof import('@typesafe-ai/sdk');
let sdk: Sdk | undefined;
/** loaded on first use (a static import would be hoisted into the CLI bundle and load at startup, even with AI off) */
const loadSdk = async (): Promise<Sdk> => (sdk ??= await import('@typesafe-ai/sdk'));

export class JevJudge implements Judge {
  readonly model = JEV_MODEL;
  private client?: TypeSafeClient;
  private clientKey?: string;

  constructor(
    private key: () => string | undefined,
    private baseURL: string,
  ) {}

  private async get(): Promise<TypeSafeClient> {
    const k = this.key();
    if (!k) throw new Error('Jev is not set up: add your Typesafe API key in the AI settings.');
    if (this.client && this.clientKey === k) return this.client;
    const { TypeSafeClient } = await loadSdk();
    const say = (m: string) => console.error(`[flocode] jev: ${redact(m, k)}`);
    const logger: Logger = { debug() {}, info() {}, warn: say, error: say };
    this.client = new TypeSafeClient({
      apiKey: k,
      baseURL: this.baseURL,
      defaultModel: JEV_MODEL,
      logLevel: 'warn',
      logger,
      timeout: 20_000,
      retry: { maxRetries: 3, maxRetryAfterMs: 20_000 },
      compression: this.baseURL === JEV_BASE_URL ? undefined : false,
      fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
    });
    this.clientKey = k;
    return this.client;
  }

  /** answered requests and input tokens since the daemon started */
  readonly usage = { requests: 0, inputTokens: 0 };

  async ask(state: unknown, questions: Record<string, JudgeQuestion>, opts: { signal?: AbortSignal } = {}): Promise<Answers> {
    const size = JSON.stringify(state).length + JSON.stringify(questions).length;
    if (size > MAX_STATE_CHARS) throw new Error(`question too large for Jev (${Math.round(size / 1000)}k characters)`);
    try {
      // the SDK's own retries have no total budget: callers pass a signal with a deadline
      const r = await (await this.get()).systemOne({ model: JEV_MODEL, state: state as never, questions: questions as unknown as Questions }, { signal: opts.signal });
      this.usage.requests++;
      this.usage.inputTokens += Number((r.usage as { input_tokens?: number } | undefined)?.input_tokens ?? 0);
      return r.answers as unknown as Answers;
    } catch (e) {
      throw this.explain(e);
    }
  }

  async test(opts: { signal?: AbortSignal } = {}): Promise<string> {
    try {
      const models = await (await this.get()).models.list({ signal: opts.signal });
      const names = models.map((m) => m.name);
      return names.includes(JEV_MODEL) ? `key works · ${JEV_MODEL} available` : `key works, but ${JEV_MODEL} is not listed (${names.slice(0, 4).join(', ') || 'no models'})`;
    } catch (e) {
      throw this.explain(e);
    }
  }

  /** SDK errors → short messages without the key or request bodies. */
  private explain(e: unknown): Error {
    const k = this.key();
    const host = new URL(this.baseURL).host;
    if (!sdk) return new Error(redact((e as Error)?.message ?? String(e), k));
    const { APIConnectionError, APIError, APIUserAbortError, AuthenticationError, PermissionDeniedError, RateLimitError } = sdk;
    if (e instanceof APIUserAbortError) return Object.assign(new Error('interrupted'), { name: 'AbortError' });
    if (e instanceof AuthenticationError || e instanceof PermissionDeniedError) return new Error(`Jev rejected the key (${e.status}). Check it in the AI settings.`);
    if (e instanceof RateLimitError) return new Error('Jev is rate limiting requests; try again shortly.');
    if (e instanceof APIError) {
      const body = e.body as { error?: { message?: string }; message?: string; detail?: string } | string | undefined;
      const msg = typeof body === 'string' ? body : (body?.error?.message ?? body?.message ?? body?.detail ?? '');
      return new Error(redact(`Jev answered ${e.status}${msg ? `: ${String(msg).slice(0, 300)}` : ''}`, k));
    }
    if (e instanceof APIConnectionError) return new Error(redact(`Could not reach ${host}: ${e.message}`, k));
    return new Error(redact((e as Error)?.message ?? String(e), k));
  }
}
