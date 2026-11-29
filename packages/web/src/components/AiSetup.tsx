import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CLI_LABEL, providerLabel, type AiConfigureInput, type AiState, type EndpointInput, type ProviderId, type ProviderInfo } from '@flocode/protocol';
import { client, setError, useStore } from '../store';

type Cli = 'claude' | 'codex';
const CLIS: { id: Cli; blurb: string }[] = [
  { id: 'claude', blurb: 'Uses your Claude Code login' },
  { id: 'codex', blurb: 'Uses your ChatGPT login (Codex)' },
];

const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

type KeyMode = 'env' | 'store' | 'none';

/** an endpoint being edited; `uid` identifies new ones until the daemon gives them an id */
interface Draft {
  uid: string;
  id?: ProviderId;
  name: string;
  baseUrl: string;
  model: string;
  keyMode: KeyMode;
  envName: string;
  key: string;
  /** the daemon holds a key for `savedUrl`'s host */
  hasKey: boolean;
  savedUrl?: string;
  allowDataCollection: boolean;
  /** saved endpoints show as one line until edited */
  open: boolean;
}

const hostOf = (u: string) => {
  try {
    return new URL(u.trim()).host;
  } catch {
    return '';
  }
};
const isOpenRouter = (u: string) => /(^|\.)openrouter\.ai$/.test(hostOf(u).replace(/:\d+$/, ''));
const suggestName = (u: string) => {
  const h = hostOf(u).replace(/:\d+$/, '');
  if (/(^|\.)openrouter\.ai$/.test(h)) return 'OpenRouter';
  if (/(^|\.)openai\.com$/.test(h)) return 'OpenAI';
  if (['localhost', '127.0.0.1', '[::1]'].includes(h)) return 'Local';
  return h;
};
let seq = 0;
const blank = (): Draft => ({ uid: `new${++seq}`, name: '', baseUrl: '', model: '', keyMode: 'env', envName: '', key: '', hasKey: false, allowDataCollection: false, open: true });
const keyNote = (d: Draft) => (d.keyMode === 'env' ? `key from $${d.envName}` : d.keyMode === 'store' ? (d.key || d.hasKey ? 'key stored' : 'no key yet') : 'no key');

function draftsFrom(ai?: AiState): Draft[] {
  return (ai?.endpoints ?? []).map((e) => ({
    uid: e.id,
    id: e.id,
    name: e.name,
    baseUrl: e.baseUrl,
    model: e.model,
    keyMode: e.apiKeyEnv ? 'env' : e.hasKey ? 'store' : 'none',
    envName: e.apiKeyEnv ?? '',
    key: '',
    hasKey: e.hasKey,
    savedUrl: e.baseUrl,
    allowDataCollection: !!e.allowDataCollection,
    open: false,
  }));
}

/** what is missing before a draft can be saved, or '' */
function problem(d: Draft): string {
  if (!d.baseUrl.trim()) return 'Type the base URL.';
  if (!hostOf(d.baseUrl)) return 'That base URL is not a URL.';
  if (!d.model.trim()) return 'Type the model id.';
  if (d.keyMode === 'env' && !d.envName.trim()) return 'Name the environment variable.';
  if (d.keyMode === 'store' && !d.key && !(d.hasKey && hostOf(d.savedUrl ?? '') === hostOf(d.baseUrl)))
    return d.hasKey ? 'Enter the key again for the new host.' : 'Paste the key.';
  return '';
}

/**
 * AI onboarding. Everything is optional: "Continue without AI" leaves a fully working, deterministic IDE.
 * Agents: the Claude / Codex CLIs, and endpoints the user types in (any OpenAI-compatible API).
 * Quick checks: a Jev key, nothing else to choose.
 */
export function AiSetup() {
  const ai = useStore((s) => s.ai);
  const [detected, setDetected] = useState<ProviderInfo[]>();
  const [clis, setClis] = useState<Cli[]>((ai?.providers.map((p) => p.id).filter((id): id is Cli => id === 'claude' || id === 'codex') ?? []) as Cli[]);
  const [models, setModels] = useState<Partial<Record<Cli, string>>>(ai?.models ?? {});
  const [drafts, setDrafts] = useState<Draft[]>(() => draftsFrom(ai));
  const [def, setDef] = useState<string | undefined>(ai?.defaultProvider);
  const [explain, setExplain] = useState<string>(ai?.explainProvider ?? '');
  const [jevKey, setJevKey] = useState('');
  const [jevRemove, setJevRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<AiState>();
  const [tests, setTests] = useState<Record<string, { ok?: boolean; message: string }>>({});
  const firstRun = !ai?.configured;
  // first run is a short wizard: pick what you want, then fill in only what that needs
  const [step, setStep] = useState<'pick' | 'details'>('pick');
  const [wantApi, setWantApi] = useState(false);
  const [wantJev, setWantJev] = useState(false);
  const added = useRef<HTMLInputElement>(null);

  useEffect(() => {
    client.call('ai.detect', {}).then(setDetected, () => setDetected([]));
  }, []);

  const close = () => useStore.setState({ showAiSetup: false });
  const toggle = (id: Cli) => setClis((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const info = (id: string) => detected?.find((d) => d.id === id);
  const patch = (uid: string, p: Partial<Draft>) => setDrafts((ds) => ds.map((d) => (d.uid === uid ? { ...d, ...p } : d)));
  const addEndpoint = () => {
    setDrafts((ds) => [...ds, blank()]);
    setTimeout(() => added.current?.focus(), 0);
  };

  // every agent, for the "default" and "explain with" pickers; new endpoints are keyed by uid until saved
  const agents: { value: string; label: string }[] = [
    ...clis.map((id) => ({ value: id, label: CLI_LABEL[id] })),
    ...drafts.map((d) => ({ value: d.id ?? d.uid, label: d.name.trim() || suggestName(d.baseUrl) || 'new endpoint' })),
  ];
  const jevStored = !!ai?.judge.configured && !jevRemove;
  const hasJev = jevStored || !!jevKey.trim();
  const invalid = drafts.some((d) => problem(d));

  /** "no AI" switches AI off and keeps everything that was set up, so turning it back on is one click */
  const turnOff = async () => {
    setBusy(true);
    try {
      await client.call('ai.setEnabled', { enabled: false });
      setJevKey('');
      close();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      const input: AiConfigureInput = {
        providers: clis,
        models,
        endpoints: drafts.map((d): EndpointInput => {
          const e: EndpointInput = { id: d.id, name: d.name.trim() || suggestName(d.baseUrl), baseUrl: d.baseUrl.trim(), model: d.model.trim() };
          if (d.keyMode === 'env') Object.assign(e, { apiKeyEnv: d.envName.trim(), apiKey: '' });
          else if (d.keyMode === 'none') e.apiKey = '';
          else if (d.key) e.apiKey = d.key;
          if (isOpenRouter(d.baseUrl)) e.allowDataCollection = d.allowDataCollection;
          return e;
        }),
        jevKey: jevRemove ? '' : jevKey.trim() || undefined,
      };
      const known = (v?: string) => (v && !v.startsWith('new') ? (v as ProviderId) : undefined);
      input.defaultProvider = known(def);
      input.explainProvider = known(explain);
      let st = await client.call('ai.configure', input);
      // a new endpoint picked as default / for explanations: its id exists now (same order as sent)
      const idFor = (v?: string) => {
        const i = drafts.findIndex((d) => !d.id && d.uid === v);
        return i >= 0 ? st.endpoints[i]?.id : undefined;
      };
      if (idFor(def) || idFor(explain)) {
        st = await client.call('ai.configure', { providers: clis, models, defaultProvider: idFor(def) ?? known(def), explainProvider: idFor(explain) ?? known(explain) });
      }
      // never keep keys around in the page
      setJevKey('');
      setDrafts(draftsFrom(st));
      if (!st.providers.length && !st.judge.configured) close();
      else setSaved(st);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const test = async (id: string) => {
    setTests((t) => ({ ...t, [id]: { message: 'asking…' } }));
    const r = await (id === 'jev' ? client.call('ai.testJudge', {}) : client.call('ai.test', { provider: id as ProviderId })).catch((e: Error) => ({
      ok: false,
      message: e.message,
    }));
    setTests((t) => ({ ...t, [id]: r }));
  };

  const pickNext = () => {
    // keep what was typed when coming back from the details step
    setDrafts((ds) => (wantApi ? (ds.length ? ds : [blank()]) : []));
    if (wantApi || wantJev) {
      setStep('details');
      setTimeout(() => added.current?.focus(), 0);
    } else void save();
  };

  const cliStatus = (id: Cli) => {
    const d = info(id);
    return <span className={d?.available ? 'ok' : 'muted'}>{!d ? 'checking…' : d.available ? '✓ installed' : 'not installed'}</span>;
  };

  const card = (key: string, name: string, sub: ReactNode, on: boolean, onToggle: () => void, disabled = false) => (
    <label key={key} className={`choice${on ? ' on' : ''}`} title={disabled ? 'Only from the machine running flocode' : undefined}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={onToggle} />
      <div>
        <div className="nm">{name}</div>
        <div className="muted small">{sub}</div>
      </div>
    </label>
  );

  const testRow = (id: string, label: string) => (
    <div key={id} className="test-row">
      <span className="nm">{label}</span>
      <button
        disabled={tests[id]?.message === 'asking…'}
        onClick={() => void test(id)}
        title={id === 'jev' ? 'Lists your models; costs nothing' : 'One tiny prompt; a fraction of a cent'}
      >
        {id === 'jev' ? 'Check the key' : 'Send a test request'}
      </button>
      {tests[id] ? <span className={`small ${tests[id].ok ? 'ok' : tests[id].ok === false ? 'err' : 'muted'}`}>{tests[id].message}</span> : null}
    </div>
  );

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && !firstRun && close()}>
      <div className="modal ai-setup" role="dialog" aria-labelledby="ai-setup-title">
        <h2 id="ai-setup-title">{saved ? '✓ AI is ready' : firstRun ? (step === 'pick' ? 'Welcome to flocode' : 'Almost done') : 'AI setup'}</h2>

        {saved ? (
          <>
            {saved.providers.map((p) => testRow(p.id, providerLabel(p.id, saved)))}
            {saved.judge.configured ? testRow('jev', 'Jev') : null}
            <div className="modal-actions">
              <span className="spacer" />
              <button className="primary" onClick={close}>
                Done
              </button>
            </div>
          </>
        ) : firstRun && step === 'pick' ? (
          <>
            <p className="muted flush">Which AI should flocode use? It's optional: everything works without it.</p>
            <div className="choices">
              {CLIS.map((c) =>
                card(
                  c.id,
                  CLI_LABEL[c.id],
                  <>
                    {c.blurb} · {cliStatus(c.id)}
                  </>,
                  clis.includes(c.id),
                  () => toggle(c.id),
                ),
              )}
              {card('api', 'An API', 'OpenRouter, OpenAI, Ollama, LM Studio…', wantApi, () => setWantApi((v) => !v))}
              {card('jev', 'Jev quick checks', 'Reviews agent edits · needs a Typesafe key', wantJev, () => setWantJev((v) => !v), !LOCAL)}
            </div>
            <div className="modal-actions">
              <button disabled={busy} onClick={() => void turnOff()} title="You can set AI up any time from the AI switch">
                Skip for now
              </button>
              <span className="spacer" />
              <button className="primary" disabled={busy || (!clis.length && !wantApi && !wantJev)} onClick={pickNext}>
                {busy ? 'Saving…' : 'Continue'}
              </button>
            </div>
          </>
        ) : (
          <>
            {firstRun ? null : (
              <>
                <div className="sec-title">Agents on this machine</div>
                <div className="choices">
                  {CLIS.map((c) => {
                    const d = info(c.id);
                    const on = clis.includes(c.id);
                    return (
                      <label key={c.id} className={`choice${on ? ' on' : ''}`}>
                        <input type="checkbox" checked={on} onChange={() => toggle(c.id)} />
                        <div>
                          <div className="nm">{CLI_LABEL[c.id]}</div>
                          <div className="muted small" title={d?.available ? d.cliPath : d?.reason}>
                            {c.blurb} · {cliStatus(c.id)}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
                {clis.map((id) => (
                  <label key={id} className="field">
                    <span>{CLI_LABEL[id]} model</span>
                    <input
                      value={models[id] ?? ''}
                      onChange={(e) => setModels((m) => ({ ...m, [id]: e.target.value }))}
                      placeholder={id === 'claude' ? 'CLI default (or haiku, sonnet, opus, a full model id)' : 'CLI default (or a model id)'}
                      spellCheck={false}
                    />
                  </label>
                ))}
              </>
            )}

            {!firstRun || wantApi ? (
              <>
                <div className="sec-title">{firstRun ? 'Your API' : 'APIs'}</div>
                {drafts.map((d, i) => {
                  const why = problem(d);
                  const touched = d.baseUrl || d.model;
                  if (!d.open && !why) {
                    return (
                      <div key={d.uid} className="ep-line">
                        <span className="nm">{d.name || suggestName(d.baseUrl)}</span>
                        <span className="muted small ep-meta" title={`${d.baseUrl}\n${d.model}`}>
                          {hostOf(d.baseUrl)} · {d.model} · {keyNote(d)}
                          {isOpenRouter(d.baseUrl) ? (d.allowDataCollection ? ' · may be kept' : ' · private hosts only') : ''}
                        </span>
                        <button className="ghost xs" onClick={() => patch(d.uid, { open: true })}>
                          Edit
                        </button>
                        <button className="ghost xs" onClick={() => setDrafts((ds) => ds.filter((x) => x.uid !== d.uid))} title="Remove this endpoint and its stored key">
                          Remove
                        </button>
                      </div>
                    );
                  }
                  return (
                    <fieldset key={d.uid} className="endpoint">
                      <legend>
                        {d.name.trim() || suggestName(d.baseUrl) || 'New endpoint'}
                        {firstRun ? null : (
                          <button className="ghost xs" onClick={() => setDrafts((ds) => ds.filter((x) => x.uid !== d.uid))} title="Remove this endpoint and its stored key">
                            Remove
                          </button>
                        )}
                      </legend>
                      <label className="field">
                        <span>Base URL</span>
                        <input
                          ref={i === drafts.length - 1 && !d.id ? added : undefined}
                          value={d.baseUrl}
                          onChange={(e) => {
                            const baseUrl = e.target.value;
                            patch(d.uid, {
                              baseUrl,
                              envName:
                                !d.id && (!d.envName || /^(OPENROUTER|OPENAI)_API_KEY$/.test(d.envName))
                                  ? isOpenRouter(baseUrl)
                                    ? 'OPENROUTER_API_KEY'
                                    : 'OPENAI_API_KEY'
                                  : d.envName,
                            });
                          }}
                          spellCheck={false}
                          placeholder="https://openrouter.ai/api/v1"
                        />
                      </label>
                      <label className="field">
                        <span>Model</span>
                        <input value={d.model} onChange={(e) => patch(d.uid, { model: e.target.value })} spellCheck={false} placeholder="the model id your provider lists" />
                      </label>
                      {firstRun ? null : (
                        <label className="field">
                          <span>Name</span>
                          <input
                            value={d.name}
                            onChange={(e) => patch(d.uid, { name: e.target.value })}
                            spellCheck={false}
                            placeholder={suggestName(d.baseUrl) || 'shown in menus'}
                          />
                        </label>
                      )}
                      <div className="field">
                        <span>API key</span>
                        <div className="radios">
                          <label>
                            <input type="radio" checked={d.keyMode === 'env'} onChange={() => patch(d.uid, { keyMode: 'env' })} /> From an environment variable{' '}
                            <span className="muted">(recommended)</span>
                          </label>
                          <label title={LOCAL ? '' : 'Keys can only be entered on the machine running flocode'}>
                            <input type="radio" checked={d.keyMode === 'store'} disabled={!LOCAL && !d.hasKey} onChange={() => patch(d.uid, { keyMode: 'store' })} /> Store it on
                            this machine
                            {!LOCAL ? <span className="muted"> (only from the flocode machine)</span> : null}
                          </label>
                          <label>
                            <input type="radio" checked={d.keyMode === 'none'} onChange={() => patch(d.uid, { keyMode: 'none' })} /> No key{' '}
                            <span className="muted">(local servers)</span>
                          </label>
                        </div>
                      </div>
                      {d.keyMode === 'env' ? (
                        <label className="field">
                          <span>Variable</span>
                          <input value={d.envName} onChange={(e) => patch(d.uid, { envName: e.target.value })} spellCheck={false} placeholder="OPENROUTER_API_KEY" />
                        </label>
                      ) : null}
                      {d.keyMode === 'store' && LOCAL ? (
                        <label className="field">
                          <span>Key</span>
                          <input
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={d.key}
                            onChange={(e) => patch(d.uid, { key: e.target.value })}
                            placeholder={d.hasKey && hostOf(d.savedUrl ?? '') === hostOf(d.baseUrl) ? 'stored — leave empty to keep it' : 'paste your key'}
                          />
                        </label>
                      ) : null}
                      {isOpenRouter(d.baseUrl) ? (
                        <label className="check-row small">
                          <input type="checkbox" checked={d.allowDataCollection} onChange={(e) => patch(d.uid, { allowDataCollection: e.target.checked })} />
                          <span>
                            Also use model hosts that may keep or train on prompts{' '}
                            <span className="muted">(off: only hosts that don't, so your code stays private; a few models are then unavailable)</span>
                          </span>
                        </label>
                      ) : null}
                      {touched && why ? <p className="warn small flush">{why}</p> : null}
                    </fieldset>
                  );
                })}
                {drafts.some((d) => d.keyMode === 'env') ? <p className="muted small flush">Not set yet? Export it, then restart with `flocode stop`.</p> : null}
                {drafts.some((d) => d.keyMode === 'store') && LOCAL ? (
                  <p className="muted small flush">
                    Saved in <code>~/.flocode/secrets.json</code>, readable only by you.
                  </p>
                ) : null}
                {firstRun ? null : (
                  <div>
                    <button onClick={addEndpoint}>+ Add an API</button>
                  </div>
                )}
              </>
            ) : null}

            {!firstRun || wantJev ? (
              <>
                <div className="sec-title">Jev quick checks</div>
                <fieldset className="endpoint">
                  <p className="muted small flush">Flags risky agent edits and checks explanations. Never writes code.</p>
                  {LOCAL || jevStored ? (
                    <label className="field">
                      <span>API key</span>
                      <div className="key-row">
                        <input
                          type="password"
                          autoComplete="off"
                          spellCheck={false}
                          value={jevKey}
                          disabled={!LOCAL}
                          onChange={(e) => {
                            setJevKey(e.target.value);
                            setJevRemove(false);
                          }}
                          placeholder={jevStored ? 'stored — leave empty to keep it' : 'paste your Typesafe key'}
                        />
                        {jevStored ? (
                          <button className="ghost xs" onClick={() => setJevRemove(true)}>
                            Remove
                          </button>
                        ) : null}
                      </div>
                    </label>
                  ) : (
                    <p className="muted small flush">A key can only be entered on the machine running flocode (or with `flocode ai setup` there).</p>
                  )}
                  {jevRemove ? <p className="warn small flush">The Jev key will be removed when you save.</p> : null}
                </fieldset>
              </>
            ) : null}

            {!firstRun && agents.length > 1 ? (
              <>
                <label className="field">
                  <span>Default agent</span>
                  <select value={def && agents.some((a) => a.value === def) ? def : agents[0].value} onChange={(e) => setDef(e.target.value)}>
                    {agents.map((a) => (
                      <option key={a.value} value={a.value}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field" title="Explanations are short: a cheaper, faster model works well">
                  <span>Explain with</span>
                  <select value={agents.some((a) => a.value === explain) ? explain : ''} onChange={(e) => setExplain(e.target.value)}>
                    <option value="">The default agent</option>
                    {agents.map((a) => (
                      <option key={a.value} value={a.value}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : null}

            <div className="modal-actions">
              {firstRun ? (
                <button disabled={busy} onClick={() => setStep('pick')}>
                  Back
                </button>
              ) : (
                <button disabled={busy} onClick={() => void turnOff()} title="Switch AI off; your agents, APIs and keys stay set up">
                  Turn AI off
                </button>
              )}
              <span className="spacer" />
              {!firstRun ? (
                <button disabled={busy} onClick={close}>
                  Cancel
                </button>
              ) : null}
              <button className="primary" disabled={busy || invalid || (!agents.length && !hasJev) || (firstRun && wantJev && !hasJev)} onClick={() => void save()}>
                {busy ? 'Saving…' : 'Save'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
