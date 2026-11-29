import path from 'node:path';
import type { EdgeKind, Graph, GraphEdge, GraphNode } from '@flocode/protocol';
import { isRouteLike, type DefFact, type FileFacts } from './extract.js';

const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'del', 'head', 'options', 'all', 'any']);
const TEST_RE = /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)s?\.[a-z]+$|_test\.go$|(^|\/)test_[^/]*\.py$/i;
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(:\d+)?$/i;
const NOT_ROUTE_PREFIX = /^\/(usr|etc|tmp|dev|proc|home|var|bin|opt|sys|mnt|run|private|Users|Library|System|Applications|Volumes)(\/|$)/;
const FILE_EXT_RE = /\.(js|mjs|ts|tsx|jsx|css|scss|png|jpe?g|gif|svg|ico|woff2?|ttf|map|html?|json|txt|md|py|sh|so|dll|exe|wasm|lock|ya?ml|toml|xml|pdf|zip|gz)$/i;

const FAMILY: Record<string, string> = { typescript: 'js', tsx: 'js', javascript: 'js', c: 'c', cpp: 'c', java: 'jvm', kotlin: 'jvm', scala: 'jvm' };
const family = (lang: string) => FAMILY[lang] ?? lang;
/** families where a method is only called through this./self. */
const BARE_NOT_METHOD = new Set(['js', 'python']);

const COMMON_METHODS = new Set(
  'get set has add delete remove clear push pop shift unshift append extend insert keys values items entries map filter reduce forEach find findIndex some every includes indexOf join split slice splice concat sort reverse replace replaceAll trim strip lower upper startsWith endswith endsWith format encode decode then catch finally toString valueOf toJSON copy count parse stringify dumps loads log debug info warn error'.split(' '),
);

export function isTestPath(p: string) {
  return TEST_RE.test(p);
}

/** Route paths from any framework collapse to one comparable form. */
export function normalizeRoute(p: string): string {
  let s = p.replace(/^(\{\*\})+/, '').split('?')[0].split('#')[0];
  s = s
    .split('/')
    .map((seg) =>
      /^(:\w+\??|\{[^}]*\}|<[^>]*>|\[[^\]]*\]|\*+|\$\w+|\{\*\})$/.test(seg) || seg.includes('{*}') ? '*' : seg,
    )
    .join('/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s || '/';
}

function sqlInfo(s: string): { verb: string; tables: string[] } | undefined {
  const m = /^\s*(select|insert|update|delete|with|create|alter|replace|merge|upsert)\b/i.exec(s);
  if (!m) return undefined;
  const tables = new Set<string>();
  const re = /\b(?:from|into|update|join|table(?:\s+if\s+(?:not\s+)?exists)?)\s+[`"\[]?([A-Za-z_][\w.$]*)[`"\]]?/gi;
  let t: RegExpExecArray | null;
  while ((t = re.exec(s))) {
    const name = t[1].toLowerCase();
    if (!['select', 'set', 'where', 'values', 'only', 'lateral', 'unnest'].includes(name)) tables.add(name);
  }
  if (!tables.size) return undefined;
  return { verb: m[1].toUpperCase(), tables: [...tables] };
}

export interface LinkResult extends Graph {}

/**
 * Turns per-file facts into one graph. Resolution is name-based and
 * import-aware: same file > imported files > unique global match.
 */
/** A call with several plausible targets: the static analysis can't tell which one runs. */
export interface AmbiguousCall {
  key: string;
  /** the calling node */
  from: string;
  file: string;
  line: number;
  name: string;
  receiver?: string;
  args?: string;
  /** candidate node ids, sorted */
  candidates: string[];
}

/** One place a shared string is used: who uses it, how, and where. */
export interface KeyUse {
  node: string;
  file: string;
  line: number;
  /** the call the string is passed to, e.g. notify / on / publish / subscribe */
  callName?: string;
}

/**
 * Two parts of the code that use the same key string (an event name, a queue,
 * an RPC method, a cache key…) and have no static link between them: they may
 * be connected at runtime in a way the analysis can't see.
 */
export interface LinkCandidate {
  key: string;
  value: string;
  a: KeyUse;
  b: KeyUse;
}

export interface LinkOptions {
  /** a judge's probability per candidate for an ambiguous call (from a cache: linking never waits on the network) */
  callHints?: (site: AmbiguousCall) => Record<string, number> | undefined;
  /** filled with every ambiguous call site */
  ambiguous?: AmbiguousCall[];
  /** filled with pairs of nodes that share a key string but have no link */
  linkCandidates?: LinkCandidate[];
}

/** Calls that send / announce vs. receive / handle: a pair across these is the likeliest hidden link. */
const SEND_CALL = /^(emit|publish|send|notify|dispatch|enqueue|add|push|produce|put|post|fire|trigger|broadcast|call|invoke|request|set|write|signal|schedule)/i;
const RECV_CALL = /^(on|once|subscribe|consume|listen|handle|process|register|addListener|addEventListener|get|read|watch|receive|define|route|command|task|job|worker)/i;
/** strings that are words of the language or the platform, not keys */
const NOT_KEY = new Set(
  'utf8 utf-8 string number boolean object function undefined null true false error data id name type value default key text json html get post put delete patch head options content-type application/json text/plain text/html message info warn debug log index main test ok none all auto inherit ignore pipe close end change click input submit load ready open connect disconnect'.split(' '),
);
const KEY_RE = /^[A-Za-z_][\w.:\-/]{2,79}$/;

/** Below this a candidate is dropped, if another candidate is likely enough. */
const JUDGED_DROP = 0.15;
/** a judge's probability for "none of the candidates" at which all of them are dropped */
const JUDGED_NONE = 0.7;
const JUDGED_WINNER = 0.6;

export function link(all: FileFacts[], durationMs = 0, opts: LinkOptions = {}): Graph {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const languages: Record<string, number> = {};

  const addNode = (n: GraphNode) => {
    const ex = nodes.get(n.id);
    if (ex) return ex;
    nodes.set(n.id, n);
    return n;
  };
  const addEdge = (from: string, to: string, kind: EdgeKind, extra: Partial<GraphEdge> = {}) => {
    if (from === to && kind !== 'calls') return;
    const id = `${kind}:${from}->${to}`;
    const ex = edges.get(id);
    if (ex) {
      if (extra.label && ex.label && !ex.label.includes(extra.label) && ex.label.length < 120) ex.label += ` | ${extra.label}`;
      return ex;
    }
    const e: GraphEdge = { id, from, to, kind, ...extra };
    edges.set(id, e);
    return e;
  };

  const symId = (file: string, key: string) => `sym:${file}#${key}`;
  const fileId = (file: string) => `file:${file}`;
  const dirId = (dir: string) => `dir:${dir}`;

  // ---- structure: dirs, files, symbols
  const byName = new Map<string, { file: string; def: DefFact; fam: string; test: boolean }[]>();
  const defsOf = new Map<string, Map<string, DefFact>>();
  const famOf = new Map(all.map((f) => [f.path, family(f.lang)]));
  const fileSet = new Set(all.map((f) => f.path));
  for (const f of all) {
    languages[f.lang] = (languages[f.lang] ?? 0) + 1;
    const test = isTestPath(f.path);
    let dir = path.posix.dirname(f.path);
    const fid = fileId(f.path);
    addNode({ id: fid, kind: 'file', name: path.posix.basename(f.path), file: f.path, lang: f.lang, startLine: 1, endLine: f.lines, parent: dirId(dir), test: test || undefined });
    // dir chain
    let child = fid;
    while (true) {
      const did = dirId(dir);
      const existed = nodes.has(did);
      addNode({ id: did, kind: 'dir', name: dir === '.' ? '/' : path.posix.basename(dir) + '/', file: dir, parent: dir === '.' ? undefined : dirId(path.posix.dirname(dir)) });
      addEdge(did, child, 'contains');
      if (existed || dir === '.') break;
      child = did;
      dir = path.posix.dirname(dir);
    }
    defsOf.set(f.path, new Map(f.defs.map((d) => [d.key, d])));
    for (const d of f.defs) {
      const id = symId(f.path, d.key);
      const parent = d.parentKey && f.defs.some((x) => x.key === d.parentKey) ? symId(f.path, d.parentKey) : fid;
      addNode({
        id,
        kind: d.kind,
        name: d.kind === 'method' && d.parentKey ? `${d.parentKey.split('.').pop()}.${d.name}` : d.name,
        file: f.path,
        startLine: d.startLine,
        endLine: d.endLine,
        lang: f.lang,
        signature: d.signature,
        parent,
        test: test || undefined,
        meta: d.decorators?.length || d.anon ? { decorators: d.decorators, anon: d.anon } : undefined,
      });
      addEdge(parent, id, 'contains');
      if (!d.anon) {
        const list = byName.get(d.name) ?? [];
        list.push({ file: f.path, def: d, fam: family(f.lang), test });
        byName.set(d.name, list);
      }
    }
  }

  // ---- imports → file edges
  const stems = new Map<string, string[]>(); // path without extension (and dir for index files) → files
  const addStem = (k: string, f: string) => {
    const l = stems.get(k) ?? [];
    l.push(f);
    stems.set(k, l);
  };
  for (const f of fileSet) {
    const noExt = f.replace(/\.[^./]+$/, '');
    addStem(noExt, f);
    const base = path.posix.basename(noExt);
    if (['index', '__init__', 'mod', 'main', 'lib'].includes(base)) addStem(path.posix.dirname(noExt), f);
    addStem(path.posix.dirname(f) + '/*', f); // directory as package (Go, Java wildcard)
  }
  const stemKeys = [...stems.keys()];
  const resolveImport = (from: string, spec: string, lang: string): string[] => {
    const dir = path.posix.dirname(from);
    let s = spec.trim();
    if (!s) return [];
    // relative paths
    if (s.startsWith('./') || s.startsWith('../') || s === '.' || s === '..') {
      const p = path.posix.normalize(path.posix.join(dir, s)).replace(/\.[^./]+$/, (e) => (/\.(js|mjs|cjs|jsx|ts|tsx|py|rb|php|lua|sh)$/.test(e) ? '' : e));
      return stems.get(p) ?? stems.get(p.replace(/\.[^./]+$/, '')) ?? stems.get(`${p}/*`) ?? (fileSet.has(p) ? [p] : []);
    }
    // python relative: ..pkg.mod
    if (lang === 'python' && s.startsWith('.')) {
      const dots = /^\.+/.exec(s)![0].length;
      let base = dir;
      for (let i = 1; i < dots; i++) base = path.posix.dirname(base);
      const rest = s.slice(dots).replace(/\./g, '/');
      const p = path.posix.normalize(rest ? `${base}/${rest}` : base);
      return stems.get(p) ?? [];
    }
    if (lang === 'c' || lang === 'cpp') {
      const p = path.posix.normalize(path.posix.join(dir, s));
      if (fileSet.has(p)) return [p];
    }
    // rust self::/super::/crate::
    if (lang === 'rust') {
      if (s.startsWith('self::')) {
        const p = `${dir}/${s.slice(6).split('::')[0]}`;
        return stems.get(p) ?? stems.get(`${p}/*`) ?? [];
      }
      s = s.replace(/^(crate|super)::/, '');
    }
    // absolute module paths: match as a path suffix
    const segs = s
      .replace(/\.\*$/, '')
      .replace(/^@/, '')
      .split(/::|\\|\/|\./)
      .filter((x) => x && x !== '*' && x !== '{' && !x.includes('{'));
    for (let start = 0; start < segs.length; start++) {
      if (segs.length - start < (start === 0 ? 1 : 2)) break;
      const suffix = segs.slice(start).join('/');
      const hits = stemKeys.filter((k) => k === suffix || k.endsWith('/' + suffix));
      if (hits.length && hits.length <= 3) return [...new Set(hits.flatMap((h) => stems.get(h)!))];
      const pkg = stemKeys.filter((k) => k === suffix + '/*' || k.endsWith('/' + suffix + '/*'));
      if (pkg.length === 1) return stems.get(pkg[0])!;
    }
    return [];
  };

  const importsOf = new Map<string, Set<string>>();
  for (const f of all) {
    const set = new Set<string>();
    for (const imp of f.imports) {
      for (const target of resolveImport(f.path, imp.spec, f.lang)) {
        if (target === f.path) continue;
        set.add(target);
        addEdge(fileId(f.path), fileId(target), 'imports', { label: imp.spec, file: f.path, line: imp.line });
      }
    }
    // same directory = same package for Go/Java/C#/Kotlin/Swift
    if (['go', 'java', 'kotlin', 'c_sharp', 'swift', 'scala'].includes(f.lang)) {
      for (const g of stems.get(path.posix.dirname(f.path) + '/*') ?? []) if (g !== f.path) set.add(g);
    }
    importsOf.set(f.path, set);
  }

  /** the class a definition is written in, following parents (a handler property inside a method inside a class) */
  const classOf = (file: string, key: string): string => {
    const defs = defsOf.get(file);
    let d = defs?.get(key);
    for (let i = 0; d && i < 20; i++) {
      if (d.kind === 'class') return d.key;
      d = d.parentKey ? defs!.get(d.parentKey) : undefined;
    }
    return key.split('.').slice(0, -1).join('.');
  };

  /** the calling definition and every definition around it, innermost first */
  const scopeOf = (file: string, key: string): string[] => {
    const defs = defsOf.get(file);
    const out: string[] = [];
    let d = defs?.get(key);
    for (let i = 0; d && i < 20; i++) {
      out.push(d.key);
      d = d.parentKey ? defs!.get(d.parentKey) : undefined;
    }
    return out;
  };

  // ---- call resolution
  const resolve = (fromFile: string, name: string, receiver: string | undefined, ownerKey: string | undefined, isNew?: boolean) => {
    const fam = famOf.get(fromFile);
    const fromTest = isTestPath(fromFile);
    let cands = byName.get(name)?.filter((c) => c.fam === fam && (fromTest || !c.test));
    if (!cands?.length) return [] as { id: string; conf: number }[];
    if (isNew) {
      const cls = cands.filter((c) => c.def.kind === 'class');
      if (cls.length) cands = cls;
    }
    const pick = (list: typeof cands, conf: number) => list!.map((c) => ({ id: symId(c.file, c.def.key), conf }));
    // a method of a literal (/re/.exec, 'x'.trim, [..].map) is a built-in
    if (receiver && /^[/'"`[{]/.test(receiver.trim())) return [];
    const selfish = !!receiver && /^(this|self|@|static|super|cls)$/.test(receiver);
    // self.x() / this.x(): same class
    if (selfish && ownerKey) {
      const cls = classOf(fromFile, ownerKey);
      const same = cands.filter((c) => c.file === fromFile && c.def.parentKey === cls);
      if (same.length) return pick(same, 1);
    }
    // obj.x(): a method, a class, or a function of an imported module (pkg.fn) — never an unrelated free function
    if (receiver && !selfish) {
      const imp = importsOf.get(fromFile);
      const recv = receiver.split('.').pop()!.toLowerCase();
      const namesModule = (file: string) => {
        const stem = path.posix.basename(file).replace(/\.[^.]+$/, '').toLowerCase();
        const dir = path.posix.basename(path.posix.dirname(file)).toLowerCase();
        return recv === stem || recv === dir || (['index', '__init__', 'mod'].includes(stem) && recv === dir);
      };
      cands = cands.filter((c) => c.def.kind !== 'function' || (imp?.has(c.file) && namesModule(c.file)));
      const lastRecv = receiver.split('.').pop()!;
      const staticCall = /^[A-Z]/.test(lastRecv);
      // dict.get(), list.push(), str.encode()… are almost always built-ins
      if (COMMON_METHODS.has(name) && !staticCall) return [];
      // obj.method(): the defining file must be this one or one it imports; ClassName.method() may be anywhere
      if (!staticCall) cands = cands.filter((c) => c.file === fromFile || imp?.has(c.file));
      else cands = cands.filter((c) => (c.def.parentKey ?? '').split('.').pop() === lastRecv || c.file === fromFile || imp?.has(c.file));
      if (!cands.length) return [];
    }
    if (!receiver) {
      // lexical scope: a helper defined in the calling function (or one around it) wins
      if (ownerKey) {
        // in JS/TS and Python a class body is not a scope: members need this./self.
        const defs = defsOf.get(fromFile);
        const scope = scopeOf(fromFile, ownerKey).filter((k) => !BARE_NOT_METHOD.has(fam ?? '') || defs?.get(k)?.kind !== 'class');
        const inScope = cands
          .filter((c) => c.file === fromFile && c.def.parentKey && scope.includes(c.def.parentKey))
          .sort((a, b) => scope.indexOf(a.def.parentKey!) - scope.indexOf(b.def.parentKey!));
        if (inScope.length) return pick(inScope.slice(0, 1), 1);
      }
      // in JS/TS and Python a method is only reached through this./self., never by a bare name
      if (BARE_NOT_METHOD.has(fam ?? '')) cands = cands.filter((c) => c.def.kind !== 'method');
      // nor is another function's local helper
      cands = cands.filter((c) => !c.def.parentKey || defsOf.get(c.file)?.get(c.def.parentKey)?.kind === 'class');
      if (!cands.length) return [];
    }
    const local = cands.filter((c) => c.file === fromFile);
    if (local.length === 1) return pick(local, 1);
    const imported = importsOf.get(fromFile);
    const viaImport = cands.filter((c) => imported?.has(c.file));
    if (viaImport.length === 1) return pick(viaImport, 0.9);
    if (local.length > 1) return pick(local.slice(0, 2), 0.5);
    if (viaImport.length > 1 && viaImport.length <= 3) return pick(viaImport, 0.5);
    if (cands.length === 1) return pick(cands, receiver ? 0.5 : 0.7);
    return [];
  };

  const ownerNode = (f: FileFacts, owner?: string) => (owner ? symId(f.path, owner) : fileId(f.path));

  const seenSites = new Set<string>();
  for (const f of all) {
    for (const c of f.calls) {
      const from = ownerNode(f, c.owner);
      let targets: { id: string; conf: number; judged?: boolean }[] = resolve(f.path, c.name, c.receiver, c.owner, c.isNew);
      if (targets.length > 1) {
        const site: AmbiguousCall = {
          key: `${f.path}:${c.line}:${c.owner ?? ''}:${c.receiver ? `${c.receiver}.` : ''}${c.name}`,
          from,
          file: f.path,
          line: c.line,
          name: c.name,
          receiver: c.receiver,
          args: c.args,
          candidates: targets.map((t) => t.id).sort(),
        };
        if (!seenSites.has(site.key)) {
          seenSites.add(site.key);
          opts.ambiguous?.push(site);
        }
        const probs = opts.callHints?.(site);
        // Jev is sure it's none of them: the name matched, but the call goes elsewhere
        if (probs && (probs.none ?? 0) >= JUDGED_NONE) targets = [];
        else if (probs) {
          const best = Math.max(...targets.map((t) => probs[t.id] ?? 0));
          targets = targets.flatMap((t) => {
            const p = probs[t.id];
            if (p === undefined) return [t];
            if (best >= JUDGED_WINNER && p < JUDGED_DROP) return [];
            return [{ id: t.id, conf: Math.round(p * 100) / 100, judged: true }];
          });
        }
      }
      for (const r of targets) {
        const label = c.args && !/^\(\s*\)$/.test(c.args) ? c.args : undefined;
        addEdge(from, r.id, 'calls', { label, confidence: r.conf, file: f.path, line: c.line, judged: r.judged || undefined });
      }
    }
  }

  // ---- hidden links: the same key string used in two places with no link between them
  if (opts.linkCandidates) {
    const uses = new Map<string, KeyUse[]>();
    for (const f of all) {
      if (isTestPath(f.path)) continue;
      for (const st of f.keys ?? []) {
        const v = st.value;
        if (!KEY_RE.test(v) || v.startsWith('/') || NOT_KEY.has(v.toLowerCase()) || FILE_EXT_RE.test(v) || /^[A-Z0-9_]+$/.test(v) || /^\d/.test(v)) continue;
        const list = uses.get(v) ?? uses.set(v, []).get(v)!;
        if (list.length < 40) list.push({ node: ownerNode(f, st.owner), file: f.path, line: st.line, callName: st.callName });
      }
    }
    const linked = (x: string, y: string) => edges.has(`calls:${x}->${y}`) || edges.has(`calls:${y}->${x}`) || edges.has(`annotated:${x}->${y}`) || edges.has(`annotated:${y}->${x}`);
    const out: (LinkCandidate & { score: number })[] = [];
    for (const [v, list] of uses) {
      const owners = new Set(list.map((u) => u.node));
      if (owners.size < 2 || owners.size > 30) continue; // used once, or everywhere (a generic word)
      // widely used: only an announce/handle pair is worth asking about (an event many places notify)
      const pubsubOnly = owners.size > 8;
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i];
          const b = list[j];
          if (a.file === b.file || a.node === b.node || !nodes.has(a.node) || !nodes.has(b.node)) continue;
          if (!a.callName && !b.callName) continue;
          // two listeners (or two senders) of the same thing are never linked to each other
          if (a.callName === b.callName) continue;
          if (linked(a.node, b.node)) continue;
          const pubsub = (SEND_CALL.test(a.callName ?? '') && RECV_CALL.test(b.callName ?? '')) || (RECV_CALL.test(a.callName ?? '') && SEND_CALL.test(b.callName ?? ''));
          if (pubsubOnly && !pubsub) continue;
          const score = (pubsub ? 4 : 0) + (/[.:\-/]/.test(v) ? 1 : 0) - Math.min(owners.size, 8) / 4;
          const [x, y] = a.node < b.node ? [a, b] : [b, a];
          out.push({ key: `${x.node}|${y.node}|${v}`, value: v, a: x, b: y, score });
        }
      }
    }
    out.sort((p, q) => q.score - p.score || p.key.localeCompare(q.key));
    const seen = new Set<string>();
    for (const c of out) {
      if (seen.has(c.key)) continue;
      seen.add(c.key);
      opts.linkCandidates.push({ key: c.key, value: c.value, a: c.a, b: c.b });
      if (opts.linkCandidates.length >= 200) break;
    }
  }

  // ---- routes: serve vs. request
  interface RouteUse {
    norm: string;
    raw: string;
    from: string;
    serve: boolean;
    handler?: string;
    /** derived from a comparison (path === '/x'): only counts when nothing registers the route */
    weak?: boolean;
    verb?: string;
    label?: string;
    file: string;
    line: number;
  }
  const routeUses: RouteUse[] = [];
  for (const f of all) {
    for (const s of f.strings) {
      const owner = ownerNode(f, s.owner);
      // absolute URLs
      const um = /^(?:https?|wss?):\/\/([^/\s'"?#]+)(\/[^\s'"]*)?/i.exec(s.value);
      let routeStr: string | undefined;
      if (um) {
        const host = um[1].replace(/^\{\*\}$/, '*');
        const bare = host.replace(/:.*$/, '');
        if (LOCAL_HOST_RE.test(bare) || /[{}$*]/.test(bare)) {
          routeStr = um[2];
        } else {
          if (!bare.includes('.') || /\.(test|example|invalid|local)$/i.test(bare) || /^example\./i.test(bare)) continue;
          const id = `ext:${bare.toLowerCase()}`;
          addNode({ id, kind: 'external', name: bare.toLowerCase() });
          addEdge(owner, id, 'external', { label: um[2] ? um[2].slice(0, 80) : undefined, file: f.path, line: s.line });
          continue;
        }
      } else if (isRouteLike(s.value)) {
        routeStr = s.value;
      }
      if (routeStr) {
        const raw = routeStr.replace(/^(\{\*\})+/, '');
        if (NOT_ROUTE_PREFIX.test(raw) || FILE_EXT_RE.test(raw.split('?')[0])) continue;
        const norm = normalizeRoute(raw);
        const verb = s.callName && HTTP_VERBS.has(s.callName.toLowerCase()) ? (s.callName.toLowerCase() === 'del' ? 'DELETE' : s.callName.toUpperCase()) : verbFromDecorator(s.decorator);
        // serving: decorated def, inline handler, or a call that also receives a function identifier
        let handler = s.servesKey ? symId(f.path, s.servesKey) : undefined;
        if (!handler && s.idArgs?.length) {
          for (const id of s.idArgs) {
            const r = resolve(f.path, id, undefined, s.owner);
            const fn = r.find((x) => nodes.get(x.id)?.kind !== 'class');
            if (fn) handler = fn.id;
          }
        }
        // hand-rolled routing: if (path === '/x') / case '/x': → the enclosing function serves it
        let weak = false;
        if (!handler && s.compared && s.owner) {
          handler = owner;
          weak = true;
        }
        if (norm === '/' && !handler) continue;
        routeUses.push({ norm, raw, from: owner, serve: !!handler, handler, weak, verb, label: weak ? undefined : s.callArgs, file: f.path, line: s.line });
        continue;
      }
      const sql = sqlInfo(s.value);
      if (sql) {
        for (const t of sql.tables) {
          const id = `table:${t}`;
          addNode({ id, kind: 'table', name: t });
          addEdge(owner, id, 'queries', { label: sql.verb, file: f.path, line: s.line });
        }
      }
    }
    for (const e of f.envs) {
      const id = `env:${e.name}`;
      addNode({ id, kind: 'env', name: e.name });
      addEdge(ownerNode(f, e.owner), id, 'reads_env', { file: f.path, line: e.line });
    }
  }

  const served = new Map<string, RouteUse[]>();
  const strong = new Set(routeUses.filter((u) => u.serve && !u.weak).map((u) => u.norm));
  // comparisons only stand in for routing when no code registers that route
  for (let i = routeUses.length - 1; i >= 0; i--) if (routeUses[i].weak && strong.has(routeUses[i].norm)) routeUses.splice(i, 1);
  for (const u of routeUses) if (u.serve) served.set(u.norm, [...(served.get(u.norm) ?? []), u]);
  const servedKeys = [...served.keys()];
  const routeIdFor = (u: RouteUse): string => {
    if (u.serve || served.has(u.norm)) return `route:${u.norm}`;
    const segs = u.norm.split('/').filter(Boolean);
    // concrete request path vs. parameterised route: /items/3 → /items/*
    let pattern: string | undefined;
    let wild = Infinity;
    for (const k of servedKeys) {
      const ks = k.split('/').filter(Boolean);
      if (ks.length !== segs.length || !ks.every((x, i) => x === '*' || x === segs[i])) continue;
      const w = ks.filter((x) => x === '*').length;
      if (w < wild) {
        wild = w;
        pattern = k;
      }
    }
    if (pattern) return `route:${pattern}`;
    // mounted routers / base-url prefixes: match a served route by path suffix
    let best: string | undefined;
    for (const k of servedKeys) {
      const ks = k.split('/').filter(Boolean);
      if (ks.length && ks.length < segs.length && segs.slice(segs.length - ks.length).join('/') === ks.join('/')) {
        if (!best || ks.length > best.split('/').length) best = k;
      }
    }
    if (best) return `route:${best}`;
    // or a served route matching our path as its suffix (client strips a prefix the server mounts)
    for (const k of servedKeys) {
      const ks = k.split('/').filter(Boolean);
      if (segs.length >= 2 && ks.length > segs.length && ks.slice(ks.length - segs.length).join('/') === segs.join('/')) return `route:${k}`;
    }
    return `route:${u.norm}`;
  };
  for (const u of routeUses) {
    const id = routeIdFor(u);
    const node = addNode({ id, kind: 'route', name: id.slice(6), meta: { methods: [] as string[], raw: [] as string[] } });
    const meta = node.meta as { methods: string[]; raw: string[] };
    if (u.verb && !meta.methods.includes(u.verb)) meta.methods.push(u.verb);
    if (!meta.raw.includes(u.raw) && meta.raw.length < 8) meta.raw.push(u.raw);
    if (u.serve && u.handler) {
      addEdge(id, u.handler, 'serves', { label: u.verb, file: u.file, line: u.line, confidence: u.weak ? 0.7 : undefined });
    } else {
      addEdge(u.from, id, 'http', { label: [u.verb, u.label].filter(Boolean).join(' ') || undefined, file: u.file, line: u.line });
    }
  }

  const nodeList = [...nodes.values()];
  const edgeList = [...edges.values()];
  return {
    nodes: nodeList,
    edges: edgeList,
    indexedAt: Date.now(),
    stats: { files: all.length, nodes: nodeList.length, edges: edgeList.length, languages, durationMs },
  };
}

function verbFromDecorator(d?: string): string | undefined {
  if (!d) return undefined;
  const m = /^(get|post|put|patch|delete|head|options)(mapping)?$/i.exec(d) ?? /^(Get|Post|Put|Patch|Delete)/.exec(d);
  return m ? m[1].toUpperCase() : undefined;
}
