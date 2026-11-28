import { query, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ProviderInfo } from '@flocode/protocol';
import { VERSION } from '../config.js';
import { childEnv, findCli, truncateOutput, type Provider, type TurnInput } from './provider.js';

/** Built-in Claude Code tools the agent keeps: reading and research only. Writes go through edit_propose. */
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'TodoWrite'];

/**
 * Claude provider: the Claude Agent SDK driving the `claude` CLI installed on
 * this machine, so it uses whatever login that CLI already has.
 */
export class ClaudeProvider implements Provider {
  readonly id = 'claude' as const;
  private cli = findCli('claude', 'FLOCODE_CLAUDE_PATH');

  info(): ProviderInfo {
    this.cli ??= findCli('claude', 'FLOCODE_CLAUDE_PATH');
    return this.cli
      ? { id: 'claude', available: true, cliPath: this.cli }
      : { id: 'claude', available: false, reason: 'claude CLI not found. Install Claude Code (https://claude.com/claude-code) or set FLOCODE_CLAUDE_PATH.' };
  }

  private baseOptions(cwd: string, abortController: AbortController, model?: string): Options {
    const info = this.info();
    if (!info.available) throw new Error(info.reason);
    return {
      cwd,
      pathToClaudeCodeExecutable: info.cliPath,
      abortController,
      model,
      env: childEnv({ CLAUDE_AGENT_SDK_CLIENT_APP: `flocode/${VERSION}` }),
    };
  }

  async runTurn(t: TurnInput): Promise<{ costUsd?: number }> {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    t.signal.addEventListener('abort', onAbort);
    const q = query({
      prompt: t.prompt,
      options: {
        ...this.baseOptions(t.cwd, ac, t.model),
        resume: t.resumeId,
        includePartialMessages: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: t.systemPrompt },
        settingSources: ['project'],
        tools: READ_TOOLS,
        allowedTools: [...READ_TOOLS, 'mcp__nx'],
        permissionMode: 'dontAsk',
        mcpServers: { nx: { type: 'http', url: t.mcpUrl, headers: { Authorization: `Bearer ${t.mcpToken}` } } },
        mcpServersDelivery: 'initialize',
      },
    });
    let cost: number | undefined;
    let wroteText = false;
    try {
      for await (const m of q as AsyncIterable<SDKMessage>) {
        if (m.type === 'system' && m.subtype === 'init') {
          t.setResumeId(m.session_id);
        } else if (m.type === 'stream_event') {
          if (m.parent_tool_use_id) continue;
          const ev = m.event;
          if (ev.type === 'content_block_start' && ev.content_block.type === 'text' && wroteText) t.emit({ type: 'text', delta: '\n\n' });
          if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
            wroteText = true;
            t.emit({ type: 'text', delta: ev.delta.text });
          }
        } else if (m.type === 'assistant') {
          if (m.parent_tool_use_id) continue;
          for (const b of m.message.content) {
            if (b.type === 'tool_use') t.emit({ type: 'tool_call', id: b.id, name: b.name.replace(/^mcp__nx__/, 'nx.'), input: b.input });
          }
        } else if (m.type === 'user') {
          if (m.parent_tool_use_id) continue;
          const content = m.message.content;
          if (!Array.isArray(content)) continue;
          for (const b of content) {
            if (b.type !== 'tool_result') continue;
            const out =
              typeof b.content === 'string'
                ? b.content
                : (b.content ?? []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
            t.emit({ type: 'tool_result', id: b.tool_use_id, output: truncateOutput(out), isError: b.is_error ?? undefined });
          }
        } else if (m.type === 'result') {
          cost = m.total_cost_usd;
          if (m.subtype !== 'success') throw new Error(`claude: ${m.subtype}`);
        }
      }
    } finally {
      t.signal.removeEventListener('abort', onAbort);
    }
    return { costUsd: cost };
  }

  async complete(prompt: string, opts: { cwd: string; signal?: AbortSignal; model?: string }): Promise<string> {
    const ac = new AbortController();
    opts.signal?.addEventListener('abort', () => ac.abort());
    const q = query({
      prompt,
      options: {
        ...this.baseOptions(opts.cwd, ac, opts.model),
        systemPrompt: 'You explain source code precisely and briefly. Answer with the requested text only.',
        settingSources: [],
        tools: [],
        maxTurns: 1,
        permissionMode: 'dontAsk',
      },
    });
    let text = '';
    for await (const m of q as AsyncIterable<SDKMessage>) {
      if (m.type === 'assistant') for (const b of m.message.content) if (b.type === 'text') text += b.text;
      if (m.type === 'result' && m.subtype === 'success' && !text) text = m.result;
    }
    return text.trim();
  }
}
