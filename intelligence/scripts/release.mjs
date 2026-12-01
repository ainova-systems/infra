#!/usr/bin/env node
// `git-create-release` steps 7-8 under the same allowed path as the other guarded actions: forwards
// every argument unchanged to that skill's own script, which holds the release logic and its
// checks, and exits with its exit code.
//
//   node intelligence/scripts/release.mjs <the arguments git-create-release names>
//
// The target is .claude/skills/git-create-release/scripts/release.mjs in this repository, which
// `intelligence sync` renders; when it is missing, this stops and says so.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), '..', '..');
const target = join(root, '.claude', 'skills', 'git-create-release', 'scripts', 'release.mjs');

if (!existsSync(target)) {
  console.error('release: STOP - .claude/skills/git-create-release/scripts/release.mjs is missing; run `intelligence sync` to render it');
  process.exit(1);
}
console.log('release: forwarding to .claude/skills/git-create-release/scripts/release.mjs');
const res = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit' });
if (res.error) {
  console.error(`release: STOP - the release script could not run: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
