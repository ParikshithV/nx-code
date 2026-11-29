import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ProviderId, ProviderInfo } from '@flocode/protocol';
import { VERSION, ensureHome, paths } from '../config.js';
import { truncateOutput, type Provider, type TurnInput } from './provider.js';

export interface OpenAiEndpoint {
  name: string;
  baseUrl: string;
  model: string;
  /** OpenRouter: also route to hosts that may keep or train on prompts */
  allowDataCollection?: boolean;
  apiKey?: string;
  /** why the key is unavailable, e.g. env var not set */
  missing?: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

const MAX_STEPS = 40;
const MAX_HISTORY_CHARS = 400_000;

export const isOpenRouter = (baseUrl: string) => {
  try {
    return /(^|\.)openrouter\.ai$/.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
};

/** Removes the key (and anything that looks like a bearer token) from text that may reach a client or a log. */
export function redact(text: string, key?: string): string {
  let t = text;
  if (key && key.length >= 8) t = t.split(key).join('[redacted]');
  return t.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]').replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, '[redacted]');
}

/**
 * OpenAI-compatible provider: Chat Completions with tool calling against any
 * endpoint that speaks that API. Graph tools come from the daemon's own MCP
 * endpoint, exactly as for Claude and Codex, so it has the same powers: read
 * the graph and code, highlight, propose edits; never write files.
 *
 * Key handling: the key is fetched from the daemon's AI manager for each
 * request, sent only in the Authorization header to the configured base URL
 * (https, or http on localhost), redirects are refused, and every error text is
 * redacted before it leaves this module. It is never put in an environment,
 * argv, a stored conversation, or an agent event.
 */
export class OpenAiProvider implements Provider {
  constructor(
    readonly id: ProviderId,
    private endpoint: () => OpenAiEndpoint | undefined,
  ) {}

  info(): ProviderInfo {
    const e = this.endpoint();
    if (!e) return { id: this.id, available: false, reason: 'This endpoint is no longer set up.' };
    if (e.missing) return { id: this.id, available: false, reason: e.missing };
    return { id: this.id, available: true };
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const e = this.endpoint();
    if (!e) throw new Error('No OpenAI-compatible endpoint set up.');
    if (e.missing) throw new Error(e.missing);
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': `flocode/${VERSION}` };
    if (e.apiKey) headers.authorization = `Bearer ${e.apiKey}`;
    const extra: Record<string, unknown> = {};
    if (isOpenRouter(e.baseUrl)) {
      // attribution by app name only (no referrer); real cost in the usage block;
      // and unless the user allowed it, only hosts that neither keep nor train on prompts
      headers['x-title'] = 'flocode';
      extra.usage = { include: true };
      if (!e.allowDataCollection) extra.provider = { data_collection: 'deny' };
    }
    let r: Response;
    try {
      r = await fetch(`${e.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: e.model, ...extra, ...body }),
        // never forward the Authorization header to another location
        redirect: 'error',
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(redact(`Could not reach ${new URL(e.baseUrl).host}: ${(err as Error).message}`, e.apiKey));
    }
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      let msg = text;
      try {
        msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text;
      } catch {}
      const hint =
        r.status === 401 || r.status === 403
          ? ' (check the API key)'
          : r.status === 402
            ? ' (out of credits: top up your account)'
            : r.status === 404
              ? isOpenRouter(e.baseUrl) && /data policy|no endpoints/i.test(msg)
                ? ' (no host for this model meets the privacy setting: allow data collection for this endpoint, or pick another model)'
                : ' (check the base URL and model)'
              : '';
      throw new Error(redact(`${new URL(e.baseUrl).host} answered ${r.status}${hint}: ${msg.slice(0, 500)}`, e.apiKey));
    }
    return r;
  }

  async complete(prompt: string, opts: { cwd: string; signal?: AbortSignal; model?: string }): Promise<string> {
    const r = await this.post(
      {
        messages: [
          { role: 'system', content: 'You explain source code precisely and briefly. Answer with the requested text only.' },
          { role: 'user', content: prompt },
        ],
      },
      opts.signal,
    );
    const j = (await r.json()) as { choices?: { message?: { content?: string } }[] };
    return (j.choices?.[0]?.message?.content ?? '').trim();
  }

  async runTurn(t: TurnInput): Promise<{ costUsd?: number }> {
    const threadId = t.resumeId ?? crypto.randomUUID();
    t.setResumeId(threadId);
    const history = loadThread(threadId) ?? [{ role: 'system', content: t.systemPrompt } as ChatMessage];
    history.push({ role: 'user', content: t.prompt });

    let cost: number | undefined;
    const mcp = new Client({ name: 'flocode-openai', version: VERSION });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(t.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${t.mcpToken}` } } }));
    try {
      const { tools } = await mcp.listTools();
      const fnTools = tools.map((x) => ({ type: 'function', function: { name: x.name, description: x.description ?? '', parameters: x.inputSchema } }));
      const names = new Set(tools.map((x) => x.name));
      const seen = new Map<string, number>();
      for (let step = 0; step < MAX_STEPS; step++) {
        const r = await this.post({ messages: trim(history), tools: fnTools, stream: true }, t.signal);
        const msg = await readStream(r, t.signal, (delta) => t.emit({ type: 'text', delta }), (c) => (cost = (cost ?? 0) + c));
        history.push(msg);
        if (!msg.tool_calls?.length) break;
        if (msg.content) t.emit({ type: 'text', delta: '\n\n' });
        for (const call of msg.tool_calls) {
          const args = parseArgs(call.function.arguments);
          t.emit({ type: 'tool_call', id: call.id, name: `nx.${call.function.name}`, input: args ?? call.function.arguments });
          let output: string;
          let isError = false;
          const sig = `${call.function.name}:${JSON.stringify(args)}`;
          seen.set(sig, (seen.get(sig) ?? 0) + 1);
          if (!names.has(call.function.name)) {
            output = `Error: there is no tool "${call.function.name}". Available: ${[...names].join(', ')}.`;
            isError = true;
          } else if (args === undefined) {
            output = 'Error: the arguments were not a valid JSON object. Call the tool again with a JSON object matching its schema.';
            isError = true;
          } else if (seen.get(sig)! > 2) {
            output = 'You already called this tool with exactly these arguments. Use the earlier result, try different arguments, or answer now.';
            isError = true;
          } else {
            try {
              const res = (await mcp.callTool({ name: call.function.name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean };
              output = (res.content ?? []).map((c) => c.text ?? `[${c.type}]`).join('\n');
              isError = !!res.isError;
            } catch (e) {
              output = `Error: ${(e as Error).message}`;
              isError = true;
            }
          }
          t.emit({ type: 'tool_result', id: call.id, output: truncateOutput(output), isError: isError || undefined });
          history.push({ role: 'tool', tool_call_id: call.id, content: output.slice(0, 30_000) });
        }
        if (step === MAX_STEPS - 1) t.emit({ type: 'text', delta: '\n\n(stopped: too many tool steps in one turn)' });
      }
    } finally {
      saveThread(threadId, history);
      await mcp.close().catch(() => {});
    }
    return { costUsd: cost };
  }
}

/**
 * Tool arguments as smaller models send them: sometimes fenced in ```json,
 * with trailing commas, or empty. Returns undefined if it is not an object.
 */
export function parseArgs(raw: string | undefined): Record<string, unknown> | undefined {
  const s = (raw ?? '').trim();
  if (!s) return {};
  const attempts = [s, s.replace(/^```(?:json)?\s*|\s*```$/g, ''), s.replace(/^```(?:json)?\s*|\s*```$/g, '').replace(/,\s*([}\]])/g, '$1')];
  for (const a of attempts) {
    try {
      const v = JSON.parse(a);
      if (typeof v === 'string') {
        const inner = JSON.parse(v); // double-encoded
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner;
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {}
  }
  return undefined;
}

/** Server-sent events from a streamed chat completion → one assistant message. */
async function readStream(r: Response, signal: AbortSignal, onText: (d: string) => void, onCost?: (usd: number) => void): Promise<ChatMessage> {
  const msg: ChatMessage = { role: 'assistant', content: '' };
  const calls: { id: string; name: string; args: string }[] = [];
  if (!r.body) throw new Error('empty response');
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const handle = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let j: {
      choices?: { delta?: { content?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[];
      usage?: { cost?: number };
    };
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    // OpenRouter reports the request's cost in the last chunk
    if (typeof j.usage?.cost === 'number' && Number.isFinite(j.usage.cost)) onCost?.(j.usage.cost);
    const d = j.choices?.[0]?.delta;
    if (!d) return;
    if (d.content) {
      msg.content += d.content;
      onText(d.content);
    }
    for (const tc of d.tool_calls ?? []) {
      const i = tc.index ?? calls.length;
      calls[i] ??= { id: '', name: '', args: '' };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].name += tc.function.name;
      if (tc.function?.arguments) calls[i].args += tc.function.arguments;
    }
  };
  for (;;) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      throw new Error('interrupted');
    }
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      handle(buf.slice(0, nl).replace(/\r$/, ''));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf) handle(buf);
  const tc = calls.filter((c) => c && c.name);
  if (tc.length) msg.tool_calls = tc.map((c, i) => ({ id: c.id || `call_${i}`, type: 'function', function: { name: c.name, arguments: c.args } }));
  if (!msg.content) msg.content = msg.tool_calls ? null : '';
  return msg;
}

/** keep the system prompt and the most recent messages within a size budget, without orphaning tool results */
function trim(h: ChatMessage[]): ChatMessage[] {
  let total = 0;
  let start = h.length;
  while (start > 1) {
    total += JSON.stringify(h[start - 1]).length;
    if (total > MAX_HISTORY_CHARS) break;
    start--;
  }
  while (start < h.length && h[start].role === 'tool') start++;
  return [h[0], ...h.slice(start)];
}

// conversations persist so sessions resume across daemon restarts (they hold code and answers, never the key)
const threadFile = (id: string) => path.join(paths.home, 'threads', `${id.replace(/[^a-zA-Z0-9-]/g, '')}.json`);

function loadThread(id: string): ChatMessage[] | undefined {
  try {
    return JSON.parse(fs.readFileSync(threadFile(id), 'utf8'));
  } catch {
    return undefined;
  }
}

function saveThread(id: string, h: ChatMessage[]) {
  ensureHome();
  fs.mkdirSync(path.dirname(threadFile(id)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(threadFile(id), JSON.stringify(h), { mode: 0o600 });
}
