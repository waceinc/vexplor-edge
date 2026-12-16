/**
 * What the server sends, checked at the edge (1.6.0) — the registration answer, the read list and the batch answer,
 * by the rules of the contract's schemas (docs/schemas) plus bounds the edge holds itself.
 *
 * Important: the server is not trusted with the edge's own safety. Before 1.6.0 these answers were used as typed:
 *    `maxSamplesPerBatch: 0` (kept in identity.json) made the batching loop never end and filled the disk,
 *    `pollSeconds: 0` asked for the read list without pause, `intervalMs: 0` read a PLC every millisecond. Now:
 *      - a number out of range is replaced and named in one log line — pollSeconds and limits by their default,
 *        intervalMs by the nearest bound (lower bound `minIntervalMs`, 100 ms unless the settings say otherwise);
 *      - a read list whose shape is wrong, or that names more than MAX_INTERFACES interfaces or MAX_TAGS tags, is
 *        refused as a whole — the list in use stays, and the next poll asks again.
 *    Every value AAS Studio sends (pollSeconds 10 and 60, maxSamplesPerBatch 5000, intervals of 1000 ms and more) is
 *    inside these bounds, so a normal server sees no difference.
 * Important: written as small checks, not with a schema library — the collector ships as one executable and takes no
 *    library it does not need; the checks follow docs/schemas/*.schema.json.
 */
import type { ReadListInterface, ReadListTag } from './readers.js';

export interface ReadList {
  revision: string;
  state: 'pending-approval' | 'approved' | 'paused';
  pollSeconds: number;
  interfaces: ReadListInterface[];
}

export interface Limits {
  maxBatchBytes: number;
  maxSamplesPerBatch: number;
  requestsPerMinute: number;
}

/** [lowest, highest, default] */
const LIMITS: Record<keyof Limits, [number, number, number]> = {
  maxBatchBytes: [1024, 16 * 1024 * 1024, 1024 * 1024],
  maxSamplesPerBatch: [1, 50_000, 5000],
  requestsPerMinute: [1, 6000, 60],
};
export const POLL_SECONDS: [number, number, number] = [5, 3600, 60];
/** A day — and below setInterval's own limit (2^31 - 1 ms), past which Node runs the timer every millisecond */
export const MAX_INTERVAL_MS = 86_400_000;
export const MAX_INTERFACES = 1000;
export const MAX_TAGS = 50_000;
const STATES = new Set(['pending-approval', 'approved', 'paused']);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max = 2048): value is string => typeof value === 'string' && value.length <= max;
const shown = (value: unknown): string => (typeof value === 'string' ? JSON.stringify(value.slice(0, 20)) : String(value).slice(0, 20));

/** An integer in [lowest, highest], or the default with a note */
function inRange(value: unknown, [lowest, highest, fallback]: [number, number, number], name: string, notes: string[]): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= lowest && value <= highest) return value;
  notes.push(`${name} ${shown(value)} → ${fallback}`);
  return fallback;
}

/** Stored or received limits, each in its range (the default otherwise) */
export function boundedLimits(value: unknown, notes: string[]): Limits | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) notes.push(`limits ${shown(value)} → defaults`);
  const input = isObject(value) ? value : {};
  const quiet: string[] = [];
  const named = isObject(value) ? notes : quiet;
  return {
    maxBatchBytes: inRange(input['maxBatchBytes'], LIMITS.maxBatchBytes, 'maxBatchBytes', named),
    maxSamplesPerBatch: inRange(input['maxSamplesPerBatch'], LIMITS.maxSamplesPerBatch, 'maxSamplesPerBatch', named),
    requestsPerMinute: inRange(input['requestsPerMinute'], LIMITS.requestsPerMinute, 'requestsPerMinute', named),
  };
}

export interface Registration {
  deviceId: string;
  registeredAt?: string;
  limits?: Limits;
  signatures: string[];
}

/** A device id goes into a request header: visible ASCII only, at most 200 characters */
const DEVICE_ID = /^[\x21-\x7e]{1,200}$/;

/** The 201 answer to registering, or undefined when it is not one */
export function registrationOf(body: unknown, notes: string[]): Registration | undefined {
  if (!isObject(body) || typeof body['deviceId'] !== 'string' || !DEVICE_ID.test(body['deviceId'])) return undefined;
  const server = isObject(body['server']) ? body['server'] : {};
  // Absent means Ed25519 only (contract §2.1) — the server did not take the second key
  const signatures = Array.isArray(server['signatures']) ? server['signatures'].filter((s): s is string => typeof s === 'string' && s.length <= 64) : ['ed25519'];
  const limits = boundedLimits(body['limits'], notes);
  return {
    deviceId: body['deviceId'],
    signatures,
    ...(isText(body['registeredAt'], 64) ? { registeredAt: body['registeredAt'] } : {}),
    ...(limits ? { limits } : {}),
  };
}

/** An error code from an answer body, short and printable — for the log and the status */
export function codeOf(body: unknown): string {
  const code = isObject(body) ? body['code'] : undefined;
  return typeof code === 'string' ? code.replace(/[^\x20-\x7e]/g, '').slice(0, 100) : '';
}

/** What a 2xx batch answer counts — numbers it cannot read count as 0 */
export function batchAnswerOf(body: unknown): { accepted: number; rejected: number; duplicate: boolean; readListRevision?: string } {
  const input = isObject(body) ? body : {};
  const accepted = input['accepted'];
  const revision = input['readListRevision'];
  return {
    accepted: typeof accepted === 'number' && Number.isInteger(accepted) && accepted >= 0 ? accepted : 0,
    rejected: Array.isArray(input['rejected']) ? input['rejected'].length : 0,
    duplicate: input['duplicate'] === true,
    ...(isText(revision, 200) && revision !== '' ? { readListRevision: revision } : {}),
  };
}

/** An interval in [minIntervalMs, MAX_INTERVAL_MS] — the nearest bound otherwise */
function interval(value: number, minIntervalMs: number, bad: { count: number; example: string }): number {
  const next = Math.min(MAX_INTERVAL_MS, Math.max(minIntervalMs, Math.round(value)));
  if (next !== value) {
    bad.count += 1;
    bad.example ||= `${value} → ${next}`;
  }
  return next;
}

function tagOf(value: unknown, minIntervalMs: number, bad: { count: number; example: string }): ReadListTag | string {
  if (!isObject(value)) return 'a tag is not an object';
  const { tagId, propertyName, address, key, type, unit, fields, intervalMs } = value;
  if (!isText(tagId, 512) || !isText(propertyName, 512) || !isText(address)) return 'a tag needs tagId, propertyName and address as text';
  for (const [name, optional] of [['key', key], ['type', type], ['unit', unit]] as const) if (optional !== undefined && !isText(optional, 512)) return `tag ${tagId}: ${name} is not text`;
  if (fields !== undefined && !isObject(fields)) return `tag ${tagId}: fields is not an object`;
  const copied: Record<string, string> = {};
  for (const [name, field] of Object.entries(fields ?? {})) {
    if (!isText(field)) return `tag ${tagId}: field ${name.slice(0, 40)} is not text`;
    copied[name] = field;
  }
  if (intervalMs !== undefined && (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs))) return `tag ${tagId}: intervalMs is not a number`;
  return {
    tagId,
    propertyName,
    address,
    fields: copied,
    ...(isText(key) ? { key } : {}),
    ...(isText(type) ? { type } : {}),
    ...(isText(unit) ? { unit } : {}),
    ...(typeof intervalMs === 'number' ? { intervalMs: interval(intervalMs, minIntervalMs, bad) } : {}),
  };
}

function interfaceOf(value: unknown, minIntervalMs: number, bad: { count: number; example: string }): ReadListInterface | string {
  if (!isObject(value)) return 'an interface is not an object';
  const { interfaceId, interfaceName, protocol, endpoint, security, intervalMs, tags } = value;
  if (!isText(interfaceId, 512) || !isText(interfaceName, 512) || !isText(protocol, 32) || !isText(endpoint)) return 'an interface needs interfaceId, interfaceName, protocol and endpoint as text';
  if (!isObject(security) || !isText(security['mode'], 64)) return `interface ${interfaceId}: security.mode is missing`;
  const { policy, credentialRef } = security;
  if ((policy !== undefined && !isText(policy, 256)) || (credentialRef !== undefined && !isText(credentialRef))) return `interface ${interfaceId}: security is not text`;
  if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs)) return `interface ${interfaceId}: intervalMs is not a number`;
  if (!Array.isArray(tags)) return `interface ${interfaceId}: tags is not a list`;
  const read: ReadListTag[] = [];
  for (const tag of tags) {
    const checked = tagOf(tag, minIntervalMs, bad);
    if (typeof checked === 'string') return checked;
    read.push(checked);
  }
  return {
    interfaceId,
    interfaceName,
    protocol: protocol as ReadListInterface['protocol'],
    endpoint,
    security: { mode: security['mode'], ...(policy !== undefined ? { policy } : {}), ...(credentialRef !== undefined ? { credentialRef } : {}) },
    intervalMs: interval(intervalMs, minIntervalMs, bad),
    tags: read,
  };
}

/**
 * The 200 answer to the read list, checked: `{ list, notes }` with out-of-range numbers replaced and named in `notes`,
 * or `{ refused }` with the reason the list is not used.
 */
export function readListOf(body: unknown, minIntervalMs: number): { list: ReadList; notes: string[] } | { refused: string } {
  if (!isObject(body)) return { refused: 'not an object' };
  const { revision, state, interfaces } = body;
  if (!isText(revision, 200) || revision === '') return { refused: 'revision is missing' };
  if (typeof state !== 'string' || !STATES.has(state)) return { refused: `unknown state ${shown(state)}` };
  if (!Array.isArray(interfaces)) return { refused: 'interfaces is not a list' };
  if (interfaces.length > MAX_INTERFACES) return { refused: `${interfaces.length} interfaces — at most ${MAX_INTERFACES}` };
  const tags = interfaces.reduce((sum: number, iface: unknown) => sum + (isObject(iface) && Array.isArray(iface['tags']) ? iface['tags'].length : 0), 0);
  if (tags > MAX_TAGS) return { refused: `${tags} tags — at most ${MAX_TAGS}` };
  const notes: string[] = [];
  const bad = { count: 0, example: '' };
  const read: ReadListInterface[] = [];
  for (const iface of interfaces) {
    const checked = interfaceOf(iface, minIntervalMs, bad);
    if (typeof checked === 'string') return { refused: checked };
    read.push(checked);
  }
  const pollSeconds = inRange(body['pollSeconds'], POLL_SECONDS, 'pollSeconds', notes);
  if (bad.count > 0) notes.push(`intervalMs ${bad.example}${bad.count > 1 ? ` (${bad.count} values)` : ''}`);
  return { list: { revision, state: state as ReadList['state'], pollSeconds, interfaces: read }, notes };
}
