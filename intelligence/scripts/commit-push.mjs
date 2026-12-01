#!/usr/bin/env node
// The commit and the push of `git-commit-push` as one guarded command. The skill's steps before
// them - regenerate, the gates, the diff review, the secret scan - run first; this replaces the
// raw `git add`, `git commit` and `git push`.
//
//   node intelligence/scripts/commit-push.mjs --message "<one line>" <path>...
//   node intelligence/scripts/commit-push.mjs --message-file <file> <path>...
//
// A message with a backtick or a quote goes in a file: both are live syntax to bash and PowerShell.
//
// Guards, each printed pass or FAIL, all before anything is staged; the first failure stops the
// run: the arguments name a message and at least one path; the message is one line and, under
// profile `commit_style: pack-default`, starts with a capital letter and carries no type prefix
// (`feat:`); HEAD is a branch that is not protected (profile `protected_branches`, `default_branch`,
// `integration_branch`); every path is a file or a deleted file inside the repository - never a
// directory or an ignored path - and has a change to commit, and a staged rename is named by both
// sides.
//
// Then it adds the new paths by name, commits exactly the named paths with `git commit --only` and
// the hooks, checks the commit holds exactly them, and pushes the branch to origin under its own
// name with `-u`, never forced and without tags. A rejected push - the remote moved - stops with
// the commit kept locally: integrate per profile `update_strategy`, re-run the gates, push again.
//
// Exit codes: 0 committed and pushed; 1 refused or stopped, with the reason.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Stop, done, isMain, loadProfile, main, plain, protectedBranches, run, runGuards, short, tool, toolOrNull } from './lib.mjs';

// `--message-file` carries a message with a backtick or a quote, which a shell would read as syntax.
export function parseArgs(argv) {
  let message = null;
  let messageFile = null;
  const paths = [];
  let options = true;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const flag = options ? /^(--message|-m|--message-file)(?:=(.*))?$/.exec(arg) : null;
    if (options && arg === '--') options = false;
    else if (flag) {
      if (message !== null || messageFile !== null) throw new Stop('one --message or --message-file only');
      let value = flag[2];
      if (value === undefined) {
        if (i + 1 >= argv.length) throw new Stop(`${flag[1]} needs a value`);
        value = argv[(i += 1)];
      }
      if (flag[1] === '--message-file') messageFile = value;
      else message = value;
    } else if (options && arg.startsWith('-') && arg !== '-') throw new Stop(`unknown argument: ${arg}`);
    else paths.push(arg);
  }
  if (message === null && messageFile === null) throw new Stop('name the commit message with --message "<one line>" or --message-file <file>');
  if (!paths.length) throw new Stop('name at least one path to commit; nothing is staged by default');
  return { message, messageFile, paths };
}

// What breaks the commit conventions a script can check (`git-commit-conventions`).
export function messageProblems(message, commitStyle) {
  if (!message.trim()) return ['the message is empty'];
  if (/[\r\n]/.test(message)) return ['the message is more than one line; a commit message here is one line'];
  const problems = [];
  if (plain(commitStyle) === 'pack-default') {
    if (!/^\p{Lu}/u.test(message.trim())) problems.push('the message does not start with a capital letter');
    if (/^[A-Za-z]+(\([^)]*\))?!?:\s/.test(message.trim())) problems.push('the message carries a type prefix, which commit_style pack-default does not use');
  }
  return problems;
}

// A path as git names it from the repository root, or null when it is outside the repository.
export function repoPath(root, cwd, path) {
  const rel = relative(resolve(root), resolve(cwd, path));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

// `git status --porcelain=v1 -z` entries: the code, the path, and the other side of a rename or copy.
export function statusEntries(z) {
  const fields = z.split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i += 1) {
    const f = fields[i];
    if (f.length < 4) continue;
    const xy = f.slice(0, 2);
    const entry = { xy, path: f.slice(3), from: null };
    if (/[RC]/.test(xy)) entry.from = fields[(i += 1)];
    entries.push(entry);
  }
  return entries;
}

// Sorts the named paths against the status: the new ones git add takes, the ones with no change, and
// the renames named by one side only. `git commit --only` would commit that side alone and leave the
// other staged, so a rename is committed with both sides named (`git-commit-push` step 3).
export function classifyPaths(paths, entries) {
  const added = [];
  const unchanged = [];
  const halfRenames = [];
  for (const path of paths) {
    const entry = entries.find((e) => e.path === path || e.from === path);
    if (!entry) unchanged.push(path);
    else if (entry.xy === '??') added.push(path);
    if (entry?.from && entry.xy.includes('R') && !(paths.includes(entry.from) && paths.includes(entry.path))) {
      const rename = `${entry.from} -> ${entry.path}`;
      if (!halfRenames.includes(rename)) halfRenames.push(rename);
    }
  }
  return { added, unchanged, halfRenames };
}

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

function commitPush(argv) {
  const root = run('git', ['rev-parse', '--show-toplevel']).out;
  const git = tool('git', root);
  const gitOr = toolOrNull('git', root);
  const ctx = {};
  const guards = [
    {
      name: 'arguments',
      check: (c) => {
        Object.assign(c, parseArgs(argv));
        if (c.messageFile !== null) {
          if (!existsSync(c.messageFile)) return { ok: false, reason: `--message-file ${c.messageFile} does not exist` };
          c.message = readFileSync(c.messageFile, 'utf8').replace(/\r?\n$/, '');
        }
        return { ok: true, detail: `${c.paths.length} path(s)` };
      },
    },
    {
      name: 'message follows the commit conventions',
      check: (c) => {
        c.profile = loadProfile(root, gitOr).values;
        const problems = messageProblems(c.message, c.profile.commit_style);
        return problems.length ? { ok: false, reason: problems.join('; ') } : { ok: true, detail: `"${c.message.trim()}"` };
      },
    },
    {
      name: 'branch is not protected',
      check: (c) => {
        c.branch = gitOr('symbolic-ref', '--short', '-q', 'HEAD');
        if (!c.branch) return { ok: false, reason: 'HEAD is detached; commit on a feature branch' };
        const guarded = protectedBranches(c.profile);
        if (guarded.has(c.branch)) return { ok: false, reason: `${c.branch} is protected (${[...guarded].join(', ')}); branch first` };
        return { ok: true, detail: c.branch };
      },
    },
    {
      name: 'paths are files with a change to commit',
      check: (c) => {
        const named = [];
        for (const p of c.paths) {
          const rel = repoPath(root, process.cwd(), p);
          if (!rel) return { ok: false, reason: `${p} is outside the repository` };
          const abs = resolve(root, rel);
          if (existsSync(abs) && statSync(abs).isDirectory()) return { ok: false, reason: `${p} is a directory; name its files` };
          if (run('git', ['check-ignore', '-q', '--no-index', '--', rel], { cwd: root, allowFail: true }).code === 0
            && !gitOr('--literal-pathspecs', 'ls-files', '--', rel)) return { ok: false, reason: `${p} is ignored by git` };
          if (!named.includes(rel)) named.push(rel);
        }
        const entries = statusEntries(run('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root }).stdout);
        const { added, unchanged, halfRenames } = classifyPaths(named, entries);
        if (unchanged.length) return { ok: false, reason: `no change to commit in ${unchanged.join(', ')}` };
        if (halfRenames.length) return { ok: false, reason: `a rename is named by one side only (${halfRenames.join(', ')}); name both sides` };
        c.named = named;
        c.added = added;
        return { ok: true, detail: `${named.length} path(s), ${added.length} new` };
      },
    },
  ];
  const result = runGuards(guards, ctx);
  if (!result.ok) throw new Stop(`${result.name}: ${result.reason}`);

  // Literal pathspecs: a named path is a path, never a glob or pathspec magic.
  if (ctx.added.length) git('--literal-pathspecs', 'add', '--', ...ctx.added);
  git('--literal-pathspecs', 'commit', '--only', '-m', ctx.message.trim(), '--', ...ctx.named);
  const sha = git('rev-parse', 'HEAD');
  done(`committed ${short(sha)} "${ctx.message.trim()}"`);

  const committed = git('show', '--name-only', '--no-renames', '--format=', '-z', 'HEAD').split('\0').filter(Boolean);
  if (!sameSet(committed, ctx.named)) {
    throw new Stop(`commit ${short(sha)} holds ${committed.join(', ')}, not exactly the named paths ${ctx.named.join(', ')}; nothing was pushed`);
  }
  done(`the commit holds exactly ${ctx.named.join(', ')}`);

  const push = run('git', ['push', '--no-follow-tags', '-u', 'origin', `refs/heads/${ctx.branch}:refs/heads/${ctx.branch}`], { cwd: root, allowFail: true });
  if (push.code !== 0) {
    const said = (push.stderr.trim() || push.stdout.trim()).split(/\r?\n/).slice(-3).join(' | ');
    const moved = /\[rejected\]|non-fast-forward|fetch first/.test(push.stderr);
    throw new Stop(moved
      ? `origin/${ctx.branch} has commits this branch lacks; integrate them per profile update_strategy (${plain(ctx.profile.update_strategy)}), re-run the gates, then push again. The commit ${short(sha)} is kept locally.`
      : `the push failed: ${said}. The commit ${short(sha)} is kept locally.`);
  }
  done(`pushed ${ctx.branch} to origin at ${short(sha)}`);
  return 0;
}

if (isMain(import.meta.url)) main('commit-push', commitPush);
