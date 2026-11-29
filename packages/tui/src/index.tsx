import { render } from 'ink';
import { NxClient } from '@flocode/protocol';
import { App, type Connection } from './app.js';

export interface TuiOptions {
  /** daemon base URL as reached from here, e.g. http://127.0.0.1:7420 (or an SSH tunnel) */
  url: string;
  token: string;
  projectId: string;
  /** working on another machine (flocode connect / --url) */
  remote?: Connection['remote'];
  /** running on a remote machine inside SSH: the port-forward command for the laptop */
  tunnelHint?: string;
}

export { parseCommand, pipelineLines, COMMAND_HELP } from './views.js';
export { runOnboarding } from './onboard.js';

/** The main flocode interface: explore the graph, trace flows, review edits, chat with an agent (if AI is on). */
export async function runTui(opts: TuiOptions): Promise<void> {
  const client = new NxClient({ url: opts.url.replace(/^http/, 'ws') + '/rpc', token: opts.token });
  await client.connect();
  // alternate screen so the TUI doesn't scroll the user's terminal, and a black default
  // background (OSC 11) so cells Ink doesn't paint aren't the terminal theme's colour;
  // OSC 111 puts the user's own background back. Terminals without OSC 11 ignore both.
  process.stdout.write('\x1b[?1049h\x1b]11;#000000\x07');
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    process.stdout.write('\x1b]111\x07\x1b[?1049l');
  };
  process.on('exit', restore);
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) process.once(sig, () => (restore(), process.exit(0)));
  const conn: Connection = { url: opts.url, remote: opts.remote, tunnelHint: opts.tunnelHint };
  const app = render(<App client={client} projectId={opts.projectId} conn={conn} />, { exitOnCtrlC: false });
  await app.waitUntilExit();
  client.close();
  restore();
}
