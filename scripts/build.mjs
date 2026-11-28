// Builds the publishable `nx-code` package:
//   dist/cli.js   — daemon + CLI + TUI + protocol, bundled (third-party deps stay external)
//   dist/web/     — the web IDE
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const run = (cmd) => execSync(cmd, { cwd: root, stdio: 'inherit' });

run('npx tsc -b packages/protocol packages/tui packages/daemon');
run('npm run build -w @nx-code/web');

fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
await build({
  entryPoints: [path.join(root, 'packages/daemon/src/cli.ts')],
  outfile: path.join(root, 'dist/cli.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  jsx: 'automatic',
  sourcemap: 'linked',
  // everything from npm stays a real dependency; our workspace packages get inlined
  external: Object.keys(pkg.dependencies ?? {}).concat(['@openai/codex-sdk']),
  logLevel: 'warning',
});
fs.chmodSync(path.join(root, 'dist/cli.js'), 0o755);
fs.cpSync(path.join(root, 'packages/web/dist'), path.join(root, 'dist/web'), { recursive: true });
console.log(`built dist/cli.js and dist/web (nx-code ${pkg.version})`);
