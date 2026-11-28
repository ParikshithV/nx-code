import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { VERSION } from './config.js';
import { findCli } from './agent/provider.js';

/**
 * `flocode mcp --stdio`: the graph tools as a stdio MCP server, for Claude Code,
 * Codex or any MCP client to launch. It bridges to the daemon's HTTP endpoint
 * (starting the daemon if needed), so there is no URL or token to configure.
 * stdout carries the MCP protocol only; everything else goes to stderr.
 */
export async function runMcpStdio(url: string, token: string, projectId: string) {
  const upstream = new Client({ name: 'flocode-stdio', version: VERSION });
  try {
    await upstream.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/${projectId}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  } catch (e) {
    const msg = String((e as Error).message);
    process.stderr.write(`flocode: ${/403/.test(msg) ? 'MCP access is turned off in flocode (`flocode mcp on`), or the daemon runs with --no-ai.' : msg}\n`);
    process.exit(1);
  }
  const server = new Server({ name: 'flocode', version: VERSION }, { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => upstream.listTools());
  server.setRequestHandler(CallToolRequestSchema, async (req) => (await upstream.callTool(req.params)) as never);
  const transport = new StdioServerTransport();
  transport.onclose = () => void upstream.close().finally(() => process.exit(0));
  await server.connect(transport);
}

const MCP_INSTRUCTIONS =
  'flocode serves a graph of this codebase: files, functions, classes, HTTP routes, DB tables, env vars, external hosts, and the calls/requests/queries between them with the data passed. ' +
  'Start with graph_overview or graph_search, then node_inspect and flow_trace to answer "what calls this / what happens when…" without reading many files. ' +
  'ui_highlight shows nodes to the developer in flocode. Changes go through edit_propose and wait for the developer\'s approval.';

// ---------- install ----------

type McpClient = 'claude' | 'codex';

/** The command MCP clients should launch: absolute paths, so it works without flocode or node on their PATH. */
export function stdioCommand(self: string): string[] {
  return [process.execPath, fs.realpathSync(self), 'mcp', '--stdio'];
}

/**
 * `flocode mcp install`: register the stdio server with Claude Code (user scope)
 * and/or Codex (~/.codex/config.toml). Idempotent; prints what it changed.
 */
export function installMcp(self: string, which?: string): string[] {
  const cmd = stdioCommand(self);
  const out: string[] = [];
  const want = (c: McpClient) => !which || which === 'all' || which === c;
  const claude = findCli('claude', 'FLOCODE_CLAUDE_PATH');
  if (want('claude')) {
    if (!claude) out.push('Claude Code: `claude` not found — skipped.');
    else {
      try {
        execFileSync(claude, ['mcp', 'remove', '--scope', 'user', 'flocode'], { stdio: 'ignore' });
      } catch {}
      execFileSync(claude, ['mcp', 'add', '--scope', 'user', 'flocode', '--', ...cmd], { stdio: ['ignore', 'ignore', 'pipe'] });
      out.push('Claude Code: added MCP server "flocode" (user scope). In any project, `claude` now has the graph tools.');
    }
  }
  if (want('codex')) {
    const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
    const hasCodex = !!findCli('codex', 'FLOCODE_CODEX_PATH') || fs.existsSync(codexHome);
    if (!hasCodex && which !== 'codex') out.push('Codex: not found — skipped (use --client codex to write ~/.codex/config.toml anyway).');
    else {
      const file = path.join(codexHome, 'config.toml');
      fs.mkdirSync(codexHome, { recursive: true });
      const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const block = `[mcp_servers.flocode]\ncommand = ${JSON.stringify(cmd[0])}\nargs = [${cmd.slice(1).map((a) => JSON.stringify(a)).join(', ')}]\n`;
      const re = /^\[mcp_servers\.flocode\]\n(?:(?!\[)[^\n]*(?:\n|$))*/m; // the section, up to the next [header]
      const next = re.test(cur) ? cur.replace(re, block + '\n') : `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${cur ? '\n' : ''}${block}`;
      fs.writeFileSync(file, next);
      out.push(`Codex: wrote [mcp_servers.flocode] to ${file}.`);
    }
  }
  return out;
}
