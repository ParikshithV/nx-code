import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { NxClient } from '@flocode/protocol';

// isolated home + a tiny project, then the real server over WebSocket/HTTP
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-home-'));
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-proj-'));
process.env.FLOCODE_HOME = home;
fs.writeFileSync(path.join(proj, 'server.ts'), 'app.get("/hello", (req, res) => { res.send(greet(req.query.name)) })\nexport function greet(n: string) { return "hi " + n }\n');
fs.writeFileSync(path.join(proj, 'client.py'), 'import requests\ndef call():\n    return requests.get("http://localhost:3000/hello")\n');

let srv: Awaited<ReturnType<typeof import('../server.js').serve>>;
let client: NxClient;
let base: string;
let projectId: string;

before(async () => {
  const { serve } = await import('../server.js');
  srv = await serve({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${srv.hub.port}`;
  client = new NxClient({ url: `ws://127.0.0.1:${srv.hub.port}/rpc`, token: srv.hub.token, reconnect: false });
  await client.connect();
  projectId = (await client.call('projects.add', { root: proj })).id;
  for (let i = 0; i < 50; i++) {
    try {
      await client.call('graph.get', { projectId });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

after(async () => {
  client.close();
  fakeServer.close();
  await srv.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(proj, { recursive: true, force: true });
});

test('rejects connections without the token', async () => {
  const bad = new NxClient({ url: `ws://127.0.0.1:${srv.hub.port}/rpc`, token: 'nope', reconnect: false });
  await assert.rejects(bad.connect());
  const r = await fetch(`${base}/mcp/${projectId}`, { method: 'POST', body: '{}' });
  assert.equal(r.status, 401);
});

test('graph links the Python client to the TS handler', async () => {
  const g = await client.call('graph.get', { projectId });
  assert.ok(g.edges.some((e) => e.kind === 'http' && e.from === 'sym:client.py#call' && e.to === 'route:/hello'));
  assert.ok(g.edges.some((e) => e.kind === 'serves' && e.from === 'route:/hello'));
  const flow = await client.call('flow.trace', { projectId, nodeId: 'sym:client.py#call' });
  assert.ok(flow.nodeIds.includes('sym:server.ts#greet'), 'flow reaches greet through the route');
});

test('edit proposals: apply, conflict, and path safety', async () => {
  const hub = srv.hub;
  const p = hub.project(projectId);
  const e = p.proposeEdit({ path: 'server.ts', kind: 'replace', oldString: '"hi "', newString: '"hello "', reason: 'friendlier' });
  assert.match(e.diff, /\+export function greet\(n: string\) \{ return "hello " \+ n \}/);
  assert.equal(fs.readFileSync(path.join(proj, 'server.ts'), 'utf8').includes('"hello "'), false, 'nothing written before approval');
  assert.equal((await client.call('edits.approve', { editId: e.id })).status, 'applied');
  assert.ok(fs.readFileSync(path.join(proj, 'server.ts'), 'utf8').includes('"hello "'));

  const stale = p.proposeEdit({ path: 'server.ts', kind: 'replace', oldString: '"hello "', newString: '"hey "', reason: 'x' });
  fs.writeFileSync(path.join(proj, 'server.ts'), fs.readFileSync(path.join(proj, 'server.ts'), 'utf8').replace('"hello "', '"yo "'));
  assert.equal((await client.call('edits.approve', { editId: stale.id })).status, 'conflict');

  assert.throws(() => p.proposeEdit({ path: '../outside.txt', kind: 'create', newString: 'x', reason: 'x' }), /escapes/);
  await assert.rejects(client.call('file.read', { projectId, path: '.git/config' }));
});

// ---------- AI is optional ----------

/** A scripted OpenAI-compatible server that behaves like a small, sloppy model. */
const fake = { requests: [] as { auth?: string; body: any }[], script: [] as ((body: any) => object[] | { status: number; body: string })[] };
const fakeServer = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  fake.requests.push({ auth: req.headers.authorization, body });
  const step = fake.script.shift();
  const out = step ? step(body) : [{ content: 'done' }];
  if (!Array.isArray(out)) return void res.writeHead(out.status, { 'content-type': 'application/json' }).end(out.body);
  if (!body.stream) {
    const text = out.map((d: any) => d.content ?? '').join('');
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of out) res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
  res.end('data: [DONE]\n\n');
});
let fakeUrl = '';
const KEY = 'sk-test-abcdefghijklmnopqrstuvwxyz123456';

const mcpStatus = async () =>
  (
    await fetch(`${base}/mcp/${projectId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${srv.hub.mcpToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
  ).status;

test('without any AI setup the product works and nothing AI runs', async () => {
  const info = await client.call('daemon.info', {});
  assert.equal(info.ai.configured, false);
  assert.equal(info.ai.active, false);
  assert.deepEqual(info.ai.providers, []);
  // deterministic features
  assert.ok((await client.call('graph.search', { projectId, query: 'greet' })).length);
  assert.ok((await client.call('flow.trace', { projectId, nodeId: 'route:/hello' })).nodeIds.length > 1);
  const d = await client.call('node.inspect', { projectId, nodeId: 'sym:server.ts#greet' });
  assert.equal(d.summary, undefined);
  // AI features refuse clearly
  await assert.rejects(client.call('agent.start', { projectId }), /not set up/);
  await assert.rejects(client.call('node.summarize', { projectId, nodeId: 'sym:server.ts#greet' }), /not set up/);
  assert.equal(await mcpStatus(), 403);
  // no provider was even created (no CLI lookup, no SDK load)
  assert.deepEqual(srv.hub.ai.loadedProviders, []);
});

test('manual links work without AI; agent links hide while AI is off', async () => {
  const p = srv.hub.project(projectId);
  await client.call('graph.annotate', { projectId, from: 'sym:client.py#call', to: 'sym:server.ts#greet', label: 'via queue' });
  p.store.annotate('sym:server.ts#greet', 'route:/hello', 'agent guess', 'agent');
  await p.indexer.rebuild();
  const g = await client.call('graph.get', { projectId });
  const ann = g.edges.filter((e) => e.kind === 'annotated');
  assert.deepEqual(ann.map((e) => [e.from, e.source]), [['sym:client.py#call', 'user']]);
  await assert.rejects(client.call('graph.annotate', { projectId, from: 'sym:client.py#call', to: 'sym:client.py#call', label: 'x' }), /two different/);
});

test('API keys are stored privately and never leave the daemon', async () => {
  await new Promise<void>((r) => fakeServer.listen(0, '127.0.0.1', () => r()));
  fakeUrl = `http://127.0.0.1:${(fakeServer.address() as { port: number }).port}/v1`;
  // cleartext to a remote host is refused, and so is a key in the URL
  await assert.rejects(client.call('ai.configure', { providers: [], endpoints: [{ name: 'Fake', baseUrl: 'http://api.example.com/v1', model: 'm', apiKey: KEY }] }), /https/);
  await assert.rejects(client.call('ai.configure', { providers: [], endpoints: [{ name: 'Fake', baseUrl: `https://u:${KEY}@api.example.com/v1`, model: 'm' }] }), /not in the URL/);
  // a key from a non-loopback client is refused (plain ws:// would carry it over the network)
  await assert.rejects(srv.hub.dispatch('ai.configure', { providers: [], endpoints: [{ name: 'Fake', baseUrl: fakeUrl, model: 'tiny', apiKey: KEY }] }, { loopback: false }) as Promise<unknown>, /machine running flocode/);

  const st = await client.call('ai.configure', { providers: [], endpoints: [{ name: 'Fake', baseUrl: fakeUrl, model: 'tiny', apiKey: KEY }] });
  assert.equal(st.active, true);
  assert.equal(st.agents, true);
  assert.deepEqual(st.endpoints.map((e) => [e.id, e.name, e.hasKey]), [['ep:fake', 'Fake', true]]);
  assert.deepEqual(st.providers.map((p) => p.id), ['ep:fake']);
  for (const r of [st, await client.call('ai.get', {}), await client.call('daemon.info', {})]) assert.ok(!JSON.stringify(r).includes(KEY), 'key never in an RPC result');
  const secrets = path.join(home, 'secrets.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(secrets).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(home, 'config.json'), 'utf8').includes(KEY), 'config.json holds no key');

  // the key is sent to the endpoint; provider error text is redacted even if the server echoes it
  fake.script.push(() => ({ status: 401, body: JSON.stringify({ error: { message: `bad key ${KEY}` } }) }));
  const t = await client.call('ai.test', { provider: 'ep:fake' });
  assert.equal(t.ok, false);
  assert.match(t.message, /401.*check the API key/);
  assert.ok(!t.message.includes(KEY));
  assert.equal(fake.requests.at(-1)!.auth, `Bearer ${KEY}`);
  fake.script.push(() => [{ content: 'OK' }]);
  assert.equal((await client.call('ai.test', { provider: 'ep:fake' })).ok, true);
});

test('OpenAI-compatible agent copes with a small, sloppy model', async () => {
  // turn 1: fenced JSON with a trailing comma; turn 2: bare name + numeric string; turn 3: repeated call; turn 4: answer
  fake.script.push(() => [{ content: 'Let me look. ' }, { tool_calls: [{ index: 0, id: 'c1', function: { name: 'graph_search', arguments: '```json\n{"query": "greet",}\n```' } }] }]);
  fake.script.push(() => [{ tool_calls: [{ index: 0, id: 'c2', function: { name: 'flow_trace', arguments: '{"nodeId": "greet", "direction": "upstream", "depth": "4"}' } }] }]);
  fake.script.push(() => [{ tool_calls: [{ index: 0, id: 'c3', function: { name: 'no_such_tool', arguments: '{}' } }] }]);
  fake.script.push(() => [{ content: 'greet is reached from GET /hello.' }]);
  const s = await client.call('agent.start', { projectId });
  assert.equal(s.provider, 'ep:fake');
  await client.call('agent.send', { sessionId: s.id, text: 'who calls greet?' });
  let info = await client.call('agent.get', { sessionId: s.id });
  for (let i = 0; i < 100 && info.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 50));
    info = await client.call('agent.get', { sessionId: s.id });
  }
  assert.equal(info.status, 'idle', JSON.stringify(info.events.filter((e) => e.type === 'done')));
  const results = info.events.filter((e) => e.type === 'tool_result') as { output: string; isError?: boolean }[];
  assert.equal(results.length, 3);
  assert.match(results[0].output, /sym:server\.ts#greet/);
  assert.ok(!results[0].isError);
  assert.match(results[1].output, /route:\/hello|\/hello/, 'bare name resolved and "upstream" understood');
  assert.ok(!results[1].isError);
  assert.match(results[2].output, /no tool "no_such_tool"/);
  assert.ok(info.events.some((e) => e.type === 'text' && e.delta.includes('reached from GET /hello')));
  // the model received the tool schemas and the system prompt
  const first = fake.requests.find((r) => r.body.tools);
  assert.ok(first!.body.tools.some((t: any) => t.function.name === 'file_read'));
  assert.equal(first!.body.messages[0].role, 'system');
  assert.ok(!JSON.stringify(info).includes(KEY));
});

test('the AI switch turns every AI feature off and back on', async () => {
  const p = srv.hub.project(projectId);
  p.store.putSummary('sym:server.ts#greet', { text: 'cached', provider: 'openai', hash: 'x', createdAt: 1 });
  await client.call('ai.setEnabled', { enabled: false });
  assert.equal(await mcpStatus(), 403);
  await assert.rejects(client.call('agent.start', { projectId }), /switched off/);
  assert.equal((await client.call('node.inspect', { projectId, nodeId: 'sym:server.ts#greet' })).summary, undefined);
  await client.call('ai.setEnabled', { enabled: true });
  assert.equal(await mcpStatus(), 200);
  assert.ok((await client.call('node.inspect', { projectId, nodeId: 'sym:server.ts#greet' })).summary);
  // agent links come back with AI
  for (let i = 0; i < 40; i++) {
    const g = await client.call('graph.get', { projectId });
    if (g.edges.some((e) => e.kind === 'annotated' && e.source === 'agent')) break;
    await new Promise((r) => setTimeout(r, 50));
    if (i === 39) assert.fail('agent annotation did not come back');
  }
});

test('--no-ai locks AI off; removing a provider forgets its key', async () => {
  const { AiManager } = await import('../ai.js');
  const locked = new AiManager({ noAi: true });
  assert.equal(locked.state().locked, 'flag');
  assert.equal(locked.active, false);
  assert.throws(() => locked.setEnabled(true), /locked/);
  await client.call('ai.configure', { providers: [], endpoints: [{ id: 'ep:fake', name: 'Fake', baseUrl: fakeUrl.replace('127.0.0.1', 'localhost'), model: 'tiny' }] });
  assert.equal((await client.call('ai.get', {})).endpoints[0].hasKey, false, 'a stored key is not carried to a new host');
  await client.call('ai.configure', { providers: [], endpoints: [{ id: 'ep:fake', name: 'Fake', baseUrl: fakeUrl, model: 'tiny', apiKey: KEY }] });
  await client.call('ai.configure', { providers: [], endpoints: [] });
  assert.equal(fs.existsSync(path.join(home, 'secrets.json')), false);
  assert.equal((await client.call('ai.get', {})).active, false);
  // a key in an env var is used by the daemon but never handed to the claude/codex subprocesses
  process.env.FLOCODE_TEST_OPENAI_KEY = KEY;
  await client.call('ai.configure', { providers: [], endpoints: [{ name: 'Fake', baseUrl: fakeUrl, model: 'tiny', apiKeyEnv: 'FLOCODE_TEST_OPENAI_KEY' }] });
  const { childEnv } = await import('../agent/provider.js');
  assert.equal(childEnv().FLOCODE_TEST_OPENAI_KEY, undefined);
  fake.script.push(() => [{ content: 'OK' }]);
  assert.equal((await client.call('ai.test', { provider: 'ep:fake' })).ok, true);
  assert.equal(fake.requests.at(-1)!.auth, `Bearer ${KEY}`);
  // tools for the MCP test below
  await client.call('ai.configure', { providers: [], endpoints: [{ id: 'ep:fake', name: 'Fake', baseUrl: fakeUrl, model: 'tiny', apiKey: '' }] });
});

// ---------- terminal-first UX: MCP for your own tools, web links, stdio, remote ----------

const userMcpStatus = async () =>
  (
    await fetch(`${base}/mcp/${projectId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${srv.hub.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
  ).status;

test('MCP for your own tools has its own switch, independent of AI', async () => {
  await client.call('ai.setEnabled', { enabled: false });
  assert.equal(await mcpStatus(), 403, 'built-in agents follow the AI switch');
  assert.equal(await userMcpStatus(), 200, 'your MCP clients still get the graph with AI off');
  assert.deepEqual(await client.call('mcp.setEnabled', { enabled: false }), { enabled: false, locked: false });
  assert.equal(await userMcpStatus(), 403);
  await client.call('mcp.setEnabled', { enabled: true });
  assert.equal(await userMcpStatus(), 200);
  await client.call('ai.setEnabled', { enabled: true });
  const { AiManager } = await import('../ai.js');
  const locked = new AiManager({ noAi: true });
  assert.equal(locked.mcpOpen, false, '--no-ai closes MCP too');
  assert.throws(() => locked.setMcpEnabled(true), /locked/);
});

test('web links are short, single-use and carry what the terminal shows', async () => {
  const { path: p } = await client.call('web.link', { projectId, nodeId: 'sym:server.ts#greet', flow: 'up' });
  assert.match(p, /^\/#k=[A-Za-z0-9_-]{20,}$/);
  assert.ok(!p.includes(srv.hub.token));
  const redeem = (k: string) => fetch(`${base}/api/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ k }) });
  const k = p.slice('/#k='.length);
  const r = await redeem(k);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { token: srv.hub.token, project: projectId, node: 'sym:server.ts#greet', flow: 'up' });
  assert.equal((await redeem(k)).status, 404, 'single use');
  assert.equal((await redeem('nope')).status, 404);
});

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

test('flocode mcp --stdio bridges Claude Code / Codex to the graph', async () => {
  const child = spawn(process.execPath, [cli, 'mcp', '--stdio', proj, '--url', base, '--token', srv.hub.token], { env: { ...process.env, FLOCODE_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const send = (m: object) => child.stdin.write(JSON.stringify(m) + '\n');
  const reply = async (id: number) => {
    for (let i = 0; i < 100; i++) {
      const line = out.split('\n').find((l) => l.includes(`"id":${id}`));
      if (line) return JSON.parse(line);
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no reply ${id}: ${err}`);
  };
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  const init = await reply(1);
  assert.equal(init.result.serverInfo.name, 'flocode');
  assert.match(init.result.instructions, /graph_search/);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.ok((await reply(2)).result.tools.some((t: { name: string }) => t.name === 'flow_trace'));
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'graph_search', arguments: { query: 'greet' } } });
  assert.match((await reply(3)).result.content[0].text, /sym:server\.ts#greet/);
  for (const l of out.split('\n').filter(Boolean)) JSON.parse(l); // stdout carries only protocol
  child.kill();
});

test('flocode connect: handshake and tunnel over (fake) ssh', async () => {
  // stands in for ssh: runs the remote command locally, forwards -L ports, accepts -O
  const fake = path.join(home, 'fake-ssh.mjs');
  fs.writeFileSync(
    fake,
    `import net from 'node:net'; import { spawn } from 'node:child_process';
const a = process.argv.slice(2); let L, O, rest = [];
for (let i = 0; i < a.length; i++) { if (a[i] === '-o') i++; else if (a[i] === '-L') L = a[++i]; else if (a[i] === '-O') O = a[++i]; else if (a[i] === '-N') {} else rest.push(a[i]); }
if (O) process.exit(0);
if (L) { const [lp, h, rp] = L.split(':'); net.createServer((c) => { const u = net.connect(+rp, h); c.pipe(u).pipe(c); u.on('error', () => c.destroy()); c.on('error', () => u.destroy()); }).listen(+lp, '127.0.0.1'); }
else { const p = spawn('sh', ['-c', rest.slice(1).join(' ')], { stdio: 'inherit' }); p.on('exit', (c) => process.exit(c ?? 1)); }`,
  );
  const ssh = path.join(home, 'ssh');
  fs.writeFileSync(ssh, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  process.env.FLOCODE_SSH = ssh;
  const { connectRemote } = await import('../remote.js');
  const logs: string[] = [];
  const sess = await connectRemote('dev@box', proj, { remoteCmd: `${process.execPath} ${cli}`, log: (l) => logs.push(l) });
  try {
    assert.equal(sess.projectId, projectId);
    assert.equal(sess.root, proj);
    assert.match(sess.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const remote = new NxClient({ url: sess.url.replace(/^http/, 'ws') + '/rpc', token: sess.token, reconnect: false });
    await remote.connect();
    assert.ok((await remote.call('graph.search', { projectId, query: 'greet' })).length, 'graph reachable through the tunnel');
    remote.close();
  } finally {
    sess.close();
    delete process.env.FLOCODE_SSH;
  }
  await assert.rejects(connectRemote('-oProxyCommand=evil', proj), /Not an SSH destination/);
});

test('TUI views: commands and the flow pipeline', async () => {
  const { parseCommand, pipelineLines } = await import('@flocode/tui');
  assert.deepEqual(parseCommand('/trace up createUser'), { name: 'trace', raw: 'trace', args: ['up', 'createUser'] });
  assert.equal(parseCommand('s greet').name, 'search');
  assert.equal(parseCommand('/nope').name, undefined);
  const flow = await client.call('flow.trace', { projectId, nodeId: 'sym:client.py#call' });
  const { lines, starts, items } = pipelineLines(flow, 1, 80);
  assert.equal(starts.length, items.length);
  assert.equal(items[0].id, 'sym:client.py#call');
  assert.ok(lines.some((l) => /│ (HTTP|handler|calls)/.test(l.text)), 'connector names the edge:\n' + lines.map((l) => l.text).join('\n'));
  assert.ok(lines[starts[1] + 1].text.includes('▸'), 'selected step is marked');
  assert.ok(lines.every((l) => l.text.length <= 80));
});

test('MCP endpoint lists and runs graph tools', async () => {
  const call = async (body: unknown) =>
    (await fetch(`${base}/mcp/${projectId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${srv.hub.mcpToken}` },
      body: JSON.stringify(body),
    }).then((r) => r.json())) as { result: { tools?: { name: string }[]; content?: { text: string }[] } };
  await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  const tools = (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools!.map((t) => t.name);
  for (const t of ['graph_overview', 'graph_search', 'node_inspect', 'file_read', 'flow_trace', 'edit_propose', 'container_exec']) assert.ok(tools.includes(t), t);
  const r = await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'graph_search', arguments: { query: 'greet' } } });
  assert.match(r.result.content![0].text, /sym:server\.ts#greet/);
});

test('OTLP JSON ingest maps spans onto nodes', async () => {
  const info = await client.call('runtime.get', { projectId });
  const now = BigInt(Date.now()) * 1_000_000n;
  const body = {
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              { traceId: 't', spanId: 'a', name: 'GET /hello', startTimeUnixNano: String(now), endTimeUnixNano: String(now + 5_000_000n), attributes: [{ key: 'http.route', value: { stringValue: '/hello' } }] },
              { traceId: 't', spanId: 'b', parentSpanId: 'a', name: 'greet', startTimeUnixNano: String(now), endTimeUnixNano: String(now + 2_000_000n), attributes: [{ key: 'code.function', value: { stringValue: 'greet' } }] },
            ],
          },
        ],
      },
    ],
  };
  const r = await fetch(`${info.ingestUrl}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(r.status, 200);
  const rt = await client.call('runtime.get', { projectId });
  assert.equal(rt.nodes['route:/hello']?.count, 1);
  assert.equal(rt.nodes['sym:server.ts#greet']?.count, 1);
  assert.ok(rt.edges.some((e) => e.from === 'route:/hello' && e.to === 'sym:server.ts#greet'));
});

test('container mode reports a missing runtime clearly', async () => {
  const st = await client.call('container.status', { projectId });
  assert.ok(['unavailable', 'missing', 'stopped', 'running'].includes(st.state));
  if (st.state === 'unavailable') await assert.rejects(client.call('container.start', { projectId }), /Docker or Podman/);
});

// ---------- endpoints typed in, and Jev ----------

test('a v0.2 config (one OpenAI-compatible endpoint) migrates to a named endpoint', async () => {
  const cfgFile = path.join(home, 'config.json');
  const secFile = path.join(home, 'secrets.json');
  const keep = { cfg: fs.readFileSync(cfgFile, 'utf8'), sec: fs.existsSync(secFile) ? fs.readFileSync(secFile, 'utf8') : undefined };
  try {
    const all = JSON.parse(keep.cfg);
    all.ai = { configured: true, enabled: true, providers: ['openai', 'claude'], defaultProvider: 'openai', models: {}, openai: { baseUrl: 'https://openrouter.ai/api/v1', model: 'x/y' } };
    fs.writeFileSync(cfgFile, JSON.stringify(all));
    fs.writeFileSync(secFile, JSON.stringify({ openaiApiKey: KEY }), { mode: 0o600 });
    const { AiManager, normalizeProviderId } = await import('../ai.js');
    const st = new AiManager().state();
    assert.deepEqual(st.endpoints.map((e) => [e.id, e.name, e.model, e.hasKey]), [['ep:openai', 'OpenRouter', 'x/y', true]]);
    assert.deepEqual(st.providers.map((p) => p.id), ['ep:openai', 'claude']);
    assert.equal(st.defaultProvider, 'ep:openai');
    assert.equal(normalizeProviderId('openai'), 'ep:openai', 'old sessions resume on the migrated endpoint');
  } finally {
    fs.writeFileSync(cfgFile, keep.cfg);
    if (keep.sec === undefined) fs.rmSync(secFile, { force: true });
    else fs.writeFileSync(secFile, keep.sec);
  }
});

test('several endpoints at once; OpenRouter gets privacy routing, attribution and real cost', async () => {
  const realFetch = globalThis.fetch;
  const seen: { headers: Record<string, string>; body: any }[] = [];
  let status = 200;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://openrouter.ai/')) return realFetch(input, init);
    const body = JSON.parse(String(init?.body ?? '{}'));
    seen.push({ headers: init?.headers as Record<string, string>, body });
    if (status !== 200) return new Response(JSON.stringify({ error: { message: 'Insufficient credits' } }), { status });
    if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 });
    const sse = [
      ': OPENROUTER PROCESSING',
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'All good.' } }] })}`,
      `data: ${JSON.stringify({ choices: [], usage: { cost: 0.0123 } })}`,
      'data: [DONE]',
    ].join('\n\n');
    return new Response(sse + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const st = await client.call('ai.configure', {
      providers: [],
      endpoints: [
        { id: 'ep:fake', name: 'Fake', baseUrl: fakeUrl, model: 'tiny' },
        { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1/', model: 'some/model', apiKey: KEY },
      ],
    });
    assert.deepEqual(st.endpoints.map((e) => [e.id, e.baseUrl, e.hasKey]), [
      ['ep:fake', fakeUrl, false],
      ['ep:openrouter', 'https://openrouter.ai/api/v1', true],
    ]);
    const s = await client.call('agent.start', { projectId, provider: 'ep:openrouter' });
    await client.call('agent.send', { sessionId: s.id, text: 'hello' });
    let info = await client.call('agent.get', { sessionId: s.id });
    for (let i = 0; i < 100 && info.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      info = await client.call('agent.get', { sessionId: s.id });
    }
    const done = info.events.find((e) => e.type === 'done') as { costUsd?: number; error?: string };
    assert.equal(done.error, undefined);
    assert.equal(done.costUsd, 0.0123, 'cost from the usage block');
    assert.equal(seen[0].headers['x-title'], 'flocode');
    assert.equal(seen[0].headers.authorization, `Bearer ${KEY}`);
    assert.ok(!Object.keys(seen[0].headers).some((h) => /referer/i.test(h)), 'no referrer is sent');
    assert.deepEqual(seen[0].body.provider, { data_collection: 'deny' });
    assert.deepEqual(seen[0].body.usage, { include: true });
    // the fake endpoint is not OpenRouter: none of that is sent there
    fake.script.push(() => [{ content: 'OK' }]);
    await client.call('ai.test', { provider: 'ep:fake' });
    assert.equal(fake.requests.at(-1)!.body.provider, undefined);
    status = 402;
    assert.match((await client.call('ai.test', { provider: 'ep:openrouter' })).message, /402.*out of credits/);
  } finally {
    globalThis.fetch = realFetch;
    await client.call('ai.configure', { providers: [], endpoints: [{ id: 'ep:fake', name: 'Fake', baseUrl: fakeUrl, model: 'tiny' }] });
  }
  const sec = path.join(home, 'secrets.json');
  assert.ok(!fs.existsSync(sec) || !fs.readFileSync(sec, 'utf8').includes(KEY), 'a removed endpoint takes its key with it');
});

/** A scripted Jev (Typesafe System One) server. */
const JEV_KEY = 'ts-test-0123456789abcdefghijklmnop';
const jev = {
  requests: [] as { method?: string; url?: string; auth?: string; encoding?: string; body: any }[],
  redirect: false,
  noul: (instructions: string): number => (/authentication|authorization/.test(instructions) ? 0.9 : /writes users table/.test(instructions) ? 0.05 : /still describe/.test(instructions) ? 0.93 : 0.1),
};
const jevServer = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  jev.requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, encoding: req.headers['content-encoding'] as string | undefined, body });
  const json = (status: number, v: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
  if (jev.redirect) return void res.writeHead(307, { location: `${fakeUrl}/stolen` }).end();
  if (req.headers.authorization !== `Bearer ${JEV_KEY}`) return json(401, { error: { message: 'invalid api key' } });
  if (req.method === 'GET' && req.url === '/v1/models') return json(200, { models: [{ name: 'jev-1.14.0', description: 'test', release_date: '2026-01-01' }] });
  if (req.method === 'POST' && req.url === '/v1/systemone') {
    const answers: Record<string, unknown> = {};
    for (const [name, q] of Object.entries(body.questions as Record<string, any>)) {
      if (q.type === 'noul') answers[name] = { type: 'noul', noul: jev.noul(String(q.instructions)) };
      else {
        const labels = Object.keys(q.criteria);
        const probabilities = Object.fromEntries(labels.map((l, i) => [l, i === 0 ? 0.93 : 0.07 / (labels.length - 1)]));
        answers[name] = { type: 'choice', choice: labels[0], confidence: 0.93, probabilities };
      }
    }
    return json(200, { model: body.model, answers, usage: { input_tokens: 12, output_tokens: 0 } });
  }
  json(404, { error: { message: 'not found' } });
});

const until = async <T>(fn: () => Promise<T | undefined>, what: string, ms = 8000): Promise<T> => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

test('Jev: key entry, the SDK ignores stray TYPESAFE_* variables, and the key never leaves the daemon', async () => {
  await new Promise<void>((r) => jevServer.listen(0, '127.0.0.1', () => r()));
  process.env.FLOCODE_JEV_BASE_URL = `http://127.0.0.1:${(jevServer.address() as { port: number }).port}`;
  // what the SDK would otherwise pick up from the environment
  process.env.TYPESAFE_API_KEY = 'ts-wrong-key-from-the-environment';
  process.env.TYPESAFE_BASE_URL = 'https://example.invalid';
  process.env.TYPESAFE_DEFAULT_MODEL = 'jev-latest';

  await assert.rejects(srv.hub.dispatch('ai.configure', { providers: [], jevKey: JEV_KEY }, { loopback: false }) as Promise<unknown>, /machine running flocode/);
  const st = await client.call('ai.configure', { providers: [], jevKey: JEV_KEY });
  assert.deepEqual(st.judge, { configured: true, active: true, model: 'jev-1.14.0' });
  assert.deepEqual(st.endpoints.map((e) => e.id), ['ep:fake'], 'endpoints are kept when the list is omitted');
  for (const r of [st, await client.call('ai.get', {}), await client.call('daemon.info', {})]) assert.ok(!JSON.stringify(r).includes(JEV_KEY));
  assert.ok(!fs.readFileSync(path.join(home, 'config.json'), 'utf8').includes(JEV_KEY));
  assert.ok(fs.readFileSync(path.join(home, 'secrets.json'), 'utf8').includes(JEV_KEY));

  const t = await client.call('ai.testJudge', {});
  assert.equal(t.ok, true, t.message);
  assert.match(t.message, /jev-1\.14\.0 available/);
  const r = jev.requests.at(-1)!;
  assert.equal(r.url, '/v1/models');
  assert.equal(r.auth, `Bearer ${JEV_KEY}`, 'the stored key, not TYPESAFE_API_KEY');
});

test('Jev reviews proposed edits and checks explanations', async () => {
  const p = srv.hub.project(projectId);
  fs.writeFileSync(path.join(proj, 'hello.ts'), 'export function hello(n: string) {\n  return "hi " + n\n}\n');
  const e = p.proposeEdit({ path: 'hello.ts', kind: 'replace', oldString: 'return "hi " + n', newString: 'return "hi " + n + process.env.SECRET_TOKEN', reason: 'greet more warmly' });
  const reviewed = await until(async () => (await client.call('edits.list', { projectId })).find((x) => x.id === e.id && x.review), 'an edit review');
  assert.equal(reviewed.review!.model, 'jev-1.14.0');
  assert.deepEqual(reviewed.review!.checks.filter((c) => c.p >= 0.5).map((c) => c.id), ['security']);
  const sent = jev.requests.find((x) => x.url === '/v1/systemone' && x.body.state?.diff);
  assert.equal(sent!.body.model, 'jev-1.14.0', 'pinned model, not TYPESAFE_DEFAULT_MODEL');
  assert.equal(sent!.encoding, undefined, 'no zstd to a host other than api.typesafe.ai');
  assert.match(sent!.body.state.reason, /greet more warmly/);
  // the same diff again is answered from the cache
  const before = jev.requests.length;
  await client.call('edits.review', { editId: e.id });
  assert.equal(jev.requests.length, before);
  await client.call('edits.reject', { editId: e.id });

  // explanation: the claimed effect the code does not support is flagged
  const nodeId = 'sym:server.ts#greet';
  fake.script.push(() => [{ content: JSON.stringify({ gist: 'Greets someone by name.', steps: ['return `hi ` + n'], input: 'a name', output: 'a greeting', effects: ['writes users table'], watch: [] }) }]);
  const s = await client.call('node.summarize', { projectId, nodeId, force: true });
  assert.deepEqual(s.check?.unsupported, ['writes users table']);
  assert.deepEqual((await client.call('node.inspect', { projectId, nodeId })).summary?.check?.unsupported, ['writes users table']);
  // the code "changed": Jev says the explanation still holds, so no new completion is bought
  p.store.putSummary(nodeId, { ...s, hash: 'older-code' });
  const calls = fake.requests.length;
  const kept = await client.call('node.summarize', { projectId, nodeId });
  assert.equal(fake.requests.length, calls, 'no request to the agent endpoint');
  assert.equal(kept.text, s.text);
  assert.ok(kept.check?.revalidatedAt);
  assert.equal((await client.call('node.inspect', { projectId, nodeId })).summary?.stale, undefined);
});

test('Jev resolves ambiguous calls; per-project opt-out and the AI switch remove its edges', async () => {
  fs.writeFileSync(path.join(proj, 'fa.ts'), 'export function fmt(x: string) { return x.trim() }\n');
  fs.writeFileSync(path.join(proj, 'fb.ts'), 'export function fmt(x: number) { return x.toFixed(2) }\n');
  fs.writeFileSync(path.join(proj, 'use.ts'), "import { fmt } from './fa'\nimport * as fb from './fb'\nexport function show(v: string) {\n  return fmt(v)\n}\n");
  const p = srv.hub.project(projectId);
  await p.indexer.rebuild();
  const show = 'sym:use.ts#show';
  const callsFrom = async () => (await client.call('graph.get', { projectId })).edges.filter((e) => e.kind === 'calls' && e.from === show);
  const judged = await until(async () => {
    const es = await callsFrom();
    return es.some((e) => e.judged) ? es : undefined;
  }, 'Jev-judged call edges');
  assert.deepEqual(judged.map((e) => [e.to, e.confidence, e.judged]), [['sym:fa.ts#fmt', 0.93, true]], 'the unlikely candidate is dropped');
  const sites = await client.call('judge.calls', { projectId });
  const site = sites.find((x) => x.from === show)!;
  assert.deepEqual(site.candidates, ['sym:fa.ts#fmt', 'sym:fb.ts#fmt']);
  assert.equal(site.probabilities?.['sym:fa.ts#fmt'], 0.93);
  assert.equal(p.describe().judge?.judged, sites.filter((x) => x.probabilities).length);

  // opt out for this project: back to the static guess, no network
  await client.call('projects.update', { projectId, settings: { judge: false } });
  const plain = await until(async () => {
    const es = await callsFrom();
    return es.length === 2 && !es.some((e) => e.judged) ? es : undefined;
  }, 'static call edges');
  assert.deepEqual(plain.map((e) => e.confidence), [0.5, 0.5]);
  assert.equal(p.describe().judge, undefined);
  await client.call('projects.update', { projectId, settings: { judge: true } });
  await until(async () => ((await callsFrom()).some((e) => e.judged) ? true : undefined), 'judged edges again (from the cache)');

  // AI off: no Jev edges, no reviews, judge inactive
  const asked = jev.requests.length;
  await client.call('ai.setEnabled', { enabled: false });
  await until(async () => ((await callsFrom()).length === 2 ? true : undefined), 'judged edges to go');
  assert.ok((await client.call('edits.list', { projectId })).every((x) => !x.review));
  assert.equal((await client.call('ai.get', {})).judge.active, false);
  await assert.rejects(client.call('judge.calls', { projectId }), /not on/);
  assert.equal(jev.requests.length, asked, 'nothing sent while AI is off');
  await client.call('ai.setEnabled', { enabled: true });
  assert.ok((await client.call('edits.list', { projectId })).some((x) => x.review));
});

test('Jev: role tags, hidden links, runtime span matching, phrase search and question routing', async () => {
  fs.writeFileSync(path.join(proj, 'bus.ts'), "export function publishOrder(bus: any) {\n  bus.emit('order.created', { id: 1 })\n}\n");
  fs.writeFileSync(path.join(proj, 'worker.ts'), "export function startWorker(bus: any) {\n  bus.on('order.created', (o: any) => o)\n}\n");
  const p = srv.hub.project(projectId);
  await p.indexer.rebuild();

  // roles: every function, class and code file gets one (the fake always picks the first role)
  const roles = await until(async () => {
    const r = await client.call('judge.roles', { projectId });
    return r['sym:bus.ts#publishOrder'] && r['file:worker.ts'] ? r : undefined;
  }, 'role tags');
  assert.deepEqual(roles['sym:bus.ts#publishOrder'], { id: 'entry', p: 0.93 });
  assert.equal((await client.call('node.inspect', { projectId, nodeId: 'sym:bus.ts#publishOrder' })).role?.id, 'entry');

  // hidden links: emit('order.created') / on('order.created') have no static edge; Jev says they're connected
  const sugg = await until(async () => {
    const list = await client.call('judge.suggestions', { projectId });
    return list.find((x) => x.value === 'order.created');
  }, 'a suggested link');
  assert.deepEqual([sugg.from, sugg.to, sugg.p], ['sym:bus.ts#publishOrder', 'sym:worker.ts#startWorker', 0.93]);
  assert.ok((await client.call('node.inspect', { projectId, nodeId: 'sym:worker.ts#startWorker' })).suggestions?.some((x) => x.key === sugg.key));
  await until(async () => (p.describe().judge?.running === false && p.describe().judge?.phase === undefined ? true : undefined), 'the pass to finish');
  assert.ok((p.describe().judge?.suggestions ?? 0) >= 1);
  await client.call('judge.dismiss', { projectId, key: sugg.key });
  assert.ok(!(await client.call('judge.suggestions', { projectId })).some((x) => x.key === sugg.key), 'dismissed for good');

  // runtime: a span named fmt with no file matches two functions; Jev picks one and the waiting span is counted
  const info = await client.call('runtime.get', { projectId });
  const now = BigInt(Date.now()) * 1_000_000n;
  const span = { traceId: 't2', spanId: 'f1', name: 'fmt', startTimeUnixNano: String(now), endTimeUnixNano: String(now + 1_000_000n), attributes: [{ key: 'code.function', value: { stringValue: 'fmt' } }] };
  await fetch(`${info.ingestUrl}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }) });
  const rt = await until(async () => {
    const r = await client.call('runtime.get', { projectId });
    return r.nodes['sym:fa.ts#fmt'] ? r : undefined;
  }, 'the ambiguous span to be resolved');
  assert.equal(rt.nodes['sym:fa.ts#fmt'].count, 1);
  assert.equal(rt.nodes['sym:fb.ts#fmt'], undefined);

  // phrase search: candidates re-ranked by Jev; a single word stays plain search
  const ranked = await client.call('graph.smartSearch', { projectId, query: 'fmt helper for strings' });
  assert.equal(ranked.ranked, true);
  assert.equal(ranked.scores?.[ranked.nodes[0].id], 0.93);
  assert.equal((await client.call('graph.smartSearch', { projectId, query: 'fmt' })).ranked, false);

  // routing: what kind of request, and where in the code
  const route = await p.routeQuestion('where is fmt called from?', AbortSignal.timeout(5000));
  assert.equal(route?.intent, 'lookup');

  // AI off: no roles, suggestions or ranking
  const asked = jev.requests.length;
  await client.call('ai.setEnabled', { enabled: false });
  assert.deepEqual(await client.call('judge.roles', { projectId }), {});
  assert.equal((await client.call('node.inspect', { projectId, nodeId: 'sym:bus.ts#publishOrder' })).role, undefined);
  assert.equal((await client.call('graph.smartSearch', { projectId, query: 'fmt helper for strings' })).ranked, false);
  assert.equal(jev.requests.length, asked, 'nothing sent while AI is off');
  await client.call('ai.setEnabled', { enabled: true });
  for (const f of ['bus.ts', 'worker.ts']) fs.rmSync(path.join(proj, f));
});

test('Jev: redirects are refused so the key is never forwarded; removing the key turns Jev off', async () => {
  jev.redirect = true;
  const r = await client.call('ai.testJudge', {});
  jev.redirect = false;
  assert.equal(r.ok, false);
  assert.match(r.message, /Could not reach/);
  assert.ok(!r.message.includes(JEV_KEY));
  assert.ok(!fake.requests.some((x) => x.auth?.includes(JEV_KEY)), 'the redirect target never saw the key');
  const st = await client.call('ai.configure', { providers: [], jevKey: '' });
  assert.deepEqual(st.judge, { configured: false, active: false, model: 'jev-1.14.0' });
  assert.equal(srv.hub.project(projectId).describe().judge, undefined);
  for (const f of ['fa.ts', 'fb.ts', 'use.ts', 'hello.ts']) fs.rmSync(path.join(proj, f));
  delete process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_BASE_URL;
  delete process.env.TYPESAFE_DEFAULT_MODEL;
  jevServer.close();
});
