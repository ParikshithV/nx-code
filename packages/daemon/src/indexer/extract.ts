import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser, type Node as TSNode } from 'web-tree-sitter';
import { LANGS, SFC_EXTS, langForPath, type LangSpec } from './languages.js';

// ---------- Facts: what one file says, before any cross-file linking ----------

export interface DefFact {
  key: string; // file-local qualified key, e.g. "Server.handle" or "handler(/tts)@12"
  name: string;
  kind: 'function' | 'class' | 'method';
  parentKey?: string;
  startLine: number;
  endLine: number;
  signature?: string;
  anon?: boolean;
  decorators?: string[];
}

export interface CallFact {
  owner?: string; // def key, undefined = file top level
  name: string;
  receiver?: string;
  args?: string;
  line: number;
  isNew?: boolean;
  /** bare identifiers passed as arguments (possible callbacks/handlers) */
  idArgs?: string[];
}

export interface ImportFact {
  spec: string;
  line: number;
}

export interface StringFact {
  owner?: string;
  value: string;
  line: number;
  /** name of the call the string is an argument of */
  callName?: string;
  callArgs?: string;
  idArgs?: string[];
  /** decorator/annotation name when the string sits in one */
  decorator?: string;
  /** def that handles this string when it is a route (inline handler or decorated def) */
  servesKey?: string;
  /** string is compared against (path === '/x', case '/x':) — hand-rolled routing */
  compared?: boolean;
}

/** A short key-like string passed to a call: an event, queue, channel, method or cache name. */
export interface KeyFact {
  owner?: string;
  value: string;
  line: number;
  callName: string;
}

/** looks like a name used as a key (order.created, user:signup, send-email), not prose or a path */
const KEYLIKE_RE = /^[A-Za-z_][\w.:\-]{2,63}$/;

export interface EnvFact {
  owner?: string;
  name: string;
  line: number;
}

export interface FileFacts {
  path: string;
  lang: string;
  hash: string;
  lines: number;
  defs: DefFact[];
  calls: CallFact[];
  imports: ImportFact[];
  strings: StringFact[];
  /** key-like strings passed to calls (for hidden-link suggestions) */
  keys?: KeyFact[];
  envs: EnvFact[];
}

// ---------- Parser loading ----------

const require = createRequire(import.meta.url);
let initDone: Promise<void> | undefined;
const languages = new Map<string, Language | null>();
let parser: Parser | undefined;

async function getParser(spec: LangSpec): Promise<Parser | undefined> {
  if (!initDone) initDone = Parser.init();
  await initDone;
  if (!parser) parser = new Parser();
  let lang = languages.get(spec.id);
  if (lang === undefined) {
    try {
      const wasmDir = path.join(path.dirname(require.resolve('tree-sitter-wasms/package.json')), 'out');
      lang = await Language.load(path.join(wasmDir, spec.wasm));
    } catch {
      lang = null;
    }
    languages.set(spec.id, lang);
  }
  if (!lang) return undefined;
  parser.setLanguage(lang);
  return parser;
}

// ---------- Helpers ----------

const NAME_TYPES = new Set([
  'identifier',
  'simple_identifier',
  'type_identifier',
  'property_identifier',
  'field_identifier',
  'constant',
  'name',
  'word',
  'qualified_identifier',
  'scoped_identifier',
  'destructor_name',
  'operator_name',
]);

const ROUTE_RE = /^\/[A-Za-z0-9_\-.~:{}<>\[\]*@$%=]*(\/[A-Za-z0-9_\-.~:{}<>\[\]*@$%=]*)*$/;
const CASE_RE = /^(switch_case|case_clause|case|when|match_arm|match_case|case_statement|case_pattern|switch_label|switch_section|when_entry|when_condition|expression_case)$/;
const SQL_START = /^\s*(select|insert|update|delete|with|create|alter|replace|merge|upsert)\b/i;

export function cleanString(raw: string): string {
  let s = raw.trim();
  // language prefixes: f"", r"", b'', @"", $"", r#"..."#
  s = s.replace(/^[A-Za-z@$]{1,3}(?=["'`#])/, '');
  s = s.replace(/^#+/, '').replace(/#+$/, '');
  for (const q of ['"""', "'''", '"', "'", '`']) {
    if (s.startsWith(q) && s.endsWith(q) && s.length >= q.length * 2) {
      s = s.slice(q.length, s.length - q.length);
      break;
    }
  }
  return s.replace(/\$\{[^}]*\}/g, '{*}').replace(/#\{[^}]*\}/g, '{*}');
}

/** quick filter: only keep strings that can become boundary nodes */
export function isInteresting(s: string): boolean {
  if (s.length < 2 || s.length > 4000) return false;
  if (s.includes('://')) return true;
  const p = s.replace(/^(\{\*\})+/, '');
  if (p.startsWith('/') && p.length > 1 && ROUTE_RE.test(p.split('?')[0])) return true;
  return SQL_START.test(s);
}

export function isRouteLike(s: string): boolean {
  const p = s.replace(/^(\{\*\})+/, '').split('?')[0];
  return p.startsWith('/') && ROUTE_RE.test(p);
}

function oneLine(s: string, n = 140): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function lastSegment(text: string): { name: string; receiver?: string } {
  const t = text
    .replace(/<[^<>()]*>/g, '') // generics
    .replace(/\(.*\)$/s, '')
    .replace(/[?!]/g, '')
    .trim();
  const parts = t.split(/\s*(?:\.|::|->|\\)\s*/).filter(Boolean);
  const name = parts.pop() ?? t;
  return { name: name.replace(/[^\w$]/g, ''), receiver: parts.length ? parts.join('.') : undefined };
}

function field(n: TSNode, ...names: string[]): TSNode | null {
  for (const f of names) {
    const c = n.childForFieldName(f);
    if (c) return c;
  }
  return null;
}

function namedChildren(n: TSNode): TSNode[] {
  const out: TSNode[] = [];
  for (let i = 0; i < n.namedChildCount; i++) {
    const c = n.namedChild(i);
    if (c) out.push(c);
  }
  return out;
}

function firstDescendant(n: TSNode, pred: (x: TSNode) => boolean, depth = 4): TSNode | null {
  if (depth < 0) return null;
  for (const c of namedChildren(n)) {
    if (pred(c)) return c;
    const d = firstDescendant(c, pred, depth - 1);
    if (d) return d;
  }
  return null;
}

const isStringType = (t: string) =>
  (t.includes('string') || t === 'template_literal') &&
  !t.includes('content') &&
  !t.includes('fragment') &&
  !t.includes('start') &&
  !t.includes('end') &&
  t !== 'system_lib_string';

function defName(n: TSNode): string | undefined {
  if (n.type === 'impl_item') return field(n, 'type')?.text;
  const nm = field(n, 'name');
  if (nm) return nm.text;
  let d = field(n, 'declarator');
  for (let i = 0; d && i < 6; i++) {
    if (NAME_TYPES.has(d.type)) return d.text;
    d = field(d, 'declarator', 'name');
  }
  const c = namedChildren(n).find((x) => NAME_TYPES.has(x.type));
  return c?.text;
}

function signatureOf(n: TSNode): string | undefined {
  const params = field(n, 'parameters') ?? namedChildren(n).find((c) => /parameter/.test(c.type) && !c.type.startsWith('type_'));
  if (!params) {
    // C-style: parameters live on the function_declarator
    const d = field(n, 'declarator');
    const p = d ? field(d, 'parameters') : null;
    if (p) return oneLine(p.text, 200);
    return undefined;
  }
  let ret = field(n, 'return_type', 'result', 'returns');
  if (!ret && n.type !== 'impl_item' && !n.type.includes('class')) {
    const t = field(n, 'type');
    if (t && t.startIndex < params.startIndex) ret = t; // Java/C: return type precedes params
  }
  const r = ret ? ret.text.replace(/^\s*:\s*/, '') : '';
  return oneLine(params.text + (r ? `: ${r}` : ''), 200);
}

function goReceiver(n: TSNode): string | undefined {
  const r = field(n, 'receiver');
  if (!r) return undefined;
  const m = /([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\)\s*$/.exec(r.text);
  return m?.[1];
}

function importSpecs(n: TSNode, lang: string): string[] {
  if (lang === 'python') {
    if (n.type === 'import_statement') {
      return namedChildren(n).map((c) => (c.type === 'aliased_import' ? (field(c, 'name')?.text ?? c.text) : c.text));
    }
    const mod = field(n, 'module_name')?.text ?? '';
    const names = namedChildren(n)
      .filter((c) => c !== field(n, 'module_name') && (c.type === 'dotted_name' || c.type === 'aliased_import'))
      .map((c) => (c.type === 'aliased_import' ? (field(c, 'name')?.text ?? '') : c.text))
      .filter(Boolean);
    if (/^\.+$/.test(mod)) return names.map((x) => mod + x);
    return [mod, ...names.map((x) => `${mod}.${x}`)];
  }
  const src = field(n, 'source', 'path');
  if (src) {
    if (src.type === 'system_lib_string') return [];
    return [cleanString(src.text)];
  }
  if (n.type === 'export_statement') return [];
  if (n.type === 'mod_item') {
    if (field(n, 'body')) return [];
    const nm = field(n, 'name')?.text;
    return nm ? [`self::${nm}`] : [];
  }
  const s = firstDescendant(n, (x) => isStringType(x.type));
  if (s) return [cleanString(s.text)];
  let t = n.text
    .replace(/^\s*(import|use|using|from|include|require(_once)?|include_once|#include)\s+/, '')
    .replace(/^(static|function|const)\s+/, '')
    .replace(/;\s*$/, '')
    .replace(/\s+as\s+\w+$/, '')
    .replace(/::?\{.*\}$/s, '')
    .trim();
  t = t.replace(/^=\s*/, '');
  return t ? [t] : [];
}

// ---------- Extraction ----------

const ENV_RES = [
  /(?:process\.env|import\.meta\.env|Deno\.env)(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([^'"]+)['"]\s*\]|\.get\(\s*['"]([^'"]+)['"])/g,
  /\b(?:getenv|Getenv|LookupEnv|GetEnvironmentVariable|env::var|env::var_os|environ\.get|ENV\.fetch|env)\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  /\b(?:environ|ENV|\$_ENV|\$_SERVER)\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g,
];

export async function extractFile(relPath: string, source: string, hash: string): Promise<FileFacts | undefined> {
  const spec = langForPath(relPath);
  if (!spec) return undefined;
  let text = source;
  const ext = path.extname(relPath).toLowerCase();
  let effective = spec;
  if (SFC_EXTS.includes(ext)) {
    // keep only <script> contents, preserving line numbers
    const keep = new Array<boolean>(text.length).fill(false);
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const start = m.index + m[0].indexOf('>') + 1;
      for (let i = start; i < start + m[2].length; i++) keep[i] = true;
      if (/lang=["']?(tsx|jsx)/.test(m[1])) effective = LANGS.find((l) => l.id === 'tsx')!;
    }
    text = Array.from(text, (ch, i) => (keep[i] || ch === '\n' ? ch : ' ')).join('');
  }
  const p = await getParser(effective);
  if (!p) return undefined;
  const tree = p.parse(text);
  if (!tree) return undefined;

  const facts: FileFacts = {
    path: relPath,
    lang: effective.id,
    hash,
    lines: text.split('\n').length,
    defs: [],
    calls: [],
    imports: [],
    strings: [],
    keys: [],
    envs: [],
  };
  const keys = new Map<string, DefFact>();
  const skip = new Set<number>();
  const decoratorSet = new Set(effective.decorators);
  const lambdaSet = new Set(effective.lambdas);
  const callSet = new Set(effective.calls);
  const importSet = new Set(effective.imports);
  const holderSet = new Set(effective.namedLambdaHolders ?? []);

  const addDef = (d: Omit<DefFact, 'key'>, keyBase: string): DefFact => {
    const existing = keys.get(keyBase);
    if (existing && existing.kind === 'class' && d.kind === 'class') {
      existing.startLine = Math.min(existing.startLine, d.startLine);
      existing.endLine = Math.max(existing.endLine, d.endLine);
      return existing;
    }
    const key = existing ? `${keyBase}@${d.startLine}` : keyBase;
    const def: DefFact = { key, ...d };
    keys.set(key, def);
    facts.defs.push(def);
    return def;
  };

  /** a key-like string that is a direct argument of a call */
  const recordKey = (n: TSNode, owner: string | undefined, value: string) => {
    if (!KEYLIKE_RE.test(value) || facts.keys!.length >= 400) return;
    const args = n.parent;
    const call = args?.parent;
    if (!args || !call || !/arguments|argument_list/.test(args.type) || !callSet.has(call.type)) return;
    const c = calleeOf(call);
    if (c?.name) facts.keys!.push({ owner, value, line: n.startPosition.row + 1, callName: c.name });
  };

  const recordString = (n: TSNode, owner: string | undefined, ctx: Partial<StringFact>) => {
    const value = cleanString(n.text);
    if (!isInteresting(value)) return recordKey(n, owner, value);
    // docstrings / bare string statements
    if (n.parent?.type === 'expression_statement' && n.parent.namedChildCount === 1) return;
    const par = n.parent;
    let compared = false;
    if (par && /binary|comparison|equality/.test(par.type)) {
      for (let i = 0; i < par.childCount; i++) {
        const c = par.child(i);
        if (c && !c.isNamed && /^(==|===|!=|!==|is|eq|in)$/.test(c.text.trim())) compared = true;
      }
    } else if (par && (CASE_RE.test(par.type) || CASE_RE.test(par.parent?.type ?? ''))) compared = true;
    let callName = ctx.callName;
    let callArgs = ctx.callArgs;
    let idArgs = ctx.idArgs;
    if (!callName) {
      let up: TSNode | null = n.parent;
      for (let i = 0; up && i < 4; i++, up = up.parent) {
        if (callSet.has(up.type)) {
          const c = calleeOf(up);
          callName = c?.name;
          callArgs = argsOf(up)?.text;
          idArgs = idArgsOf(up);
          break;
        }
        if (/statement|declaration|definition|block|body/.test(up.type)) break;
      }
    }
    facts.strings.push({
      owner,
      value,
      line: n.startPosition.row + 1,
      callName,
      callArgs: callArgs ? oneLine(callArgs) : undefined,
      idArgs,
      decorator: ctx.decorator,
      servesKey: ctx.servesKey,
      compared: compared || undefined,
    });
  };

  const calleeOf = (n: TSNode): { name: string; receiver?: string } | undefined => {
    const recv = field(n, 'object', 'receiver', 'scope');
    const c = field(n, 'function', 'name', 'method', 'macro', 'constructor', 'type') ?? n.namedChild(0);
    if (!c) return undefined;
    const seg = lastSegment(c.text);
    if (!seg.name) return undefined;
    return { name: seg.name, receiver: recv ? oneLine(recv.text, 60) : seg.receiver };
  };
  const argsOf = (n: TSNode): TSNode | null =>
    field(n, 'arguments', 'body') ?? namedChildren(n).find((c) => /argument/.test(c.type)) ?? null;
  const idArgsOf = (n: TSNode): string[] | undefined => {
    const a = argsOf(n);
    if (!a) return undefined;
    const ids = namedChildren(a)
      .map((c) => (c.type === 'argument' || c.type === 'value_argument' ? (c.namedChild(0) ?? c) : c))
      .filter((c) => NAME_TYPES.has(c.type) || /member_expression|attribute|selector_expression|field_access|navigation_expression|scoped_identifier/.test(c.type))
      .map((c) => lastSegment(c.text).name)
      .filter(Boolean);
    return ids.length ? ids : undefined;
  };

  const decoratorsOf = (n: TSNode): TSNode[] => {
    const out: TSNode[] = [];
    const body = field(n, 'body');
    const scan = (x: TSNode, depth: number) => {
      for (const c of namedChildren(x)) {
        if (body && c.id === body.id) continue;
        if (decoratorSet.has(c.type)) out.push(c);
        else if (depth > 0 && /modifiers|attribute_list|annotations|decorators/.test(c.type)) scan(c, depth - 1);
      }
    };
    scan(n, 2);
    // preceding siblings (Rust #[attr], Python decorated_definition)
    let prev = n.previousNamedSibling;
    while (prev && decoratorSet.has(prev.type)) {
      out.push(prev);
      prev = prev.previousNamedSibling;
    }
    return out;
  };

  const handleDecorators = (decos: TSNode[], owner: string | undefined, def: DefFact) => {
    for (const d of decos) {
      skip.add(d.id);
      const dname = lastSegment(d.text.replace(/^[@#!\[\s]+/, '').replace(/\(.*$/s, '').replace(/\]$/, '')).name;
      def.decorators = [...(def.decorators ?? []), dname];
      const walkStrings = (x: TSNode) => {
        if (isStringType(x.type)) recordString(x, owner, { decorator: dname, servesKey: def.key, callName: dname });
        else for (const c of namedChildren(x)) walkStrings(c);
      };
      walkStrings(d);
    }
  };

  const visit = (n: TSNode, owner: string | undefined, classKey: string | undefined) => {
    if (skip.has(n.id)) return;
    const t = n.type;

    // definitions
    const kind = effective.defs[t];
    if (kind) {
      const isSpecifier = t.endsWith('_specifier');
      const name = defName(n);
      if (name && !(isSpecifier && !field(n, 'body'))) {
        const short = lastSegment(name).name || name;
        let parentKey = classKey;
        let recvClass = effective.id === 'go' && t === 'method_declaration' ? goReceiver(n) : undefined;
        if (!recvClass && name.includes('::') && kind === 'function') recvClass = lastSegment(name).receiver; // C++ A::b
        if (recvClass) parentKey = recvClass;
        const defKind = kind === 'class' ? 'class' : parentKey ? 'method' : 'function';
        const def = addDef(
          {
            name: short,
            kind: defKind,
            parentKey,
            startLine: n.startPosition.row + 1,
            endLine: n.endPosition.row + 1,
            signature: kind === 'function' ? signatureOf(n) : undefined,
          },
          parentKey ? `${parentKey}.${short}` : short,
        );
        handleDecorators(decoratorsOf(n), owner, def);
        const nextClass = kind === 'class' ? def.key : classKey;
        for (const c of namedChildren(n)) visit(c, def.key, nextClass);
        return;
      }
    }

    // const f = () => {} / f = lambda: ... / f := func() {}
    if (holderSet.has(t)) {
      let value = field(n, 'value', 'right');
      if (value?.type === 'expression_list') value = value.namedChild(0);
      if (value && lambdaSet.has(value.type)) {
        const nameNode = field(n, 'name', 'left', 'key', 'pattern');
        // an object literal's property ({ 'agent.start': async () => … }, emit: (e) => …) is not a member of the
        // surrounding class: it nests under the definition it is written in, and a quoted key keeps its full text
        const prop = t === 'pair';
        const quoted = prop && !!nameNode && isStringType(nameNode.type);
        const name = !nameNode ? undefined : quoted ? cleanString(nameNode.text) : lastSegment(nameNode.text).name;
        // this.f = … / self.f = … and class fields are members; a const inside a function body is a local helper
        const member = !prop && (t.includes('field') || /^(this|self)\./.test(nameNode?.text ?? '') || owner === classKey);
        const parentKey = member ? classKey : owner;
        if (name) {
          const def = addDef(
            {
              name,
              kind: classKey && member ? 'method' : 'function',
              parentKey,
              startLine: n.startPosition.row + 1,
              endLine: n.endPosition.row + 1,
              signature: signatureOf(value),
            },
            parentKey ? `${parentKey}.${name}` : name,
          );
          for (const c of namedChildren(value)) visit(c, def.key, classKey);
          return;
        }
      }
    }

    // imports
    if (importSet.has(t)) {
      for (const s of importSpecs(n, effective.id)) if (s) facts.imports.push({ spec: s, line: n.startPosition.row + 1 });
      if (t !== 'export_statement') return;
    }

    // calls
    if (callSet.has(t)) {
      const c = calleeOf(n);
      const args = argsOf(n);
      if (c) {
        if (effective.importCalls?.includes(c.name)) {
          const s = args ? firstDescendant(args, (x) => isStringType(x.type) || x.type === 'word', 2) : null;
          if (s) {
            facts.imports.push({ spec: cleanString(s.text), line: n.startPosition.row + 1 });
            return;
          }
        }
        facts.calls.push({
          owner,
          name: c.name,
          receiver: c.receiver,
          args: args ? oneLine(args.text) : undefined,
          line: n.startPosition.row + 1,
          isNew: /new_|object_creation|composite_literal|struct_expression/.test(t) || undefined,
          idArgs: idArgsOf(n),
        });
        // inline handler registered for a route: app.get('/x', (req, res) => {...})
        const argNodes = args ? namedChildren(args).map((x) => (x.type === 'argument' ? (x.namedChild(0) ?? x) : x)) : [];
        const blockKids = namedChildren(n).filter((x) => lambdaSet.has(x.type));
        const lambdas = [...argNodes.filter((x) => lambdaSet.has(x.type)), ...blockKids];
        const routeStr = argNodes.find((x) => isStringType(x.type) && isRouteLike(cleanString(x.text)));
        if (lambdas.length && routeStr) {
          const route = cleanString(routeStr.text);
          const lam = lambdas[lambdas.length - 1];
          const verb = c.name.toUpperCase();
          const def = addDef(
            {
              name: `${verb} ${route}`,
              kind: 'function',
              parentKey: undefined,
              startLine: lam.startPosition.row + 1,
              endLine: lam.endPosition.row + 1,
              signature: signatureOf(lam),
              anon: true,
            },
            `${verb} ${route}`,
          );
          recordString(routeStr, owner, {
            callName: c.name,
            callArgs: args?.text,
            idArgs: idArgsOf(n),
            servesKey: def.key,
          });
          skip.add(routeStr.id);
          skip.add(lam.id);
          for (const x of namedChildren(n)) visit(x, owner, classKey);
          for (const x of namedChildren(lam)) visit(x, def.key, undefined);
          return;
        }
      }
    }

    // strings: record, then only descend into interpolations
    if (isStringType(t)) {
      recordString(n, owner, {});
      for (const c of namedChildren(n)) if (/substitution|interpolation/.test(c.type)) visit(c, owner, classKey);
      return;
    }
    if (t === 'comment' || t.endsWith('_comment')) return;

    for (const c of namedChildren(n)) visit(c, owner, classKey);
  };

  visit(tree.rootNode, undefined, undefined);
  tree.delete();

  // env reads, attributed to the innermost def by line
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineAt = (idx: number) => {
    let lo = 0,
      hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= idx) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  for (const re of ENV_RES) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const name = m[1] ?? m[2] ?? m[3];
      if (!name) continue;
      const line = lineAt(m.index);
      facts.envs.push({ name, line, owner: ownerAt(facts.defs, line) });
    }
  }
  return facts;
}

export function ownerAt(defs: DefFact[], line: number): string | undefined {
  let best: DefFact | undefined;
  for (const d of defs) {
    if (d.startLine <= line && line <= d.endLine && d.kind !== 'class') {
      if (!best || d.endLine - d.startLine < best.endLine - best.startLine) best = d;
    }
  }
  return best?.key;
}
