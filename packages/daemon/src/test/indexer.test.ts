import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractFile } from '../indexer/extract.js';
import { link, normalizeRoute } from '../indexer/link.js';
import type { FileFacts } from '../indexer/extract.js';

async function facts(files: Record<string, string>): Promise<FileFacts[]> {
  const out: FileFacts[] = [];
  for (const [p, src] of Object.entries(files)) {
    const f = await extractFile(p, src, 'h');
    assert.ok(f, `no parser for ${p}`);
    out.push(f);
  }
  return out;
}

const edge = (g: ReturnType<typeof link>, kind: string, from: string, to: string) => g.edges.some((e) => e.kind === kind && e.from === from && e.to === to);

test('normalizeRoute unifies framework param syntax', () => {
  for (const p of ['/users/:id', '/users/{id}', '/users/<int:id>', '/users/[id]', '/users/{*}', '/users/*', '/users/:id/']) {
    assert.equal(normalizeRoute(p), '/users/*', p);
  }
  assert.equal(normalizeRoute('/a/b?x=1'), '/a/b');
  assert.equal(normalizeRoute('{*}/api/x'), '/api/x');
});

test('definitions, methods, signatures across languages', async () => {
  const [py, ts, go, java] = await facts({
    'a.py': 'class A:\n    def m(self, x: int) -> str:\n        return self.n(x)\n    def n(self, x):\n        pass\n',
    'b.ts': 'export class S { run(a: number): void { this.go() } go() {} }\nexport const h = async (q: string): Promise<void> => {}\n',
    'c.go': 'package m\ntype Srv struct{}\nfunc (s *Srv) Handle(w int) error { return nil }\n',
    'D.java': 'class D { int f(int a) { return g(a); } int g(int b) { return b; } }\n',
  });
  assert.deepEqual(py.defs.map((d) => d.key), ['A', 'A.m', 'A.n']);
  assert.equal(py.defs[1].signature, '(self, x: int): str');
  assert.deepEqual(ts.defs.map((d) => d.key), ['S', 'S.run', 'S.go', 'h']);
  assert.ok(go.defs.some((d) => d.key === 'Srv.Handle' && d.kind === 'method'));
  assert.deepEqual(java.defs.map((d) => d.key), ['D', 'D.f', 'D.g']);
});

test('framework-free route detection: registration, decorators, comparisons, requests', async () => {
  const g = link(
    await facts({
      'server.ts': 'import { load } from "./db";\napp.get("/api/users/:id", (req, res) => { res.json(load(req.params.id)) })\nrouter.post("/api/login", login)\nfunction login(req) { return 1 }\n',
      'db.ts': 'export function load(id) { return query("SELECT * FROM users WHERE id = ?", id) }\n',
      'api.py': '@app.get("/items/{item_id}")\ndef read_item(item_id: int):\n    return {}\n',
      'raw.py': 'def dispatch(path):\n    if path == "/raw":\n        return 1\n',
      'client.ts': 'export async function getUser(id: string) { return fetch(`${BASE}/api/users/${id}`) }\nexport function items() { return fetch("http://localhost:8000/items/3") }\n',
    }),
  );
  const handler = 'sym:server.ts#GET /api/users/:id';
  assert.ok(edge(g, 'serves', 'route:/api/users/*', handler), 'inline handler serves the route');
  assert.ok(edge(g, 'http', 'sym:client.ts#getUser', 'route:/api/users/*'), 'template-string fetch matches the :id route');
  assert.ok(edge(g, 'serves', 'route:/api/login', 'sym:server.ts#login'), 'identifier handler');
  assert.ok(edge(g, 'serves', 'route:/items/*', 'sym:api.py#read_item'), 'decorator route');
  assert.ok(edge(g, 'http', 'sym:client.ts#items', 'route:/items/*'), 'localhost URL is a route request, across languages');
  assert.ok(edge(g, 'serves', 'route:/raw', 'sym:raw.py#dispatch'), 'comparison-based routing');
  assert.ok(edge(g, 'calls', handler, 'sym:db.ts#load'), 'call resolved through import');
  assert.ok(edge(g, 'queries', 'sym:db.ts#load', 'table:users'), 'SQL table');
});

test('env vars and external hosts', async () => {
  const g = link(
    await facts({
      'cfg.ts': 'export function cfg() { return [process.env.API_KEY, fetch("https://api.stripe.com/v1/charges")] }\n',
      'cfg.py': 'import os\ndef cfg():\n    return os.getenv("DB_URL"), os.environ["SECRET"]\n',
    }),
  );
  assert.ok(edge(g, 'reads_env', 'sym:cfg.ts#cfg', 'env:API_KEY'));
  assert.ok(edge(g, 'reads_env', 'sym:cfg.py#cfg', 'env:DB_URL'));
  assert.ok(edge(g, 'reads_env', 'sym:cfg.py#cfg', 'env:SECRET'));
  assert.ok(edge(g, 'external', 'sym:cfg.ts#cfg', 'ext:api.stripe.com'));
});

test('call resolution avoids built-in and cross-language false links', async () => {
  const g = link(
    await facts({
      'lib.ts': 'export function push(x) { return x }\nexport function helper() {}\n',
      'use.ts': 'import { helper } from "./lib";\nexport function f(arr) { arr.push(1); helper(); }\n',
      'other.py': 'def helper():\n    pass\ndef g(d):\n    d.get("k")\n    helper()\n',
      'ans.py': 'class Answer:\n    def get(self, k):\n        return k\n',
    }),
  );
  assert.ok(edge(g, 'calls', 'sym:use.ts#f', 'sym:lib.ts#helper'));
  assert.ok(!edge(g, 'calls', 'sym:use.ts#f', 'sym:lib.ts#push'), 'arr.push is not lib.push');
  assert.ok(edge(g, 'calls', 'sym:other.py#g', 'sym:other.py#helper'), 'same-file wins');
  assert.ok(!edge(g, 'calls', 'sym:other.py#g', 'sym:lib.ts#helper'), 'no cross-language links');
  assert.ok(!edge(g, 'calls', 'sym:other.py#g', 'sym:ans.py#Answer.get'), 'dict.get is not Answer.get');
});

test('handler maps, local helpers and literals do not create false call targets', async () => {
  const g = link(
    await facts({
      'hub.ts': [
        'export class Hub {',
        '  handlers = {',
        "    'agent.start': async () => this.sessions.start(),",
        "    'graph.search': (q) => this.index.search(q),",
        '  };',
        '  boot(p) { p.start(); this.emit(1); }',
        '  emit(x) { return x }',
        '  run(fn) { return fn({ emit: (e) => this.emit(e) }) }',
        '}',
      ].join('\n'),
      'ui.ts': [
        'export function A() {',
        '  const push = (t) => t;',
        "  push('a');",
        '}',
        'export function B() {',
        '  const push = (t) => t + 1;',
        "  push('b');",
        '}',
      ].join('\n'),
      'box.ts': [
        'function exec(cmd) { return cmd }',
        'export class Box {',
        '  exec(c) { return exec(c) }',
        '  status() { exec("ps"); const m = /x/.exec("x"); return this.exec("y") }',
        '}',
      ].join('\n'),
    }),
  );
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  // a quoted handler key keeps its full name and is not a method called `start` / `search`
  assert.equal(nodes.get('sym:hub.ts#Hub.agent.start')?.name, 'agent.start');
  assert.ok(!nodes.has('sym:hub.ts#Hub.start') && !nodes.has('sym:hub.ts#Hub.search'));
  assert.ok(!g.edges.some((e) => e.kind === 'calls' && e.from === 'sym:hub.ts#Hub.boot' && e.to.includes('agent.start')), 'p.start() is not the agent.start handler');
  // an object property inside a method is not a second method named emit
  assert.equal(nodes.get('sym:hub.ts#Hub.run.emit')?.kind, 'function');
  assert.ok(edge(g, 'calls', 'sym:hub.ts#Hub.boot', 'sym:hub.ts#Hub.emit'));
  assert.ok(!edge(g, 'calls', 'sym:hub.ts#Hub.boot', 'sym:hub.ts#Hub.run.emit'));
  // each function calls its own local helper
  assert.ok(edge(g, 'calls', 'sym:ui.ts#A', 'sym:ui.ts#A.push') && !edge(g, 'calls', 'sym:ui.ts#A', 'sym:ui.ts#B.push'));
  assert.ok(edge(g, 'calls', 'sym:ui.ts#B', 'sym:ui.ts#B.push') && !edge(g, 'calls', 'sym:ui.ts#B', 'sym:ui.ts#A.push'));
  // a bare call in TS never reaches a method; this.exec does; a regex's exec is a built-in
  assert.ok(edge(g, 'calls', 'sym:box.ts#Box.exec', 'sym:box.ts#exec'));
  assert.ok(edge(g, 'calls', 'sym:box.ts#Box.status', 'sym:box.ts#exec'));
  assert.ok(edge(g, 'calls', 'sym:box.ts#Box.status', 'sym:box.ts#Box.exec'), 'this.exec');
  const fromStatus = g.edges.filter((e) => e.kind === 'calls' && e.from === 'sym:box.ts#Box.status' && e.to === 'sym:box.ts#Box.exec');
  assert.equal(fromStatus.length, 1, 'the regex exec adds no second edge');
  assert.ok(!g.edges.some((e) => e.kind === 'calls' && (e.confidence ?? 1) < 1 && e.from.startsWith('sym:box.ts')), 'nothing left ambiguous');
});

test('single-file components: only <script> is parsed, lines preserved', async () => {
  const [f] = await facts({ 'C.vue': '<template>\n  <div/>\n</template>\n<script setup lang="ts">\nconst go = () => fetch("/api/vue")\n</script>\n' });
  assert.equal(f.defs[0].key, 'go');
  assert.equal(f.defs[0].startLine, 5);
  assert.equal(f.strings[0].value, '/api/vue');
});
