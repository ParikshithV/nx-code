import React, { useEffect, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';

export interface Line {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
  inverse?: boolean;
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

/** single-line text input driven by useInput */
export function useLineInput(active: boolean, onSubmit: (v: string) => void) {
  const [value, setValue] = useState('');
  useInput(
    (input, key) => {
      if (key.return) {
        if (value.trim()) onSubmit(value);
        setValue('');
      } else if (key.backspace || key.delete) setValue((v) => v.slice(0, -1));
      else if (key.ctrl && input === 'u') setValue('');
      else if (!key.ctrl && !key.meta && !key.escape && !key.tab && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow && !key.pageUp && !key.pageDown && input)
        setValue((v) => v + input);
    },
    { isActive: active },
  );
  return [value, setValue] as const;
}

export function Scroll({ lines, height, offset, color }: { lines: Line[]; height: number; offset: number; color?: string }) {
  const start = Math.max(0, Math.min(offset, Math.max(0, lines.length - height)));
  const view = lines.slice(start, start + height);
  return (
    <Box flexDirection="column" height={height}>
      {view.map((l, i) => (
        <Text key={i} color={l.color ?? color} dimColor={l.dim} bold={l.bold} inverse={l.inverse} wrap="truncate">
          {l.text || ' '}
        </Text>
      ))}
    </Box>
  );
}
