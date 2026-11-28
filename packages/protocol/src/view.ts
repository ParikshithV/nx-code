import type { Flow, GraphNode, NodeDetail, NodeKind, NodeRef } from './types.js';

export const KIND_GLYPH: Record<NodeKind, string> = {
  dir: '▣',
  file: '▤',
  class: '◆',
  function: 'ƒ',
  method: 'm',
  route: '⇄',
  table: '⛁',
  env: '$',
  external: '☁',
};

export function refLabel(n: NodeRef | GraphNode): string {
  const where = n.file ? ` ${n.file}${'line' in n && n.line ? `:${n.line}` : 'startLine' in n && n.startLine ? `:${n.startLine}` : ''}` : '';
  return `${KIND_GLYPH[n.kind]} ${n.name}${where}`;
}

/** Indented text rendering of a flow, used by the TUI and by agent tools. */
export function formatFlow(flow: Flow): string {
  const lines = [refLabel(flow.entry)];
  for (const s of flow.steps) {
    const via = s.via ? `-${s.via.kind}${s.via.label ? `(${truncate(s.via.label, 40)})` : ''}→ ` : '';
    lines.push(`${'  '.repeat(s.depth)}└ ${via}${refLabel(s.node)}`);
  }
  return lines.join('\n');
}

export function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ');
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/**
 * A plain-language description of a node built only from the graph: no AI,
 * same input → same text. Shown when AI is off (and next to AI summaries).
 */
export function structuralSummary(d: Pick<NodeDetail, 'node' | 'callers' | 'callees' | 'children' | 'tests' | 'runtime'>): string[] {
  const n = d.node;
  const out: string[] = [];
  const names = (list: NodeRef[], max = 3) => {
    const uniq = [...new Map(list.map((r) => [r.id, r])).values()];
    const shown = uniq.slice(0, max).map((r) => r.name);
    return uniq.length > max ? `${shown.join(', ')} and ${uniq.length - max} more` : shown.join(', ');
  };
  const by = (list: NodeRef[], ...kinds: string[]) => list.filter((r) => r.edgeKind && kinds.includes(r.edgeKind));
  const plural = (k: number, one: string, many = one + 's') => `${k} ${k === 1 ? one : many}`;

  if (n.kind === 'dir' || n.kind === 'file') {
    const kids = d.children;
    const count = (k: string) => kids.filter((c) => c.kind === k).length;
    const parts = [
      count('dir') && plural(count('dir'), 'folder'),
      count('file') && plural(count('file'), 'file'),
      count('class') && plural(count('class'), 'class', 'classes'),
      count('function') && plural(count('function'), 'function'),
      count('method') && plural(count('method'), 'method'),
    ].filter(Boolean);
    out.push(parts.length ? `Contains ${parts.join(', ')}.` : 'Empty, or nothing nx-code can parse.');
  } else if (n.kind === 'route') {
    const methods = (n.meta?.methods as string[] | undefined)?.join(', ');
    const handlers = by(d.callees, 'serves');
    const clients = by(d.callers, 'http');
    out.push(`HTTP route${methods ? ` (${methods})` : ''}${handlers.length ? `, handled by ${names(handlers)}` : ', no handler found in the code'}.`);
    out.push(clients.length ? `Requested by ${names(clients)}.` : 'No client in this codebase calls it.');
  } else if (n.kind === 'table') {
    const q = by(d.callers, 'queries');
    out.push(`Database table${q.length ? ` used by ${names(q)}` : ''}.`);
  } else if (n.kind === 'env') {
    const r = by(d.callers, 'reads_env');
    out.push(`Environment variable${r.length ? ` read by ${names(r)}` : ''}.`);
  } else if (n.kind === 'external') {
    const r = by(d.callers, 'external', 'http');
    out.push(`External service${r.length ? ` called by ${names(r)}` : ''}.`);
  } else {
    const callers = by(d.callers, 'calls');
    const served = by(d.callers, 'serves');
    const calls = by(d.callees, 'calls');
    if (served.length) out.push(`Handles ${names(served)}.`);
    out.push(callers.length ? `Called by ${names(callers)}.` : served.length ? '' : `Nothing in the code calls it${n.test ? ' (it is a test)' : ''}.`);
    if (calls.length) out.push(`Calls ${names(calls, 4)}.`);
    const io = [
      by(d.callees, 'http').length && `makes HTTP requests to ${names(by(d.callees, 'http'))}`,
      by(d.callees, 'queries').length && `queries ${names(by(d.callees, 'queries'))}`,
      by(d.callees, 'reads_env').length && `reads ${names(by(d.callees, 'reads_env'))}`,
      by(d.callees, 'external').length && `talks to ${names(by(d.callees, 'external'))}`,
    ].filter(Boolean);
    if (io.length) out.push(`Side effects: ${io.join('; ')}.`);
    else if (!calls.length) out.push('No calls or I/O found.');
  }
  const ann = [...by(d.callers, 'annotated'), ...by(d.callees, 'annotated')];
  if (ann.length) out.push(`${plural(ann.length, 'manual link')}: ${names(ann)}.`);
  if (d.tests.length) out.push(`Reached by ${plural(d.tests.length, 'test')}.`);
  else if (!['dir', 'file', 'env', 'table', 'external'].includes(n.kind) && !n.test) out.push('No test reaches it.');
  if (d.runtime) out.push(`Seen at runtime: ${d.runtime.count} calls, ${d.runtime.errors} errors.`);
  return out.filter(Boolean);
}
