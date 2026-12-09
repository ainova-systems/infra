import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { ACTIONS, adminSsh, connect, openUi, uiUrl, type Action } from './connect.ts';
import { connection, IDENTITY_FILE, loadEnv } from './env.ts';
import { bundle, type GenerateOptions } from './generate.ts';
import { activateHost, addHost, removeHost, retireHost } from './hosts.ts';
import { FINGERPRINT, keyFingerprint, recordKnownHost } from './known-hosts.ts';
import { listRemote, lockProblems, parseVersion, pickTag, readLock, writeLock, type Lock } from './lock.ts';
import { DEFAULT_SOURCE, findHost, loadProject, MANIFEST, type Host, type Project } from './manifest.ts';
import { findTarget, link, reachableUis, readRegistry, unlink } from './registry.ts';
import { linuxPath, runRunner } from './runner.ts';
import { hostSecrets, runnerTokens } from './secrets.ts';
import { installShortcuts, type Shortcut } from './shortcut.ts';
import { InfraError, isWindows, note, warn } from './util.ts';
import { projectPlaybooks, validateProject } from './validate.ts';

const PACKAGE = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')) as { version: string };
export const VERSION = PACKAGE.version;

const HELP = `infra ${VERSION} - every host a project owns, from its infra.yaml

Project
  infra init [--project <name>] [--ansible <dir>]   create infra.yaml, the Ansible directory and the lock
  infra validate [--ansible]          conformance of the project; --ansible adds a syntax check of every playbook
  infra status                        project, locked source and hosts
  infra update [--ref <tag|branch|commit>]   lock the newest source the range accepts, or one ref
  infra upgrade                       install the latest CLI (npm install -g @ainova-systems/infra@latest)
  infra host add <id> --class <class> [--provider <p>] [--role <r>]...
  infra host retire <id> | infra host remove <id>

Hosts (one host per run)
  infra check <host> [--role <r>]...  read-only check: host health and every role's check
  infra plan <host> [--role <r>]... [--first-apply]   the apply as a dry run with diffs; writes nothing
  infra apply <host> [--role <r>]... [--yes] [--first-apply]
  infra run <playbook> <host>         one of the project's own playbooks
  infra trust <host> [SHA256:<fingerprint>]   record the host key it presents; a changed key is replaced with a
                                      warning; with a fingerprint, any other key is refused
  infra ssh <host> [-- <command>]     the admin account
  infra render <host> --out <dir>     write the generated inventory and playbooks for inspection

Operator
  infra connect <target> [${ACTIONS.join('|')}] [<port>|<ui>] [--local-port <n>] [--project <p>]
                                      web <port> tunnels a loopback port; ui lists the target's UIs, ui <ui> opens one;
                                      --project takes the target of that project only
  infra ui [<ui>] [--target <target>]   every UI of this and the linked projects, or open one
  infra link | infra unlink [<project>]   make this project's targets reachable from any directory
  infra setup                         link this project and install the shortcuts: dev = infra connect, ui = infra ui,
                                      and each target's command = infra connect <target> ui --project <this project>

Arguments after -- go to ansible-playbook (never --limit or --inventory). PowerShell drops a bare --, so without
it they begin at the first argument the command does not take itself; for ssh, every word after the host.
Environment: INFRA_SOURCE_DIR runs a local checkout of the source instead of the lock (development).`;

interface Parsed {
  positional: string[];
  flags: Map<string, string[]>;
  passthrough: string[];
}

const BOOLEAN = new Set(['yes', 'first-apply', 'ansible', 'help', 'version']);

/** A command whose last arguments belong to another program: ansible-playbook, or the remote shell of ssh. */
interface Tail {
  /** Its own positionals: the host, or the playbook and the host. */
  positionals: number;
  /** Its own options; --help and -h belong to every command. */
  options: readonly string[];
}

/**
 * Windows PowerShell and PowerShell 7 drop a bare -- before npm's infra.ps1 shim starts node. Without --, the first
 * argument such a command does not take itself - an option it does not know, or a word after its positionals -
 * begins the other program's arguments, so the documented forms read the same from every shell.
 */
export const TAILS: ReadonlyMap<string, Tail> = new Map([
  ['ssh', { positionals: 1, options: [] }],
  ['check', { positionals: 1, options: ['role'] }],
  ['plan', { positionals: 1, options: ['role', 'first-apply'] }],
  ['apply', { positionals: 1, options: ['role', 'yes', 'first-apply'] }],
  ['run', { positionals: 2, options: [] }],
]);

function beginsTail(arg: string, positionals: number, tail: Tail): boolean {
  if (arg === '-h' || arg === '--help') return false;
  if (arg.startsWith('--')) return !tail.options.includes(arg.slice(2).split('=')[0]!);
  return arg.startsWith('-') || positionals >= tail.positionals;
}

export function parseArgs(argv: string[], tail?: Tail): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  let passthrough: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') {
      passthrough = argv.slice(index + 1);
      break;
    }
    if (tail && beginsTail(arg, positional.length, tail)) {
      passthrough = argv.slice(index);
      break;
    }
    if (arg.startsWith('--')) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      let value = inline;
      if (value === undefined) {
        if (BOOLEAN.has(name)) value = 'true';
        else {
          value = argv[++index];
          if (value === undefined) throw new InfraError(`--${name} needs a value`);
        }
      }
      flags.set(name, [...(flags.get(name) ?? []), value]);
    } else if (arg === '-h') {
      flags.set('help', ['true']);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, passthrough };
}

function flag(parsed: Parsed, name: string): string | undefined {
  return parsed.flags.get(name)?.at(-1);
}

function only(parsed: Parsed, allowed: string[]): void {
  for (const name of parsed.flags.keys()) {
    if (!allowed.includes(name)) throw new InfraError(`unknown option --${name}`);
  }
}

function positionals(parsed: Parsed, min: number, max: number, usage: string): string[] {
  if (parsed.positional.length < min || parsed.positional.length > max) throw new InfraError(`usage: ${usage}`);
  return parsed.positional;
}

function generateOptions(project: Project): GenerateOptions {
  return { linuxRoot: linuxPath(project.root), linuxAnsibleDir: linuxPath(project.ansibleDir) };
}

/** The lock a run executes; a development run with INFRA_SOURCE_DIR may go without. */
function runnableLock(project: Project): Lock | undefined {
  const lock = readLock(project);
  if (process.env.INFRA_SOURCE_DIR) return lock;
  const problems = lockProblems(project, lock);
  if (problems.length > 0) throw new InfraError(problems.join('\n'));
  const locked = parseVersion(lock!.version);
  const own = parseVersion(VERSION);
  if (locked && own && (locked[0] > own[0] || (locked[0] === own[0] && locked[1] > own[1]))) {
    warn(`the project locks ${lock!.version}, newer than this CLI ${VERSION}; run 'infra upgrade'`);
  }
  return lock;
}

function refusePassthrough(args: string[]): void {
  for (const arg of args) {
    if (/^(-i|--inventory|-l|--limit)(=|$)/.test(arg) || /^-[il]./.test(arg)) throw new InfraError(`${arg}: the CLI sets the inventory and the limit`);
  }
}

function roleFlags(parsed: Parsed, host: Host): string[] {
  const roles = parsed.flags.get('role') ?? [];
  for (const role of roles) {
    if (!host.roles.includes(role)) throw new InfraError(`${host.id} has no role '${role}' (roles: ${host.roles.join(', ')})`);
  }
  return roles;
}

async function confirm(question: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim());
  } finally {
    prompt.close();
  }
}

/** The arguments infra upgrade gives npm: fixed words, so the Windows shell npm needs never sees a value. */
export const UPGRADE_ARGS = ['install', '-g', '@ainova-systems/infra@latest'];

/** npm is a .cmd on Windows, which Node starts only through a shell; elsewhere it starts directly. */
function npm(args: string[]): number {
  const result = isWindows ? spawnSync(['npm', ...args].join(' '), { stdio: 'inherit', shell: true }) : spawnSync('npm', args, { stdio: 'inherit' });
  if (result.error) throw new InfraError(`cannot start npm: ${result.error.message}`);
  return result.status ?? 1;
}

/** The processes the CLI starts; tests replace them to see a run without starting Ansible or npm. */
export const runs = { runner: runRunner, npm };

/** Alias of npm install -g @ainova-systems/infra@latest; a project's lock still moves only with infra update. */
function upgrade(parsed: Parsed): number {
  only(parsed, []);
  positionals(parsed, 0, 0, 'infra upgrade');
  if (parsed.passthrough.length > 0) throw new InfraError('usage: infra upgrade');
  note(`upgrading the CLI from ${VERSION}: npm ${UPGRADE_ARGS.join(' ')}`);
  const code = runs.npm(UPGRADE_ARGS);
  if (code === 0) note("upgraded; 'infra version' shows it, and 'infra update' moves a project's lock");
  return code;
}

/** ansible-playbook options after which an apply did not change the whole host: a dry run, a listing or a subset. */
const NOT_A_FULL_APPLY = new Set(['--check', '--diff-only', '--syntax-check', '--list-hosts', '--list-tasks', '--list-tags', '--tags', '--skip-tags', '--start-at-task', '--step']);
/** Short options that take a value: the rest of a cluster after one of them is that value. */
const SHORT_WITH_VALUE = new Set(['e', 'i', 'l', 'u', 'f', 'M', 'c', 'T']);

/** Whether the arguments for ansible-playbook leave the apply a full, real run of every role. */
export function fullApply(passthrough: string[]): boolean {
  for (const arg of passthrough) {
    if (arg.startsWith('--')) {
      if (NOT_A_FULL_APPLY.has(arg.split('=')[0]!)) return false;
    } else if (/^-[A-Za-z]/.test(arg)) {
      for (const option of arg.slice(1)) {
        if (option === 'C' || option === 't') return false;
        if (SHORT_WITH_VALUE.has(option)) break;
      }
    }
  }
  return true;
}

async function playbookRun(kind: 'check' | 'plan' | 'apply', parsed: Parsed): Promise<number> {
  only(parsed, [...TAILS.get(kind)!.options]);
  const [hostId] = positionals(parsed, 1, 1, `infra ${kind} <host>`);
  refusePassthrough(parsed.passthrough);
  const project = loadProject();
  const host = findHost(project, hostId!);
  if (host.status === 'retired') throw new InfraError(`${host.id} is retired`);
  const env = loadEnv(project);
  if (!connection(env, host).address) throw new InfraError(`${host.id} has no address: set ${`INFRA_${host.id.toUpperCase().replace(/-/g, '_')}_ADDRESS`} in ${project.manifest.env.file}`);
  const lock = runnableLock(project);
  const roles = roleFlags(parsed, host);
  const runVars: Record<string, unknown> = {};
  const extra = new Map<string, string>();
  let playbook = `site-${host.id}.yml`;
  const args = ['--limit', host.id, '-e', '@run-vars.yml'];

  if (kind === 'check') {
    playbook = `check-${host.id}.yml`;
    if (roles.length > 0) runVars.role_checks_only = roles.map((role) => (role.includes('.') || existsSync(join(project.ansibleDir, 'roles', role)) ? role : `ainova.infra.${role}`));
  } else {
    if (roles.length > 0) args.push('--tags', roles.join(','));
    if (kind === 'plan') args.push('--check', '--diff');
    if (flag(parsed, 'first-apply')) {
      if (host.status !== 'planned') throw new InfraError(`${host.id} is ${host.status}; --first-apply is for a planned host`);
      runVars.infra_first_apply = true;
    }
  }

  const secrets = await hostSecrets(host, kind);
  const runsRunner = host.roles.some((role) => role.split('.').at(-1) === 'github_actions_runner');
  if (kind === 'apply' && runsRunner && (roles.length === 0 || roles.includes('github_actions_runner'))) Object.assign(secrets, runnerTokens(project, host));
  if (runsRunner && !process.stdin.isTTY) runVars.github_actions_runner_token_prompt = false;

  if (kind === 'apply' && !flag(parsed, 'yes')) {
    if (!process.stdin.isTTY) throw new InfraError(`apply without a terminal needs --yes (run 'infra plan ${host.id}' first)`);
    const scope = roles.length > 0 ? `roles ${roles.join(', ')}` : 'every role';
    if (!(await confirm(`Apply ${scope} to ${host.id}?`))) {
      note('nothing applied');
      return 1;
    }
  }

  extra.set('run-vars.yml', stringify(runVars));
  const result = await runs.runner({
    mode: 'playbook',
    ...(lock ? { lock } : {}),
    bundle: bundle(project, env, generateOptions(project), [host], extra),
    ansibleDir: project.ansibleDir,
    playbook: `bundle:${playbook}`,
    ...(env.values.get(IDENTITY_FILE) ? { identityFile: env.values.get(IDENTITY_FILE)! } : {}),
    args: [...args, ...parsed.passthrough],
    env: secrets,
  });
  // A planned host becomes active only after a real apply of every role; a plan, a dry run or a subset writes nothing.
  if (kind === 'apply' && runVars.infra_first_apply && result.code === 0) {
    if (roles.length === 0 && fullApply(parsed.passthrough)) activateHost(project, host.id);
    else note(`${host.id} stays planned: only a full apply without --check changes its status`);
  }
  return result.code;
}

async function runProjectPlaybook(parsed: Parsed): Promise<number> {
  only(parsed, []);
  const [playbook, hostId] = positionals(parsed, 2, 2, 'infra run <playbook> <host>');
  refusePassthrough(parsed.passthrough);
  const project = loadProject();
  if (!projectPlaybooks(project).includes(playbook!)) {
    throw new InfraError(`no playbook ${playbook} in ${project.manifest.ansible}/ (playbooks: ${projectPlaybooks(project).join(', ') || 'none'})`);
  }
  const host = findHost(project, hostId!);
  if (host.status === 'retired') throw new InfraError(`${host.id} is retired`);
  const env = loadEnv(project);
  const lock = runnableLock(project);
  const secrets = await hostSecrets(host, 'run');
  const result = await runRunner({
    mode: 'playbook',
    ...(lock ? { lock } : {}),
    bundle: bundle(project, env, generateOptions(project), [host]),
    ansibleDir: project.ansibleDir,
    playbook: playbook!,
    ...(env.values.get(IDENTITY_FILE) ? { identityFile: env.values.get(IDENTITY_FILE)! } : {}),
    args: ['--limit', host.id, ...parsed.passthrough],
    env: secrets,
  });
  return result.code;
}

async function validate(parsed: Parsed): Promise<number> {
  only(parsed, ['ansible']);
  positionals(parsed, 0, 0, 'infra validate [--ansible]');
  const project = loadProject();
  const findings = validateProject(project);
  for (const message of findings.warnings) warn(message);
  for (const message of findings.errors) process.stderr.write(`FAIL ${message}\n`);
  if (findings.errors.length > 0) {
    process.stderr.write(`infra: ${findings.errors.length} problem(s) in ${project.manifest.project}\n`);
    return 1;
  }
  if (flag(parsed, 'ansible')) {
    const env = loadEnv(project);
    const lock = runnableLock(project);
    const extra = new Map([['project-playbooks.txt', projectPlaybooks(project).join('\n') + '\n']]);
    const result = await runRunner({
      mode: 'syntax',
      ...(lock ? { lock } : {}),
      bundle: bundle(project, env, generateOptions(project), project.manifest.hosts.filter((host) => host.status !== 'retired'), extra),
      ansibleDir: project.ansibleDir,
    });
    if (result.code !== 0) return result.code;
  }
  process.stdout.write(`OK ${project.manifest.project}: ${project.manifest.hosts.length} host(s) conform\n`);
  return 0;
}

function status(parsed: Parsed): number {
  only(parsed, []);
  const project = loadProject();
  const lock = readLock(project);
  const env = loadEnv(project);
  const out = [
    `project  ${project.manifest.project} (${project.root})`,
    `source   ${project.manifest.source.url} ${project.manifest.source.version}`,
    `locked   ${lock ? `${lock.version} ${lock.commit.slice(0, 12)}` : 'none'}${lockProblems(project, lock).length > 0 ? '  (run infra update)' : ''}`,
    `cli      ${VERSION}`,
    '',
    'HOST'.padEnd(28) + 'CLASS'.padEnd(12) + 'STATUS'.padEnd(10) + 'ADDRESS'.padEnd(9) + 'ROLES',
  ];
  for (const host of project.manifest.hosts) {
    const address = connection(env, host).address ? 'set' : '-';
    out.push(host.id.padEnd(28) + host.class.padEnd(12) + host.status.padEnd(10) + address.padEnd(9) + host.roles.join(', '));
  }
  if (project.manifest.connect.length > 0) {
    out.push('', 'TARGET'.padEnd(16) + 'HOST'.padEnd(28) + 'ACCOUNT');
    for (const target of project.manifest.connect) out.push(target.name.padEnd(16) + target.host.padEnd(28) + target.account + (target.direct ? ' (direct)' : ''));
  }
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

function update(parsed: Parsed): number {
  only(parsed, ['ref']);
  positionals(parsed, 0, 0, 'infra update [--ref <ref>]');
  const project = loadProject();
  const { url, version } = project.manifest.source;
  const remote = listRemote(url);
  const ref = flag(parsed, 'ref');
  let lock: Lock;
  if (ref) {
    const found = [...remote.tags, ...remote.heads].find((item) => item.name === ref);
    if (found) lock = { url, version: found.name, commit: found.commit };
    else if (/^[0-9a-f]{40}$/.test(ref)) lock = { url, version: ref.slice(0, 12), commit: ref };
    else throw new InfraError(`${url} has no tag or branch ${ref}`);
  } else {
    const tag = pickTag(remote.tags, version);
    if (!tag) throw new InfraError(`${url} has no release tag in ${version}`);
    lock = { url, version: tag.name, commit: tag.commit };
  }
  const before = readLock(project);
  writeLock(project, lock);
  note(before && before.commit === lock.commit ? `already locked to ${lock.version}` : `locked ${lock.version} (${lock.commit.slice(0, 12)})${before ? `, was ${before.version}` : ''}`);
  return 0;
}

/**
 * Records the ed25519 key the host presents now (trust on first use), or only one matching the fingerprint given.
 * An unchanged key writes nothing; a changed one is replaced with a warning naming both fingerprints. Connections
 * stay strict: this is the only command that writes a host key.
 */
async function trust(parsed: Parsed): Promise<number> {
  only(parsed, []);
  const [hostId, fingerprint] = positionals(parsed, 1, 2, 'infra trust <host> [SHA256:<fingerprint>]');
  if (fingerprint !== undefined && !FINGERPRINT.test(fingerprint)) {
    throw new InfraError(`${fingerprint} is not a fingerprint: SHA256:<43 characters>, as ssh-keygen -l prints it`);
  }
  const project = loadProject();
  const host = findHost(project, hostId!);
  const reach = connection(loadEnv(project), host);
  if (!reach.address) throw new InfraError(`${host.id} has no address in ${project.manifest.env.file}`);
  const knownHosts = process.env.INFRA_KNOWN_HOSTS;
  const result = await runs.runner({
    mode: 'trust',
    capture: true,
    env: {
      INFRA_TRUST_ADDRESS: reach.address,
      INFRA_TRUST_PORT: String(reach.port),
      INFRA_TRUST_FINGERPRINT: fingerprint ?? '',
      ...(knownHosts ? { INFRA_KNOWN_HOSTS: linuxPath(knownHosts) } : {}),
    },
  });
  if (result.code !== 0) return result.code;
  const line = /^INFRA_KNOWN_HOST (.+)$/m.exec(result.stdout)?.[1]?.trim();
  if (isWindows && line) {
    // The workstation's own ssh (connect, VS Code) reads the Windows known_hosts, not WSL's.
    const known = process.env.INFRA_WINDOWS_KNOWN_HOSTS || join(homedir(), '.ssh', 'known_hosts');
    const name = line.split(' ')[0];
    const presented = keyFingerprint(line);
    const recorded = recordKnownHost(known, line);
    if (recorded.state === 'recorded') note(`recorded ${name} ${presented} in ${known}`);
    else if (recorded.state === 'unchanged') note(`${name} is unchanged (${presented}) in ${known}`);
    else {
      warn(
        `the host key of ${name} changed from ${recorded.previous.join(' ')} to ${presented}; replaced it in ${known}` +
          ` (the previous file is ${known}.old). If the host was not rebuilt, find out why before you connect.`,
      );
    }
  }
  return 0;
}

function render(parsed: Parsed): number {
  only(parsed, ['out']);
  const [hostId] = positionals(parsed, 1, 1, 'infra render <host> --out <dir>');
  const out = flag(parsed, 'out');
  if (!out) throw new InfraError('name the directory: --out <dir>');
  const project = loadProject();
  const host = findHost(project, hostId!);
  const generated = bundle(project, loadEnv(project), generateOptions(project), [host]);
  mkdirSync(out, { recursive: true });
  for (const [name, content] of generated.files) writeFileSync(join(out, name), content);
  note(`wrote ${[...generated.files.keys()].join(', ')} to ${out}`);
  return 0;
}

function init(parsed: Parsed): number {
  only(parsed, ['project', 'ansible']);
  positionals(parsed, 0, 0, 'infra init [--project <name>] [--ansible <dir>]');
  const root = process.cwd();
  const manifestPath = join(root, MANIFEST);
  if (existsSync(manifestPath)) throw new InfraError(`${MANIFEST} already exists`);
  const name = flag(parsed, 'project') ?? basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const ansible = flag(parsed, 'ansible') ?? 'ansible';
  const own = parseVersion(VERSION);
  const range = own ? `^${own.join('.')}` : '^0.5.0';
  writeFileSync(
    manifestPath,
    [
      '# Every host this project owns, run by the infra CLI (https://github.com/ainova-systems/infra).',
      '# Host settings are Ansible variables in the ansible directory; addresses live in the Git-ignored env file.',
      'contract: 1',
      `project: ${name}`,
      'source:',
      `  url: ${DEFAULT_SOURCE}`,
      `  version: "${range}"`,
      `ansible: ${ansible}`,
      'hosts: {}',
      '',
    ].join('\n'),
  );
  for (const dir of ['group_vars', 'host_vars']) mkdirSync(join(root, ansible, dir), { recursive: true });
  const example = join(root, '.env.example');
  if (!existsSync(example)) {
    writeFileSync(example, '# Operator values for the infra CLI: addresses, ports, the admin login and key path. Never a secret.\nINFRA_ADMIN_USER=\nINFRA_SSH_IDENTITY_FILE=\n');
  }
  note(`created ${MANIFEST}; next: 'infra update', then 'infra host add <id> --class <class>'`);
  return 0;
}

async function connectCommand(parsed: Parsed): Promise<number> {
  only(parsed, ['local-port', 'project']);
  const [name, actionText, argument] = positionals(parsed, 1, 3, `infra connect <target> [${ACTIONS.join('|')}] [<port>|<ui>]`);
  const action = (actionText ?? 'connect') as Action;
  if (!ACTIONS.includes(action)) throw new InfraError(`unknown action '${actionText}' (${ACTIONS.join(', ')})`);
  const owner = flag(parsed, 'project');
  if (action === 'ui') {
    if (parsed.flags.has('local-port')) throw new InfraError('port arguments belong to the web action');
    const { project, target } = findTarget(name!, process.cwd(), owner);
    return connect(project, target, action, argument === undefined ? {} : { ui: argument });
  }
  const number = (text: string | undefined, what: string) => {
    if (text === undefined) return undefined;
    const value = Number(text);
    if (!Number.isInteger(value) || value < 1 || value > 65535) throw new InfraError(`${what} must be a port`);
    return value;
  };
  const port = number(argument, 'the application port');
  const localPort = number(flag(parsed, 'local-port'), '--local-port');
  const { project, target } = findTarget(name!, process.cwd(), owner);
  return connect(project, target, action, { ...(port !== undefined ? { port } : {}), ...(localPort !== undefined ? { localPort } : {}) });
}

/** Every UI with its target, or one opened: the current project's first, a name two targets declare is refused. */
async function uiCommand(parsed: Parsed): Promise<number> {
  only(parsed, ['target']);
  const [name] = positionals(parsed, 0, 1, 'infra ui [<ui>] [--target <target>]');
  const targetName = flag(parsed, 'target');
  let entries = reachableUis();
  if (targetName !== undefined) {
    entries = entries.filter((entry) => entry.target.name === targetName);
    if (entries.length === 0) throw new InfraError(`no connect target '${targetName}' with a ui in this project or a linked one`);
  }
  if (name === undefined) {
    if (entries.length === 0) {
      note("no connect target declares a ui in this project or a linked one ('infra link' in a project links it)");
      return 0;
    }
    const rows = [['UI', 'TARGET', 'PROJECT', 'URL'], ...entries.map((entry) => [entry.ui.name, entry.target.name, entry.project.manifest.project, uiUrl(entry.ui)])];
    const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => row[column]!.length)) + 2);
    process.stdout.write(rows.map((row) => row.map((cell, column) => (column < 3 ? cell.padEnd(widths[column]!) : cell)).join('')).join('\n') + '\n');
    return 0;
  }
  let matches = entries.filter((entry) => entry.ui.name === name);
  if (matches.some((entry) => entry.current)) matches = matches.filter((entry) => entry.current);
  if (matches.length === 0) throw new InfraError(`no UI '${name}' (UIs: ${[...new Set(entries.map((entry) => entry.ui.name))].join(', ') || 'none'})`);
  if (matches.length > 1) {
    const targets = matches.map((entry) => `${entry.target.name} (${entry.project.manifest.project})`).join(', ');
    throw new InfraError(`UI '${name}' is declared by the targets ${targets}; name one with --target <target>, or run it from its project`);
  }
  const [match] = matches;
  return openUi(match!.project, match!.target, match!.ui);
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP + '\n');
    return 0;
  }
  if (command === 'version' || command === '--version') {
    process.stdout.write(VERSION + '\n');
    return 0;
  }
  const parsed = parseArgs(rest, TAILS.get(command));
  if (flag(parsed, 'help')) {
    process.stdout.write(HELP + '\n');
    return 0;
  }
  switch (command) {
    case 'init':
      return init(parsed);
    case 'validate':
      return validate(parsed);
    case 'status':
      return status(parsed);
    case 'update':
      return update(parsed);
    case 'upgrade':
      return upgrade(parsed);
    case 'check':
    case 'plan':
    case 'apply':
      return playbookRun(command, parsed);
    case 'run':
      return runProjectPlaybook(parsed);
    case 'trust':
      return trust(parsed);
    case 'render':
      return render(parsed);
    case 'ssh': {
      only(parsed, []);
      const [hostId] = positionals(parsed, 1, 1, 'infra ssh <host> [-- <command>]');
      return adminSsh(loadProject(), hostId!, parsed.passthrough);
    }
    case 'connect':
      return connectCommand(parsed);
    case 'ui':
      return uiCommand(parsed);
    case 'host': {
      const [sub, id] = parsed.positional;
      const project = loadProject();
      if (sub === 'add' && id && parsed.positional.length === 2) {
        only(parsed, ['class', 'provider', 'role']);
        const hostClass = flag(parsed, 'class');
        if (!hostClass) throw new InfraError('name the class: --class <class>');
        const provider = flag(parsed, 'provider');
        addHost(project, id, { class: hostClass, ...(provider ? { provider } : {}), roles: parsed.flags.get('role') ?? [] });
        return 0;
      }
      only(parsed, []);
      if (sub === 'retire' && id && parsed.positional.length === 2) return (retireHost(project, id), 0);
      if (sub === 'remove' && id && parsed.positional.length === 2) return (removeHost(project, id), 0);
      throw new InfraError('usage: infra host add <id> --class <class> | infra host retire <id> | infra host remove <id>');
    }
    case 'link': {
      only(parsed, []);
      positionals(parsed, 0, 0, 'infra link');
      const project = loadProject();
      link(project);
      note(`linked ${project.manifest.project}: its targets (${project.manifest.connect.map((t) => t.name).join(', ') || 'none'}) work from any directory`);
      return 0;
    }
    case 'setup': {
      only(parsed, []);
      positionals(parsed, 0, 0, 'infra setup');
      const project = loadProject();
      link(project);
      const commands: Shortcut[] = project.manifest.connect.flatMap((target) => (target.command ? [{ name: target.command, target: target.name }] : []));
      const changed = installShortcuts(project.manifest.project, commands);
      const targets = project.manifest.connect.map((t) => t.name);
      note(`linked ${project.manifest.project}${targets.length > 0 ? ` (targets: ${targets.join(', ')})` : ''}`);
      const names = ['dev', 'ui', ...commands.map((command) => command.name)].join(', ');
      if (isWindows) note(changed.length > 0 ? `shortcuts ${names} written to ${changed.join(' and ')}; open a new terminal` : `shortcuts ${names} are current`);
      else note(`add the shortcuts to your shell: alias dev='infra connect' ui='infra ui'${commands.map((command) => ` ${command.name}='infra connect ${command.target} ui --project ${project.manifest.project}'`).join('')}`);
      return 0;
    }
    case 'unlink': {
      only(parsed, []);
      const [name] = positionals(parsed, 0, 1, 'infra unlink [<project>]');
      const target = name ?? loadProject().manifest.project;
      note(unlink(target) ? `unlinked ${target}` : `${target} was not linked (linked: ${Object.keys(readRegistry()).join(', ') || 'none'})`);
      return 0;
    }
    default:
      throw new InfraError(`unknown command '${command}'; see 'infra help'`);
  }
}

export { main };
