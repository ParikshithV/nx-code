import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { KIND_GLYPH, truncate, type GraphNode, type NxClient } from '@flocode/protocol';
import { BORDER, Hints, InputText, THEME, useLineInput } from './ui.js';
import { COMMANDS, parseCommand, suggestCommands, type CommandSpec } from './views.js';

type Item =
  | { kind: 'cmd'; spec: CommandSpec }
  | { kind: 'recent'; line: string }
  | { kind: 'node'; node: GraphNode }
  | { kind: 'opt'; value: string };

/** rows the palette takes on screen for a given number of suggestion rows */
export const paletteHeight = (rows: number) => rows + 4;

/**
 * The command palette (Ctrl+K, `:`, or `/` outside a text field).
 * Suggests commands as you type, completes node names for /open, /trace and /search,
 * lists recent commands when empty. Tab completes, Enter runs, ↑↓ choose, Esc closes.
 */
export function CommandBar({
  client,
  projectId,
  width,
  rows,
  history,
  onRun,
  onClose,
}: {
  client: NxClient;
  projectId: string;
  width: number;
  /** suggestion rows to show */
  rows: number;
  history: string[];
  onRun(line: string): void;
  onClose(): void;
}) {
  const [sel, setSel] = useState(0);
  const [touched, setTouched] = useState(false);
  const [nodes, setNodes] = useState<GraphNode[]>([]);

  const [value, , li] = useLineInput(true, () => {}, (input, key, cur) => {
    if (key.escape) {
      onClose();
      return true;
    }
    if (key.upArrow || key.downArrow) {
      if (!items.length) return true;
      setTouched(true);
      setSel((s) => (s + (key.upArrow ? items.length - 1 : 1)) % items.length);
      return true;
    }
    if (key.tab) {
      const it = items[sel];
      if (it) cur.set(complete(cur.value, it));
      setTouched(false);
      setSel(0);
      return true;
    }
    if (key.return) {
      submit(cur.value);
      return true;
    }
    // typing resets the highlight to the best match
    if (input && !key.ctrl && !key.meta) {
      setSel(0);
      setTouched(false);
    }
    return false;
  });

  const text = value.replace(/^[/:]/, '');
  const spaced = /\s/.test(text);
  const { name, args } = parseCommand(text);
  const spec = name ? COMMANDS.find((c) => c.name === name) : undefined;
  const argText = spec?.name === 'trace' && (args[0] === 'up' || args[0] === 'down') ? args.slice(1).join(' ') : args.join(' ');

  // node completions for /open, /trace, /search
  useEffect(() => {
    if (!spaced || spec?.complete !== 'node' || argText.trim().length < 1) return setNodes([]);
    let live = true;
    const t = setTimeout(() => {
      client.call('graph.search', { projectId, query: argText, limit: rows }).then((r) => live && setNodes(r), () => {});
    }, 90);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [spaced, spec?.complete, argText, client, projectId, rows]);

  const items: Item[] = useMemo(() => {
    if (!spaced) {
      const cmds = suggestCommands(text).map((s) => ({ kind: 'cmd' as const, spec: s }));
      if (text) return cmds;
      const recent = history.slice(-3).reverse().map((line) => ({ kind: 'recent' as const, line }));
      return [...recent, ...cmds];
    }
    if (!spec) return [];
    if (spec.complete === 'node') return nodes.map((node) => ({ kind: 'node' as const, node }));
    if (Array.isArray(spec.complete)) return spec.complete.filter((o) => o.startsWith(argText.trim())).map((value) => ({ kind: 'opt' as const, value }));
    return [];
  }, [spaced, text, history, spec, nodes, argText]);

  /** the input after accepting a suggestion with Tab */
  function complete(cur: string, it: Item): string {
    const t = cur.replace(/^[/:]/, '');
    if (it.kind === 'cmd') return `${it.spec.name}${it.spec.args ? ' ' : ''}`;
    if (it.kind === 'recent') return it.line.replace(/^\//, '');
    const head = t.split(/\s+/)[0];
    const up = spec?.name === 'trace' && (args[0] === 'up' || args[0] === 'down') ? `${args[0]} ` : '';
    return `${head} ${up}${it.kind === 'node' ? it.node.name : it.value}`;
  }

  function submit(cur: string) {
    const t = cur.replace(/^[/:]/, '').trim();
    const it = items[sel];
    if (!t && !it) return;
    // a partly typed command name: take the highlighted command
    if (!/\s/.test(t) && it && (it.kind === 'cmd' || it.kind === 'recent') && (!parseCommand(t).name || touched || !t)) {
      if (it.kind === 'recent') return onRun(it.line);
      if (it.spec.args && it.spec.args.startsWith('<')) return li.set(`${it.spec.name} `);
      return onRun(`/${it.spec.name}`);
    }
    // a node suggestion: run on its id so the right one opens (search keeps the typed text unless one was picked)
    if (it?.kind === 'node' && (spec?.name !== 'search' || touched)) {
      const up = spec?.name === 'trace' && (args[0] === 'up' || args[0] === 'down') ? `${args[0]} ` : '';
      return onRun(`/${spec?.name === 'search' ? 'open' : spec!.name} ${up}${it.node.id}`);
    }
    if (it?.kind === 'opt' && touched) return onRun(`/${spec!.name} ${it.value}`);
    onRun(`/${t}`);
  }

  const offset = Math.max(0, Math.min(sel - rows + 1, items.length - rows));
  const shown = items.slice(offset, offset + rows);
  const hint = spec && spaced && spec.args ? `/${spec.name} ${spec.args}` : '';
  const w = width - 4;

  return (
    <Box flexDirection="column" borderStyle={BORDER} borderColor={THEME.accent} paddingX={1} height={paletteHeight(rows)} width={width}>
      <Text wrap="truncate">
        <Text color={THEME.accent} bold>
          {'› /'}
        </Text>
        <InputText value={li.value.replace(/^[/:]/, '')} cursor={Math.max(0, li.cursor - (/^[/:]/.test(li.value) ? 1 : 0))} placeholder="type a command, e.g. trace POST /login" />
        {hint ? <Text color={THEME.muted}>{'   '}{hint}</Text> : null}
      </Text>
      <Box flexDirection="column" height={rows}>
        {shown.map((it, i) => {
          const on = offset + i === sel;
          return (
            <Text key={i} wrap="truncate" backgroundColor={on ? THEME.sel : undefined}>
              <Text color={on ? THEME.accent : THEME.border}>{on ? '▸ ' : '  '}</Text>
              {row(it, w - 2, on)}
            </Text>
          );
        })}
        {!items.length && spaced && spec?.complete === 'node' && argText ? <Text color={THEME.muted}>  no matching nodes — Enter runs it as typed</Text> : null}
        {!items.length && spaced && spec?.complete === 'node' && !argText ? (
          <Text color={THEME.muted}>  start typing a name{spec.name === 'trace' ? ' (add "up" first for what leads here) — Enter alone uses the node you are on' : ''}</Text>
        ) : null}
        {!items.length && spaced && !spec ? <Text color={THEME.warn}>  unknown command — /help lists them</Text> : null}
      </Box>
      <Hints
        items={[
          ['Tab', 'complete'],
          ['Enter', 'run'],
          ['↑↓', 'choose'],
          ['Esc', 'close'],
        ]}
      />
    </Box>
  );
}

function row(it: Item, w: number, on: boolean) {
  if (it.kind === 'cmd') {
    const head = `/${it.spec.name}${it.spec.args ? ` ${it.spec.args}` : ''}`;
    return (
      <Text>
        <Text color={on ? 'white' : undefined} bold={on}>
          {head.padEnd(22)}
        </Text>
        <Text color={THEME.muted}>{truncate(it.spec.desc, Math.max(10, w - 24))}</Text>
      </Text>
    );
  }
  if (it.kind === 'recent')
    return (
      <Text>
        <Text color={THEME.muted}>{'recent'.padEnd(8)}</Text>
        <Text color={on ? 'white' : undefined}>{truncate(it.line, w - 8)}</Text>
      </Text>
    );
  if (it.kind === 'opt') return <Text color={on ? 'white' : undefined}>{it.value}</Text>;
  const n = it.node;
  const where = n.file ? `${n.file}${n.startLine && n.kind !== 'file' ? `:${n.startLine}` : ''}` : n.kind;
  const io = n.kind === 'route' || n.kind === 'table' || n.kind === 'env' || n.kind === 'external';
  return (
    <Text>
      <Text color={io ? THEME.io : THEME.accent}>{KIND_GLYPH[n.kind]} </Text>
      <Text color={on ? 'white' : undefined} bold={on}>
        {truncate(n.name, Math.max(12, Math.floor(w * 0.5)))}
      </Text>
      <Text color={THEME.muted}>{'  '}{truncate(where, Math.max(8, w - n.name.length - 6))}</Text>
    </Text>
  );
}
