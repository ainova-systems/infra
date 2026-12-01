// What the guarded action scripts beside this file share: the project profile, processes started
// with an argument array, and one printed line per guard. Node only, no dependencies, so the
// scripts run the same on Linux, macOS and Windows.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// A refusal or a failed step: the script prints its reason and exits 1.
export class Stop extends Error {}

export const PROFILE_FILES = ['intelligence/rules/dev-project-profile.md', '.claude/rules/dev-project-profile.md'];

// The schema defaults (core `templates/dev-project-profile.md`) of the keys these scripts read.
export const DEFAULTS = {
  default_branch: 'main',
  integration_branch: 'none',
  protected_branches: 'main',
  commit_style: 'pack-default',
  cli: 'gh',
  merge_method: 'squash',
  pr_success_factors: 'ai:verified, ai:reviewed',
  delete_local_branch: 'true',
  delete_remote_branch: 'false',
  post_merge: 'none',
  conflict_skill: 'git-resolve-conflicts',
  update_strategy: 'merge',
  verify_section: 'Manual Verification',
  qa_checks: 'auto',
  digest_exclude: 'none',
};

// A value with its trailing `<!-- comment -->` removed. A comment marker inside backticks is part
// of the value, so a `digest_exclude` marker such as `<!-- ci-status:start -->` survives.
export function stripComment(value) {
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '`') quoted = !quoted;
    else if (!quoted && value.startsWith('<!--', i)) return value.slice(0, i);
  }
  return value;
}

// The `- key: value` lines of a profile; a later line wins. Values keep their backticks.
export function parseProfile(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^- ([a-z_]+):(.*)$/.exec(line);
    if (m) values[m[1]] = stripComment(m[2]).trim();
  }
  return values;
}

export const plain = (value) => String(value ?? '').replace(/`/g, '').trim();

const unset = (value) => ['', 'none'].includes(plain(value).toLowerCase());

// A comma-separated profile list; `none` or empty is no entry.
export function list(value) {
  if (unset(value)) return [];
  return plain(value).split(',').map((s) => s.trim()).filter(Boolean);
}

export const enabled = (value) => /^(true|yes|on|1)$/i.test(plain(value));

// A profile's text (null without one) over the schema defaults. Without a profile - or with `auto`
// for a branch - the default branch is the one `refs/remotes/origin/HEAD` names and an existing
// `origin/develop` is the integration branch, as `git-workflow` detects them. `gitOut` takes git's
// arguments one by one and returns its output, or null when git failed (`toolOrNull`).
//
// This mirrors how core's `dev-init` push guard (`skills/dev-init/scripts/guard-push.mjs`) reads
// the profile; package content cannot be imported from here, so a change to one changes the other.
function resolveProfile(text, gitOut) {
  const values = { ...DEFAULTS, ...(text !== null ? parseProfile(text) : {}) };
  if (text === null || plain(values.default_branch) === 'auto') {
    const head = gitOut('symbolic-ref', '-q', 'refs/remotes/origin/HEAD');
    values.default_branch = head?.startsWith('refs/remotes/origin/') ? head.slice('refs/remotes/origin/'.length) : DEFAULTS.default_branch;
  }
  if (text === null || plain(values.integration_branch) === 'auto') {
    values.integration_branch = gitOut('rev-parse', '--verify', '-q', 'refs/remotes/origin/develop') ? 'develop' : 'none';
  }
  return values;
}

// The profile in the checkout at `root`.
export function loadProfile(root, gitOut) {
  const rel = PROFILE_FILES.find((file) => existsSync(join(root, file))) ?? null;
  return { file: rel, values: resolveProfile(rel ? readFileSync(join(root, rel), 'utf8') : null, gitOut) };
}

// The profile as committed at `ref`, such as a base branch's, which the change under review cannot
// edit. `file` is null when the commit has no profile, and the values are then the schema defaults.
export function profileAt(ref, gitOut) {
  for (const file of PROFILE_FILES) {
    const text = gitOut('show', `${ref}:${file}`);
    if (text !== null) return { file, values: resolveProfile(text, gitOut) };
  }
  return { file: null, values: resolveProfile(null, gitOut) };
}

// Profile `protected_branches`; the default and integration branches always are.
export function protectedBranches(values) {
  return new Set([...list(values.protected_branches), ...list(values.default_branch), ...list(values.integration_branch)]);
}

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };

// Starts a program with an argument array, never a shell. A non-zero exit is a Stop unless allowed.
export function run(cmd, args, { cwd, allowFail = false } = {}) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: ENV, windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  if (res.error) throw new Stop(`${cmd} could not run: ${res.error.message}`);
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  if (res.status !== 0 && !allowFail) {
    const said = (stderr.trim() || stdout.trim()).split(/\r?\n/).slice(-4).join(' | ');
    throw new Stop(`\`${cmd} ${args.join(' ')}\` exited ${res.status}${said ? `: ${said}` : ''}`);
  }
  return { code: res.status, stdout, stderr, out: stdout.trim() };
}

// A program as a function of its arguments. `runner` is `run` unless a test stands in for it.
export const tool = (cmd, cwd, runner = run) => (...args) => runner(cmd, args, { cwd }).out;
export const toolOrNull = (cmd, cwd, runner = run) => (...args) => {
  const res = runner(cmd, args, { cwd, allowFail: true });
  return res.code === 0 ? res.out : null;
};

// A profile command, such as `post_merge: intelligence sync`, as plain words: no quoting, variable or
// shell syntax, so whatever starts it never reads a value as code.
export function commandWords(line) {
  const words = plain(line).split(/\s+/).filter(Boolean);
  if (!words.length) throw new Stop('the command is empty');
  const bad = words.find((w) => !/^[A-Za-z0-9_@+=:./\\-]+$/.test(w));
  if (bad) throw new Stop(`\`${plain(line)}\` holds \`${bad}\`: a profile command these scripts run is plain words`);
  return words;
}

// Runs plain words with the output shown. An npm-installed command is a .cmd on Windows, which
// Node starts only through a shell, so there the validated words go through one; elsewhere the
// program starts directly.
export function runWords(words, { cwd }) {
  const res = process.platform === 'win32'
    ? spawnSync(words.join(' '), { cwd, shell: true, stdio: 'inherit', env: ENV, windowsHide: true })
    : spawnSync(words[0], words.slice(1), { cwd, stdio: 'inherit', env: ENV });
  if (res.error) throw new Stop(`${words[0]} could not run: ${res.error.message}`);
  return res.status ?? 1;
}

const line = (kind, name, text) => `${kind.padEnd(5)} ${name}${text ? ` - ${text}` : ''}`;

// Runs guards in order, printing one line each. A guard returns { ok, detail } or { ok: false,
// reason }, or { ok: true, waived } for a check the caller waived; a throw is a failure. The first
// failure stops the run, and every guard after it prints as not checked.
export function runGuards(guards, ctx, print = console.log) {
  for (let i = 0; i < guards.length; i += 1) {
    const guard = guards[i];
    let result;
    try {
      result = guard.check(ctx);
    } catch (err) {
      result = { ok: false, reason: err.message };
    }
    if (result.ok && result.waived) print(line('waive', guard.name, result.waived));
    else if (result.ok) print(line('pass', guard.name, result.detail));
    else {
      print(line('FAIL', guard.name, result.reason));
      for (const rest of guards.slice(i + 1)) print(line('skip', rest.name, 'not checked after a failed guard'));
      return { ok: false, name: guard.name, reason: result.reason };
    }
  }
  return { ok: true };
}

export const done = (text, print = console.log) => print(line('done', text));

export const short = (sha) => String(sha ?? '').slice(0, 7);

// True when this module is the script node was started with.
export function isMain(metaUrl) {
  return Boolean(process.argv[1]) && resolve(process.argv[1]).toLowerCase() === fileURLToPath(metaUrl).toLowerCase();
}

// Runs a script's main and turns its Stop into the reason on stderr and exit code 1.
export function main(name, fn) {
  try {
    process.exitCode = fn(process.argv.slice(2)) ?? 0;
  } catch (err) {
    console.error(`${name}: STOP - ${err.message}`);
    process.exitCode = 1;
  }
}
