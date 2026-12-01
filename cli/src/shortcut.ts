import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { InfraError, isWindows } from './util.ts';

/**
 * The operator's shortcuts, as marked blocks in the profiles of Windows PowerShell and PowerShell 7: `dev` is
 * `infra connect`, `ui` is `infra ui`, and a project command a connect target names is
 * `infra connect <target> ui --project <project>`, so it opens its own project's target from any directory.
 * A re-run rewrites the blocks in place and removes the project's blocks of commands it no longer names; an
 * unmanaged definition of any of these names is never replaced. Blocks of the per-repository installers this
 * replaces are removed.
 */
const START = '# BEGIN infra dev';
const END = '# END infra dev';
const BLOCK = `${START}\r\nfunction global:dev { infra connect @args }\r\n${END}\r\n`;
const UI_START = '# BEGIN infra ui';
const UI_END = '# END infra ui';
const UI_BLOCK = `${UI_START}\r\nfunction global:ui { infra ui @args }\r\n${UI_END}\r\n`;
/** Markers of a project command block: `# BEGIN infra command <project>/<command>`. */
const COMMAND = /^# BEGIN infra command ([a-z][a-z0-9-]*)\/([a-z][a-z0-9-]*)\r?$/gm;
/** Managed blocks of the per-repository dev commands the CLI replaced; each ran a script that no longer exists. */
const RETIRED = [
  ['# BEGIN tomis-agents dev', '# END tomis-agents dev'],
  ['# BEGIN tradintek-tomis dev', '# END tradintek-tomis dev'],
] as const;

/** A project command: its name, defined as `infra connect <target> ui --project <project>`. */
export interface Shortcut {
  name: string;
  target: string;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function blockPattern(start: string, end: string): RegExp {
  return new RegExp(`^${escape(start)}\\r?\\n[\\s\\S]*?^${escape(end)}\\r?\\n?`, 'gm');
}

function hasLine(text: string, line: string): boolean {
  return new RegExp(`^${escape(line)}\\r?$`, 'm').test(text);
}

function commandMarkers(project: string, name: string): [string, string] {
  return [`# BEGIN infra command ${project}/${name}`, `# END infra command ${project}/${name}`];
}

function commandBlock(project: string, command: Shortcut): string {
  const [start, end] = commandMarkers(project, command.name);
  return `${start}\r\nfunction global:${command.name} { infra connect ${command.target} ui --project ${project} @args }\r\n${end}\r\n`;
}

/**
 * Whether the text defines a function, a filter or an alias of that name: in any scope, the name quoted or not, and
 * -Name anywhere among the alias parameters. An alias wins over a function of the same name, so missing one would
 * leave the installed command shadowed.
 */
function defines(text: string, name: string): boolean {
  const word = escape(name);
  const fn = new RegExp(`(?<![\\w-])(?:function|filter)[ \\t]+(?:(?:global|script|local|private):)?${word}(?![\\w-])`, 'im');
  const parameter = `-(?:Force|PassThru|WhatIf|Confirm)|-\\w+(?::|[ \\t]+)[^\\s-]\\S*`;
  const alias = new RegExp(`(?<![\\w-])(?:Set-Alias|New-Alias|sal|nal)(?:[ \\t]+(?:${parameter}))*?[ \\t]+(?:-Name(?::|[ \\t]+))?(['"]?)${word}\\1(?=[\\s;]|$)`, 'im');
  return fn.test(text) || alias.test(text);
}

/** Replaces the block in place, or appends it after the profile's text. */
function upsert(text: string, start: string, end: string, block: string): string {
  if (blockPattern(start, end).test(text)) return text.replace(blockPattern(start, end), () => block);
  const body = text.replace(/\s+$/, '');
  return body === '' ? block : `${body}\r\n${block}`;
}

/** The profile text with every shortcut current; throws on a malformed block or an unmanaged definition. */
export function withShortcuts(content: string, where: string, project: string, commands: Shortcut[]): string {
  let text = content;
  const installed = [...text.matchAll(COMMAND)].map((match) => ({ project: match[1]!, name: match[2]! }));
  const markers: (readonly [string, string])[] = [...RETIRED, [START, END], [UI_START, UI_END], ...installed.map((item) => commandMarkers(item.project, item.name))];
  for (const [start, end] of markers) {
    const found = text.match(blockPattern(start, end)) ?? [];
    if ((hasLine(text, start) || hasLine(text, end)) && found.length !== 1) throw new InfraError(`malformed managed block '${start}' in ${where}`);
  }
  for (const [start, end] of RETIRED) text = text.replace(blockPattern(start, end), '');
  // An unmarked earlier install that only ran a repository's dev.ps1.
  text = text.replace(/^function\s+global:dev\s*\{\s*&\s*'[^'\r\n]*[\\/]dev\.ps1'\s+@args\s*\}[ \t]*\r?\n?/gm, '');

  for (const command of commands) {
    const owner = installed.find((item) => item.name === command.name && item.project !== project);
    if (owner) throw new InfraError(`${command.name} is the command of project ${owner.project} in ${where}; refusing to replace it`);
  }
  let unmanaged = text;
  for (const [start, end] of markers) unmanaged = unmanaged.replace(blockPattern(start, end), '');
  for (const name of ['dev', 'ui', ...commands.map((command) => command.name)]) {
    if (defines(unmanaged, name)) throw new InfraError(`an unmanaged ${name} command exists in ${where}; refusing to replace it`);
  }

  // This project's commands it no longer names; another project's blocks stay.
  for (const item of installed) {
    if (item.project === project && !commands.some((command) => command.name === item.name)) text = text.replace(blockPattern(...commandMarkers(project, item.name)), '');
  }
  text = upsert(text, START, END, BLOCK);
  text = upsert(text, UI_START, UI_END, UI_BLOCK);
  for (const command of commands) text = upsert(text, ...commandMarkers(project, command.name), commandBlock(project, command));
  return text;
}

/** The two PowerShell profile files: INFRA_PROFILE_DIR for tests, else the user's Documents folder. */
export function profilePaths(): string[] {
  let documents = process.env.INFRA_PROFILE_DIR;
  if (!documents) {
    try {
      // MyDocuments may be redirected (OneDrive); PowerShell resolves it the way it loads profiles.
      documents = execFileSync('powershell.exe', ['-NoProfile', '-Command', "[Environment]::GetFolderPath('MyDocuments')"], { encoding: 'utf8' }).trim();
    } catch {
      documents = join(homedir(), 'Documents');
    }
  }
  return ['WindowsPowerShell', 'PowerShell'].map((edition) => join(documents!, edition, 'profile.ps1'));
}

/** Installs or refreshes the shortcuts of a project; returns the profiles it changed. */
export function installShortcuts(project: string, commands: Shortcut[]): string[] {
  if (!isWindows && !process.env.INFRA_PROFILE_DIR) return [];
  const changed: string[] = [];
  const paths = profilePaths();
  const updates = paths.map((path) => {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new InfraError(`${path} is a symbolic link; refused`);
    const content = existsSync(path) ? readFileSync(path, 'utf8') : '';
    return { path, content, updated: withShortcuts(content, path, project, commands) };
  });
  for (const { path, content, updated } of updates) {
    if (updated !== content) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, updated);
      changed.push(path);
    }
  }
  return changed;
}
