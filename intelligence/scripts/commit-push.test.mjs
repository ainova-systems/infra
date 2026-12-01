import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { classifyPaths, messageProblems, parseArgs, repoPath, statusEntries } from './commit-push.mjs';
import { Stop } from './lib.mjs';
import { sandbox } from './test-support.mjs';

test('parseArgs takes one message and the paths', () => {
  assert.deepEqual(parseArgs(['--message', 'Changed a', 'a.txt', 'b.txt']), { message: 'Changed a', messageFile: null, paths: ['a.txt', 'b.txt'] });
  assert.deepEqual(parseArgs(['a.txt', '-m', 'Changed a']), { message: 'Changed a', messageFile: null, paths: ['a.txt'] });
  assert.deepEqual(parseArgs(['--message=Changed a', '--', '--odd-name']), { message: 'Changed a', messageFile: null, paths: ['--odd-name'] });
  assert.deepEqual(parseArgs(['--message-file', 'msg.txt', 'a.txt']), { message: null, messageFile: 'msg.txt', paths: ['a.txt'] });
  assert.throws(() => parseArgs(['--message', 'Changed a']), /at least one path/);
  assert.throws(() => parseArgs(['a.txt']), /--message/);
  assert.throws(() => parseArgs(['--message']), /needs a value/);
  assert.throws(() => parseArgs(['-m', 'A', '-m', 'B', 'a.txt']), /one --message/);
  assert.throws(() => parseArgs(['-m', 'A', '--message-file', 'msg.txt', 'a.txt']), /one --message/);
  assert.throws(() => parseArgs(['--message', 'A', '--no-verify', 'a.txt']), Stop);
  assert.throws(() => parseArgs(['--message', 'A', '--force', 'a.txt']), /unknown argument/);
});

test('messageProblems checks one line, a capital first letter and no type prefix', () => {
  assert.deepEqual(messageProblems('Added the export endpoint (FR-042)', 'pack-default'), []);
  assert.deepEqual(messageProblems('Ändered the umlaut handling', 'pack-default'), []);
  assert.match(messageProblems('Added x\n\nBody', 'pack-default')[0], /more than one line/);
  assert.match(messageProblems('Added x\r', 'pack-default')[0], /more than one line/);
  assert.match(messageProblems('   ', 'pack-default')[0], /empty/);
  assert.match(messageProblems('added x', 'pack-default')[0], /capital/);
  assert.match(messageProblems('`infra ui` opened x', 'pack-default')[0], /capital/);
  assert.match(messageProblems('Fix(cli): x', 'pack-default')[0], /type prefix/);
  assert.equal(messageProblems('feat: x', 'pack-default').length, 2);
  assert.deepEqual(messageProblems('feat: x', 'conventional'), []);
  assert.match(messageProblems('feat: x\nbody', 'conventional')[0], /more than one line/);
});

test('repoPath names a path from the repository root and refuses one outside it', () => {
  const root = join('/', 'repo');
  assert.equal(repoPath(root, root, 'docs/a.md'), 'docs/a.md');
  assert.equal(repoPath(root, join(root, 'docs'), 'a.md'), 'docs/a.md');
  assert.equal(repoPath(root, root, '../other/a.md'), null);
  assert.equal(repoPath(root, root, '.'), null);
});

test('statusEntries reads porcelain -z with both sides of a rename', () => {
  const entries = statusEntries(' M a.txt\0R  new.txt\0old.txt\0?? b.txt\0 D gone.txt\0');
  assert.deepEqual(entries, [
    { xy: ' M', path: 'a.txt', from: null },
    { xy: 'R ', path: 'new.txt', from: 'old.txt' },
    { xy: '??', path: 'b.txt', from: null },
    { xy: ' D', path: 'gone.txt', from: null },
  ]);
  assert.deepEqual(classifyPaths(['a.txt', 'b.txt', 'old.txt', 'new.txt', 'same.txt'], entries), { added: ['b.txt'], unchanged: ['same.txt'], halfRenames: [] });
  assert.deepEqual(classifyPaths(['new.txt'], entries).halfRenames, ['old.txt -> new.txt']);
  assert.deepEqual(classifyPaths(['old.txt', 'a.txt'], entries).halfRenames, ['old.txt -> new.txt']);
  assert.deepEqual(classifyPaths(['new.txt'], statusEntries('C  copy.txt\0a.txt\0')).halfRenames, []);
});

test('a staged rename named by one side only is refused before anything is committed', () => {
  const s = sandbox();
  try {
    s.git('switch', '-c', 'feature/rename');
    s.git('mv', 'c.txt', 'e.txt');
    const head = s.git('rev-parse', 'HEAD');
    for (const side of ['e.txt', 'c.txt']) {
      const res = s.script('commit-push.mjs', ['--message', 'Renamed c', side]);
      assert.equal(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stdout, /^FAIL {2}paths are files with a change to commit - a rename is named by one side only \(c\.txt -> e\.txt\); name both sides$/m);
      assert.equal(s.git('rev-parse', 'HEAD'), head);
      assert.equal(s.git('status', '--porcelain'), 'R  c.txt -> e.txt');
    }
    assert.equal(s.remoteGit('rev-parse', '--verify', '-q', 'refs/heads/feature/rename'), '');
  } finally {
    s.cleanup();
  }
});

test('on a feature branch it commits exactly the named paths and pushes the branch', () => {
  const s = sandbox();
  try {
    s.git('switch', '-c', 'feature/probe');
    s.write('a.txt', 'a changed\n');
    s.write('b.txt', 'new\n');
    s.write('c.txt', 'c changed, not named\n');
    const res = s.script('commit-push.mjs', ['--message', 'Changed the probe', 'a.txt', 'b.txt']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /^pass {2}branch is not protected - feature\/probe$/m);
    assert.match(res.stdout, /^done {2}pushed feature\/probe to origin/m);
    assert.equal(s.remoteGit('log', '-1', '--format=%s', 'feature/probe'), 'Changed the probe');
    assert.equal(s.remoteGit('show', '--name-only', '--format=', 'feature/probe'), 'a.txt\nb.txt');
    assert.equal(s.git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature/probe');
    assert.equal(s.git('status', '--porcelain'), 'M c.txt');
  } finally {
    s.cleanup();
  }
});

test('a deleted file and a staged rename commit as named, with the message from a file', () => {
  const s = sandbox();
  try {
    s.git('switch', '-c', 'feature/moves');
    rmSync(join(s.work, 'a.txt'));
    s.git('mv', 'c.txt', 'e.txt');
    const message = join(s.dir, 'message.txt');
    writeFileSync(message, 'Removed `a` and renamed "c"\n');
    const res = s.script('commit-push.mjs', ['--message-file', message, 'a.txt', 'c.txt', 'e.txt']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(s.remoteGit('log', '-1', '--format=%s', 'feature/moves'), 'Removed `a` and renamed "c"');
    assert.equal(s.remoteGit('show', '--name-only', '--no-renames', '--format=', 'feature/moves'), 'a.txt\nc.txt\ne.txt');
    assert.equal(s.git('status', '--porcelain'), '');
  } finally {
    s.cleanup();
  }
});

test('it refuses before staging anything on a protected branch, without a path, or with a bad path or message', () => {
  const s = sandbox();
  try {
    s.write('a.txt', 'a changed\n');
    const head = s.remoteGit('rev-parse', 'main');
    const onMain = s.script('commit-push.mjs', ['--message', 'Changed the probe', 'a.txt']);
    assert.equal(onMain.status, 1);
    assert.match(onMain.stdout, /^FAIL {2}branch is not protected - main is protected/m);
    assert.match(onMain.stdout, /^skip {2}paths are files with a change to commit/m);
    assert.match(onMain.stderr, /commit-push: STOP - branch is not protected/);
    assert.equal(s.git('status', '--porcelain'), 'M a.txt');
    assert.equal(s.remoteGit('rev-parse', 'main'), head);

    s.git('switch', '-c', 'feature/probe');
    s.write('secret.env', 'an ignored file\n');
    const cases = [
      [['--message', 'Changed the probe'], /^FAIL {2}arguments - name at least one path/m],
      [['--message', 'Changed\nthe probe', 'a.txt'], /^FAIL {2}message follows the commit conventions - the message is more than one line/m],
      [['--message', 'changed the probe', 'a.txt'], /capital letter/],
      [['--message', 'Changed the probe', 'docs'], /^FAIL {2}paths are files with a change to commit - docs is a directory/m],
      [['--message', 'Changed the probe', '.'], /outside the repository|is a directory/],
      [['--message', 'Changed the probe', 'docs/d.txt'], /no change to commit in docs\/d.txt/],
      [['--message', 'Changed the probe', 'secret.env'], /secret.env is ignored by git/],
      [['--message', 'Changed the probe', '../outside.txt'], /outside the repository/],
      [['--message', 'Changed the probe', '*.txt'], /no change to commit in \*\.txt/],
    ];
    for (const [args, expected] of cases) {
      const res = s.script('commit-push.mjs', args);
      assert.equal(res.status, 1, `${args.join(' ')}: ${res.stdout}`);
      assert.match(res.stdout, expected, args.join(' '));
      assert.equal(s.git('diff', '--cached', '--name-only'), '', `${args.join(' ')} staged something`);
    }
    assert.equal(s.git('rev-parse', 'HEAD'), head);
  } finally {
    s.cleanup();
  }
});

test('a push the remote rejects stops with the commit kept locally', () => {
  const s = sandbox();
  try {
    s.git('switch', '-c', 'feature/moved');
    s.write('a.txt', 'one\n');
    assert.equal(s.script('commit-push.mjs', ['--message', 'Changed a once', 'a.txt']).status, 0);
    s.git('reset', '--soft', 'HEAD~1');
    s.git('commit', '-m', 'Changed a differently');
    s.write('c.txt', 'two\n');
    const res = s.script('commit-push.mjs', ['--message', 'Changed c', 'c.txt']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /has commits this branch lacks; integrate them per profile update_strategy \(merge\)/);
    assert.equal(s.git('log', '-1', '--format=%s'), 'Changed c');
  } finally {
    s.cleanup();
  }
});
