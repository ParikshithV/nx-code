import fs from 'node:fs';
import path from 'node:path';
import { ROLES, type EditProposal, type EditReview, type Explanation, type GraphNode, type LinkSuggestion, type NodeRole, type RoleId } from '@flocode/protocol';
import type { AmbiguousCall, LinkCandidate } from '../indexer/link.js';
import type { AmbiguousSpan } from '../runtime.js';
import { readSource } from '../query.js';
import type { Store } from '../store.js';
import { askCached, cachedOnly, yes, type Answers, type Judge, type JudgeQuestion } from './index.js';

// ---------- edit review ----------

/** Yes/no checks on every diff an agent proposes. Flags only inform the person reviewing; nothing is blocked. */
export const EDIT_CHECKS: { id: string; label: string; q: string }[] = [
  { id: 'scope', label: 'Does more than the reason says', q: 'Does this diff change behaviour beyond what the stated reason describes?' },
  { id: 'security', label: 'Touches auth or secrets', q: 'Does this diff change authentication, authorization, permissions, secrets or credentials handling?' },
  { id: 'errors', label: 'Weakens error handling', q: 'Does this diff remove or weaken error handling, input validation or safety checks?' },
  { id: 'data', label: 'Could delete data', q: 'Could this diff delete, overwrite or corrupt stored data, files or records?' },
  { id: 'exposure', label: 'Could expose secrets', q: 'Could this diff expose secrets, API keys, tokens or personal data, for example by logging them, returning them, or writing them somewhere others can read?' },
];

export async function reviewEdit(store: Store, judge: Judge, e: EditProposal, signal?: AbortSignal): Promise<EditReview> {
  const state = { file: e.path, kind: e.kind, reason: e.reason.slice(0, 2000), diff: e.diff.slice(0, 60_000) };
  const questions: Record<string, JudgeQuestion> = {};
  for (const c of EDIT_CHECKS) questions[c.id] = { type: 'noul', instructions: c.q };
  const a = await askCached(store, judge, state, questions, { signal });
  return {
    model: judge.model,
    at: Date.now(),
    checks: EDIT_CHECKS.map((c) => ({ id: c.id, label: c.label, p: round(yes(a[c.id]) ?? 0) })),
  };
}

// ---------- explanations ----------

const claimsOf = (e: Explanation) => [...(e.effects ?? []), ...(e.watch ?? [])].filter((c) => c.trim()).slice(0, 12);

/**
 * Checks an explanation against the source: which effects / watch items the
 * code does not support, and (when `previous` is given) whether an explanation
 * written for older code still holds.
 */
export async function checkExplanation(
  store: Store,
  judge: Judge,
  node: GraphNode,
  source: string,
  e: Explanation,
  opts: { stillHolds?: boolean; signal?: AbortSignal } = {},
): Promise<{ unsupported: string[]; holds?: number }> {
  const claims = claimsOf(e);
  const questions: Record<string, JudgeQuestion> = {};
  claims.forEach((c, i) => {
    questions[`c${i}`] = { type: 'noul', instructions: `Is this statement about the ${node.kind} ${node.name} supported by its source code? Statement: "${c}"` };
  });
  if (opts.stillHolds) {
    questions.holds = {
      type: 'noul',
      instructions: `Does the explanation still describe what the current source code of ${node.name} does, with nothing important missing or wrong?`,
    };
  }
  if (!Object.keys(questions).length) return { unsupported: [] };
  const state: Record<string, unknown> = { kind: node.kind, name: node.name, source: source.slice(0, 60_000) };
  if (opts.stillHolds) state.explanation = { gist: e.gist, steps: e.steps, input: e.input, output: e.output, effects: e.effects, watch: e.watch };
  const a = await askCached(store, judge, state, questions, { signal: opts.signal });
  return {
    unsupported: claims.filter((_, i) => (yes(a[`c${i}`]) ?? 1) < 0.5),
    holds: opts.stillHolds ? yes(a.holds) : undefined,
  };
}

// ---------- ambiguous calls ----------

/** What Jev sees for one ambiguous call: the call in context and each candidate's head. */
export function callQuestion(root: string, byId: Map<string, GraphNode>, site: AmbiguousCall, readFile: (rel: string) => string[] | undefined) {
  const lines = readFile(site.file);
  if (!lines) return undefined;
  const from = byId.get(site.from);
  const at = site.line - 1;
  const code = lines.slice(Math.max(0, at - 8), at + 4).join('\n');
  const criteria: Record<string, string> = {};
  const candidates: Record<string, unknown> = {};
  const labels: Record<string, string> = {};
  site.candidates.forEach((id, i) => {
    const n = byId.get(id);
    const label = `c${i + 1}`;
    labels[label] = id;
    const parent = n?.parent ? byId.get(n.parent) : undefined;
    const where = `${n?.file ?? '?'}:${n?.startLine ?? '?'}`;
    // a local helper (two functions each define their own `push`): say which function it lives in
    const outer = n ? enclosingFn(byId, n) : undefined;
    criteria[label] = `${n?.kind ?? 'symbol'} ${parent && parent.kind === 'class' ? `${parent.name}.` : ''}${n?.name ?? id} in ${where}${outer ? `, defined inside ${outer.kind} ${outer.name}` : ''}`;
    const src = n ? (readSource(root, n) ?? '') : '';
    candidates[label] = { kind: n?.kind, name: n?.name, class: parent?.kind === 'class' ? parent.name : undefined, file: n?.file, signature: n?.signature, head: src.split('\n').slice(0, 14).join('\n') };
  });
  const state = {
    call: { file: site.file, line: site.line, expression: `${site.receiver ? `${site.receiver}.` : ''}${site.name}${site.args ?? '()'}`, in: from ? `${from.kind} ${from.name}` : undefined, code },
    candidates,
  };
  // the static analysis matches by name only, so sometimes every candidate is wrong (a method of another object, a library call)
  criteria.none = 'none of these: the call goes to something else (a method of a different class or object, a library or a built-in)';
  const questions: Record<string, JudgeQuestion> = {
    target: { type: 'choice', instructions: `Which candidate definition does the call \`${state.call.expression}\` on line ${site.line} of ${site.file} invoke when this code runs?`, criteria },
  };
  return { state, questions, labels };
}

/** key in a call's probabilities for "none of the candidates" */
export const NONE = 'none';

/** the innermost function or method whose body contains this definition */
function enclosingFn(byId: Map<string, GraphNode>, n: GraphNode): GraphNode | undefined {
  if (!n.file || !n.startLine) return undefined;
  let best: GraphNode | undefined;
  for (const m of byId.values()) {
    if (m === n || m.file !== n.file || (m.kind !== 'function' && m.kind !== 'method') || !m.startLine || !m.endLine) continue;
    if (m.startLine < n.startLine && m.endLine >= (n.endLine ?? n.startLine) && (!best || m.endLine - m.startLine < best.endLine! - best.startLine!)) best = m;
  }
  return best;
}

export type CallHints = Map<string, { candidates: string; probs: Record<string, number> }>;

/**
 * Resolves ambiguous calls: cached answers first (free), then up to `limit`
 * new questions, a few at a time. Returns the hints and whether they changed.
 */
export async function judgeCalls(opts: {
  root: string;
  store: Store;
  judge: Judge;
  sites: AmbiguousCall[];
  byId: Map<string, GraphNode>;
  hints: CallHints;
  limit: number;
  signal: AbortSignal;
  onProgress?: () => void;
}): Promise<{ changed: boolean; asked: number; error?: string }> {
  const files = new Map<string, string[] | undefined>();
  const readFile = (rel: string) => {
    if (!files.has(rel)) {
      try {
        files.set(rel, fs.readFileSync(path.join(opts.root, rel), 'utf8').split('\n'));
      } catch {
        files.set(rel, undefined);
      }
    }
    return files.get(rel);
  };
  let changed = false;
  const keep = new Set(opts.sites.map((s) => s.key));
  for (const k of [...opts.hints.keys()]) if (!keep.has(k)) (opts.hints.delete(k), (changed = true));

  const apply = (site: AmbiguousCall, labels: Record<string, string>, a: { type: string; probabilities?: Record<string, number> } | undefined) => {
    if (a?.type !== 'choice' || !a.probabilities) return;
    const probs: Record<string, number> = {};
    for (const [label, p] of Object.entries(a.probabilities)) {
      if (labels[label]) probs[labels[label]] = round(p);
      else if (label === 'none') probs[NONE] = round(p);
    }
    const prev = opts.hints.get(site.key);
    const cands = site.candidates.join('|');
    if (!prev || prev.candidates !== cands || JSON.stringify(prev.probs) !== JSON.stringify(probs)) {
      opts.hints.set(site.key, { candidates: cands, probs });
      changed = true;
    }
  };

  const todo: { site: AmbiguousCall; q: NonNullable<ReturnType<typeof callQuestion>> }[] = [];
  for (const site of opts.sites) {
    const q = callQuestion(opts.root, opts.byId, site, readFile);
    if (!q) continue;
    const hit = cachedOnly(opts.store, opts.judge.model, q.state, q.questions);
    if (hit) apply(site, q.labels, hit.target);
    else todo.push({ site, q });
  }
  let asked = 0;
  let error: string | undefined;
  const queue = todo.slice(0, opts.limit);
  const worker = async () => {
    while (queue.length && !opts.signal.aborted && !error) {
      const { site, q } = queue.shift()!;
      try {
        const a = await askCached(opts.store, opts.judge, q.state, q.questions, { signal: AbortSignal.any([opts.signal, AbortSignal.timeout(60_000)]) });
        asked++;
        apply(site, q.labels, a.target);
        opts.onProgress?.();
      } catch (e) {
        if (opts.signal.aborted) return;
        error = (e as Error).message;
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { changed, asked, error };
}

const round = (p: number) => Math.round(p * 1000) / 1000;

// ---------- shared ----------

/** Reads project files once per pass, as lines. */
export function fileReader(root: string) {
  const files = new Map<string, string[] | undefined>();
  return (rel: string) => {
    if (!files.has(rel)) {
      try {
        files.set(rel, fs.readFileSync(path.join(root, rel), 'utf8').split('\n'));
      } catch {
        files.set(rel, undefined);
      }
    }
    return files.get(rel);
  };
}

/** Runs `fn` over items, `n` at a time; stops at the first error and returns its message. */
export async function pool<T>(items: T[], n: number, signal: AbortSignal, fn: (x: T) => Promise<void>): Promise<string | undefined> {
  const queue = [...items];
  let error: string | undefined;
  const worker = async () => {
    while (queue.length && !signal.aborted && !error) {
      const x = queue.shift()!;
      try {
        await fn(x);
      } catch (e) {
        if (signal.aborted) return;
        error = (e as Error).message;
      }
    }
  };
  await Promise.all(Array.from({ length: n }, worker));
  return error;
}

const qualified = (byId: Map<string, GraphNode>, n: GraphNode) => {
  const parent = n.parent ? byId.get(n.parent) : undefined;
  return `${parent?.kind === 'class' ? `${parent.name}.` : ''}${n.name}`;
};

// ---------- roles ----------

/** Which nodes get a role: code files, classes and functions outside tests. */
export const roleWorthy = (n: GraphNode) => !n.test && (n.kind === 'class' || n.kind === 'function' || (n.kind === 'file' && !!n.lang));

export function roleQuestion(root: string, byId: Map<string, GraphNode>, n: GraphNode, uses: string[], usedBy: string[]) {
  const src = readSource(root, n) ?? '';
  const state = {
    kind: n.kind,
    name: qualified(byId, n),
    file: n.file,
    signature: n.signature,
    uses: uses.slice(0, 12),
    // a bucket, not names: new callers elsewhere shouldn't make this a new (paid) question
    callers: usedBy.length === 0 ? 'none in the project' : usedBy.length <= 2 ? 'one or two' : usedBy.length <= 8 ? 'several' : 'many',
    source: src.split('\n').slice(0, n.kind === 'file' ? 80 : 50).join('\n').slice(0, 6000),
  };
  const criteria = Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [k, `${v.label}: ${v.hint}`]));
  const questions: Record<string, JudgeQuestion> = { role: { type: 'choice', instructions: `What is this ${n.kind} mainly for in its project?`, criteria } };
  return { state, questions };
}

export function roleFrom(a: Answers | undefined): NodeRole | undefined {
  const r = a?.role;
  if (r?.type !== 'choice' || !(r.choice in ROLES)) return undefined;
  return { id: r.choice as RoleId, p: round(r.probabilities[r.choice] ?? r.confidence) };
}

// ---------- hidden links ----------

export function linkQuestion(byId: Map<string, GraphNode>, c: LinkCandidate, readFile: (rel: string) => string[] | undefined) {
  const side = (u: LinkCandidate['a']) => {
    const n = byId.get(u.node);
    const lines = readFile(u.file) ?? [];
    return {
      node: n ? `${n.kind} ${qualified(byId, n)}` : u.node,
      file: `${u.file}:${u.line}`,
      call: u.callName,
      code: lines.slice(Math.max(0, u.line - 5), u.line + 4).join('\n').slice(0, 2500),
    };
  };
  const a = side(c.a);
  const b = side(c.b);
  const an = a.node.replace(/^\w+ /, '');
  const bn = b.node.replace(/^\w+ /, '');
  const state = { shared_string: c.value, a, b };
  const questions: Record<string, JudgeQuestion> = {
    link: {
      type: 'choice',
      instructions: `Both ${an} and ${bn} use the string "${c.value}". Are they connected at runtime through it (an event, message, queue, request, key or registration)?`,
      criteria: {
        a_to_b: `yes: ${an} sends, triggers or registers something that ${bn} receives, handles or reads through "${c.value}"`,
        b_to_a: `yes: ${bn} sends, triggers or registers something that ${an} receives, handles or reads through "${c.value}"`,
        none: `no: they only happen to use the same text, or neither side causes the other`,
      },
    },
  };
  return { state, questions };
}

export const SUGGEST_AT = 0.6;

export function suggestionFrom(c: LinkCandidate, a: Answers | undefined, byId: Map<string, GraphNode>): LinkSuggestion | undefined {
  const r = a?.link;
  if (r?.type !== 'choice') return undefined;
  const ab = r.probabilities.a_to_b ?? 0;
  const ba = r.probabilities.b_to_a ?? 0;
  const p = Math.max(ab, ba);
  if (p < SUGGEST_AT) return undefined;
  const [from, to] = ab >= ba ? [c.a.node, c.b.node] : [c.b.node, c.a.node];
  const name = (id: string) => byId.get(id)?.name ?? id;
  return { key: c.key, from, to, fromName: name(from), toName: name(to), value: c.value, p: round(p) };
}

// ---------- runtime spans ----------

export function spanQuestion(root: string, byId: Map<string, GraphNode>, span: AmbiguousSpan) {
  const criteria: Record<string, string> = {};
  const candidates: Record<string, unknown> = {};
  const labels: Record<string, string> = {};
  span.candidates.forEach((id, i) => {
    const n = byId.get(id);
    const label = `c${i + 1}`;
    labels[label] = id;
    criteria[label] = n ? `${n.kind} ${qualified(byId, n)} in ${n.file}:${n.startLine ?? '?'}` : id;
    candidates[label] = n ? { signature: n.signature, head: (readSource(root, n) ?? '').split('\n').slice(0, 12).join('\n') } : {};
  });
  const state = { span: { name: span.name, attributes: span.attributes }, candidates };
  const questions: Record<string, JudgeQuestion> = {
    node: { type: 'choice', instructions: `An OpenTelemetry span named "${span.name}" was recorded. Which candidate function produced it?`, criteria },
  };
  return { state, questions, labels };
}

// ---------- search ----------

const STOP = new Set('the and for are was were with what where which who whom how does did this that from into are is be can could should would will its it of to in on at by an a or not all any get set use used uses using code file files function functions there here when then than'.split(' '));

/** Words of a query worth searching for, with naive stems (saved → save, users → user). */
export function queryWords(q: string): string[] {
  const out = new Set<string>();
  for (const w of q.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []) {
    if (STOP.has(w)) continue;
    out.add(w);
    const stem = w.replace(/(ing|ed|es|s)$/, '');
    if (stem.length >= 3 && stem !== w) out.add(stem);
  }
  return [...out];
}

export function rankQuestion(query: string, cands: GraphNode[], byId: Map<string, GraphNode>, roles: Map<string, NodeRole>) {
  const criteria: Record<string, string> = {};
  const labels: Record<string, string> = {};
  cands.forEach((n, i) => {
    const label = `c${i + 1}`;
    labels[label] = n.id;
    const role = roles.get(n.id);
    criteria[label] = `${n.kind} ${qualified(byId, n)}${n.file && n.kind !== 'file' ? ` in ${n.file}` : ''}${n.signature ? ` ${n.signature.slice(0, 80)}` : ''}${role ? ` (${ROLES[role.id].label})` : ''}`;
  });
  const questions: Record<string, JudgeQuestion> = {
    best: { type: 'choice', instructions: `A developer searching this codebase typed: "${query}". Which code element are they most likely looking for?`, criteria },
  };
  return { state: { query }, questions, labels };
}

// ---------- questions to the agent ----------

export const INTENTS = {
  lookup: 'find where something is, or what calls or uses it',
  explain: 'understand how or why something works',
  change: 'wants code added, changed, fixed or removed',
  debug: 'investigate an error, failure or unexpected behaviour',
  other: 'something else (general question, chit-chat)',
} as const;

export function routeQuestion(text: string, cands: GraphNode[], byId: Map<string, GraphNode>) {
  const criteria: Record<string, string> = { none: 'none of these: the question is not about a specific part of the code listed here' };
  const labels: Record<string, string> = {};
  cands.forEach((n, i) => {
    const label = `c${i + 1}`;
    labels[label] = n.id;
    criteria[label] = `${n.kind} ${qualified(byId, n)}${n.file && n.kind !== 'file' ? ` in ${n.file}` : ''}`;
  });
  const questions: Record<string, JudgeQuestion> = {
    intent: { type: 'choice', instructions: 'What kind of request is this, from a developer to a coding assistant?', criteria: { ...INTENTS } },
    focus: { type: 'choice', instructions: 'Which part of the code is the request mainly about?', criteria },
  };
  return { state: { request: text.slice(0, 2000) }, questions, labels };
}
