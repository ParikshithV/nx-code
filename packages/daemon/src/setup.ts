import readline from 'node:readline/promises';
import { PROVIDER_LABEL, type AiConfigureInput, type AiState, type NxClient, type ProviderId, type ProviderInfo } from '@nx-code/protocol';

/**
 * Interactive AI onboarding in the terminal. Everything it asks is optional:
 * choosing "no AI" (or pressing Enter) leaves nx-code fully usable.
 * The API key is read without echo and goes straight to the daemon, which
 * stores it with mode 0600; it is never printed, logged or put in argv.
 */
export async function runSetup(client: NxClient, opts: { firstRun?: boolean } = {}): Promise<AiState> {
  const open = () => readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let rl = open();
  const ask = async (q: string, def = '') => ((await rl.question(def ? `${q} [${def}] ` : `${q} `)).trim() || def);
  try {
    const current = await client.call('ai.get', {});
    console.log(opts.firstRun ? '\nWelcome to nx-code. AI is optional: the graph, flows, inspector and editor work without it.\n' : '\nAI setup for nx-code\n');
    console.log('Looking for AI tools on this machine…');
    const found = await client.call('ai.detect', {});
    const by = new Map<ProviderId, ProviderInfo>(found.map((p) => [p.id, p]));
    const line = (n: number, id: ProviderId, note: string) => console.log(`  ${n}) ${PROVIDER_LABEL[id].padEnd(24)} ${note}`);
    const cli = (id: ProviderId) => {
      const p = by.get(id);
      return p?.available ? `found: ${p.cliPath}` : `not available — ${p?.reason ?? 'not found'}`;
    };
    console.log('');
    line(1, 'claude', `uses your Claude Code login (${cli('claude')})`);
    line(2, 'codex', `uses your ChatGPT login via Codex (${cli('codex')})`);
    line(3, 'openai', 'any OpenAI-compatible endpoint with an API key (OpenAI, OpenRouter, Ollama, LM Studio…)');
    console.log('  0) No AI                   use nx-code without AI (you can set it up later: nx-code ai setup)\n');

    const def = current.providers.length ? current.providers.map((p) => ({ claude: 1, codex: 2, openai: 3 })[p.id]).join(',') : '0';
    let picks: ProviderId[] = [];
    for (;;) {
      const raw = await ask('Choose one or more (e.g. 1 or 1,3):', def);
      const nums = raw.split(/[\s,]+/).filter(Boolean);
      if (nums.every((n) => ['0', '1', '2', '3'].includes(n))) {
        picks = nums.filter((n) => n !== '0').map((n) => (['claude', 'codex', 'openai'] as const)[Number(n) - 1]);
        break;
      }
      console.log('  Please enter numbers from the list.');
    }

    const input: AiConfigureInput = { providers: picks, models: { ...current.models } };
    for (const id of picks.filter((p) => p !== 'openai')) {
      if (!by.get(id)?.available) console.log(`  note: ${PROVIDER_LABEL[id]} is not available yet (${by.get(id)?.reason}). nx-code will use it once it is.`);
      const m = await ask(`  Model for ${PROVIDER_LABEL[id]} (Enter for the CLI default${id === 'claude' ? '; e.g. haiku, sonnet, opus' : ''}):`, current.models[id] ?? '');
      input.models![id] = m || undefined;
    }

    if (picks.includes('openai')) {
      const o = current.openai;
      console.log('\n  OpenAI-compatible endpoint');
      const baseUrl = await ask('  Base URL:', o?.baseUrl ?? 'https://api.openai.com/v1');
      const model = await askRequired(ask, '  Model id:', o?.model);
      console.log('  How should nx-code get the API key?');
      console.log('    1) From an environment variable of the nx-code daemon (recommended: nothing is stored on disk)');
      console.log('    2) Store it in ~/.nx-code/secrets.json (readable only by you, mode 0600)');
      console.log('    3) No key (local servers such as Ollama)');
      const how = await ask('  Choose:', o?.apiKeyEnv ? '1' : o?.hasKey ? '2' : '1');
      input.openai = { baseUrl, model };
      if (how === '1') {
        input.openai.apiKeyEnv = await ask('  Variable name:', o?.apiKeyEnv ?? 'OPENAI_API_KEY');
        if (!process.env[input.openai.apiKeyEnv]) console.log(`  note: ${input.openai.apiKeyEnv} is not set in this shell. The daemon reads its own environment: export it, then restart with \`nx-code stop\`.`);
        input.openai.apiKey = '';
      } else if (how === '2') {
        // readline would echo keystrokes: close it while the key is typed
        rl.close();
        const key = await readHidden(o?.hasKey ? '  API key (input hidden; Enter keeps the stored key): ' : '  API key (input hidden): ');
        rl = open();
        if (key) input.openai.apiKey = key;
      } else input.openai.apiKey = '';
    }
    if (picks.length > 1) {
      const d = await ask(`  Default agent (${picks.join('/')}):`, current.defaultProvider && picks.includes(current.defaultProvider) ? current.defaultProvider : picks[0]);
      if (picks.includes(d as ProviderId)) input.defaultProvider = d as ProviderId;
    }

    const state = await client.call('ai.configure', input);
    if (!picks.length) {
      console.log('\nnx-code will run without AI. Turn it on any time with `nx-code ai setup`.\n');
      return state;
    }
    console.log(`\nAI is ${state.active ? 'on' : 'off'} · providers: ${picks.map((p) => PROVIDER_LABEL[p]).join(', ')}`);
    const t = await ask('Send a tiny test request now? (y/N)', 'n');
    if (/^y/i.test(t)) {
      for (const p of picks) {
        process.stdout.write(`  ${PROVIDER_LABEL[p]}: `);
        const r = await client.call('ai.test', { provider: p });
        console.log(r.ok ? `ok (${r.message})` : `failed: ${r.message}`);
      }
    }
    console.log('');
    return state;
  } finally {
    rl.close();
  }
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
  if (ai.locked) return `off (locked by ${ai.locked === 'flag' ? '--no-ai' : 'NX_CODE_AI=off'})`;
  if (!ai.configured) return 'not set up (run `nx-code ai setup`)';
  if (!ai.providers.length) return 'off (no AI chosen; `nx-code ai setup` to add one)';
  const list = ai.providers
    .map((p) => {
      const model = p.id === 'openai' ? ai.openai?.model : ai.models[p.id];
      return `${PROVIDER_LABEL[p.id]}${model ? ` [${model}]` : ''}${p.available ? '' : ` (unavailable: ${p.reason})`}${p.id === ai.defaultProvider ? ' *' : ''}`;
    })
    .join(', ');
  return `${ai.enabled ? 'on' : 'off (switched off; `nx-code ai on`)'} · ${list}`;
}
