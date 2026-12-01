import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SCRIPTS } from './test-support.mjs';

// The wrapper in a throwaway layout, next to a stand-in for the skill's script that prints the
// arguments it received and exits 3.
function layout({ target }) {
  const root = mkdtempSync(join(tmpdir(), 'release-forward-'));
  mkdirSync(join(root, 'intelligence', 'scripts'), { recursive: true });
  copyFileSync(join(SCRIPTS, 'release.mjs'), join(root, 'intelligence', 'scripts', 'release.mjs'));
  if (target) {
    const dir = join(root, '.claude', 'skills', 'git-create-release', 'scripts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'release.mjs'), 'console.log(JSON.stringify(process.argv.slice(2))); process.exit(3);\n');
  }
  const run = (args) => spawnSync(process.execPath, [join(root, 'intelligence', 'scripts', 'release.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  return { run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('release.mjs forwards every argument unchanged and exits with the release script\'s code', () => {
  const l = layout({ target: true });
  try {
    const args = ['0.5.4', '--dry-run', '--notes-file', 'notes with spaces.md', '--tag', 'v"quoted"', ''];
    const res = l.run(args);
    assert.equal(res.status, 3, res.stderr);
    assert.match(res.stdout, /^release: forwarding to \.claude\/skills\/git-create-release\/scripts\/release\.mjs$/m);
    assert.deepEqual(JSON.parse(res.stdout.trim().split(/\r?\n/).at(-1)), args);
  } finally {
    l.cleanup();
  }
});

test('release.mjs stops when the skill\'s script is not rendered', () => {
  const l = layout({ target: false });
  try {
    const res = l.run(['0.5.4', '--dry-run']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /release: STOP - .* is missing; run `intelligence sync`/);
  } finally {
    l.cleanup();
  }
});
