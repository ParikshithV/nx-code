import { EditorView } from '@uiw/react-codemirror';
import { languages } from '@codemirror/language-data';
import { LanguageDescription, syntaxHighlighting, type LanguageSupport } from '@codemirror/language';
import { oneDarkHighlightStyle } from '@codemirror/theme-one-dark';
import type { Extension } from '@codemirror/state';

/** Editor chrome matched to the app palette; token colours from One Dark. */
export const codeTheme: Extension = [
  EditorView.theme(
    {
      '&': { backgroundColor: 'var(--bg)', color: '#d5dcda', height: '100%', fontSize: '12.5px' },
      '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6' },
      '.cm-content': { caretColor: 'var(--accent)', padding: '8px 0' },
      '.cm-gutters': { backgroundColor: 'var(--bg)', color: '#3c4542', border: 'none' },
      '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 6px', minWidth: '38px' },
      '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,0.025)' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#8c9794' },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'rgba(94,234,212,0.22) !important' },
      '.cm-cursor': { borderLeftColor: 'var(--accent)' },
      '.cm-foldPlaceholder': { backgroundColor: 'var(--bg3)', border: 'none', color: 'var(--fg2)' },
      '.cm-sym-range': { backgroundColor: 'rgba(94,234,212,0.07)', boxShadow: 'inset 2px 0 0 rgba(94,234,212,0.6)' },
      '.cm-sym-gutter .cm-gutterElement': { display: 'flex', alignItems: 'center', justifyContent: 'center', width: '14px', cursor: 'pointer' },
      '.cm-tooltip': { backgroundColor: 'var(--bg2)', border: '1px solid var(--line2)' },
    },
    { dark: true },
  ),
  syntaxHighlighting(oneDarkHighlightStyle),
];

const langCache = new Map<string, Promise<LanguageSupport | undefined>>();
export function loadLang(file: string): Promise<LanguageSupport | undefined> {
  const d = LanguageDescription.matchFilename(languages, file);
  if (!d) return Promise.resolve(undefined);
  if (!langCache.has(d.name)) langCache.set(d.name, d.load().catch(() => undefined));
  return langCache.get(d.name)!;
}
