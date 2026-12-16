/**
 * Reading equipment named by the approved read list — with the collector's own readers (@aas/opcua, @aas/fieldbus), so
 * the edge reads exactly as AAS Studio's server-side collector does.
 *
 * Important: read only. Only `read` is ever called on a reader; nothing here writes to a PLC.
 * Important: the read list is the whole truth about what to read. A device without an approved list reads nothing;
 *    tags are grouped by their interval (a tag's own intervalMs overrides the interface's).
 * Important: a reading that has not arrived yet (`pending`) makes no sample — no fake value in the time series.
 * Important: a login (`credentialRef`) is looked up in the credentials file for OPC UA and, since 1.1.0, MQTT — and since
 *    1.6.0 it is used only when the interface's endpoint is the login's own address (address.ts).
 * Important: OPC UA opens only with mode None, Sign or SignAndEncrypt, never weaker than `opcua.minimumMode`, and sends a
 *    password over mode None only with `opcua.allowPasswordOverNone` (1.6.0).
 * Important: an MQTT tag may name the value it takes from a JSON message (`fields.vxp_payloadPath`, since 1.4.0 — AAS
 *    Studio 2.13.0). The reader is asked for `<topic>#payload=<path>` and the picked value is typed for the tag, exactly as
 *    the server's own collector does (@aas/collector `readSourceOf` · `propertyValue`); a path that finds nothing is a
 *    sample with an error, never 0 or an empty string.
 * Important: S7 and MC (since 1.2.0) and XGT (LS ELECTRIC, the release after 1.2.0) are VEXPLOR extension bindings,
 *    read only — Read Var, Batch Read and the XGT read request (0x0054) are the only frames their readers build. They have no login; the readers connect on the first read, so a PLC that is off makes
 *    failed reads (and the link's reconnect), not a failed open.
 */
import { propertyValue, readSourceOf, type AidInterface, type ProtocolReader, type ReadResult } from '@aas/collector';
import { credentialFor, type Credential } from './address.js';
import { OPCUA_MODES, type OpcUaMode } from './config.js';

export interface ReadListTag {
  tagId: string;
  propertyName: string;
  address: string;
  key?: string;
  type?: string;
  unit?: string;
  fields: Record<string, string>;
  intervalMs?: number;
}

export interface ReadListInterface {
  interfaceId: string;
  interfaceName: string;
  protocol: 'OPCUA' | 'MODBUS' | 'MQTT' | 'HTTP' | 'S7' | 'MC' | 'XGT';
  endpoint: string;
  security: { mode: string; policy?: string; credentialRef?: string };
  intervalMs: number;
  tags: ReadListTag[];
}

export type Sample = { tagId: string; observedAt: string; receivedAt: string; value: number | string | boolean | null; quality?: string; error?: string };

export interface OpenOptions {
  credentials: ReadonlyMap<string, Credential>;
  /** minimumMode (default None) and allowPasswordOverNone (default false) since 1.6.0 */
  opcua: { pkiDir: string; trustFirstUse: boolean; minimumMode?: OpcUaMode; allowPasswordOverNone?: boolean };
}

/** The OPC UA channel mode an interface may open with — throws for an unknown mode or one below the minimum */
function opcuaModeOf(iface: ReadListInterface, options: OpenOptions['opcua'], withPassword: boolean): OpcUaMode {
  const mode = iface.security.mode as OpcUaMode;
  if (!OPCUA_MODES.includes(mode)) throw new Error(`OPC UA security mode ${JSON.stringify(iface.security.mode.slice(0, 40))} is not None, Sign or SignAndEncrypt — not opened`);
  const minimum = options.minimumMode ?? 'None';
  if (OPCUA_MODES.indexOf(mode) < OPCUA_MODES.indexOf(minimum)) throw new Error(`OPC UA security mode ${mode} is weaker than opcua.minimumMode ${minimum} on this PC — not opened`);
  if (mode === 'None' && withPassword && options.allowPasswordOverNone !== true) {
    throw new Error('OPC UA security mode None would send the password readable on the network — not opened (set opcua.allowPasswordOverNone on this PC to allow it)');
  }
  return mode;
}

/**
 * AID value types the deadband applies to — analog values only (float, double, decimal).
 * Important: not integers. A counter going up by 1 under a deadband of 1 lost every other step in the H4 measurement
 *    (ProductionCount 100 → 50 in 5 minutes); counts, states and codes are sent on every change.
 */
export const isAnalogType = (type: string | undefined): boolean => type !== undefined && /float|double|decimal/i.test(type);

/** The read list's interface in the shape the collector's readers take */
export function toAidInterface(iface: ReadListInterface): AidInterface {
  return {
    name: iface.interfaceName,
    protocol: iface.protocol,
    base: iface.endpoint,
    properties: iface.tags.map((tag) => ({
      name: tag.propertyName,
      observable: false,
      href: tag.address,
      formFields: { ...tag.fields },
      ...(tag.key !== undefined ? { key: tag.key } : {}),
      ...(tag.type !== undefined ? { type: tag.type } : {}),
      ...(tag.unit !== undefined ? { unit: tag.unit } : {}),
    })),
  };
}

/** Opens a reader for one interface; throws with a reason the status block reports */
export async function openReader(iface: ReadListInterface, options: OpenOptions): Promise<ProtocolReader> {
  if (iface.protocol === 'OPCUA') {
    const user = credentialFor(iface, options.credentials);
    const mode = opcuaModeOf(iface, options.opcua, user !== undefined);
    const { OpcUaReader } = await import('@aas/opcua');
    return OpcUaReader.connect({
      endpoint: iface.endpoint,
      ...(mode !== 'None' ? { security: { mode, ...(iface.security.policy ? { policy: iface.security.policy } : {}) } } : {}),
      ...(user ? { user } : {}),
      pkiDir: options.opcua.pkiDir,
      trustUnknownServer: options.opcua.trustFirstUse,
    });
  }
  if (iface.protocol === 'MODBUS') return (await import('@aas/fieldbus')).ModbusReader.connect(toAidInterface(iface));
  if (iface.protocol === 'S7') return (await import('@aas/fieldbus')).S7Reader.connect(toAidInterface(iface));
  if (iface.protocol === 'MC') return (await import('@aas/fieldbus')).McReader.connect(toAidInterface(iface));
  if (iface.protocol === 'XGT') return (await import('@aas/fieldbus')).XgtReader.connect(toAidInterface(iface));
  if (iface.protocol === 'MQTT') {
    const user = credentialFor(iface, options.credentials);
    const { MqttReader } = await import('@aas/fieldbus');
    // Important: the login goes to the reader apart from the address (1.6.0, @aas/fieldbus 2.8.0 and later) — never into
    //    a URL that a log or an error could one day show. The read list never carries it (`credentialRef` only).
    return MqttReader.connect(toAidInterface(iface), user ? { user } : {});
  }
  throw new Error(`${iface.protocol} is not read by this edge yet`);
}

/** Tags of an interface grouped by their effective interval */
export function intervalGroups(iface: ReadListInterface): Map<number, ReadListTag[]> {
  const groups = new Map<number, ReadListTag[]>();
  for (const tag of iface.tags) {
    const every = tag.intervalMs ?? iface.intervalMs;
    groups.set(every, [...(groups.get(every) ?? []), tag]);
  }
  return groups;
}

/** A contract value from whatever the reader returned — numbers, text and booleans as they are, the rest as JSON */
function valueOf(value: unknown): Sample['value'] {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return Number(value);
  return JSON.stringify(value);
}

/** What the reader is asked for one tag — the address, or for MQTT with a value path `<topic>#payload=<path>` (1.4.0) */
export function sourceOf(tag: ReadListTag, protocol?: string): string {
  return protocol === undefined ? tag.address : readSourceOf(protocol, { href: tag.address, formFields: tag.fields });
}

/**
 * One reading result as a sample — undefined while no value has arrived yet (pending). With the interface's protocol, a
 * value an MQTT path picked is typed for the tag (1.4.0); every other value is sent as the reader returned it.
 */
export function sampleOf(tag: ReadListTag, result: ReadResult, receivedAt: string, protocol?: string): Sample | undefined {
  if (result.pending) return undefined;
  const value = protocol === undefined ? result.value : propertyValue(protocol, { formFields: tag.fields, ...(tag.type !== undefined ? { type: tag.type } : {}) }, result.value);
  return {
    tagId: tag.tagId,
    observedAt: result.observedAt ?? receivedAt,
    receivedAt,
    value: result.error ? null : valueOf(value),
    ...(result.quality ? { quality: result.quality.slice(0, 64) } : {}),
    ...(result.error ? { error: result.error.slice(0, 512) } : {}),
  };
}

/**
 * One reading of a group of tags as samples. With the interface's protocol, MQTT tags that name a value path ask for it
 * (1.4.0) — several tags may then share one topic; results come back in the order asked.
 */
export async function readGroup(reader: ProtocolReader, tags: readonly ReadListTag[], now: () => Date = () => new Date(), protocol?: string): Promise<Sample[]> {
  const results: ReadResult[] = await reader.read(tags.map((tag) => sourceOf(tag, protocol)));
  const receivedAt = now().toISOString();
  const out: Sample[] = [];
  results.forEach((result, index) => {
    const tag = tags[index];
    const sample = tag ? sampleOf(tag, result, receivedAt, protocol) : undefined;
    if (sample) out.push(sample);
  });
  return out;
}
