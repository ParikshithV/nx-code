import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VERSION } from '../config.js';
import type { Hub } from '../hub.js';
import { FLOCODE_TOOLS } from './tools.js';

/**
 * Stateless MCP endpoint:  POST /mcp/<projectId>[/<sessionId>]
 * Authorization: Bearer <token>. The daemon's own agents use the internal MCP
 * token (allowed while AI is active); your own clients — `flocode mcp --stdio`
 * or an HTTP client with the user token — are allowed while MCP access is on.
 */
export async function handleMcp(hub: Hub, req: IncomingMessage, res: ServerResponse, parts: string[]) {
  const auth = req.headers.authorization ?? '';
  const url = new URL(req.url ?? '/', 'http://x');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token');
  if (token !== hub.mcpToken && token !== hub.token) {
    res.writeHead(401).end('unauthorized');
    return;
  }
  // flocode's own agents (mcpToken) follow the AI switch; your tools (user token) follow the MCP switch
  if (token === hub.mcpToken && !hub.ai.agents) {
    res.writeHead(403, { 'content-type': 'text/plain' }).end('AI is off in flocode.');
    return;
  }
  if (token === hub.token && !hub.ai.mcpOpen) {
    res.writeHead(403, { 'content-type': 'text/plain' }).end(
      hub.ai.locked ? 'MCP is closed: this flocode daemon runs with AI locked off (--no-ai).' : 'MCP access is turned off. Turn it on with `flocode mcp on`.',
    );
    return;
  }
  const [projectId, sessionId] = parts;
  const project = hub.projects.get(projectId ?? '');
  if (!project) {
    res.writeHead(404).end('unknown project');
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    res.writeHead(400).end('bad json');
    return;
  }

  const server = new McpServer({ name: 'flocode', version: VERSION });
  for (const t of FLOCODE_TOOLS) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.shape }, async (args: Record<string, unknown>) => {
      try {
        const text = await t.run({ hub, project, sessionId }, args ?? {});
        return { content: [{ type: 'text' as const, text }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: `Error: ${(e as Error).message}` }], isError: true };
      }
    });
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
