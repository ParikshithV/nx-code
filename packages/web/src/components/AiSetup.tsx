import { useEffect, useState } from 'react';
import { PROVIDER_LABEL, type AiConfigureInput, type ProviderId, type ProviderInfo } from '@flocode/protocol';
import { client, setError, useStore } from '../store';

const CHOICES: { id: ProviderId; blurb: string }[] = [
  { id: 'claude', blurb: 'Uses the Claude Code CLI on this machine and its login.' },
  { id: 'codex', blurb: 'Uses the Codex CLI on this machine and your ChatGPT sign-in.' },
  { id: 'openai', blurb: 'Any OpenAI-compatible endpoint: OpenAI, OpenRouter, Ollama, LM Studio…' },
];

const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

type KeyMode = 'env' | 'store' | 'none';

/** AI onboarding. Everything is optional: "Continue without AI" leaves a fully working, deterministic IDE. */
export function AiSetup() {
  const ai = useStore((s) => s.ai);
  const [detected, setDetected] = useState<ProviderInfo[]>();
  const [picked, setPicked] = useState<ProviderId[]>(ai?.providers.map((p) => p.id) ?? []);
  const [models, setModels] = useState<Partial<Record<ProviderId, string>>>(ai?.models ?? {});
  const [def, setDef] = useState<ProviderId | undefined>(ai?.defaultProvider);
  const [baseUrl, setBaseUrl] = useState(ai?.openai?.baseUrl ?? 'https://api.openai.com/v1');
  const [model, setModel] = useState(ai?.openai?.model ?? '');
  const [keyMode, setKeyMode] = useState<KeyMode>(ai?.openai?.hasKey && !ai.openai.apiKeyEnv ? 'store' : 'env');
  const [envName, setEnvName] = useState(ai?.openai?.apiKeyEnv ?? 'OPENAI_API_KEY');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [tests, setTests] = useState<Partial<Record<ProviderId, { ok?: boolean; message: string }>>>({});
  const firstRun = !ai?.configured;

  useEffect(() => {
    client.call('ai.detect', {}).then(setDetected, () => setDetected([]));
  }, []);

  const close = () => useStore.setState({ showAiSetup: false });
  const toggle = (id: ProviderId) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const info = (id: ProviderId) => detected?.find((d) => d.id === id);

  const save = async (providers: ProviderId[]) => {
    setBusy(true);
    try {
      const input: AiConfigureInput = { providers, models, defaultProvider: def && providers.includes(def) ? def : providers[0] };
      if (providers.includes('openai')) {
        input.openai = { baseUrl: baseUrl.trim(), model: model.trim() };
        if (keyMode === 'env') {
          input.openai.apiKeyEnv = envName.trim();
          input.openai.apiKey = '';
        } else if (keyMode === 'none') input.openai.apiKey = '';
        else if (key) input.openai.apiKey = key;
      }
      await client.call('ai.configure', input);
      setKey(''); // never keep the key around in the page
      if (!providers.length) close();
      else setSaved(true);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const test = async (id: ProviderId) => {
    setTests((t) => ({ ...t, [id]: { message: 'asking…' } }));
    const r = await client.call('ai.test', { provider: id }).catch((e: Error) => ({ ok: false, message: e.message }));
    setTests((t) => ({ ...t, [id]: r }));
  };

  const openaiInvalid = picked.includes('openai') && (!model.trim() || !baseUrl.trim() || (keyMode === 'store' && !key && !ai?.openai?.hasKey) || (keyMode === 'env' && !envName.trim()));

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && !firstRun && close()}>
      <div className="modal" role="dialog" aria-labelledby="ai-setup-title">
        <h2 id="ai-setup-title">{firstRun ? 'Welcome to flocode' : 'AI setup'}</h2>
        <p className="muted">
          AI is optional. Without it you still get the full map, flow tracing, the inspector, the editor and the run panel. With it, an agent can explain code and propose
          changes you approve.
        </p>

        {saved ? (
          <>
            <div className="sec-title">Saved. Check that it works</div>
            {picked.map((id) => (
              <div key={id} className="test-row">
                <span className="nm">{PROVIDER_LABEL[id]}</span>
                <button disabled={tests[id]?.message === 'asking…'} onClick={() => void test(id)}>
                  Send a test request
                </button>
                {tests[id] ? <span className={`small ${tests[id]!.ok ? 'ok' : tests[id]!.ok === false ? 'err' : 'muted'}`}>{tests[id]!.message}</span> : null}
              </div>
            ))}
            <p className="muted small">A test request is one tiny prompt and costs a fraction of a cent.</p>
            <div className="modal-actions">
              <span className="spacer" />
              <button className="primary" onClick={close}>
                Done
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="choices">
              {CHOICES.map((c) => {
                const d = info(c.id);
                const on = picked.includes(c.id);
                return (
                  <label key={c.id} className={`choice${on ? ' on' : ''}`}>
                    <input type="checkbox" checked={on} onChange={() => toggle(c.id)} />
                    <div>
                      <div className="nm">{PROVIDER_LABEL[c.id]}</div>
                      <div className="muted small">{c.blurb}</div>
                      {c.id !== 'openai' ? (
                        <div className={`small ${d ? (d.available ? 'ok' : 'warn') : 'muted'}`}>
                          {!d ? 'checking…' : d.available ? `✓ found ${d.cliPath ?? ''}` : `✗ ${d.reason}`}
                        </div>
                      ) : null}
                    </div>
                  </label>
                );
              })}
            </div>

            {picked.filter((p) => p !== 'openai').map((id) => (
              <label key={id} className="field">
                <span>{PROVIDER_LABEL[id]} model</span>
                <input
                  value={models[id] ?? ''}
                  onChange={(e) => setModels((m) => ({ ...m, [id]: e.target.value }))}
                  placeholder={id === 'claude' ? 'CLI default (or haiku, sonnet, opus, a full model id)' : 'CLI default (or a model id)'}
                  spellCheck={false}
                />
              </label>
            ))}

            {picked.includes('openai') ? (
              <fieldset className="openai">
                <legend>OpenAI-compatible endpoint</legend>
                <label className="field">
                  <span>Base URL</span>
                  <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} placeholder="https://api.openai.com/v1" />
                </label>
                <label className="field">
                  <span>Model</span>
                  <input value={model} onChange={(e) => setModel(e.target.value)} spellCheck={false} placeholder="the model id your provider lists" />
                </label>
                <div className="field">
                  <span>API key</span>
                  <div className="radios">
                    <label>
                      <input type="radio" checked={keyMode === 'env'} onChange={() => setKeyMode('env')} /> From an environment variable <span className="muted">(recommended)</span>
                    </label>
                    <label title={LOCAL ? '' : 'Keys can only be entered on the machine running flocode'}>
                      <input type="radio" checked={keyMode === 'store'} disabled={!LOCAL} onChange={() => setKeyMode('store')} /> Store it on this machine
                      {!LOCAL ? <span className="muted"> (only from the flocode machine)</span> : null}
                    </label>
                    <label>
                      <input type="radio" checked={keyMode === 'none'} onChange={() => setKeyMode('none')} /> No key <span className="muted">(local servers)</span>
                    </label>
                  </div>
                </div>
                {keyMode === 'env' ? (
                  <label className="field">
                    <span>Variable</span>
                    <input value={envName} onChange={(e) => setEnvName(e.target.value)} spellCheck={false} />
                  </label>
                ) : null}
                {keyMode === 'env' ? <p className="muted small">The daemon reads it from its own environment: export it and restart flocode (`flocode stop`) if it isn't set yet.</p> : null}
                {keyMode === 'store' ? (
                  <label className="field">
                    <span>Key</span>
                    <input
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={key}
                      onChange={(e) => setKey(e.target.value)}
                      placeholder={ai?.openai?.hasKey ? 'stored — leave empty to keep it' : 'paste your key'}
                    />
                  </label>
                ) : null}
                {keyMode === 'store' ? (
                  <p className="muted small">
                    Kept only in <code>~/.flocode/secrets.json</code> (readable by you alone). It is sent only to this endpoint over HTTPS and never back to the browser.
                  </p>
                ) : null}
              </fieldset>
            ) : null}

            {picked.length > 1 ? (
              <label className="field">
                <span>Default agent</span>
                <select value={def && picked.includes(def) ? def : picked[0]} onChange={(e) => setDef(e.target.value as ProviderId)}>
                  {picked.map((p) => (
                    <option key={p} value={p}>
                      {PROVIDER_LABEL[p]}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            <div className="modal-actions">
              <button disabled={busy} onClick={() => void save([])}>
                {firstRun ? 'Continue without AI' : 'Use no AI'}
              </button>
              <span className="spacer" />
              {!firstRun ? (
                <button disabled={busy} onClick={close}>
                  Cancel
                </button>
              ) : null}
              <button className="primary" disabled={busy || !picked.length || openaiInvalid} onClick={() => void save(picked)}>
                {busy ? 'Saving…' : 'Save'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
