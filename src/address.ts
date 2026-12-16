/**
 * Which login a read list entry may use (1.6.0).
 *
 * Important: a login is used only for its own address. The credentials file names each login by the equipment address
 *    (docs/install.md §4) and AAS Studio 2.8.0 and later put that address in `credentialRef`. Before 1.6.0 the collector
 *    took the login `credentialRef` named and sent it to whatever `endpoint` the same entry gave — so whoever could
 *    change the read list (a compromised server account or server) could have this PC send a PLC password to another
 *    host. Now the endpoint must be the login's address, or one of the addresses its entry lists in `endpoints` (a
 *    login kept under a name, not an address). Otherwise the interface does not open and nothing is sent.
 * Important: addresses are compared by scheme, host and port only — letter case, a trailing slash, a path and a default
 *    port written or left out do not make a different address.
 */
import type { ReadListInterface } from './readers.js';

export interface Credential {
  userName: string;
  password: string;
  /** The addresses this login is for, when its key is a name and not an address (1.6.0) */
  endpoints?: string[];
}

const DEFAULT_PORT: Record<string, string> = { 'opc.tcp': '4840', mqtt: '1883', mqtts: '8883', 'modbus+tcp': '502', modbus: '502', s7: '102', http: '80', https: '443' };

/** `scheme://host:port` of an address, or undefined when it is not one */
export function addressKey(address: string): string | undefined {
  const match = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/?#]*@)?(\[[0-9a-f:.]+\]|[^:/?#[\]]+)(?::(\d{1,5}))?(?:[/?#].*)?$/i.exec(address.trim());
  if (!match) return undefined;
  const scheme = match[1]!.toLowerCase();
  const host = match[2]!.toLowerCase();
  const port = match[3] === undefined ? DEFAULT_PORT[scheme] : String(Number(match[3]));
  return port === undefined ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

/** Whether two addresses name the same scheme, host and port */
export function sameAddress(a: string, b: string): boolean {
  const left = addressKey(a);
  return left !== undefined && left === addressKey(b);
}

/**
 * The login for one interface, or undefined when it names none. Throws — before anything connects — when the named
 * login is missing or is for another address.
 */
export function credentialFor(iface: ReadListInterface, credentials: ReadonlyMap<string, Credential>): { userName: string; password: string } | undefined {
  const ref = iface.security.credentialRef;
  if (!ref) return undefined;
  const entry = credentials.get(ref);
  if (!entry) throw new Error(`no credential named ${ref} in the credentials file`);
  const addresses = entry.endpoints ?? [ref];
  if (!addresses.some((address) => sameAddress(address, iface.endpoint))) {
    throw new Error(`credential ${ref} is for another address — not used for ${iface.endpoint} (list this address in its "endpoints" in the credentials file if it is the same equipment)`);
  }
  return { userName: entry.userName, password: entry.password };
}
