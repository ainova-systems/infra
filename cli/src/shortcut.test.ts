import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installShortcuts, withShortcuts, type Shortcut } from './shortcut.ts';

const BLOCK = '# BEGIN infra dev\r\nfunction global:dev { infra connect @args }\r\n# END infra dev\r\n';
const UI = '# BEGIN infra ui\r\nfunction global:ui { infra ui @args }\r\n# END infra ui\r\n';
const BLOCKS = BLOCK + UI;
const OPS: Shortcut = { name: 'ops', target: 'demo1' };
const command = (project: string, name: string, target: string) =>
  `# BEGIN infra command ${project}/${name}\r\nfunction global:${name} { infra connect ${target} ui --project ${project} @args }\r\n# END infra command ${project}/${name}\r\n`;
const withShortcut = (content: string, commands: Shortcut[] = []) => withShortcuts(content, 'p', 'demo', commands);

test('adds the blocks, keeps the rest of the profile, and is idempotent', () => {
  const first = withShortcut('Set-PSReadLineOption -EditMode Emacs\r\n');
  assert.equal(first, `Set-PSReadLineOption -EditMode Emacs\r\n${BLOCKS}`);
  assert.equal(withShortcut(first), first);
  assert.equal(withShortcut(''), BLOCKS);
  // A profile from before the ui block keeps its dev block where it is.
  assert.equal(withShortcut(`${BLOCK}Import-Module posh-git\r\n`), `${BLOCK}Import-Module posh-git\r\n${UI}`);
});

test('replaces the retired per-repository installers and an unmarked earlier install', () => {
  const old = [
    'Import-Module posh-git',
    '# BEGIN tomis-agents dev',
    String.raw`function global:dev { & 'D:\work\agents\scripts\dev.ps1' @args }`,
    '# END tomis-agents dev',
    '# BEGIN tradintek-tomis dev',
    String.raw`function global:dev-tomis1 { & 'D:\work\other\Deployment\Hosts\dev.ps1' @args }`,
    '# END tradintek-tomis dev',
    '',
  ].join('\r\n');
  assert.equal(withShortcut(old), `Import-Module posh-git\r\n${BLOCKS}`);
  assert.equal(withShortcut(String.raw`function global:dev { & 'C:\work\scripts\dev.ps1' @args }` + '\r\n'), BLOCKS);
});

test('never replaces an unmanaged dev, ui or project command, but leaves similar names alone', () => {
  assert.throws(() => withShortcut('function dev { ssh box }\r\n'), /unmanaged dev command/);
  assert.throws(() => withShortcut('Set-Alias dev code\r\n'), /unmanaged dev command/);
  assert.throws(() => withShortcut('function global:ui { start-ui }\r\n'), /unmanaged ui command/);
  assert.throws(() => withShortcut('New-Alias -Name ops Invoke-Ops\r\n', [OPS]), /unmanaged ops command/);
  // Quoted names, -Name after other parameters, the short alias commands, filters and every scope.
  for (const definition of [
    "Set-Alias -Name 'ops' -Value Get-Process",
    'Set-Alias "ops" Get-Process',
    'Set-Alias -Name:ops Get-Process',
    'Set-Alias -Value Get-Process -Scope Global -Name ops',
    'New-Alias -Force -Name ops Get-Process',
    'sal ops Get-Process',
    'nal -Name "ops" Get-Process',
    'function script:ops { }',
    'function Local:ops { }',
    'function private:ops { }',
    'filter ops { $_ }',
    // Values with spaces or parentheses before -Name, abbreviated parameters, lists and continued lines.
    "Set-Alias -Description 'my tool' -Name ops -Value x",
    "Set-Alias -Value 'C:/Program Files/x.exe' -Name ops",
    'Set-Alias -Value "C:\\Program Files\\x.exe" -Name ops',
    'Set-Alias -Value (Get-Command x) -Name ops',
    'Set-Alias -Value $(Get-Command (Get-Item x).Name) ops',
    'Set-Alias -Description "say ""hi"" (twice)" -N OPS x',
    'Set-Alias -Option ReadOnly, AllScope ops x',
    'Set-Alias -Confirm:$false -Name: ops x',
    'Set-Alias -Description `\r\n  "tool" -Name ops x',
    'if ($env:WORK) { Set-Alias ops x }',
  ]) {
    assert.throws(() => withShortcut(`${definition}\r\n`, [OPS]), /unmanaged ops command/, definition);
  }
  // An alias pointing at the name, a description holding it, or a longer name defines nothing of that name.
  for (const other of [
    'Set-Alias -Name o -Value ops',
    'Set-Alias o ops',
    'Set-Alias -Name o ops',
    'Set-Alias -Description "my ops" -Name o -Value x',
    'Set-Alias -Description "my ops tool" -Name o -Value x',
    "Set-Alias -Description 'ops (local)' -Value x -Name o",
    'Set-Alias -Value (Get-Command ops) o',
    'Set-Alias o x # not ops',
    "Set-Alias -Name 'ops-log' x",
    'function personal:ops-log { }',
    'personal ops',
  ]) {
    assert.equal(withShortcut(`${other}\r\n`, [OPS]), `${other}\r\n${BLOCKS}${command('demo', 'ops', 'demo1')}`, other);
  }
  assert.equal(withShortcut('function dev-notes { code ~/notes }\r\nfunction ops-log {}\r\n', [OPS]), `function dev-notes { code ~/notes }\r\nfunction ops-log {}\r\n${BLOCKS}${command('demo', 'ops', 'demo1')}`);
  assert.throws(() => withShortcut('# BEGIN infra dev\r\nfunction global:dev {}\r\n'), /malformed managed block/);
  assert.throws(() => withShortcut(`${BLOCKS}# BEGIN infra command demo/ops\r\n`), /malformed managed block '# BEGIN infra command demo\/ops'/);
});

test('a project command is defined, rewritten in place, renamed, and removed with the project', () => {
  const first = withShortcut('', [OPS]);
  assert.equal(first, BLOCKS + command('demo', 'ops', 'demo1'));
  assert.equal(withShortcut(first, [OPS]), first);
  assert.equal(withShortcut(first, [{ name: 'ops', target: 'demo2' }]), BLOCKS + command('demo', 'ops', 'demo2'));
  assert.equal(withShortcut(first, [{ name: 'abc', target: 'demo1' }]), BLOCKS + command('demo', 'abc', 'demo1'));
  assert.equal(withShortcut(first), BLOCKS);
});

test("another project's command block stays, and its name is not taken over", () => {
  const other = BLOCKS + command('shop', 'ops', 'shop1') + command('shop', 'web', 'shop2');
  assert.equal(withShortcut(other, [{ name: 'abc', target: 'demo1' }]), other + command('demo', 'abc', 'demo1'));
  assert.throws(() => withShortcut(other, [OPS]), /ops is the command of project shop in p; refusing to replace it/);
  // A name that only starts like another block's is its own block.
  assert.equal(withShortcut(other, [{ name: 'op', target: 'demo1' }]), other + command('demo', 'op', 'demo1'));
});

test('writes both PowerShell profiles, and writes neither when one refuses', () => {
  const documents = mkdtempSync(join(tmpdir(), 'infra-profiles-'));
  process.env.INFRA_PROFILE_DIR = documents;
  try {
    mkdirSync(join(documents, 'PowerShell'));
    writeFileSync(join(documents, 'PowerShell', 'profile.ps1'), 'oh-my-posh init pwsh | Invoke-Expression\r\n');
    assert.equal(installShortcuts('demo', [OPS]).length, 2);
    assert.equal(readFileSync(join(documents, 'WindowsPowerShell', 'profile.ps1'), 'utf8'), BLOCKS + command('demo', 'ops', 'demo1'));
    assert.match(readFileSync(join(documents, 'PowerShell', 'profile.ps1'), 'utf8'), /^oh-my-posh[\s\S]*# END infra command demo\/ops\r\n$/);
    assert.deepEqual(installShortcuts('demo', [OPS]), []);

    writeFileSync(join(documents, 'PowerShell', 'profile.ps1'), 'function abc { }\r\n');
    const before = readFileSync(join(documents, 'WindowsPowerShell', 'profile.ps1'), 'utf8');
    assert.throws(() => installShortcuts('demo', [{ name: 'abc', target: 'demo1' }]), /unmanaged abc command/);
    assert.equal(readFileSync(join(documents, 'WindowsPowerShell', 'profile.ps1'), 'utf8'), before);
  } finally {
    delete process.env.INFRA_PROFILE_DIR;
    rmSync(documents, { recursive: true, force: true });
  }
});
