import { providerLabel, type AiState, type NxClient } from '@flocode/protocol';

/**
 * AI setup in the terminal: a short step-by-step screen (see @flocode/tui onboard.tsx).
 * Everything it asks is optional, and it clears itself when done. Keys are typed
 * hidden and go straight to the daemon (mode 0600); never printed, logged or put in argv.
 */
export async function runSetup(client: NxClient, opts: { firstRun?: boolean } = {}): Promise<AiState> {
  const { runOnboarding } = await import('@flocode/tui');
  return (await runOnboarding(client, opts)).state;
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
