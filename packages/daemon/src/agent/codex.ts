import type { ProviderInfo } from '@flocode/protocol';
import { childEnv, findCli, truncateOutput, type Provider, type TurnInput } from './provider.js';

/* The Codex SDK is optional: flocode works without it. Typed loosely so the
 * daemon compiles whether or not `@openai/codex-sdk` is installed. */
interface CodexItem {
  id: string;
  type: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: { content?: { type: string; text?: string }[] } | null;
  error?: { message?: string } | null;
  status?: string;
  changes?: { path: string; kind: string }[];
  message?: string;
}
interface CodexEvent {
  type: string;
  thread_id?: string;
  item?: CodexItem;
  error?: { message?: string };
  message?: string;
}
interface CodexThread {
  id: string | null;
  runStreamed(input: string, opts?: { signal?: AbortSignal }): Promise<{ events: AsyncIterable<CodexEvent> }>;
}
interface CodexInstance {
  startThread(opts: Record<string, unknown>): CodexThread;
  resumeThread(id: string, opts: Record<string, unknown>): CodexThread;
}

const SDK_MODULE = '@openai/codex-sdk';

/**
 * Codex provider: the Codex SDK driving the `codex` CLI installed on this
 * machine (its own ChatGPT/API login). Runs read-only; edits go through the
 * nx edit_propose tool like every other agent.
 */
export class CodexProvider implements Provider {
  readonly id = 'codex' as const;
  private cli = findCli('codex', 'FLOCODE_CODEX_PATH');
  private sdk?: { Codex: new (opts: Record<string, unknown>) => CodexInstance } | null;

  private async loadSdk() {
    if (this.sdk === undefined) {
      try {
        this.sdk = (await import(SDK_MODULE as string)) as typeof this.sdk;
      } catch {
        this.sdk = null;
      }
    }
    return this.sdk;
  }

  info(): ProviderInfo {
    this.cli ??= findCli('codex', 'FLOCODE_CODEX_PATH');
    if (!this.cli) return { id: 'codex', available: false, reason: 'codex CLI not found. Install it (npm i -g @openai/codex) and log in, or set FLOCODE_CODEX_PATH.' };
    if (this.sdk === null) return { id: 'codex', available: false, cliPath: this.cli, reason: `Codex SDK missing: npm i -g ${SDK_MODULE} (next to flocode).` };
    return { id: 'codex', available: true, cliPath: this.cli };
  }

  private async instance(mcpUrl?: string, mcpToken?: string): Promise<CodexInstance> {
    const sdk = await this.loadSdk();
    const info = this.info();
    if (!info.available || !sdk) throw new Error(info.reason ?? 'codex unavailable');
    const config: Record<string, unknown> = {};
    const env = childEnv();
    if (mcpUrl) {
      config.mcp_servers = { nx: { url: mcpUrl, bearer_token_env_var: 'FLOCODE_MCP_TOKEN' } };
      env.FLOCODE_MCP_TOKEN = mcpToken ?? '';
    }
    return new sdk.Codex({ codexPathOverride: info.cliPath, config, env });
  }

  async runTurn(t: TurnInput): Promise<{ costUsd?: number }> {
    const codex = await this.instance(t.mcpUrl, t.mcpToken);
    const threadOpts = {
      workingDirectory: t.cwd,
      skipGitRepoCheck: true,
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      model: t.model,
    };
    const thread = t.resumeId ? codex.resumeThread(t.resumeId, threadOpts) : codex.startThread(threadOpts);
    // Codex has no separate system prompt channel per turn: prefix it on the first turn.
    const input = t.resumeId ? t.prompt : `${t.systemPrompt}\n\n---\n\n${t.prompt}`;
    const { events } = await thread.runStreamed(input, { signal: t.signal });
    const sentText = new Map<string, number>();
    for await (const ev of events) {
      if (ev.type === 'thread.started' && ev.thread_id) t.setResumeId(ev.thread_id);
      else if (ev.type === 'turn.failed') throw new Error(ev.error?.message ?? 'codex turn failed');
      else if (ev.type === 'error') throw new Error(ev.message ?? 'codex error');
      else if (ev.item && (ev.type === 'item.started' || ev.type === 'item.updated' || ev.type === 'item.completed')) {
        const it = ev.item;
        if (it.type === 'agent_message' && it.text) {
          const prev = sentText.get(it.id) ?? 0;
          if (prev === 0 && sentText.size > 0) t.emit({ type: 'text', delta: '\n\n' });
          if (it.text.length > prev) t.emit({ type: 'text', delta: it.text.slice(prev) });
          sentText.set(it.id, it.text.length);
        } else if (it.type === 'mcp_tool_call' || it.type === 'command_execution' || it.type === 'web_search') {
          const name = it.type === 'mcp_tool_call' ? `${it.server === 'nx' ? 'nx' : it.server}.${it.tool}` : it.type === 'web_search' ? 'web_search' : 'shell';
          if (ev.type === 'item.started') t.emit({ type: 'tool_call', id: it.id, name, input: it.arguments ?? it.command ?? {} });
          if (ev.type === 'item.completed') {
            const out =
              it.type === 'command_execution'
                ? `${it.aggregated_output ?? ''}${it.exit_code ? `\n(exit ${it.exit_code})` : ''}`
                : (it.result?.content ?? []).map((c) => c.text ?? `[${c.type}]`).join('\n') || it.error?.message || '';
            t.emit({ type: 'tool_result', id: it.id, output: truncateOutput(out), isError: !!it.error || (it.exit_code ?? 0) !== 0 || undefined });
          }
        }
      }
    }
    if (thread.id) t.setResumeId(thread.id);
    return {};
  }

  async complete(prompt: string, opts: { cwd: string; signal?: AbortSignal; model?: string }): Promise<string> {
    const codex = await this.instance();
    const thread = codex.startThread({ workingDirectory: opts.cwd, skipGitRepoCheck: true, sandboxMode: 'read-only', approvalPolicy: 'never', model: opts.model });
    const { events } = await thread.runStreamed(prompt, { signal: opts.signal });
    let text = '';
    for await (const ev of events) {
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') text = ev.item.text ?? text;
      if (ev.type === 'turn.failed') throw new Error(ev.error?.message ?? 'codex failed');
    }
    return text.trim();
  }

  /** Called once at startup so info() can report a missing SDK. */
  async probe() {
    await this.loadSdk();
  }
}
