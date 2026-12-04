/**
 * The edge's identity: an Ed25519 key pair made on this machine, and the device id the server gave at registration.
 * Where the runtime has it (Node 24.7 and later — the bundled runtime does), a second ML-DSA-65 key pair too, for the
 * post-quantum second signature of contract §2.1.
 *
 * Important: the private key never leaves this machine — only the public key is sent, once, at registration. The file is
 *    written with mode 0600 (owner only) where the platform honours it; on Windows the installer places stateDir in a
 *    folder only the service account can read (R3).
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { retryHeld } from './fsretry.js';

export interface Identity {
  publicKey: string;
  privateKeyPem: string;
  /** ML-DSA-65 public key, 1952 raw bytes, base64url (contract §2.1) — absent where the runtime cannot make one */
  publicKeyMlDsa65?: string;
  privateKeyMlDsaPem?: string;
  /** The signatures the server said it checks for this device, from the registration answer (`server.signatures`) */
  serverSignatures?: string[];
  deviceId?: string;
  registeredAt?: string;
  limits?: { maxBatchBytes: number; maxSamplesPerBatch: number; requestsPerMinute: number };
}

const FILE = 'identity.json';

export function identityPath(stateDir: string): string {
  return join(stateDir, FILE);
}

/** A new ML-DSA-65 key pair, or undefined where the runtime has no ML-DSA (Node before 24.7) */
export function makeMlDsaKey(): Pick<Identity, 'publicKeyMlDsa65' | 'privateKeyMlDsaPem'> | undefined {
  let pair: { publicKey: KeyObject; privateKey: KeyObject };
  try {
    pair = generateKeyPairSync('ml-dsa-65' as 'ed25519');
  } catch {
    return undefined;
  }
  const jwk = pair.publicKey.export({ format: 'jwk' }) as { pub?: unknown };
  if (typeof jwk.pub !== 'string') return undefined;
  return { publicKeyMlDsa65: jwk.pub, privateKeyMlDsaPem: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };
}

/**
 * The stored identity, or a new key pair (not yet registered).
 *
 * Important: a registered identity is never given a second key — contract /1 has no key change, so the server would not
 *    know it. Only an identity that has not registered yet gains the ML-DSA key when the runtime can make one.
 */
export function loadOrCreateIdentity(stateDir: string): Identity {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = identityPath(stateDir);
  if (existsSync(file)) {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Identity;
    if (stored.deviceId || stored.publicKeyMlDsa65) return stored;
    const second = makeMlDsaKey();
    if (!second) return stored;
    const upgraded = { ...stored, ...second };
    saveIdentity(stateDir, upgraded);
    return upgraded;
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const identity: Identity = {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url'),
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    ...makeMlDsaKey(),
  };
  saveIdentity(stateDir, identity);
  return identity;
}

export function saveIdentity(stateDir: string, identity: Identity): void {
  const file = identityPath(stateDir);
  writeFileSync(`${file}.tmp`, JSON.stringify(identity, null, 2), { mode: 0o600 });
  // Replacing a file antivirus holds open fails for a moment on Windows
  retryHeld(() => renameSync(`${file}.tmp`, file));
}
