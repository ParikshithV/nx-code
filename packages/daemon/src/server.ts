import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { RpcError } from '@nx-code/protocol';
import { handleMcp } from './agent/mcp.js';
import { VERSION, ensureHome, paths, type DaemonFile } from './config.js';
import { Hub } from './hub.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
};

export interface ServeOptions {
  host: string;
  port: number;
  webDir?: string;
  /** lock AI off for this daemon (--no-ai) */
  noAi?: boolean;
}

/** Starts the daemon: HTTP (web app, MCP, OTLP ingest) + WebSocket JSON-RPC on one port. */
export async function serve(opts: ServeOptions): Promise<{ hub: Hub; close(): Promise<void> }> {
  ensureHome();
  const hub = new Hub({ noAi: opts.noAi });
  const webDir = opts.webDir && fs.existsSync(path.join(opts.webDir, 'index.html')) ? opts.webDir : undefined;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (parts[0] === 'api' && parts[1] === 'health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, name: 'nx-code', version: VERSION, pid: process.pid }));
        return;
      }
      if (parts[0] === 'api' && parts[1] === 'redeem' && req.method === 'POST') {
        // one-time web link code → token (links shown in terminals never carry the token)
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        let code = '';
        try {
          code = String((JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { k?: string }).k ?? '');
        } catch {}
        const r = code ? hub.redeemLinkCode(code) : undefined;
        res.writeHead(r ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(r ?? { error: 'link expired or already used' }));
        return;
      }
      if (parts[0] === 'mcp') {
        await handleMcp(hub, req, res, parts.slice(1));
        return;
      }
      if (parts[0] === 'otlp') {
        // POST /otlp/<ingestToken>/<projectId>/v1/traces  (OTLP/HTTP JSON)
        const [, tok, projectId] = parts;
        if (tok !== hub.ingestToken) return void res.writeHead(401).end();
        const project = hub.projects.get(projectId ?? '');
        if (!project) return void res.writeHead(404).end();
        if (parts.slice(3).join('/') !== 'v1/traces') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        if (!String(req.headers['content-type'] ?? '').includes('json')) {
          return void res.writeHead(415, { 'content-type': 'text/plain' }).end('nx-code accepts OTLP/HTTP JSON (set OTEL_EXPORTER_OTLP_PROTOCOL=http/json)');
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const n = project.runtime.ingest(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'), hubIndex(project));
        if (n) hub.notify('runtime.updated', { projectId: project.id });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      if (!webDir) {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('nx-code daemon is running, but the web app was not built (npm run build).');
        return;
      }
      let file = path.join(webDir, path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
      if (!file.startsWith(webDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(webDir, 'index.html');
      const ext = path.extname(file);
      res.writeHead(200, {
        'content-type': MIME[ext] ?? 'application/octet-stream',
        'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String((e as Error).message));
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/rpc' || url.searchParams.get('token') !== hub.token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    // SSH tunnels arrive on loopback too; plain remote connections (--host 0.0.0.0) do not
    const ra = req.socket.remoteAddress ?? '';
    const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    wss.handleUpgrade(req, socket, head, (ws) => {
      hub.clients.add(ws);
      ws.on('close', () => hub.clients.delete(ws));
      ws.on('message', async (raw) => {
        let msg: { id?: number; method?: string; params?: unknown };
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (typeof msg.id !== 'number' || !msg.method) return;
        try {
          const result = await hub.dispatch(msg.method, msg.params, { loopback });
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: result ?? null }));
        } catch (e) {
          const code = e instanceof RpcError ? e.code : -32000;
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message: (e as Error).message } }));
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => resolve());
  });
  const addr = server.address();
  hub.port = typeof addr === 'object' && addr ? addr.port : opts.port;
  hub.host = opts.host;
  const df: DaemonFile = { pid: process.pid, port: hub.port, host: opts.host, version: VERSION, startedAt: Date.now() };
  fs.writeFileSync(paths.daemon, JSON.stringify(df));
  hub.startAll();

  return {
    hub,
    async close() {
      await hub.shutdown();
      for (const c of hub.clients) c.terminate();
      await new Promise<void>((r) => server.close(() => r()));
      try {
        const cur = JSON.parse(fs.readFileSync(paths.daemon, 'utf8')) as DaemonFile;
        if (cur.pid === process.pid) fs.unlinkSync(paths.daemon);
      } catch {}
    },
  };
}

function hubIndex(p: { index: unknown }) {
  try {
    return p.index as import('./query.js').GraphIndex;
  } catch {
    return undefined;
  }
}
