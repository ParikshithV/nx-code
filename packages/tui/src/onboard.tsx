import { useEffect, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput } from 'ink';
import { CLI_LABEL, providerLabel, type AiConfigureInput, type AiState, type EndpointInput, type NxClient, type ProviderId, type ProviderInfo } from '@flocode/protocol';
import { Hints, THEME } from './ui.js';

type Cli = 'claude' | 'codex';
type Row =
  | { key: string; kind: 'cli'; id: Cli }
  | { key: string; kind: 'ep'; ep: EndpointInput; note: string }
  | { key: 'new'; kind: 'new' }
  | { key: 'jev'; kind: 'jev' }
  | { key: 'skip'; kind: 'skip' };
type Phase = 'pick' | 'ep-url' | 'ep-model' | 'ep-key' | 'ep-paste' | 'ep-env' | 'jev' | 'saving' | 'done';
type Result = { state: AiState; changed: boolean };

const hostOf = (u: string) => {
  try {
    return new URL(u).host.replace(/:\d+$/, '');
  } catch {
    return '';
  }
};
const isLocal = (u: string) => ['localhost', '127.0.0.1', '[::1]'].includes(hostOf(u));
const nameFor = (u: string) => {
  const h = hostOf(u);
  if (/(^|\.)openrouter\.ai$/.test(h)) return 'OpenRouter';
  if (/(^|\.)openai\.com$/.test(h)) return 'OpenAI';
  return isLocal(u) ? 'Local' : h || 'Endpoint';
};
const envFor = (u: string) => (/(^|\.)openrouter\.ai$/.test(hostOf(u)) ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY');

/**
 * First-run AI setup in the terminal: one short screen at a time, on the alternate
 * screen, so nothing is left behind in the scrollback once it is done.
 * Everything is optional; keys are typed hidden and go straight to the daemon.
 */
export async function runOnboarding(client: NxClient, opts: { firstRun?: boolean } = {}): Promise<Result> {
  const current = await client.call('ai.get', {});
  let result: Result = { state: current, changed: false };
  process.stdout.write('\x1b[?1049h');
  const restore = () => process.stdout.write('\x1b[?1049l');
  process.once('exit', restore);
  try {
    const app = render(<Onboarding client={client} current={current} firstRun={!!opts.firstRun} onDone={(r) => (result = r)} />, { exitOnCtrlC: false });
    await app.waitUntilExit();
  } finally {
    process.off('exit', restore);
    restore();
  }
  return result;
}

function Onboarding({ client, current, firstRun, onDone }: { client: NxClient; current: AiState; firstRun: boolean; onDone: (r: Result) => void }) {
  const { exit } = useApp();
  const [found, setFound] = useState<ProviderInfo[]>();
  const rows: Row[] = [
    { key: 'claude', kind: 'cli', id: 'claude' },
    { key: 'codex', kind: 'cli', id: 'codex' },
    ...current.endpoints.map((e): Row => ({
      key: e.id,
      kind: 'ep',
      ep: { id: e.id, name: e.name, baseUrl: e.baseUrl, model: e.model, apiKeyEnv: e.apiKeyEnv, allowDataCollection: e.allowDataCollection },
      note: e.model,
    })),
    { key: 'new', kind: 'new' },
    { key: 'jev', kind: 'jev' },
    { key: 'skip', kind: 'skip' },
  ];
  const [picked, setPicked] = useState<Set<string>>(() => new Set([...current.providers.map((p) => p.id as string), ...(current.judge.configured ? ['jev'] : [])]));
  const [cursor, setCursor] = useState(0);
  const [phase, setPhase] = useState<Phase>('pick');
  // refs, not state: a step saves right after setting them, before a re-render
  const [, rerender] = useState(0);
  const epRef = useRef<EndpointInput>({ name: '', baseUrl: '', model: '' });
  const ep = epRef.current;
  const setEp = (p: Partial<EndpointInput>) => {
    epRef.current = { ...epRef.current, ...p };
    rerender((n) => n + 1);
  };
  const jevKey = useRef<string | undefined>(undefined);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<AiState>();
  const [tests, setTests] = useState<Record<string, string>>({});
  const testing = useRef(false);

  useEffect(() => {
    client.call('ai.detect', {}).then(setFound, () => setFound([]));
  }, [client]);

  const finish = (r: Result) => {
    onDone(r);
    exit();
  };
  const skip = async () => {
    if (!firstRun && current.configured) return finish({ state: current, changed: false });
    const state = await client.call('ai.setEnabled', { enabled: false }).catch(() => current);
    finish({ state, changed: true });
  };

  // after the checklist: ask only what the choices need, then save
  const next = (from: 'pick' | 'ep' | 'jev', sel = picked) => {
    if (from === 'pick' && sel.has('new')) return setPhase('ep-url');
    if (from !== 'jev' && sel.has('jev') && !current.judge.configured) return setPhase('jev');
    void save(sel);
  };

  const save = async (sel: Set<string>) => {
    setPhase('saving');
    const clis = rows.filter((r): r is Extract<Row, { kind: 'cli' }> => r.kind === 'cli' && sel.has(r.key)).map((r) => r.id);
    const kept = rows.filter((r): r is Extract<Row, { kind: 'ep' }> => r.kind === 'ep' && sel.has(r.key)).map((r) => r.ep);
    const endpoints = [...kept, ...(sel.has('new') ? [epRef.current] : [])];
    const providers: ProviderId[] = [...clis, ...kept.map((e) => e.id!)];
    const keep = (id?: ProviderId) => (id && providers.includes(id) ? id : undefined);
    const input: AiConfigureInput = {
      providers,
      models: current.models,
      endpoints,
      defaultProvider: keep(current.defaultProvider),
      explainProvider: keep(current.explainProvider),
      jevKey: sel.has('jev') ? jevKey.current : current.judge.configured ? '' : undefined,
    };
    try {
      const st = await client.call('ai.configure', input);
      jevKey.current = undefined;
      if (!st.providers.length && !st.judge.configured) return finish({ state: st, changed: true });
      setSaved(st);
      setPhase('done');
    } catch (e) {
      setError((e as Error).message);
      setPhase('pick');
    }
  };

  const runTests = async (st: AiState) => {
    if (testing.current) return;
    testing.current = true;
    const ids = [...st.providers.map((p) => p.id as string), ...(st.judge.configured ? ['jev'] : [])];
    setTests(Object.fromEntries(ids.map((id) => [id, '…'])));
    for (const id of ids) {
      const r = await (id === 'jev' ? client.call('ai.testJudge', {}) : client.call('ai.test', { provider: id as ProviderId })).catch((e: Error) => ({
        ok: false,
        message: e.message,
      }));
      setTests((t) => ({ ...t, [id]: `${r.ok ? '✓' : '✗'} ${r.message}` }));
    }
    testing.current = false;
  };

  useInput((input, key) => {
    if (key.ctrl && input === 'c') return finish({ state: saved ?? current, changed: !!saved });
    if (phase === 'pick') {
      if (key.upArrow) setCursor((c) => (c + rows.length - 1) % rows.length);
      else if (key.downArrow || key.tab) setCursor((c) => (c + 1) % rows.length);
      else if (key.escape) void skip();
      else if (input === ' ' && rows[cursor].kind !== 'skip') {
        setError('');
        setPicked((s) => {
          const n = new Set(s);
          const k = rows[cursor].key;
          if (n.has(k)) n.delete(k);
          else n.add(k);
          return n;
        });
      } else if (key.return) {
        const row = rows[cursor];
        if (row.kind === 'skip') return void skip();
        // Enter with nothing ticked picks the highlighted row
        const sel = picked.size ? picked : new Set([row.key]);
        setPicked(sel);
        next('pick', sel);
      }
    } else if (phase === 'done') {
      if (input === 't' && saved) void runTests(saved);
      else if (key.return || key.escape) finish({ state: saved!, changed: true });
    }
  });

  const back = () => setPhase('pick');
  const status = (id: Cli) => {
    const f = found?.find((p) => p.id === id);
    if (!f) return <Text color={THEME.muted}>checking…</Text>;
    return f.available ? <Text color={THEME.ok}>✓ installed</Text> : <Text color={THEME.muted}>not installed</Text>;
  };
  const label = (r: Row) =>
    r.kind === 'cli'
      ? CLI_LABEL[r.id]
      : r.kind === 'ep'
        ? r.ep.name
        : r.kind === 'new'
          ? 'Add an API'
          : r.kind === 'jev'
            ? 'Jev quick checks'
            : firstRun || !current.configured
              ? 'Skip for now'
              : 'Turn AI off';
  const note = (r: Row) =>
    r.kind === 'cli' ? (
      status(r.id)
    ) : r.kind === 'ep' ? (
      <Text color={THEME.muted}>{r.note}</Text>
    ) : r.kind === 'new' ? (
      <Text color={THEME.muted}>OpenRouter, OpenAI, Ollama…</Text>
    ) : r.kind === 'jev' ? (
      <Text color={THEME.muted}>{current.judge.configured ? 'key saved' : 'reviews agent edits · Typesafe key'}</Text>
    ) : (
      <Text color={THEME.muted}>{firstRun || !current.configured ? 'use flocode without AI' : 'keeps your setup'}</Text>
    );

  return (
    <Box flexDirection="column" paddingX={2} paddingY={1}>
      <Text>
        <Text color={THEME.accent} bold>
          flocode
        </Text>
        <Text color={THEME.muted}>{firstRun ? '  welcome' : '  AI setup'}</Text>
      </Text>
      <Box marginTop={1} flexDirection="column">
        {phase === 'pick' ? (
          <>
            <Text>Which AI should flocode use?</Text>
            <Text color={THEME.muted}>Optional: the map, flows and editor all work without it.</Text>
            <Box marginTop={1} flexDirection="column">
              {rows.map((r, i) => {
                const on = i === cursor;
                const box = r.kind === 'skip' ? '   ' : picked.has(r.key) ? '[x]' : '[ ]';
                return (
                  <Box key={r.key} marginTop={r.kind === 'skip' ? 1 : 0}>
                    <Text color={on ? THEME.accent : undefined}>{on ? '❯ ' : '  '}</Text>
                    <Text color={picked.has(r.key) ? THEME.accent : THEME.muted}>{box} </Text>
                    <Box width={20}>
                      <Text bold={on}>{label(r)}</Text>
                    </Box>
                    {note(r)}
                  </Box>
                );
              })}
            </Box>
            {error ? (
              <Box marginTop={1}>
                <Text color={THEME.err}>{error}</Text>
              </Box>
            ) : null}
            <Box marginTop={1}>
              <Hints
                items={[
                  ['↑↓', 'move'],
                  ['Space', 'select'],
                  ['Enter', 'continue'],
                  ['Esc', firstRun ? 'skip' : 'cancel'],
                ]}
              />
            </Box>
          </>
        ) : null}

        {phase.startsWith('ep-') ? (
          <>
            <Text>Add an API</Text>
            <Text color={THEME.muted}>Any OpenAI-compatible endpoint.</Text>
            <Box marginTop={1} flexDirection="column">
              {phase !== 'ep-url' ? <Done label="URL" value={ep.baseUrl} /> : null}
              {phase !== 'ep-url' && phase !== 'ep-model' ? <Done label="Model" value={ep.model} /> : null}
              {phase === 'ep-url' ? (
                <Field
                  key="url"
                  label="URL"
                  initial={ep.baseUrl}
                  placeholder="https://openrouter.ai/api/v1"
                  onBack={back}
                  onSubmit={(v) => {
                    if (!hostOf(v)) return 'That is not a URL (it starts with https://).';
                    setEp({ baseUrl: v, name: nameFor(v) });
                    setPhase('ep-model');
                  }}
                />
              ) : null}
              {phase === 'ep-model' ? (
                <Field
                  key="model"
                  label="Model"
                  initial={ep.model}
                  placeholder="the model id your provider lists"
                  onBack={() => setPhase('ep-url')}
                  onSubmit={(v) => {
                    if (!v) return 'Type a model id.';
                    setEp({ model: v });
                    setPhase('ep-key');
                  }}
                />
              ) : null}
              {phase === 'ep-key' ? (
                <Select
                  label="API key"
                  initial={isLocal(ep.baseUrl) ? 2 : process.env[envFor(ep.baseUrl)] ? 1 : 0}
                  options={[
                    'Paste it (saved privately on this machine)',
                    `Read it from $${envFor(ep.baseUrl)}${process.env[envFor(ep.baseUrl)] ? ' (set)' : ''}`,
                    'No key (local server)',
                  ]}
                  onBack={() => setPhase('ep-model')}
                  onPick={(i) => {
                    if (i === 0) setPhase('ep-paste');
                    else if (i === 1) setPhase('ep-env');
                    else {
                      setEp({ apiKey: '', apiKeyEnv: undefined });
                      next('ep');
                    }
                  }}
                />
              ) : null}
              {phase === 'ep-paste' ? (
                <Field
                  key="paste"
                  label="Key"
                  mask
                  placeholder="paste it here (hidden)"
                  onBack={() => setPhase('ep-key')}
                  onSubmit={(v) => {
                    if (!v) return 'Paste the key, or press Esc to go back.';
                    setEp({ apiKey: v, apiKeyEnv: undefined });
                    next('ep');
                  }}
                />
              ) : null}
              {phase === 'ep-env' ? (
                <Field
                  key="env"
                  label="Variable"
                  initial={envFor(ep.baseUrl)}
                  onBack={() => setPhase('ep-key')}
                  onSubmit={(v) => {
                    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) return 'Use a variable name like OPENAI_API_KEY.';
                    setEp({ apiKeyEnv: v, apiKey: '' });
                    next('ep');
                  }}
                />
              ) : null}
            </Box>
            <Box marginTop={1}>
              <Hints
                items={[
                  ['Enter', 'next'],
                  ['Esc', 'back'],
                ]}
              />
            </Box>
          </>
        ) : null}

        {phase === 'jev' ? (
          <>
            <Text>Jev quick checks</Text>
            <Text color={THEME.muted}>Flags risky agent edits and checks explanations. Never writes code.</Text>
            <Box marginTop={1}>
              <Field
                key="jev"
                label="Typesafe key"
                mask
                placeholder="paste it here (hidden)"
                onBack={back}
                onSubmit={(v) => {
                  if (!v) return 'Paste the key, or press Esc to go back.';
                  jevKey.current = v;
                  next('jev');
                }}
              />
            </Box>
            <Box marginTop={1}>
              <Hints
                items={[
                  ['Enter', 'save'],
                  ['Esc', 'back'],
                ]}
              />
            </Box>
          </>
        ) : null}

        {phase === 'saving' ? <Text color={THEME.muted}>Saving…</Text> : null}

        {phase === 'done' && saved ? (
          <>
            <Text color={THEME.ok} bold>
              ✓ AI is ready
            </Text>
            <Box marginTop={1} flexDirection="column">
              {saved.providers.map((p) => (
                <Box key={p.id}>
                  <Box width={22}>
                    <Text>
                      {providerLabel(p.id, saved)}
                      {p.id === saved.defaultProvider && saved.providers.length > 1 ? <Text color={THEME.muted}> *</Text> : null}
                    </Text>
                  </Box>
                  <TestNote text={tests[p.id]} fallback={p.available ? '' : (p.reason ?? '')} />
                </Box>
              ))}
              {saved.judge.configured ? (
                <Box>
                  <Box width={22}>
                    <Text>Jev</Text>
                  </Box>
                  <TestNote text={tests.jev} />
                </Box>
              ) : null}
            </Box>
            {saved.endpoints.some((e) => e.apiKeyEnv && !process.env[e.apiKeyEnv]) ? (
              <Box marginTop={1}>
                <Text color={THEME.warn}>
                  Set{' '}
                  {saved.endpoints
                    .filter((e) => e.apiKeyEnv && !process.env[e.apiKeyEnv])
                    .map((e) => `$${e.apiKeyEnv}`)
                    .join(', ')}{' '}
                  and run `flocode stop` so the daemon picks it up.
                </Text>
              </Box>
            ) : null}
            <Box marginTop={1}>
              <Hints
                items={[
                  ['t', 'test it (one tiny request)'],
                  ['Enter', firstRun ? 'open flocode' : 'done'],
                ]}
              />
            </Box>
          </>
        ) : null}
      </Box>
    </Box>
  );
}

function TestNote({ text, fallback = '' }: { text?: string; fallback?: string }) {
  const t = text ?? fallback;
  return <Text color={t.startsWith('✓') ? THEME.ok : t.startsWith('✗') || (!text && fallback) ? THEME.warn : THEME.muted}>{t}</Text>;
}

function Done({ label, value }: { label: string; value: string }) {
  return (
    <Box>
      <Box width={14}>
        <Text color={THEME.muted}>{label}</Text>
      </Box>
      <Text>{value}</Text>
    </Box>
  );
}

/** a one-line text field; `onSubmit` returns a message to refuse the value */
function Field({
  label,
  initial = '',
  placeholder,
  mask,
  onSubmit,
  onBack,
}: {
  label: string;
  initial?: string;
  placeholder?: string;
  mask?: boolean;
  onSubmit: (v: string) => string | void;
  onBack: () => void;
}) {
  const [value, setValue] = useState(initial);
  const latest = useRef(initial);
  const [err, setErr] = useState('');
  useInput((input, key) => {
    const set = (v: string) => {
      latest.current = v;
      setValue(v);
      setErr('');
    };
    const submit = () => {
      const e = onSubmit(latest.current.trim());
      if (e) setErr(e);
    };
    if (key.escape) return onBack();
    if (key.return) return submit();
    if (key.backspace || key.delete) return set(latest.current.slice(0, -1));
    if (key.ctrl && input === 'u') return set('');
    if (!key.ctrl && !key.meta && !key.tab && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow && input) {
      // keys can arrive in one burst (a paste, a slow link): apply them one by one
      let v = latest.current;
      for (const ch of input) {
        if (ch === '\r' || ch === '\n') {
          set(v);
          return submit();
        }
        if (ch === '\x15') v = '';
        else if (ch === '\x7f' || ch === '\b') v = v.slice(0, -1);
        else if (ch >= ' ') v += ch;
      }
      set(v);
    }
  });
  const shown = mask ? '•'.repeat(Math.min(value.length, 40)) : value;
  return (
    <Box flexDirection="column">
      <Box>
        <Box width={14}>
          <Text color={THEME.accent}>{label}</Text>
        </Box>
        <Text>
          {shown}
          <Text inverse> </Text>
          {!value && placeholder ? <Text color={THEME.muted}>{placeholder}</Text> : null}
        </Text>
      </Box>
      {err ? (
        <Text color={THEME.warn}>
          {' '.repeat(14)}
          {err}
        </Text>
      ) : null}
    </Box>
  );
}

function Select({ label, options, initial = 0, onPick, onBack }: { label: string; options: string[]; initial?: number; onPick: (i: number) => void; onBack: () => void }) {
  const [i, setI] = useState(initial);
  useInput((_input, key) => {
    if (key.escape) onBack();
    else if (key.upArrow) setI((x) => (x + options.length - 1) % options.length);
    else if (key.downArrow || key.tab) setI((x) => (x + 1) % options.length);
    else if (key.return) onPick(i);
  });
  return (
    <Box>
      <Box width={14}>
        <Text color={THEME.accent}>{label}</Text>
      </Box>
      <Box flexDirection="column">
        {options.map((o, n) => (
          <Text key={o} color={n === i ? undefined : THEME.muted}>
            {n === i ? <Text color={THEME.accent}>❯ </Text> : '  '}
            {o}
          </Text>
        ))}
      </Box>
    </Box>
  );
}
