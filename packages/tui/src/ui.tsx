import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';

export interface Line {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
  inverse?: boolean;
}

/** cut a line to a width, keeping its spaces (code and diffs need their indentation) */
export function clip(text: string, width: number): string {
  const t = text.replace(/\t/g, '  ');
  return t.length > width ? t.slice(0, Math.max(1, width - 1)) + '…' : t;
}

export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  const w = Math.max(10, width);
  for (const raw of text.split('\n')) {
    let line = raw.replace(/\t/g, '  ');
    if (!line) {
      out.push('');
      continue;
    }
    while (line.length > w) {
      let cut = line.lastIndexOf(' ', w);
      if (cut < w * 0.5) cut = w;
      out.push(line.slice(0, cut));
      line = line.slice(cut).replace(/^ /, '');
    }
    out.push(line);
  }
  return out;
}

export function useSize() {
  const { stdout } = useStdout();
  const [size, setSize] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  useEffect(() => {
    const on = () => setSize({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
    stdout.on('resize', on);
    return () => void stdout.off('resize', on);
  }, [stdout]);
  return size;
}

/** Colours for the whole TUI: a black canvas with one accent, no coloured blocks. */
export const THEME = {
  bg: '#000000',
  /** selected row / active pill */
  sel: '#1a2422',
  /** quiet panels (status bar, command bar) */
  panel: '#0e1011',
  /** brand colours, as in the logo and the website */
  accent: '#5eead4',
  accent2: '#a78bfa',
  border: '#2e3438',
  muted: '#7a8582',
  ok: '#6ee7a0',
  warn: '#fbbf24',
  err: '#f87185',
  io: '#a78bfa',
} as const;

/** ANSI: black background (256-colour 16 = #000000) and its reset */
const BG_ON = '\x1b[48;5;16m';
const BG_OFF = '\x1b[49m';
const onBlack = (ch: string) => `${BG_ON}${ch}${BG_OFF}`;

/**
 * Rounded box border whose characters carry the black background themselves.
 * Ink paints a Box's background only inside its border and draws the border with
 * a foreground colour alone, so plain borders show the terminal's own background.
 */
export const BORDER = {
  topLeft: onBlack('╭'),
  top: onBlack('─'),
  topRight: onBlack('╮'),
  right: onBlack('│'),
  bottomRight: onBlack('╯'),
  bottom: onBlack('─'),
  bottomLeft: onBlack('╰'),
  left: onBlack('│'),
};

export interface LineInput {
  value: string;
  cursor: number;
  set(v: string, cursor?: number): void;
}

/**
 * Single-line text input driven by useInput, with a cursor:
 * ←/→ move, Ctrl+A/E home/end, Ctrl+W delete word, Ctrl+U clear.
 * `intercept` sees keys first and returns true to swallow them (for suggestions, history).
 */
export function useLineInput(
  active: boolean,
  onSubmit: (v: string) => void,
  intercept?: (input: string, key: Parameters<Parameters<typeof useInput>[0]>[1], li: LineInput) => boolean,
) {
  const [state, setRaw] = useState({ value: '', cursor: 0 });
  // keys can arrive faster than renders: always edit the latest value
  const latest = useRef(state);
  const setState = (s: { value: string; cursor: number }) => {
    latest.current = s;
    setRaw(s);
  };
  const li: LineInput = {
    value: state.value,
    cursor: state.cursor,
    set: (v, c) => setState({ value: v, cursor: c ?? v.length }),
  };
  useInput(
    (input, key) => {
      if (intercept?.(input, key, { ...li, value: latest.current.value, cursor: latest.current.cursor })) return;
      const { value: v, cursor: c } = latest.current;
      if (key.return) {
        if (v.trim()) onSubmit(v);
        setState({ value: '', cursor: 0 });
      } else if (key.backspace || key.delete) {
        if (c > 0) setState({ value: v.slice(0, c - 1) + v.slice(c), cursor: c - 1 });
      } else if (key.leftArrow) setState({ value: v, cursor: Math.max(0, c - 1) });
      else if (key.rightArrow) setState({ value: v, cursor: Math.min(v.length, c + 1) });
      else if (key.ctrl && input === 'a') setState({ value: v, cursor: 0 });
      else if (key.ctrl && input === 'e') setState({ value: v, cursor: v.length });
      else if (key.ctrl && input === 'u') setState({ value: '', cursor: 0 });
      else if (key.ctrl && input === 'w') {
        const head = v.slice(0, c).replace(/\S+\s*$/, '');
        setState({ value: head + v.slice(c), cursor: head.length });
      } else if (!key.ctrl && !key.meta && !key.escape && !key.tab && !key.upArrow && !key.downArrow && !key.pageUp && !key.pageDown && input) {
        const clean = input.replace(/[\r\n]+/g, ' ');
        setState({ value: v.slice(0, c) + clean + v.slice(c), cursor: c + clean.length });
      }
    },
    { isActive: active },
  );
  return [state.value, (v: string) => setState({ value: v, cursor: v.length }), li] as const;
}

/** the text of a line input with a block cursor */
export function InputText({ value, cursor, placeholder, active = true }: { value: string; cursor?: number; placeholder?: string; active?: boolean }) {
  const c = cursor ?? value.length;
  if (!value && placeholder)
    return (
      <Text>
        {active ? <Text inverse> </Text> : null}
        <Text color={THEME.muted}>{placeholder}</Text>
      </Text>
    );
  return (
    <Text>
      {value.slice(0, c)}
      {active ? <Text inverse>{value[c] ?? ' '}</Text> : value[c] ?? ''}
      {value.slice(c + 1)}
    </Text>
  );
}

/** a muted key hint row: [["↑↓", "select"], ["Enter", "open"]] */
export function Hints({ items, msg, msgColor }: { items: [string, string][]; msg?: string; msgColor?: string }) {
  return (
    <Text wrap="truncate">
      {msg ? <Text color={msgColor ?? THEME.warn}>{msg}  </Text> : null}
      {items.map(([k, label], i) => (
        <Text key={k + label}>
          {i ? <Text color={THEME.border}>  </Text> : null}
          <Text color="white" bold>{k}</Text>
          <Text color={THEME.muted}> {label}</Text>
        </Text>
      ))}
    </Text>
  );
}

export function Scroll({ lines, height, offset, color }: { lines: Line[]; height: number; offset: number; color?: string }) {
  const start = Math.max(0, Math.min(offset, Math.max(0, lines.length - height)));
  const view = lines.slice(start, start + height);
  return (
    <Box flexDirection="column" height={height}>
      {view.map((l, i) => (
        <Text key={i} color={l.color ?? color} dimColor={l.dim} bold={l.bold} backgroundColor={l.inverse ? THEME.sel : undefined} wrap="truncate">
          {l.text || ' '}
        </Text>
      ))}
    </Box>
  );
}
