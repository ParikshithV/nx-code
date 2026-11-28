import React from 'react';
import { render } from 'ink';
import { NxClient } from '@nx-code/protocol';
import { App, type Connection } from './app.js';

export interface TuiOptions {
  /** daemon base URL as reached from here, e.g. http://127.0.0.1:7420 (or an SSH tunnel) */
  url: string;
  token: string;
  projectId: string;
  /** working on another machine (nx-code connect / --url) */
  remote?: Connection['remote'];
  /** running on a remote machine inside SSH: the port-forward command for the laptop */
  tunnelHint?: string;
}

export { parseCommand, pipelineLines, COMMAND_HELP } from './views.js';

/** The main nx-code interface: explore the graph, trace flows, review edits, chat with an agent (if AI is on). */
export async function runTui(opts: TuiOptions): Promise<void> {
  const client = new NxClient({ url: opts.url.replace(/^http/, 'ws') + '/rpc', token: opts.token });
  await client.connect();
  // alternate screen so the TUI doesn't scroll the user's terminal
  process.stdout.write('\x1b[?1049h');
  const restore = () => process.stdout.write('\x1b[?1049l');
  process.on('exit', restore);
  const conn: Connection = { url: opts.url, remote: opts.remote, tunnelHint: opts.tunnelHint };
  const app = render(<App client={client} projectId={opts.projectId} conn={conn} />, { exitOnCtrlC: false });
  await app.waitUntilExit();
  client.close();
  restore();
}
