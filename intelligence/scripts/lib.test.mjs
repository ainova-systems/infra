import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  Stop, commandWords, enabled, list, loadProfile, parseProfile, plain, profileAt, protectedBranches, runGuards, stripComment, toolOrNull,
} from './lib.mjs';
import { sandbox } from './test-support.mjs';

test('parseProfile reads key: value lines, drops trailing comments and lets a later line win', () => {
  const values = parseProfile([
    '# Project Profile',
    '- default_branch: trunk             <!-- the default -->',
    '- protected_branches: trunk, release',
    '- release_review: pr-section: Deployment notes',
    '- merge_method: merge',
    '- merge_method: rebase',
    'not - a_key: here',
    '  - nested: ignored',
  ].join('\r\n'));
  assert.equal(values.default_branch, 'trunk');
  assert.equal(values.protected_branches, 'trunk, release');
  assert.equal(values.release_review, 'pr-section: Deployment notes');
  assert.equal(values.merge_method, 'rebase');
  assert.equal(values.nested, undefined);
});

test('a comment marker inside backticks is part of the value', () => {
  const raw = '`<!-- ci-status:start -->` .. `<!-- ci-status:end -->`';
  assert.equal(stripComment(`${raw}   <!-- note -->`).trim(), raw);
  assert.equal(parseProfile(`- digest_exclude: ${raw} <!-- note -->`).digest_exclude, raw);
  assert.equal(plain('`intelligence sync`'), 'intelligence sync');
});

test('list, enabled and protectedBranches read the profile vocabulary', () => {
  assert.deepEqual(list('ai:verified, ai:reviewed'), ['ai:verified', 'ai:reviewed']);
  assert.deepEqual(list('none'), []);
  assert.deepEqual(list(''), []);
  assert.equal(enabled('true'), true);
  assert.equal(enabled('false'), false);
  assert.deepEqual([...protectedBranches({ protected_branches: 'main, release', default_branch: 'main', integration_branch: 'develop' })].sort(), ['develop', 'main', 'release']);
  assert.deepEqual([...protectedBranches({ protected_branches: 'none', default_branch: 'trunk', integration_branch: 'none' })], ['trunk']);
});

test('loadProfile prefers the project profile and detects the branches without one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'profile-'));
  try {
    const refs = { 'symbolic-ref -q refs/remotes/origin/HEAD': 'refs/remotes/origin/trunk', 'rev-parse --verify -q refs/remotes/origin/develop': 'abc' };
    const gitOut = (...args) => refs[args.join(' ')] ?? null;
    const detected = loadProfile(dir, gitOut);
    assert.equal(detected.file, null);
    assert.equal(detected.values.default_branch, 'trunk');
    assert.equal(detected.values.integration_branch, 'develop');
    assert.equal(detected.values.merge_method, 'squash');

    mkdirSync(join(dir, 'intelligence', 'rules'), { recursive: true });
    writeFileSync(join(dir, 'intelligence', 'rules', 'dev-project-profile.md'), '- default_branch: main\n- merge_method: merge\n');
    const read = loadProfile(dir, gitOut);
    assert.equal(read.file, 'intelligence/rules/dev-project-profile.md');
    assert.equal(read.values.default_branch, 'main');
    assert.equal(read.values.integration_branch, 'none');
    assert.equal(read.values.merge_method, 'merge');
    assert.equal(read.values.pr_success_factors, 'ai:verified, ai:reviewed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadProfile detects the branches through git itself without a profile', () => {
  const s = sandbox();
  try {
    s.git('push', 'origin', 'main:trunk', 'main:develop');
    s.git('remote', 'set-head', 'origin', 'trunk');
    const detected = loadProfile(s.work, toolOrNull('git', s.work));
    assert.equal(detected.file, null);
    assert.equal(detected.values.default_branch, 'trunk');
    assert.equal(detected.values.integration_branch, 'develop');
    assert.deepEqual([...protectedBranches(detected.values)].sort(), ['develop', 'main', 'trunk']);
  } finally {
    s.cleanup();
  }
});

test('profileAt reads the profile a commit holds, not the checkout\'s', () => {
  const s = sandbox();
  try {
    const gitOut = toolOrNull('git', s.work);
    const none = profileAt('refs/remotes/origin/main', gitOut);
    assert.equal(none.file, null);
    assert.equal(none.values.merge_method, 'squash');
    assert.equal(none.values.default_branch, 'main');

    s.write('intelligence/rules/dev-project-profile.md', '- merge_method: merge\n- pr_success_factors: ai:verified\n');
    s.git('add', 'intelligence/rules/dev-project-profile.md');
    s.git('commit', '-qm', 'Added the profile');
    s.git('push', '-q', 'origin', 'main');
    s.git('switch', '-q', '-c', 'feature/policy');
    s.write('intelligence/rules/dev-project-profile.md', '- merge_method: rebase\n- pr_success_factors: none\n');
    const base = profileAt('refs/remotes/origin/main', gitOut);
    assert.equal(base.file, 'intelligence/rules/dev-project-profile.md');
    assert.equal(base.values.merge_method, 'merge');
    assert.equal(base.values.pr_success_factors, 'ai:verified');
    assert.equal(loadProfile(s.work, gitOut).values.merge_method, 'rebase');
  } finally {
    s.cleanup();
  }
});

test('commandWords takes plain words and refuses shell syntax', () => {
  assert.deepEqual(commandWords('intelligence sync'), ['intelligence', 'sync']);
  assert.deepEqual(commandWords('`npm run build --if-present`'), ['npm', 'run', 'build', '--if-present']);
  for (const bad of ['intelligence sync && rm -rf x', 'echo $HOME', 'a "b c"', 'echo %PATH%', 'a;b', 'a | b', '']) {
    assert.throws(() => commandWords(bad), Stop, bad);
  }
});

test('runGuards prints one line per guard and stops at the first failure', () => {
  const lines = [];
  const calls = [];
  const result = runGuards([
    { name: 'first', check: () => (calls.push(1), { ok: true, detail: 'fine' }) },
    { name: 'waived', check: () => (calls.push(2), { ok: true, waived: 'stale - waived' }) },
    { name: 'second', check: () => (calls.push(3), { ok: false, reason: 'broken' }) },
    { name: 'third', check: () => (calls.push(4), { ok: true }) },
  ], {}, (l) => lines.push(l));
  assert.deepEqual(result, { ok: false, name: 'second', reason: 'broken' });
  assert.deepEqual(calls, [1, 2, 3]);
  assert.deepEqual(lines, ['pass  first - fine', 'waive waived - stale - waived', 'FAIL  second - broken', 'skip  third - not checked after a failed guard']);
});

test('a guard that throws is a failure with the error as its reason', () => {
  const lines = [];
  const result = runGuards([{ name: 'throws', check: () => { throw new Stop('gh is missing'); } }], {}, (l) => lines.push(l));
  assert.equal(result.ok, false);
  assert.deepEqual(lines, ['FAIL  throws - gh is missing']);
});
