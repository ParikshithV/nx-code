#!/usr/bin/env node
// Measures how well Jev resolves ambiguous calls in a project, against labels you write.
//
//   node scripts/jev-eval.mjs export [dir] > calls.jsonl   ambiguous calls + Jev's pick, one per line
//   (edit calls.jsonl: set "label" to the candidate id the call really reaches, "none" when it reaches none of them, or null to skip)
//   node scripts/jev-eval.mjs score calls.jsonl            accuracy of Jev vs. the old first-candidate guess
//
// Needs a running flocode daemon (`flocode status`) with Jev set up and on for the project.
// Uses the protocol package from this repo, so run `npm run build` first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NxClient } from '../packages/protocol/dist/index.js';

const home = process.env.FLOCODE_HOME ?? path.join(os.homedir(), '.flocode');
const [cmd, arg] = process.argv.slice(2);

async function connect() {
  const d = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
  const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
  const client = new NxClient({ url: `ws://${d.host === '0.0.0.0' ? '127.0.0.1' : d.host}:${d.port}/rpc`, token, reconnect: false });
  await client.connect();
  return client;
}

if (cmd === 'export') {
  const client = await connect();
  try {
    const p = await client.call('projects.add', { root: path.resolve(arg ?? '.') });
    const calls = await client.call('judge.calls', { projectId: p.id });
    for (const c of calls) {
      const pick = c.probabilities ? Object.entries(c.probabilities).sort((a, b) => b[1] - a[1])[0]?.[0] : undefined;
      process.stdout.write(JSON.stringify({ ...c, jev: pick ?? null, label: '' }) + '\n');
    }
    const judged = calls.filter((c) => c.probabilities).length;
    console.error(`${calls.length} ambiguous calls, ${judged} answered by Jev${judged < calls.length ? ' (the rest are still being asked: run again shortly)' : ''}.`);
    console.error('Set "label" on each line to the id that is really called, then: node scripts/jev-eval.mjs score <file>');
  } finally {
    client.close();
  }
} else if (cmd === 'score' && arg) {
  const rows = fs
    .readFileSync(arg, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((r) => r.label && (r.label === 'none' || r.candidates.includes(r.label)));
  if (!rows.length) {
    console.error('No labelled rows: set "label" to one of the candidate ids.');
    process.exit(1);
  }
  const jevRight = rows.filter((r) => r.jev === r.label).length;
  const firstRight = rows.filter((r) => r.candidates[0] === r.label).length;
  // what a person sees: only Jev's confident answers drop the other candidates
  const confident = rows.filter((r) => r.probabilities && Math.max(...Object.values(r.probabilities)) >= 0.6);
  const confidentRight = confident.filter((r) => r.jev === r.label).length;
  const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '—');
  console.log(`labelled calls:           ${rows.length}`);
  console.log(`Jev's pick is right:      ${jevRight}  (${pct(jevRight, rows.length)})`);
  console.log(`first candidate is right: ${firstRight}  (${pct(firstRight, rows.length)})  ← the old guess`);
  console.log(`confident (≥60%) answers: ${confident.length}, right: ${confidentRight}  (${pct(confidentRight, confident.length)})`);
  const wrong = confident.filter((r) => r.jev !== r.label);
  if (wrong.length) {
    console.log('\nconfident but wrong:');
    for (const r of wrong.slice(0, 20)) console.log(`  ${r.file}:${r.line} ${r.name}  jev=${r.jev}  label=${r.label}`);
  }
} else {
  console.error('usage: node scripts/jev-eval.mjs export [dir] > calls.jsonl\n       node scripts/jev-eval.mjs score calls.jsonl');
  process.exit(1);
}
