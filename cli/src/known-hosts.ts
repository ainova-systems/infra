import { createHash, createHmac } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A host key fingerprint as ssh-keygen -l prints it. */
export const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

function fields(line: string): string[] {
  return line.trim().split(/\s+/);
}

/** The SHA256 fingerprint of the key on a known_hosts line, as ssh-keygen -l prints it. */
export function keyFingerprint(line: string): string {
  const blob = Buffer.from(fields(line)[2] ?? '', 'base64');
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** Whether a known_hosts host field names the host: one name of a comma-separated list, or a hashed |1|salt|hash. */
function names(field: string, name: string): boolean {
  const hashed = /^\|1\|([^|]+)\|([^|]+)$/.exec(field);
  if (hashed) return createHmac('sha1', Buffer.from(hashed[1]!, 'base64')).update(name).digest('base64') === hashed[2];
  return field.split(',').includes(name);
}

export type Recorded = { state: 'recorded' } | { state: 'unchanged' } | { state: 'replaced'; previous: string[] };

/**
 * Records a host key line as ssh-keyscan prints it, the same way the runner does with ssh-keygen. Only the host's
 * lines of this key type count: none - appended, the host's lines of other types kept; one holding this key - nothing
 * written; otherwise every line of the host replaced by this one, the previous file kept as <file>.old. Comments,
 * markers and other hosts' lines stay byte for byte.
 */
export function recordKnownHost(file: string, line: string): Recorded {
  const [name, type, key] = fields(line);
  if (!name || !type || !key) throw new Error(`not a known_hosts line: ${line}`);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const append = (base: string): string => base + (base === '' || base.endsWith('\n') ? '' : newline) + line + newline;

  const lines = text.split('\n');
  const ofHost = (entry: string): boolean => {
    const trimmed = entry.trim();
    return trimmed !== '' && !trimmed.startsWith('#') && !trimmed.startsWith('@') && names(fields(trimmed)[0]!, name);
  };
  // A key of another type (an ecdsa line from an earlier ssh) is not this key changed: it stays as it is.
  const own = lines.filter((entry) => ofHost(entry) && fields(entry)[1] === type);
  if (own.length === 0) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, append(text));
    return { state: 'recorded' };
  }
  if (own.some((entry) => fields(entry)[2] === key)) return { state: 'unchanged' };
  copyFileSync(file, `${file}.old`);
  writeFileSync(file, append(lines.filter((entry) => !ofHost(entry)).join('\n')));
  return { state: 'replaced', previous: [...new Set(own.map(keyFingerprint))] };
}
