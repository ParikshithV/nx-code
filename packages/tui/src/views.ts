import { BOUNDARY_KINDS, KIND_GLYPH, truncate, type EdgeKind, type Flow, type NodeRef } from '@nx-code/protocol';
import type { Line } from './ui.js';

// ---------- command bar ----------

export type CommandName = 'search' | 'open' | 'trace' | 'web' | 'mcp' | 'ai' | 'agent' | 'explore' | 'edits' | 'container' | 'connect' | 'help' | 'quit';

const ALIASES: Record<string, CommandName> = {
  s: 'search', search: 'search', find: 'search',
  o: 'open', open: 'open', inspect: 'open',
  t: 'trace', trace: 'trace', flow: 'trace',
  w: 'web', web: 'web', graph: 'web',
  mcp: 'mcp',
  ai: 'ai',
  agent: 'agent', chat: 'agent',
  explore: 'explore', x: 'explore',
  edits: 'edits', e: 'edits',
  container: 'container', run: 'container',
  connect: 'connect', remote: 'connect',
  help: 'help', h: 'help', '?': 'help',
  q: 'quit', quit: 'quit', exit: 'quit',
};

/** "/trace up createUser" → { name: 'trace', args: ['up', 'createUser'] }; unknown → name undefined */
export function parseCommand(line: string): { name?: CommandName; raw: string; args: string[] } {
  const parts = line.trim().replace(/^[/:]/, '').split(/\s+/).filter(Boolean);
  const raw = (parts[0] ?? '').toLowerCase();
  return { name: ALIASES[raw], raw, args: parts.slice(1) };
}

export const COMMAND_HELP: string[] = [
  '/search <text>         find functions, files, routes, tables, env vars   (/s)',
  '/open <name|id>        inspect a node                                    (/o)',
  '/trace [up] <name>     follow the flow down (or what leads up to it)     (/t)',
  '/web                   link to the web graph, focused on what you see    (/w, or w)',
  '/mcp [on|off]          use the graph from Claude Code / Codex',
  '/ai [on|off]           the AI switch',
  '/explore /edits /agent /container   switch view',
  '/connect               how to work on a remote machine',
  '/quit',
];

// ---------- neighbourhood ----------

export const EDGE_WORD: Partial<Record<EdgeKind, string>> = {
  calls: 'calls',
  http: 'HTTP',
  serves: 'handler',
  queries: 'SQL',
  reads_env: 'env',
  external: 'API',
  imports: 'import',
  annotated: 'link',
};

export function refRow(r: NodeRef, width: number): string {
  const kind = r.edgeKind ? `${EDGE_WORD[r.edgeKind] ?? r.edgeKind} ` : '';
  return truncate(`${kind}${KIND_GLYPH[r.kind]} ${r.name}`, width);
}

/** unique neighbours (several edges between the same pair collapse into one row) */
export function uniqueRefs(list: NodeRef[]): NodeRef[] {
  const seen = new Set<string>();
  return list.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
}

// ---------- flow pipeline ----------

const isBoundary = (r: NodeRef) => (BOUNDARY_KINDS as readonly string[]).includes(r.kind);

/**
 * A flow as a vertical pipeline of boxes in one column. When a box doesn't
 * continue the one above it (a branch), its connector names where it comes from.
 * Returns the lines and, per step (0 = entry), the line where its box starts.
 */
export function pipelineLines(flow: Flow, sel: number, width: number): { lines: Line[]; starts: number[]; items: NodeRef[] } {
  const items = [{ depth: 0, node: flow.entry, via: undefined as Flow['steps'][number]['via'] }, ...flow.steps];
  const lines: Line[] = [];
  const starts: number[] = [];
  const bw = Math.max(24, Math.min(68, width - 2));
  items.forEach((it, i) => {
    const indent = '';
    const mid = Math.floor(bw / 2);
    const selected = i === sel;
    const color = selected ? 'cyan' : isBoundary(it.node) ? 'magenta' : undefined;
    if (i > 0) {
      let parent = i - 1;
      while (parent > 0 && items[parent].depth >= it.depth) parent--;
      const from = parent !== i - 1 ? `from ${truncate(items[parent].node.name, 24)} · ` : '';
      const via = it.via ? `${EDGE_WORD[it.via.kind] ?? it.via.kind}${it.via.label ? ` ${truncate(it.via.label, 40)}` : ''}` : '';
      lines.push({ text: truncate(`${indent}${' '.repeat(mid)}│ ${from}${via}`, width), dim: true });
    }
    starts.push(lines.length);
    const top = i > 0 ? `╭${'─'.repeat(mid - 1)}▼${'─'.repeat(bw - mid - 2)}╮` : `╭${'─'.repeat(bw - 2)}╮`;
    const where = it.node.file ? `  ${it.node.file.split('/').slice(-2).join('/')}${it.node.line ? `:${it.node.line}` : ''}` : '';
    const body = truncate(`${selected ? '▸ ' : ''}${KIND_GLYPH[it.node.kind]} ${it.node.name}${where}`, bw - 4);
    const hasNext = i + 1 < items.length;
    const bottom = hasNext ? `╰${'─'.repeat(mid - 1)}┬${'─'.repeat(bw - mid - 2)}╯` : `╰${'─'.repeat(bw - 2)}╯`;
    lines.push({ text: indent + top, color, bold: selected });
    lines.push({ text: `${indent}│ ${body.padEnd(bw - 4)} │`, color, bold: selected });
    lines.push({ text: indent + bottom, color, bold: selected });
  });
  return { lines, starts, items: items.map((x) => x.node) };
}
