import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { findHost, loadProject } from './manifest.ts';
import { hostVariable, runnerScopePath, runnerTokens } from './secrets.ts';
import { fixtureProject } from './test-support.ts';
import { isWindows } from './util.ts';

const REGISTRATION = 'GITHUB_ACTIONS_RUNNER_REGISTRATION_TOKEN';
const REMOVAL = 'GITHUB_ACTIONS_RUNNER_REMOVAL_TOKEN';
const skip = isWindows && 'the stub gh is a shell script';

/**
 * Runs with a stub gh first on PATH - it logs its arguments and prints a token naming the endpoint it was asked for -
 * and with both runner token variables as given (undefined: unset), then restores PATH and both. No GitHub is reached.
 */
function withStubGh<T>(tokens: Partial<Record<string, string>>, run: (calls: () => string[]) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'infra-gh-'));
  const log = join(dir, 'calls');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "\${0%/*}/calls"\nprintf 'token-for-%s\\n' "$4"\n`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, [REGISTRATION]: process.env[REGISTRATION], [REMOVAL]: process.env[REMOVAL] };
  process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;
  for (const name of [REGISTRATION, REMOVAL]) {
    if (tokens[name] === undefined) delete process.env[name];
    else process.env[name] = tokens[name];
  }
  try {
    return run(() => readFileSync(log, 'utf8').split('\n').filter(Boolean));
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The runner tokens of demo-staging-01 in a fixture with the given files and, when named, an origin remote. */
function tokensOf(files: Record<string, string | null>, origin?: string, env: Partial<Record<string, string>> = {}): { tokens: Record<string, string>; calls: string[] } {
  const fixture = fixtureProject(files);
  try {
    if (origin) execFileSync('git', ['-C', fixture.root, 'remote', 'add', 'origin', origin]);
    const project = loadProject(fixture.root);
    return withStubGh(env, (calls) => ({ tokens: runnerTokens(project, findHost(project, 'demo-staging-01')), calls: calls() }));
  } finally {
    fixture.cleanup();
  }
}

const ORIGIN = 'https://github.com/example-org/infra-config.git';

test('a scope URL names the repository or organization endpoint, and nothing off github.com', () => {
  assert.equal(runnerScopePath('https://github.com/example-org/example-repo'), 'repos/example-org/example-repo');
  assert.equal(runnerScopePath('https://github.com/example-org/example-repo/'), 'repos/example-org/example-repo');
  assert.equal(runnerScopePath('https://github.com/example-org'), 'orgs/example-org');
  assert.equal(runnerScopePath('https://forge.example.invalid/example-org'), undefined);
  assert.equal(runnerScopePath('https://github.com/example-org/example-repo/extra'), undefined);
  assert.equal(runnerScopePath('http://github.com/example-org'), undefined);
});

test('a host variable follows group_vars/all, the groups by name, then host_vars', () => {
  const name = 'github_actions_runner_scope_url';
  const fixture = fixtureProject({
    'ansible/group_vars/all.yml': `host_base_admin_user: admin\n${name}: https://github.com/from-all\n`,
    'ansible/group_vars/staging.yml': `${name}: https://github.com/from-staging\n`,
    'ansible/group_vars/backups.yml': `${name}: https://github.com/from-backups\n`,
  });
  try {
    const project = loadProject(fixture.root);
    const host = findHost(project, 'demo-staging-01');
    assert.equal(hostVariable(project, host, name), 'https://github.com/from-staging', 'staging sorts after backups');
    writeFileSync(join(fixture.root, 'ansible/host_vars/demo-staging-01.yml'), `${name}: https://github.com/from-host\n`);
    assert.equal(hostVariable(project, host, name), 'https://github.com/from-host');
    rmSync(join(fixture.root, 'ansible/host_vars/demo-staging-01.yml'));
    mkdirSync(join(fixture.root, 'ansible/host_vars/demo-staging-01'));
    writeFileSync(join(fixture.root, 'ansible/host_vars/demo-staging-01/runner.yml'), `${name}: https://github.com/from-host-dir\n`);
    assert.equal(hostVariable(project, host, name), 'https://github.com/from-host-dir');
    assert.equal(hostVariable(project, findHost(project, 'demo-dev-01'), name), 'https://github.com/from-all');
    assert.equal(hostVariable(project, host, 'not_set_anywhere'), undefined);
  } finally {
    fixture.cleanup();
  }
});

test('runner tokens come from the repository the host scope URL names, not the origin', { skip }, () => {
  const { tokens, calls } = tokensOf({ 'ansible/host_vars/demo-staging-01.yml': 'github_actions_runner_scope_url: https://github.com/example-org/example-repo\n' }, ORIGIN);
  assert.deepEqual(calls, [
    'api -X POST repos/example-org/example-repo/actions/runners/registration-token --jq .token',
    'api -X POST repos/example-org/example-repo/actions/runners/remove-token --jq .token',
  ]);
  assert.deepEqual(tokens, {
    [REGISTRATION]: 'token-for-repos/example-org/example-repo/actions/runners/registration-token',
    [REMOVAL]: 'token-for-repos/example-org/example-repo/actions/runners/remove-token',
  });
});

test('an organization scope URL gets the organization tokens', { skip }, () => {
  const { tokens, calls } = tokensOf({ 'ansible/group_vars/staging.yml': 'github_actions_runner_scope_url: https://github.com/example-org\n' }, ORIGIN);
  assert.deepEqual(calls, ['api -X POST orgs/example-org/actions/runners/registration-token --jq .token', 'api -X POST orgs/example-org/actions/runners/remove-token --jq .token']);
  assert.equal(tokens[REGISTRATION], 'token-for-orgs/example-org/actions/runners/registration-token');
});

test('without a literal scope URL the tokens come from the origin repository, as before', { skip }, () => {
  for (const vars of ['---\n', 'github_actions_runner_scope_url: "{{ runner_scope }}"\n', 'github_actions_runner_scope_url: ""\n']) {
    const { tokens, calls } = tokensOf({ 'ansible/host_vars/demo-staging-01.yml': vars }, ORIGIN);
    assert.deepEqual(calls, ['api -X POST repos/example-org/infra-config/actions/runners/registration-token --jq .token', 'api -X POST repos/example-org/infra-config/actions/runners/remove-token --jq .token'], vars);
    assert.equal(tokens[REMOVAL], 'token-for-repos/example-org/infra-config/actions/runners/remove-token');
  }
  assert.deepEqual(tokensOf({}), { tokens: {}, calls: [] }, 'no scope and no origin: no tokens');
});

test('tokens set in the environment win, and a scope off github.com asks gh for nothing', { skip }, () => {
  const scoped = { 'ansible/host_vars/demo-staging-01.yml': 'github_actions_runner_scope_url: https://github.com/example-org/example-repo\n' };
  const both = tokensOf(scoped, ORIGIN, { [REGISTRATION]: 'given-registration', [REMOVAL]: 'given-removal' });
  assert.deepEqual(both, { tokens: { [REGISTRATION]: 'given-registration', [REMOVAL]: 'given-removal' }, calls: [] });
  const one = tokensOf(scoped, ORIGIN, { [REMOVAL]: 'given-removal' });
  assert.deepEqual(one.calls, ['api -X POST repos/example-org/example-repo/actions/runners/registration-token --jq .token']);
  assert.equal(one.tokens[REMOVAL], 'given-removal');
  const foreign = tokensOf({ 'ansible/host_vars/demo-staging-01.yml': 'github_actions_runner_scope_url: https://forge.example.invalid/example-org\n' }, ORIGIN);
  assert.deepEqual(foreign, { tokens: {}, calls: [] });
});
