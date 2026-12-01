// Throwaway git repositories for the scripts' tests: a bare remote and a clone with one commit on
// main, under an isolated git configuration so the machine's own hooks, signing and identity never
// reach a test.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCRIPTS = dirname(fileURLToPath(import.meta.url));

export function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'guarded-actions-'));
  const config = join(dir, 'gitconfig');
  writeFileSync(config, '[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: work, env, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
    return res.stdout.trim();
  };
  const write = (path, text) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  spawnSync('git', ['init', '--bare', '-b', 'main', remote], { env, encoding: 'utf8' });
  mkdirSync(work);
  git('init', '-b', 'main');
  write('a.txt', 'a\n');
  write('c.txt', 'c\n');
  write('docs/d.txt', 'd\n');
  write('.gitignore', 'secret.env\n');
  git('add', 'a.txt', 'c.txt', 'docs/d.txt', '.gitignore');
  git('commit', '-m', 'Initial');
  git('remote', 'add', 'origin', remote);
  git('push', '-u', 'origin', 'main');
  git('remote', 'set-head', 'origin', 'main');
  const script = (name, args) => spawnSync(process.execPath, [join(SCRIPTS, name), ...args], { cwd: work, env, encoding: 'utf8' });
  const remoteGit = (...args) => spawnSync('git', ['--git-dir', remote, ...args], { env, encoding: 'utf8' }).stdout.trim();
  return { dir, env, remote, work, git, write, script, remoteGit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
