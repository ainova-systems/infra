import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { findHost, type Project } from './manifest.ts';
import { isRecord, readYaml } from './util.ts';

/** Top-level values of one YAML variable file, or none when it does not parse to a mapping. */
function topKeys(path: string): Record<string, unknown> {
  try {
    const parsed = readYaml(path);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function names(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => (isRecord(item) && typeof item.name === 'string' ? [item.name] : []));
}

/**
 * The coding accounts of one host, as host_base reads them: host_base_coding_accounts, else dev_workstation_accounts,
 * from the host's variables over its groups' (all, its class, its groups). A literal list counts; a templated value
 * reads as none. Each of them logs in as itself; any other account of the host takes no login.
 */
export function codingAccountsOf(project: Project, hostId: string): Set<string> {
  const host = findHost(project, hostId);
  const files = [
    ...['all', host.class, ...host.groups].map((group) => ['group_vars', group] as const),
    ['host_vars', host.id] as const,
  ].flatMap(([dir, name]) => [join(project.ansibleDir, dir, `${name}.yml`), join(project.ansibleDir, dir, `${name}.yaml`)]).filter((path) => existsSync(path));
  let coding: string[] | undefined;
  let fallback: string[] | undefined;
  for (const file of files) {
    const vars = topKeys(file);
    coding = names(vars.host_base_coding_accounts) ?? coding;
    fallback = names(vars.dev_workstation_accounts) ?? fallback;
  }
  return new Set(coding ?? fallback ?? []);
}
