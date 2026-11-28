// Publishes a new version of `flocode` to npm.
//
//   npm run release                 patch: 0.2.0 → 0.2.1
//   npm run release -- minor        0.2.0 → 0.3.0   (also: major, prerelease, or an exact version like 1.0.0)
//   npm run release -- --dry-run    run the checks and show what would be published; changes nothing
//   npm run release -- --otp=123456 one-time code, if your npm account uses 2FA
//
// Steps: clean git tree → npm login → typecheck → tests → bump version (commit + tag)
// → npm publish (builds via prepack) → git push with the tag.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const otp = args.find((a) => a.startsWith('--otp='));
const bump = args.find((a) => !a.startsWith('--')) ?? 'patch';

const run = (cmd) => execSync(cmd, { cwd: root, stdio: 'inherit' });
const out = (cmd) => execSync(cmd, { cwd: root, encoding: 'utf8' }).trim();
const step = (msg) => console.log(`\n\x1b[36m▸ ${msg}\x1b[0m`);
const fail = (msg) => {
  console.error(`\n\x1b[31m✗ ${msg}\x1b[0m`);
  process.exit(1);
};
const version = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

if (!/^(patch|minor|major|prepatch|preminor|premajor|prerelease|\d+\.\d+\.\d+(-[\w.]+)?)$/.test(bump)) {
  fail(`Unknown version bump "${bump}". Use patch, minor, major, prerelease or an exact version.`);
}

step('Checking git');
if (out('git status --porcelain')) fail('Uncommitted changes. Commit or stash them first (npm version needs a clean tree).');
const branch = out('git rev-parse --abbrev-ref HEAD');
if (branch !== 'main') console.log(`  note: releasing from branch "${branch}", not main`);

step('Checking npm login');
let user;
try {
  user = out('npm whoami');
} catch {
  fail('Not logged in to npm. Run `npm login` first.');
}
const published = (() => {
  try {
    return out('npm view flocode version');
  } catch {
    return 'none';
  }
})();
console.log(`  ${user} · local ${version()} · on npm ${published}`);

step('Typecheck');
run('npm run typecheck');
step('Tests');
run('npm test');

if (dry) {
  step('Dry run: what would be published');
  run('npm publish --dry-run');
  console.log(`\nDry run done. \`npm run release${bump === 'patch' ? '' : ` -- ${bump}`}\` publishes for real.`);
  process.exit(0);
}

step(`Bumping version (${bump})`);
run(`npm version ${bump} -m "Release %s"`);
const v = version();

step(`Publishing flocode@${v}`);
try {
  run(`npm publish${otp ? ` ${otp}` : ''}`);
} catch {
  fail(
    `npm publish failed. The version commit and tag v${v} exist locally.\n` +
      `  Fix the problem, then:  npm publish${otp ? ' --otp=<code>' : ''} && git push --follow-tags\n` +
      `  Or undo the bump:       git tag -d v${v} && git reset --hard HEAD~1`,
  );
}

step('Pushing commit and tag');
try {
  run('git push --follow-tags');
} catch {
  console.log(`  push failed; flocode@${v} is on npm. Push later with: git push --follow-tags`);
}

console.log(`\n\x1b[32m✓ flocode@${v} published\x1b[0m  https://www.npmjs.com/package/flocode`);
