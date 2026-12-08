import fs from 'node:fs';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

// Pin plaintext TCP to an OS-reported internal interface. A hostname is never
// handed back to the DNS resolver after it has qualified for local transport.
export function loopbackPeer(host: string): string | undefined {
  const addresses = Object.values(networkInterfaces())
    .flatMap(entries => entries ?? [])
    .filter(({ internal }) => internal)
    .map(({ address }) => address);
  if (!host) return addresses.find(address => isIP(address) === 4) ?? addresses[0];
  const numeric = host.replace(/^\[|\]$/g, '');
  if (isIP(numeric)) return addresses.includes(numeric) ? numeric : undefined;

  let hosts: string;
  try {
    const file =
      process.platform === 'win32'
        ? join(process.env.SystemRoot ?? '', 'System32', 'drivers', 'etc', 'hosts')
        : '/etc/hosts';
    if (process.platform === 'win32' && !process.env.SystemRoot) return undefined;
    hosts = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const name = host.toLowerCase().replace(/\.$/, '');
  const mapped: string[] = [];
  for (const line of hosts.split(/\r?\n/)) {
    const [address, ...aliases] = line.split('#', 1)[0]!.trim().toLowerCase().split(/\s+/);
    if (!aliases.some(alias => alias.replace(/\.$/, '') === name)) continue;
    if (!address || !addresses.includes(address)) return undefined;
    mapped.push(address);
  }
  return mapped.find(address => isIP(address) === 4) ?? mapped[0];
}
