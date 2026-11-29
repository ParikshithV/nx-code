import readline from 'node:readline/promises';
import { CLI_LABEL, providerLabel, type AiConfigureInput, type AiState, type EndpointInput, type NxClient, type ProviderId, type ProviderInfo } from '@flocode/protocol';

/**
 * Interactive AI onboarding in the terminal. Everything it asks is optional:
 * choosing "no AI" (or pressing Enter) leaves flocode fully usable.
 * The API key is read without echo and goes straight to the daemon, which
 * stores it with mode 0600; it is never printed, logged or put in argv.
 */
export async function runSetup(client: NxClient, opts: { firstRun?: boolean } = {}): Promise<AiState> {
  const open = () => readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let rl = open();
  const ask = async (q: string, def = '') => ((await rl.question(def ? `${q} [${def}] ` : `${q} `)).trim() || def);
  /** readline would echo keystrokes: close it while a key is typed */
  const hidden = async (prompt: string) => {
    rl.close();
    try {
      return await readHidden(prompt);
    } finally {
      rl = open();
    }
  };
  try {
    const current = await client.call('ai.get', {});
    console.log(opts.firstRun ? '\nWelcome to flocode. AI is optional: the graph, flows, inspector and editor work without it.\n' : '\nAI setup for flocode\n');
    console.log('Looking for AI tools on this machine…');
    const found = await client.call('ai.detect', {});
    const by = new Map<string, ProviderInfo>(found.map((p) => [p.id, p]));
    const cli = (id: 'claude' | 'codex') => {
      const p = by.get(id);
      return p?.available ? `found: ${p.cliPath}` : `not available — ${p?.reason ?? 'not found'}`;
    };

    // 1. agents that use a CLI on this machine
    console.log('\nAgents that use a tool on this machine:');
    console.log(`  1) ${CLI_LABEL.claude.padEnd(18)} uses your Claude Code login (${cli('claude')})`);
    console.log(`  2) ${CLI_LABEL.codex.padEnd(18)} uses your ChatGPT login via Codex (${cli('codex')})`);
    console.log('  0) Neither\n');
    const curCli = current.providers.map((p) => p.id).filter((id): id is 'claude' | 'codex' => id === 'claude' || id === 'codex');
    let picks: ('claude' | 'codex')[] = [];
    for (;;) {
      const raw = await ask('Choose (e.g. 1 or 1,2):', curCli.length ? curCli.map((id) => (id === 'claude' ? 1 : 2)).join(',') : '0');
      const nums = raw.split(/[\s,]+/).filter(Boolean);
      if (nums.every((n) => ['0', '1', '2'].includes(n))) {
        picks = [...new Set(nums.filter((n) => n !== '0').map((n) => (n === '1' ? 'claude' : 'codex') as 'claude' | 'codex'))];
        break;
      }
      console.log('  Please enter numbers from the list.');
    }
    const models = { ...current.models };
    for (const id of picks) {
      if (!by.get(id)?.available) console.log(`  note: ${CLI_LABEL[id]} is not available yet (${by.get(id)?.reason}). flocode will use it once it is.`);
      const m = await ask(`  Model for ${CLI_LABEL[id]} (Enter for the CLI default${id === 'claude' ? '; e.g. haiku, sonnet, opus' : ''}):`, current.models[id] ?? '');
      models[id] = m || undefined;
    }

    // 2. OpenAI-compatible endpoints, typed in (OpenRouter, OpenAI, Ollama, LM Studio…)
    type Draft = EndpointInput & { keyNote: string };
    const endpoints: Draft[] = current.endpoints.map((e) => ({
      id: e.id,
      name: e.name,
      baseUrl: e.baseUrl,
      model: e.model,
      apiKeyEnv: e.apiKeyEnv,
      allowDataCollection: e.allowDataCollection,
      keyNote: e.apiKeyEnv ? `key from $${e.apiKeyEnv}` : e.hasKey ? 'key stored' : 'no key',
    }));
    const editEndpoint = async (prev?: Draft): Promise<Draft> => {
      const baseUrl = await askRequired(ask, '  Base URL (e.g. https://openrouter.ai/api/v1):', prev?.baseUrl);
      const name = await ask('  Name:', prev?.name ?? guessName(baseUrl));
      const model = await askRequired(ask, '  Model id (as your provider lists it):', prev?.model);
      console.log('  How should flocode get the API key?');
      console.log('    1) From an environment variable of the flocode daemon (recommended: nothing is stored on disk)');
      console.log('    2) Store it in ~/.flocode/secrets.json (readable only by you, mode 0600)');
      console.log('    3) No key (local servers such as Ollama)');
      const how = await ask('  Choose:', prev?.apiKeyEnv ? '1' : prev?.keyNote === 'key stored' ? '2' : '1');
      const d: Draft = { id: prev?.id, name, baseUrl, model, keyNote: '' };
      if (how === '1') {
        d.apiKeyEnv = await ask('  Variable name:', prev?.apiKeyEnv ?? (/openrouter\.ai/.test(baseUrl) ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY'));
        d.apiKey = '';
        d.keyNote = `key from $${d.apiKeyEnv}`;
        if (!process.env[d.apiKeyEnv]) console.log(`  note: ${d.apiKeyEnv} is not set in this shell. The daemon reads its own environment: export it, then restart with \`flocode stop\`.`);
      } else if (how === '2') {
        const keep = prev?.keyNote === 'key stored' && prev.baseUrl === baseUrl;
        const key = await hidden(keep ? '  API key (input hidden; Enter keeps the stored key): ' : '  API key (input hidden): ');
        if (key) d.apiKey = key;
        d.keyNote = 'key stored';
      } else {
        d.apiKey = '';
        d.keyNote = 'no key';
      }
      if (/(^|\.)openrouter\.ai(\/|:|$)/.test(baseUrl.replace(/^https?:\/\//, ''))) {
        console.log('  OpenRouter: by default flocode only uses model hosts that neither keep nor train on your prompts.');
        d.allowDataCollection = /^y/i.test(await ask('  Also allow hosts that may keep or train on prompts? (y/N)', prev?.allowDataCollection ? 'y' : 'n'));
      }
      return d;
    };
    for (;;) {
      console.log('\nEndpoints (any OpenAI-compatible API: OpenRouter, OpenAI, Ollama, LM Studio…):');
      if (!endpoints.length) console.log('  none');
      endpoints.forEach((e, i) => console.log(`  ${i + 1}) ${e.name.padEnd(14)} ${e.baseUrl}  [${e.model}]  ${e.keyNote}`));
      const cmd = (await ask('a = add, e N = edit, r N = remove, Enter = done:', '')).toLowerCase();
      if (!cmd) break;
      const m = /^([aer])\s*(\d+)?$/.exec(cmd);
      const i = m?.[2] ? Number(m[2]) - 1 : -1;
      if (m?.[1] === 'a') endpoints.push(await editEndpoint());
      else if (m?.[1] === 'e' && endpoints[i]) endpoints[i] = await editEndpoint(endpoints[i]);
      else if (m?.[1] === 'r' && endpoints[i]) endpoints.splice(i, 1);
      else console.log('  Try: a, e 1, r 1, or Enter.');
    }

    // 3. Jev: quick yes/no checks and picks (reviews of agent edits, explanation checks, ambiguous calls)
    console.log('\nJev (Typesafe) answers quick checks: it reviews proposed edits, checks explanations and resolves ambiguous calls.');
    let jevKey: string | undefined;
    if (current.judge.configured) {
      const c = await ask('  Jev key is stored. 1) keep  2) replace  3) remove:', '1');
      if (c === '2') jevKey = (await hidden('  Typesafe API key (input hidden): ')) || undefined;
      else if (c === '3') jevKey = '';
    } else if (/^y/i.test(await ask('  Add a Typesafe API key? (y/N)', 'n'))) {
      jevKey = (await hidden('  Typesafe API key (input hidden): ')) || undefined;
    }

    const all: ProviderId[] = [...picks, ...endpoints.map((e) => e.id).filter((id): id is ProviderId => !!id)];
    const input: AiConfigureInput = { providers: picks, models, endpoints: endpoints.map(({ keyNote: _k, ...e }) => e), jevKey };
    const names = [...picks.map((p) => CLI_LABEL[p]), ...endpoints.map((e) => e.name)];
    if (names.length > 1) {
      const d = await ask(`  Default agent (${names.join(' / ')}):`, current.defaultProvider ? providerLabel(current.defaultProvider, current) : names[0]);
      input.defaultProvider = idForName(d, picks, endpoints, all);
      const x = await ask('  Explain with (Enter = the default agent; a cheaper model works well here):', current.explainProvider ? providerLabel(current.explainProvider, current) : '');
      if (x) input.explainProvider = idForName(x, picks, endpoints, all);
    }

    const state = await client.call('ai.configure', input);
    if (!state.providers.length && !state.judge.configured) {
      console.log('\nflocode will run without AI. Turn it on any time with `flocode ai setup`.\n');
      return state;
    }
    console.log(`\nAI is ${state.active ? 'on' : 'off'} · ${describeAi(state)}`);
    const t = await ask('Send a tiny test request now? (y/N)', 'n');
    if (/^y/i.test(t)) {
      for (const p of state.providers) {
        process.stdout.write(`  ${providerLabel(p.id, state)}: `);
        const r = await client.call('ai.test', { provider: p.id });
        console.log(r.ok ? `ok (${r.message})` : `failed: ${r.message}`);
      }
      if (state.judge.configured) {
        process.stdout.write('  Jev: ');
        const r = await client.call('ai.testJudge', {});
        console.log(r.ok ? `ok (${r.message})` : `failed: ${r.message}`);
      }
    }
    console.log('');
    return state;
  } finally {
    rl.close();
  }
}

function guessName(url: string): string {
  const h = url.replace(/^https?:\/\//, '').split(/[/:]/)[0] ?? '';
  if (/openrouter\.ai$/.test(h)) return 'OpenRouter';
  if (/openai\.com$/.test(h)) return 'OpenAI';
  if (['localhost', '127.0.0.1', '[::1]'].includes(h)) return 'Local';
  return h || 'Endpoint';
}

/** The provider the user typed: a CLI or endpoint name (case-insensitive), or an id. New endpoints have no id yet: left to the daemon's default. */
function idForName(v: string, picks: string[], endpoints: EndpointInput[], all: ProviderId[]): ProviderId | undefined {
  const t = v.trim().toLowerCase();
  if (t === 'claude' && picks.includes('claude')) return 'claude';
  if ((t === 'codex' || t.startsWith('chatgpt')) && picks.includes('codex')) return 'codex';
  for (const p of picks) if (CLI_LABEL[p as 'claude' | 'codex'].toLowerCase() === t) return p as ProviderId;
  const e = endpoints.find((x) => x.name.toLowerCase() === t || x.id === v);
  return e?.id && all.includes(e.id) ? e.id : undefined;
}

async function askRequired(ask: (q: string, d?: string) => Promise<string>, q: string, def?: string): Promise<string> {
  for (;;) {
    const v = await ask(q, def ?? '');
    if (v) return v;
    console.log('  This is required.');
  }
}

/** Reads a line without echoing it. Ctrl+C aborts setup. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    if (!stdin.isTTY) return reject(new Error('An API key can only be entered in an interactive terminal.'));
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let buf = '';
    const done = (err?: Error) => {
      stdin.off('data', onData);
      stdin.setRawMode(wasRaw);
      process.stdout.write('\n');
      if (err) reject(err);
      else resolve(buf.trim());
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('setup cancelled'));
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else if (ch >= ' ') buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

export function describeAi(ai: AiState): string {
  if (ai.locked) return `off (locked by ${ai.locked === 'flag' ? '--no-ai' : 'FLOCODE_AI=off'})`;
  if (!ai.configured) return 'not set up (run `flocode ai setup`)';
  if (!ai.providers.length && !ai.judge.configured) return 'off (no AI chosen; `flocode ai setup` to add one)';
  const list = ai.providers.map((p) => {
    const model = p.id === 'claude' || p.id === 'codex' ? ai.models[p.id] : ai.endpoints.find((e) => e.id === p.id)?.model;
    return `${providerLabel(p.id, ai)}${model ? ` [${model}]` : ''}${p.available ? '' : ` (unavailable: ${p.reason})`}${p.id === ai.defaultProvider ? ' *' : ''}`;
  });
  if (ai.explainProvider) list.push(`explains with ${providerLabel(ai.explainProvider, ai)}`);
  if (ai.judge.configured) list.push(`Jev [${ai.judge.model}]`);
  return `${ai.enabled ? 'on' : 'off (switched off; `flocode ai on`)'} · ${list.join(', ')}`;
}
