import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { Host, Project, RunKind } from './manifest.ts';
import { InfraError, isRecord, note, readYaml } from './util.ts';
import { varFiles } from './validate.ts';

/** Reads one line from the terminal without echoing it. */
export function promptHidden(label: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return Promise.reject(new InfraError(`${label} must be typed at a terminal`));
  return new Promise((done, failed) => {
    process.stderr.write(`${label}: `);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const finish = (error?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      if (error) failed(error);
      else done(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish();
        if (char === '\u0003') return finish(new InfraError('cancelled', 130));
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on('data', onData);
  });
}

/** The host's declared run-time secrets for this run: from the environment, else typed without echo. Never printed. */
export async function hostSecrets(host: Host, kind: RunKind): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const { name } of host.secrets.filter((secret) => secret.runs.includes(kind))) {
    const value = process.env[name] || (await promptHidden(name));
    if (!value) throw new InfraError(`${name} is empty`);
    out[name] = value;
  }
  return out;
}

/** owner/name of the project's origin on GitHub, or undefined. */
export function originRepository(project: Project): string | undefined {
  try {
    const url = execFileSync('git', ['-C', project.root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/**
 * A host's value of one variable as its variable files set it, in Ansible's order: group_vars/all, then its groups
 * (its class among them) by name, then its host_vars, each later file winning. Undefined when no file sets it.
 */
export function hostVariable(project: Project, host: Host, name: string): unknown {
  const groupVars = join(project.ansibleDir, 'group_vars');
  const files = [
    ...varFiles(groupVars, 'all'),
    ...[...new Set([host.class, ...host.groups])].sort().flatMap((group) => varFiles(groupVars, group)),
    ...varFiles(join(project.ansibleDir, 'host_vars'), host.id),
  ];
  let value: unknown;
  for (const file of files) {
    let vars: unknown;
    try {
      vars = readYaml(file);
    } catch {
      continue;
    }
    if (isRecord(vars) && Object.hasOwn(vars, name)) value = vars[name];
  }
  return value;
}

/** A runner scope on github.com: a repository https://github.com/<owner>/<repo> or an organization https://github.com/<org>. */
const GITHUB_SCOPE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.-]+))?\/?$/;

/** The GitHub API path whose runner tokens a scope URL needs: repos/<owner>/<repo> or orgs/<org>; undefined off github.com. */
export function runnerScopePath(url: string): string | undefined {
  const match = GITHUB_SCOPE.exec(url);
  if (!match) return undefined;
  return match[2] ? `repos/${match[1]}/${match[2]}` : `orgs/${match[1]}`;
}

/**
 * Where the runner tokens of a host's apply come from: the scope its github_actions_runner_scope_url names, else -
 * when no variable file of the host sets a literal value - the project's origin repository. null: a scope off
 * github.com, which gh does not serve here; undefined: neither is known.
 */
export function runnerTokenScope(project: Project, host: Host): { url: string; path: string } | null | undefined {
  const url = hostVariable(project, host, 'github_actions_runner_scope_url');
  if (typeof url === 'string' && url !== '' && !url.includes('{{')) {
    const path = runnerScopePath(url);
    return path ? { url, path } : null;
  }
  const repository = originRepository(project);
  return repository ? { url: `https://github.com/${repository}`, path: `repos/${repository}` } : undefined;
}

const RUNNER_TOKENS = [
  ['registration', 'GITHUB_ACTIONS_RUNNER_REGISTRATION_TOKEN'],
  ['remove', 'GITHUB_ACTIONS_RUNNER_REMOVAL_TOKEN'],
] as const;

/**
 * Short-lived runner registration and removal tokens for an apply of a host with github_actions_runner, created by
 * the operator's authenticated gh for the scope the host's runners register in (runnerTokenScope). A token already
 * set in the environment wins. They reach the run only through its environment. Missing gh or rights leaves them
 * unset; the role then prompts or fails.
 */
export function runnerTokens(project: Project, host: Host): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name] of RUNNER_TOKENS) if (process.env[name]) out[name] = process.env[name]!;
  if (RUNNER_TOKENS.every(([, name]) => out[name])) return out;
  const scope = runnerTokenScope(project, host);
  if (scope === null) note(`github_actions_runner_scope_url of ${host.id} is not a github.com repository or organization; gh creates no runner tokens for it`);
  if (!scope) return out;
  for (const [kind, name] of RUNNER_TOKENS) {
    if (out[name]) continue;
    try {
      const token = execFileSync('gh', ['api', '-X', 'POST', `${scope.path}/actions/runners/${kind}-token`, '--jq', '.token'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (token) out[name] = token;
    } catch {
      note(`gh could not create a runner ${kind} token for ${scope.url}`);
    }
  }
  return out;
}
