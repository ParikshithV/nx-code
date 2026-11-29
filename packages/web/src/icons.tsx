import type { EdgeKind, NodeKind } from '@flocode/protocol';
import type { CSSProperties } from 'react';

/** Stroke icons (24×24 grid, lucide-style). Kept local: no icon dependency. */
const P: Record<string, string[]> = {
  // node kinds
  dir: ['M3 7.5A2 2 0 0 1 5 5.5h4l2 2h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  file: ['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5', 'M9 13h6M9 17h4'],
  class: ['M12 3 20 7.5v9L12 21l-8-4.5v-9z', 'M4 7.5 12 12l8-4.5', 'M12 12v9'],
  function: ['M9 4C6.5 4 6 5.2 6 7v2.2c0 1.3-.8 2.3-2 2.8 1.2.5 2 1.5 2 2.8V17c0 1.8.5 3 3 3', 'M15 4c2.5 0 3 1.2 3 3v2.2c0 1.3.8 2.3 2 2.8-1.2.5-2 1.5-2 2.8V17c0 1.8-.5 3-3 3'],
  method: ['M9 4c-3.5 3.5-3.5 12.5 0 16', 'M15 4c3.5 3.5 3.5 12.5 0 16', 'M12 12h.01'],
  route: ['M4 8h14', 'M15 5l3 3-3 3', 'M20 16H6', 'M9 13l-3 3 3 3'],
  table: ['M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3z', 'M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6', 'M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3'],
  env: ['M7 4c-2.5 4-2.5 12 0 16', 'M17 4c2.5 4 2.5 12 0 16', 'M10 9l4 6', 'M14 9l-4 6'],
  external: ['M7 18.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.6 1.6 3.7 3.7 0 0 1-.4 7.4z'],
  // edge kinds
  calls: ['M5 12h14', 'M13 6l6 6-6 6'],
  http: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M3.5 9h17M3.5 15h17', 'M12 3c2.5 2.6 3.7 5.6 3.7 9s-1.2 6.4-3.7 9c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3z'],
  serves: ['M9 7V3M15 7V3', 'M6 7h12v4a6 6 0 0 1-12 0z', 'M12 17v4'],
  queries: ['M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3z', 'M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6'],
  reads_env: ['M7 4c-2.5 4-2.5 12 0 16', 'M17 4c2.5 4 2.5 12 0 16', 'M10 9l4 6', 'M14 9l-4 6'],
  imports: ['M12 3v12', 'M7 10l5 5 5-5', 'M5 21h14'],
  annotated: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  contains: ['M4 6h16M4 12h10M4 18h6'],
  // ui
  chevron: ['M9 6l6 6-6 6'],
  back: ['M19 12H5', 'M11 6l-6 6 6 6'],
  forward: ['M5 12h14', 'M13 6l6 6-6 6'],
  play: ['M7 4.5v15l12-7.5z'],
  sidebar: ['M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M9 4v16'],
  gear: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1'],
  plus: ['M12 5v14M5 12h14'],
  minus: ['M5 12h14'],
  x: ['M6 6l12 12M18 6 6 18'],
  search: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z', 'M20 20l-4-4'],
  code: ['M8 7l-5 5 5 5', 'M16 7l5 5-5 5', 'M14 4l-4 16'],
  map: ['M6 5a2 2 0 1 0 0 .01', 'M18 12a2 2 0 1 0 0 .01', 'M6 19a2 2 0 1 0 0 .01', 'M8 5.5c5 0 5 6.5 8 6.5M8 18.5c5 0 5-6.5 8-6.5'],
  flow: ['M3 12h4l3-7 4 14 3-7h4'],
  up: ['M12 19V5', 'M6 11l6-6 6 6'],
  down: ['M12 5v14', 'M6 13l6 6 6-6'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  spark: ['M12 3v4M12 17v4M3 12h4M17 12h4', 'M12 8l1.2 2.8L16 12l-2.8 1.2L12 16l-1.2-2.8L8 12l2.8-1.2z'],
  edit: ['M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z', 'M13.5 6.5l4 4'],
  save: ['M5 3h11l3 3v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M7 3v5h8V3', 'M7 21v-7h10v7'],
  target: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M12 12h.01'],
  test: ['M9 3h6', 'M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3', 'M7.5 15h9'],
  lines: ['M4 6h16M4 10h16M4 14h10M4 18h7'],
  arrowIn: ['M4 12h11', 'M11 7l5 5-5 5', 'M20 4v16'],
  arrowOut: ['M4 4v16', 'M8 12h12', 'M15 7l5 5-5 5'],
  history: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5', 'M12 7v5l3 2'],
  pulse: ['M3 12h4l2-5 4 10 2-5h6'],
  layers: ['M12 3 3 8l9 5 9-5z', 'M3 13l9 5 9-5'],
  eye: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
};

export type IconName = keyof typeof P;

export function Icon({ name, size = 14, className, style }: { name: IconName | NodeKind | EdgeKind; size?: number; className?: string; style?: CSSProperties }) {
  const paths = P[name] ?? P.calls;
  return (
    <svg className={`ico${className ? ` ${className}` : ''}`} style={style} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
