import { Fragment, type ReactNode } from 'react';
import { nodeAt, select } from '../store';

/** Tiny markdown: fences, inline code, bold, lists, and clickable path:line references. */
export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const parts = text.split(/```(\w*)\n?([\s\S]*?)(?:```|$)/g);
  for (let i = 0; i < parts.length; i += 3) {
    const prose = parts[i];
    if (prose) blocks.push(<Prose key={`p${i}`} text={prose} />);
    if (i + 2 < parts.length) blocks.push(<pre key={`c${i}`} className="md-code">{parts[i + 2].replace(/\n$/, '')}</pre>);
  }
  return <div className="md">{blocks}</div>;
}

function Prose({ text }: { text: string }) {
  const paras = text.split(/\n{2,}/);
  return (
    <>
      {paras.map((p, i) => {
        const lines = p.split('\n');
        if (lines.every((l) => /^\s*([-*]|\d+\.)\s/.test(l) || !l.trim())) {
          return (
            <ul key={i}>
              {lines.filter((l) => l.trim()).map((l, j) => (
                <li key={j}>
                  <Inline text={l.replace(/^\s*([-*]|\d+\.)\s/, '')} />
                </li>
              ))}
            </ul>
          );
        }
        if (/^#{1,4}\s/.test(p)) return <h4 key={i}><Inline text={p.replace(/^#{1,4}\s/, '')} /></h4>;
        return (
          <p key={i}>
            {lines.map((l, j) => (
              <Fragment key={j}>
                {j ? <br /> : null}
                <Inline text={l} />
              </Fragment>
            ))}
          </p>
        );
      })}
    </>
  );
}

const REF = /([\w@.\-/]+\.[A-Za-z]{1,6}):(\d+)(?:-\d+)?/g;

function Inline({ text }: { text: string }) {
  const out: ReactNode[] = [];
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  tokens.forEach((t, i) => {
    if (t.startsWith('`') && t.endsWith('`') && t.length > 1) out.push(<Code key={i} text={t.slice(1, -1)} />);
    else if (t.startsWith('**') && t.endsWith('**')) out.push(<strong key={i}>{t.slice(2, -2)}</strong>);
    else out.push(<Refs key={i} text={t} />);
  });
  return <>{out}</>;
}

function Code({ text }: { text: string }) {
  const m = /^([\w@.\-/]+\.[A-Za-z]{1,6}):(\d+)/.exec(text);
  if (m) return <RefLink file={m[1]} line={+m[2]} label={text} code />;
  return <code>{text}</code>;
}

function Refs({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(REF)) {
    out.push(text.slice(last, m.index));
    out.push(<RefLink key={m.index} file={m[1]} line={+m[2]} label={m[0]} />);
    last = (m.index ?? 0) + m[0].length;
  }
  out.push(text.slice(last));
  return <>{out}</>;
}

function RefLink({ file, line, label, code }: { file: string; line: number; label: string; code?: boolean }) {
  const n = nodeAt(file, line);
  if (!n) return code ? <code>{label}</code> : <>{label}</>;
  return (
    <a className="ref" onClick={() => void select(n.id, { reveal: true })} title={`${n.kind} ${n.name}`}>
      {code ? <code>{label}</code> : label}
    </a>
  );
}
