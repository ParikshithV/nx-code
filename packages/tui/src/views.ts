import { BOUNDARY_KINDS, KIND_GLYPH, truncate, type EdgeKind, type Flow, type NodeRef } from '@flocode/protocol';
import { THEME, clip, type Line } from './ui.js';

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

export interface CommandSpec {
  name: CommandName;
  /** argument hint shown after the name */
  args?: string;
  desc: string;
  /** what the argument completes to */
  complete?: 'node' | string[];
  short?: string;
}

/** The command palette's contents, in the order it lists them. */
export const COMMANDS: CommandSpec[] = [
  { name: 'search', args: '<text>', desc: 'find functions, files, routes, tables', complete: 'node', short: 's' },
  { name: 'open', args: '<name>', desc: 'inspect a node', complete: 'node', short: 'o' },
  { name: 'trace', args: '[up] <name>', desc: 'follow the flow (up: what leads here)', complete: 'node', short: 't' },
  { name: 'web', desc: 'link to the web graph, focused here', short: 'w' },
  { name: 'explore', desc: 'go to Explore' },
  { name: 'edits', desc: 'review proposed edits', short: 'e' },
  { name: 'agent', desc: 'chat with the agent (AI on)' },
  { name: 'container', desc: 'run the app in a container' },
  { name: 'ai', args: '[on|off]', desc: 'the AI switch', complete: ['on', 'off'] },
  { name: 'mcp', args: '[on|off]', desc: 'let Claude Code / Codex use the graph', complete: ['on', 'off'] },
  { name: 'connect', desc: 'work on a remote machine' },
  { name: 'help', desc: 'list commands', short: '?' },
  { name: 'quit', desc: 'exit flocode', short: 'q' },
];

export const COMMAND_HELP: string[] = COMMANDS.map((c) => `/${`${c.name}${c.args ? ` ${c.args}` : ''}`.padEnd(22)} ${c.desc}${c.short ? `  (/${c.short})` : ''}`);

/** Commands matching what has been typed for the command name (prefix first, then substring). */
export function suggestCommands(typed: string): CommandSpec[] {
  const t = typed.trim().replace(/^[/:]/, '').toLowerCase();
  if (!t) return COMMANDS;
  const exact = ALIASES[t];
  const pre = COMMANDS.filter((c) => c.name.startsWith(t));
  const sub = COMMANDS.filter((c) => !c.name.startsWith(t) && (c.name.includes(t) || c.desc.toLowerCase().includes(t)));
  const list = [...pre, ...sub];
  if (exact && !list.some((c) => c.name === exact)) list.unshift(COMMANDS.find((c) => c.name === exact)!);
  return list;
}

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
  // Jev's pick for an ambiguous call, or a plain guess between several candidates
  const how = r.judged && r.confidence !== undefined ? ` · Jev ${Math.round(r.confidence * 100)}%` : r.judged ? ' · Jev' : r.confidence !== undefined && r.confidence < 0.8 ? ' · maybe' : '';
  // candidates share a name: say where each one lives
  const where = r.defFile ? `  ${r.defFile.split('/').pop()}` : '';
  return truncate(`${kind}${KIND_GLYPH[r.kind]} ${r.name}${how}${where}`, width);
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
    const color = selected ? THEME.accent : isBoundary(it.node) ? THEME.io : undefined;
    if (i > 0) {
      let parent = i - 1;
      while (parent > 0 && items[parent].depth >= it.depth) parent--;
      const from = parent !== i - 1 ? `from ${truncate(items[parent].node.name, 24)} · ` : '';
      const via = it.via ? `${EDGE_WORD[it.via.kind] ?? it.via.kind}${it.via.label ? ` ${truncate(it.via.label, 40)}` : ''}` : '';
      lines.push({ text: clip(`${indent}${' '.repeat(mid)}│ ${from}${via}`, width), dim: true });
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
