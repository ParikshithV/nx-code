#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NxClient, type ProjectInfo } from '@flocode/protocol';
import { DEFAULT_PORT, VERSION, ensureHome, getToken, paths, readDaemonFile } from './config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
/** The grammar WASM modules make V8's optimising tiers use gigabytes; the baseline compiler is enough. */
const V8_FLAGS = ['--liftoff-only'];

const HELP = `flocode ${VERSION} — see how a codebase works, from the terminal (web graph and AI optional)

Usage:
  flocode [dir]                  open dir (default: .) in the terminal UI — the main way in
  flocode web [dir]              print a link to the web graph (and open it when local)
  flocode connect <host> [dir]   work on a project on another machine over SSH (host = [user@]host)
  flocode mcp                    MCP status and how to use the graph from Claude Code / Codex
  flocode mcp install            register flocode with Claude Code and/or Codex (--client claude|codex)
  flocode mcp on | off           allow / block your own MCP clients
  flocode mcp --stdio [dir]      stdio MCP server (what Claude Code / Codex launch)
  flocode ai [setup | on | off]  AI setup and switch (nothing needs AI)
  flocode status | stop | serve | token

Options:
  --container | --ide      project mode (IDE mode, the default, runs nothing)
  --port <n>               daemon port (default ${DEFAULT_PORT})
  --host <addr>            bind address for serve (default 127.0.0.1)
  --url <u> --token <t>    use a daemon you reach directly (or FLOCODE_URL / FLOCODE_TOKEN); prefer \`connect\`
  --remote-cmd <cmd>       how to run flocode on the remote host (connect; default "flocode")
  --ssh "<args>"           extra ssh arguments (connect), e.g. --ssh "-p 2222 -i ~/.ssh/key"
  --web                    connect: keep the tunnel open and print the web link instead of the terminal UI
  --open                   web: also open the link in the browser
  --no-ai                  start the daemon with AI (and MCP) locked off (or FLOCODE_AI=off)
  --no-setup               don't offer AI setup on first run
`;

interface Args {
  cmd: string;
  pos: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = ['port', 'host', 'url', 'token', 'client', 'remote-cmd', 'ssh'];
const CMDS = ['tui', 'web', 'connect', 'serve', 'status', 'stop', 'mcp', 'token', 'help', 'ai', 'setup', 'handshake'];

function parse(argv: string[]): Args {
  const flags: Record<string, string | boolean> = {};
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) flags[k] = v;
      else if (VALUE_FLAGS.includes(k) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (a === '-h') flags.help = true;
    else if (a === '-v') flags.version = true;
    else pos.push(a);
  }
  if (pos[0] === 'setup') return { cmd: 'ai', pos: ['ai', 'setup'], flags };
  if (pos[0] && CMDS.includes(pos[0])) return { cmd: pos[0], pos, flags };
  return { cmd: 'open', pos: ['open', ...pos], flags };
}

async function health(url: string): Promise<{ ok: boolean; version?: string; pid?: number } | undefined> {
  try {
    const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return undefined;
    const j = (await r.json()) as { ok: boolean; name?: string; version?: string; pid?: number };
    return j.name === 'flocode' ? j : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the base URL of a running daemon, starting one in the background if needed. */
async function ensureDaemon(flags: Args['flags']): Promise<{ url: string; token: string }> {
  const remote = (flags.url as string) ?? process.env.FLOCODE_URL;
  if (remote) {
    const token = (flags.token as string) ?? process.env.FLOCODE_TOKEN;
    if (!token) throw new Error('--url needs --token (or FLOCODE_TOKEN). Run `flocode token` on the remote machine.');
    if (!(await health(remote.replace(/\/$/, '')))) throw new Error(`No flocode daemon answering at ${remote}`);
    return { url: remote.replace(/\/$/, ''), token };
  }
  ensureHome();
  const token = getToken();
  const df = readDaemonFile();
  if (df) {
    const url = `http://127.0.0.1:${df.port}`;
    const h = await health(url);
    if (h) {
      if (h.version !== VERSION) console.error(`note: daemon is version ${h.version}, this CLI is ${VERSION}. Run \`flocode stop\` to restart it.`);
      if (flags['no-ai']) console.error('note: the daemon is already running, so --no-ai has no effect. Use `flocode ai off`, or `flocode stop` and start again with --no-ai.');
      return { url, token };
    }
  }
  const port = String(flags.port ?? DEFAULT_PORT);
  const log = fs.openSync(paths.log, 'a');
  const child = spawn(process.execPath, [...V8_FLAGS, SELF, 'serve', '--port', port, ...(flags.host ? ['--host', String(flags.host)] : []), ...(flags['no-ai'] ? ['--no-ai'] : [])], {
    detached: true,
    stdio: ['ignore', log, log],
    env: process.env,
  });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const d = readDaemonFile();
    if (d && d.pid === child.pid) {
      const url = `http://127.0.0.1:${d.port}`;
      if (await health(url)) return { url, token };
    }
  }
  throw new Error(`The daemon did not start. See ${paths.log}`);
}

async function connect(flags: Args['flags']) {
  const { url, token } = await ensureDaemon(flags);
  const client = new NxClient({ url: url.replace(/^http/, 'ws') + '/rpc', token, reconnect: false });
  await client.connect();
  return { url, token, client };
}

async function openProject(client: NxClient, dir: string | undefined, flags: Args['flags']): Promise<ProjectInfo> {
  const remote = !!((flags.url as string) ?? process.env.FLOCODE_URL);
  const root = remote ? (dir ?? '.') : path.resolve(dir ?? '.');
  let p = await client.call('projects.add', { root });
  if (flags.container || flags.ide) {
    p = await client.call('projects.update', { projectId: p.id, settings: { mode: flags.container ? 'container' : 'ide' } });
  }
  return p;
}

/** First run in a terminal: offer AI setup once. Skipped for scripts, --no-setup and --no-ai; never required. */
async function maybeOnboard(client: NxClient, flags: Args['flags']) {
  if (flags['no-setup'] || flags['no-ai'] || !process.stdin.isTTY || !process.stdout.isTTY) return;
  const ai = await client.call('ai.get', {});
  if (ai.configured || ai.locked) return;
  const { runSetup } = await import('./setup.js');
  try {
    await runSetup(client, { firstRun: true });
  } catch (e) {
    console.error(`AI setup skipped: ${(e as Error).message}. flocode works without AI; run \`flocode ai setup\` later.`);
  }
}

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } catch {}
}

function webDir(): string | undefined {
  for (const d of [path.join(HERE, 'web'), path.join(HERE, '..', '..', 'web', 'dist')]) if (fs.existsSync(path.join(d, 'index.html'))) return d;
  return undefined;
}

/** Prints the web link (clickable in most terminals) with what's needed to reach it from here. */
async function printWebLink(client: NxClient, url: string, projectId: string, flags: Args['flags'], opts: { remote?: string } = {}) {
  const { path: p } = await client.call('web.link', { projectId });
  const link = `${url}${p}`;
  console.log(`  web graph: ${link}`);
  const { inSshSession, sshTunnelHint } = await import('./remote.js');
  const port = Number(new URL(url).port || 80);
  if (!opts.remote && inSshSession()) {
    console.log(`  this machine is remote — on your laptop run:  ${sshTunnelHint(port)}`);
    console.log(`  (or from your laptop, in one step:  flocode connect <this-host> <dir>)`);
  } else if (flags.open && !opts.remote) openBrowser(link);
  console.log('  the link works once and for 10 minutes; `flocode web` prints a fresh one.');
}

async function main() {
  const args = parse(process.argv.slice(2));
  const { flags, pos } = args;
  if (flags.version) return console.log(VERSION);
  if (flags.help || args.cmd === 'help') return console.log(HELP);

  switch (args.cmd) {
    case 'serve': {
      if (!V8_FLAGS.every((f) => process.execArgv.includes(f))) {
        // re-exec with the V8 flags the parsers need
        const child = spawn(process.execPath, [...V8_FLAGS, ...process.execArgv, SELF, ...process.argv.slice(2)], { stdio: 'inherit' });
        child.on('exit', (code) => process.exit(code ?? 0));
        for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
        return;
      }
      const { serve } = await import('./server.js');
      const host = String(flags.host ?? process.env.FLOCODE_HOST ?? '127.0.0.1');
      let port = Number(flags.port ?? process.env.FLOCODE_PORT ?? DEFAULT_PORT);
      let srv: Awaited<ReturnType<typeof serve>>;
      try {
        srv = await serve({ host, port, webDir: webDir(), noAi: !!flags['no-ai'] });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || flags.port) throw e;
        port = 0;
        srv = await serve({ host, port, webDir: webDir(), noAi: !!flags['no-ai'] });
      }
      console.log(`[flocode] ${VERSION} listening on http://${host}:${srv.hub.port} (pid ${process.pid})`);
      const { describeAi } = await import('./setup.js');
      console.log(`[flocode] AI: ${describeAi(srv.hub.ai.state())}`);
      if (host !== '127.0.0.1' && host !== 'localhost') console.log('[flocode] remote access is on: clients need the token from `flocode token`.');
      const stop = async () => {
        await srv.close();
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }
    case 'stop': {
      const df = readDaemonFile();
      if (!df || !(await health(`http://127.0.0.1:${df.port}`))) return console.log('flocode daemon is not running.');
      process.kill(df.pid, 'SIGTERM');
      return console.log(`Stopped flocode daemon (pid ${df.pid}).`);
    }
    case 'token':
      return console.log(getToken());
    case 'status': {
      const df = readDaemonFile();
      const h = df ? await health(`http://127.0.0.1:${df.port}`) : undefined;
      if (!df || !h) return console.log('flocode daemon is not running.');
      const { client } = await connect(flags);
      const info = await client.call('daemon.info', {});
      const projects = await client.call('projects.list', {});
      console.log(`daemon ${info.version}  http://127.0.0.1:${df.port}  pid ${df.pid}`);
      const { describeAi } = await import('./setup.js');
      console.log(`AI: ${describeAi(info.ai)}`);
      console.log(`MCP: ${describeMcp(info.mcp)}`);
      console.log(`containers: ${info.containerRuntime ?? 'none (install Docker or Podman for container mode)'}`);
      for (const p of projects) console.log(`  ${p.id}  ${p.root}  [${p.settings.mode}]  ${p.stats ? `${p.stats.files} files, ${p.stats.nodes} nodes` : p.indexing ? 'indexing…' : ''}`);
      client.close();
      return;
    }
    case 'ai': {
      const { client } = await connect(flags);
      const { describeAi, runSetup } = await import('./setup.js');
      try {
        const sub = pos[1] ?? 'status';
        if (sub === 'setup') {
          if (!process.stdin.isTTY) throw new Error('`flocode ai setup` needs an interactive terminal.');
          await runSetup(client);
        } else if (sub === 'on' || sub === 'off') await client.call('ai.setEnabled', { enabled: sub === 'on' });
        else if (sub !== 'status') throw new Error(`unknown: flocode ai ${sub} (use setup, on, off)`);
        console.log(`AI: ${describeAi(await client.call('ai.get', {}))}`);
      } finally {
        client.close();
      }
      return;
    }
    case 'mcp': {
      const sub = ['on', 'off', 'install', 'status'].includes(pos[1] ?? '') ? pos[1] : undefined;
      const dir = sub ? pos[2] : pos[1];
      if (flags.stdio) {
        // stdout is the protocol from here on: nothing else may print to it
        const { url, token, client } = await connect(flags);
        const p = await openProject(client, dir, flags);
        client.close();
        const { runMcpStdio } = await import('./mcp-stdio.js');
        await runMcpStdio(url, token, p.id);
        return;
      }
      if (sub === 'install') {
        const { installMcp } = await import('./mcp-stdio.js');
        for (const l of installMcp(SELF, flags.client as string | undefined)) console.log(l);
        console.log('The server starts flocode on demand and uses the project directory the client runs in.');
        return;
      }
      const { url, client } = await connect(flags);
      try {
        if (sub === 'on' || sub === 'off') await client.call('mcp.setEnabled', { enabled: sub === 'on' });
        const info = await client.call('daemon.info', {});
        console.log(`MCP: ${describeMcp(info.mcp)}\n`);
        const { stdioCommand } = await import('./mcp-stdio.js');
        console.log('Use the graph from your own agent:');
        console.log('  flocode mcp install             # registers with Claude Code and/or Codex (stdio, no token needed)');
        console.log(`  or add it by hand:              ${stdioCommand(SELF).map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
        if (dir || !sub) {
          const p = await openProject(client, dir, flags);
          console.log(`\nHTTP endpoint for ${p.root} (streamable HTTP, header "Authorization: Bearer <token>"; \`flocode token\` prints it):`);
          console.log(`  ${url}/mcp/${p.id}`);
        }
      } finally {
        client.close();
      }
      return;
    }
    case 'handshake': {
      // run on the remote machine by `flocode connect`; the last stdout line is the answer
      const { url, token, client } = await connect(flags);
      const p = await openProject(client, pos[1], flags);
      client.close();
      const hs = { flocode: 1, version: VERSION, port: Number(new URL(url).port), token, projectId: p.id, root: p.root, name: p.name };
      process.stdout.write(JSON.stringify(hs) + '\n');
      return;
    }
    case 'connect': {
      const host = pos[1];
      if (!host) throw new Error('usage: flocode connect [user@]host [dir]');
      const { connectRemote } = await import('./remote.js');
      const sess = await connectRemote(host, pos[2], {
        remoteCmd: flags['remote-cmd'] as string | undefined,
        sshArgs: typeof flags.ssh === 'string' ? flags.ssh.split(/\s+/).filter(Boolean) : undefined,
      });
      const cleanup = () => sess.close();
      process.on('exit', cleanup);
      if (sess.version !== VERSION) console.error(`note: ${host} runs flocode ${sess.version}, this machine ${VERSION}.`);
      const client = new NxClient({ url: sess.url.replace(/^http/, 'ws') + '/rpc', token: sess.token, reconnect: false });
      await client.connect();
      console.error(`connected: ${host}:${sess.root} (tunnel ${sess.url})`);
      if (flags.web) {
        await printWebLink(client, sess.url, sess.projectId, flags, { remote: host });
        console.log('  keeping the tunnel open — Ctrl+C to disconnect.');
        client.close();
        await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
        cleanup();
        return;
      }
      await maybeOnboard(client, flags);
      client.close();
      const { runTui } = await import('@flocode/tui');
      await runTui({ url: sess.url, token: sess.token, projectId: sess.projectId, remote: { host, root: sess.root } });
      cleanup();
      return;
    }
    case 'web': {
      const { url, client } = await connect(flags);
      const p = await openProject(client, pos[1], flags);
      console.log(`flocode: ${p.root} [${p.settings.mode} mode]`);
      await printWebLink(client, url, p.id, flags);
      client.close();
      return;
    }
    case 'tui':
    default: {
      const { url, token, client } = await connect(flags);
      const interactive = process.stdin.isTTY && process.stdout.isTTY;
      if (interactive) await maybeOnboard(client, flags);
      const p = await openProject(client, pos[1], flags);
      if (!interactive) {
        // scripts and pipes: no terminal UI, just say where things are
        console.log(`flocode: ${p.root} [${p.settings.mode} mode] — run it in a terminal for the terminal UI`);
        await printWebLink(client, url, p.id, { ...flags, 'no-open': true });
        client.close();
        return;
      }
      client.close();
      const { runTui } = await import('@flocode/tui');
      const { sshTunnelHint } = await import('./remote.js');
      const remoteUrl = !!((flags.url as string) ?? process.env.FLOCODE_URL);
      await runTui({ url, token, projectId: p.id, tunnelHint: remoteUrl ? undefined : sshTunnelHint(Number(new URL(url).port)), remote: remoteUrl ? { host: new URL(url).host, root: p.root } : undefined });
      return;
    }
  }
}

function describeMcp(m: { enabled: boolean; locked: boolean }): string {
  return m.locked ? 'closed (daemon runs with --no-ai)' : m.enabled ? 'on — your MCP clients can use the graph (`flocode mcp off` to block)' : 'off (`flocode mcp on`)';
}

main().catch((e) => {
  console.error(`flocode: ${(e as Error).message}`);
  process.exit(1);
});
