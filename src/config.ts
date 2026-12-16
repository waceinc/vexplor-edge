/**
 * The remote collector's configuration file — written by whoever installs it, read once at start.
 *
 *     {
 *       "server": "https://aas.example.com",        // the one outbound destination (contract §7)
 *       "stateDir": "C:/ProgramData/VEXPLOR Edge",  // key, device id, queue, refused batches
 *       "proxy": "http://proxy.plant.local:3128",   // optional, HTTP CONNECT
 *       "caFile": "corp-ca.pem",                    // optional, a private certificate authority for the server
 *       "credentialsFile": "credentials.json",      // optional, { "<endpoint>": { "userName", "password" } }
 *                                                   //   or { "<name>": { "userName", "password", "endpoints": [...] } }
 *       "minIntervalMs": 100,                       // shortest read interval a read list may set (1.6.0)
 *       "opcua": { "pkiDir": "...", "trustFirstUse": false,
 *                  "minimumMode": "None",           // weakest security mode a read list may ask for (1.6.0)
 *                  "allowPasswordOverNone": false,  // send a user name and password over mode None (1.6.0)
 *                  "mode": "poll",                  // or "subscribe": the PLC reports changes only (lead request §6 H4)
 *                  "deadband": 0,                   // subscribe: absolute, analog (float) tags only — smaller changes not sent
 *                  "resendMs": 300000 }             // subscribe: an unchanged value is sent again this often
 *     }
 *
 * Important: the server address must be https — plain http only for this machine (tests). The edge refuses to start
 *    otherwise, rather than send signed batches in clear text over a factory network.
 * Important: relative paths are relative to the configuration file, not to wherever the service happens to start.
 * Important: a file that is not JSON is reported by line and column only (1.6.0) — the parser's own message quotes the
 *    text around the error, and these files hold passwords.
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import type { Credential } from './address.js';
import { jsonErrorPlace } from './jsonerror.js';

export type OpcUaMode = 'None' | 'Sign' | 'SignAndEncrypt';
export const OPCUA_MODES: readonly OpcUaMode[] = ['None', 'Sign', 'SignAndEncrypt'];

export interface EdgeConfig {
  server: string;
  stateDir: string;
  name: string;
  proxy?: string;
  caFile?: string;
  credentialsFile?: string;
  opcua: {
    pkiDir: string;
    trustFirstUse: boolean;
    /** poll (default): read every interval · subscribe: the server samples on the interval and reports changes only */
    mode: 'poll' | 'subscribe';
    /** subscribe: absolute deadband for analog tags — float, double, decimal; never counters (0 = every change) */
    deadband: number;
    /**
     * subscribe: an unchanged value is sent again after this long (ms, default 5 min), with a new receive time — so a
     * constant tag still shows as received and the server can tell "unchanged" from "not reading"
     */
    resendMs: number;
    /** The weakest channel security a read list may ask for (1.6.0, default None); a weaker list does not open */
    minimumMode: OpcUaMode;
    /** Send a user name and password over a channel with mode None — readable on the network (1.6.0, default false) */
    allowPasswordOverNone: boolean;
  };
  /** The shortest read interval a read list may set (ms, 1.6.0, default 100); a shorter one is read at this */
  minIntervalMs: number;
  /**
   * How often collected samples become a batch (ms). Default 5000 — 12 requests a minute, leaving most of the server's
   * per-device limit (60 a minute) to catch up after an outage
   */
  flushIntervalMs: number;
  /** Batches kept on disk at most; the oldest are dropped and counted beyond it. Default 100 000 */
  maxQueuedBatches: number;
  /** Days an unsent batch is kept at most (contract §6). Default 30 */
  maxQueueDays: number;
  /** Signed update notices (update.ts) — absent: no update request is ever made */
  update?: { manifestUrl: string; publicKey: string };
}

/** Windows PowerShell 5.1 and older Notepad write UTF-8 with a byte order mark, which JSON.parse refuses */
const withoutBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export class EdgeConfigError extends Error {}

const text = (value: unknown, name: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new EdgeConfigError(`${name} must be a non-empty string`);
  return value.trim();
};

const positive = (value: unknown, name: string, fallback: number): number => {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) throw new EdgeConfigError(`${name} must be a positive integer`);
  return value;
};

const modeOf = (value: unknown): 'poll' | 'subscribe' => {
  if (value === undefined || value === 'poll' || value === 'subscribe') return value ?? 'poll';
  throw new EdgeConfigError('opcua.mode must be "poll" or "subscribe"');
};

const minimumModeOf = (value: unknown): OpcUaMode => {
  if (value === undefined) return 'None';
  if (OPCUA_MODES.includes(value as OpcUaMode)) return value as OpcUaMode;
  throw new EdgeConfigError('opcua.minimumMode must be "None", "Sign" or "SignAndEncrypt"');
};

const flag = (value: unknown, name: string): boolean => {
  if (value === undefined || typeof value === 'boolean') return value === true;
  throw new EdgeConfigError(`${name} must be true or false`);
};

const intervalOf = (value: unknown): number => {
  if (value === undefined) return 100;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 3_600_000) throw new EdgeConfigError('minIntervalMs must be an integer from 1 to 3600000');
  return value;
};

/** JSON.parse that reports where a broken file breaks — never a piece of it */
function parsed(json: string, file: string): unknown {
  const text = withoutBom(json);
  try {
    return JSON.parse(text);
  } catch {
    throw new EdgeConfigError(`${file}: not valid JSON at ${jsonErrorPlace(text)}`);
  }
}

const deadbandOf = (value: unknown): number => {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new EdgeConfigError('opcua.deadband must be a number ≥ 0');
  return value;
};

/** Parses and checks the configuration; `file` resolves relative paths */
export function parseEdgeConfig(json: string, file: string): EdgeConfig {
  const raw = parsed(json, file);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new EdgeConfigError(`${file}: expected an object`);
  const input = raw as Record<string, unknown>;
  const base = dirname(file);
  const path = (value: string | undefined): string | undefined => (value === undefined ? undefined : isAbsolute(value) ? value : join(base, value));

  const server = text(input['server'], 'server');
  if (!server) throw new EdgeConfigError('server is required');
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw new EdgeConfigError(`server is not an address: ${server}`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new EdgeConfigError(`server must be https:// (plain http only on this machine): ${server}`);
  }
  const stateDir = path(text(input['stateDir'], 'stateDir'));
  if (!stateDir) throw new EdgeConfigError('stateDir is required');
  const proxy = text(input['proxy'], 'proxy');
  if (proxy !== undefined && !/^http:\/\/[^/]+/i.test(proxy)) throw new EdgeConfigError(`proxy must be http://host:port: ${proxy}`);
  const opcua = (input['opcua'] ?? {}) as Record<string, unknown>;
  const caFile = path(text(input['caFile'], 'caFile'));
  const credentialsFile = path(text(input['credentialsFile'], 'credentialsFile'));
  const updateInput = input['update'] as Record<string, unknown> | undefined;
  const manifestUrl = text(updateInput?.['manifestUrl'], 'update.manifestUrl');
  const releaseKey = text(updateInput?.['publicKey'], 'update.publicKey');
  if ((manifestUrl === undefined) !== (releaseKey === undefined)) throw new EdgeConfigError('update needs both manifestUrl and publicKey');
  if (manifestUrl && !manifestUrl.startsWith('https://')) throw new EdgeConfigError(`update.manifestUrl must be https://: ${manifestUrl}`);
  if (releaseKey && !/^[A-Za-z0-9_-]{43}$/.test(releaseKey)) throw new EdgeConfigError('update.publicKey must be a 32-byte Ed25519 key in base64url');

  return {
    server: url.origin,
    stateDir,
    name: text(input['name'], 'name') ?? 'VEXPLOR Edge',
    ...(proxy ? { proxy } : {}),
    ...(caFile ? { caFile } : {}),
    ...(credentialsFile ? { credentialsFile } : {}),
    opcua: {
      pkiDir: path(text(opcua['pkiDir'], 'opcua.pkiDir')) ?? join(stateDir, 'opcua-pki'),
      trustFirstUse: opcua['trustFirstUse'] === true,
      mode: modeOf(opcua['mode']),
      deadband: deadbandOf(opcua['deadband']),
      resendMs: positive(opcua['resendMs'], 'opcua.resendMs', 300_000),
      minimumMode: minimumModeOf(opcua['minimumMode']),
      allowPasswordOverNone: flag(opcua['allowPasswordOverNone'], 'opcua.allowPasswordOverNone'),
    },
    minIntervalMs: intervalOf(input['minIntervalMs']),
    flushIntervalMs: positive(input['flushIntervalMs'], 'flushIntervalMs', 5000),
    maxQueuedBatches: positive(input['maxQueuedBatches'], 'maxQueuedBatches', 100_000),
    maxQueueDays: positive(input['maxQueueDays'], 'maxQueueDays', 30),
    ...(manifestUrl && releaseKey ? { update: { manifestUrl, publicKey: releaseKey } } : {}),
  };
}

export function loadEdgeConfig(file: string): EdgeConfig {
  return parseEdgeConfig(readFileSync(file, 'utf8'), file);
}

/**
 * User names and passwords by endpoint — the read list names one by `credentialRef`, never carries it. A login kept
 * under a name instead of an address lists its addresses in `endpoints` (1.6.0); it is used for those only (address.ts).
 */
export function loadCredentials(file: string | undefined): Map<string, Credential> {
  const out = new Map<string, Credential>();
  if (!file) return out;
  const input = parsed(readFileSync(file, 'utf8'), file);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new EdgeConfigError(`${file}: expected an object`);
  for (const [ref, entry] of Object.entries(input as Record<string, { userName?: unknown; password?: unknown; endpoints?: unknown }>)) {
    if (typeof entry?.userName !== 'string' || typeof entry.password !== 'string') throw new EdgeConfigError(`${file}: ${ref} needs userName and password`);
    const { endpoints } = entry;
    if (endpoints !== undefined && (!Array.isArray(endpoints) || endpoints.length === 0 || !endpoints.every((address) => typeof address === 'string' && address.trim() !== ''))) {
      throw new EdgeConfigError(`${file}: ${ref}: endpoints must be a list of addresses`);
    }
    out.set(ref, { userName: entry.userName, password: entry.password, ...(endpoints ? { endpoints: endpoints as string[] } : {}) });
  }
  return out;
}
