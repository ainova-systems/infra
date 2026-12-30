import { findHost, type Project } from './manifest.ts';
import { hostVariable } from './secrets.ts';
import { isRecord } from './util.ts';

/** The names of a literal account list; undefined for anything else, a templated value included. */
function names(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => (isRecord(item) && typeof item.name === 'string' ? [item.name] : []));
}

/**
 * The coding accounts of one host, as host_base reads them: host_base_coding_accounts, else dev_workstation_accounts,
 * each as the host's variable files set it in Ansible's order. Only a literal list is read; a templated value counts
 * as none. Each of them logs in as itself; any other account of the host takes no login.
 */
export function codingAccountsOf(project: Project, hostId: string): Set<string> {
  const host = findHost(project, hostId);
  const coding = names(hostVariable(project, host, 'host_base_coding_accounts'));
  return new Set(coding ?? names(hostVariable(project, host, 'dev_workstation_accounts')) ?? []);
}
