/**
 * What the server sends is checked at the edge (1.6.0). Before, the registration answer, the read list and the batch
 * answer were used as typed without a check: `maxSamplesPerBatch: 0` (stored in identity.json) made the batching loop
 * never end, `pollSeconds: 0` asked for the read list without pause, `intervalMs: 0` read the PLC every millisecond.
 * Now a number out of its range is replaced (pollSeconds, limits: the default; intervalMs: the lower bound
 * `minIntervalMs`) with one log line, and a list whose shape is wrong is refused — the current list stays.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ProtocolReader } from '@aas/collector';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/readers.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/readers.js')>()), openReader: vi.fn() }));

import { EdgeAgent } from '../src/agent.js';
import { parseEdgeConfig } from '../src/config.js';
import { loadOrCreateIdentity, saveIdentity } from '../src/identity.js';
import type { Batch } from '../src/queue.js';
import { openReader, type ReadListInterface, type Sample } from '../src/readers.js';

const START = Date.parse('2026-12-16T00:00:00.000Z');
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

const iface = (intervalMs: number, tagInterval?: number): ReadListInterface => ({
  interfaceId: 'a',
  interfaceName: 'a',
  protocol: 'MODBUS',
  endpoint: 'modbus+tcp://a:502/1',
  security: { mode: 'None' },
  intervalMs,
  tags: [{ tagId: 'a-t1', propertyName: 'Count', address: '20', fields: {}, ...(tagInterval !== undefined ? { intervalMs: tagInterval } : {}) }],
});

function agentWith(list: unknown, options: { limits?: unknown; register?: unknown } = {}) {
  let reads = 0;
  const reader: ProtocolReader = {
    base: '',
    read: async (sources) => {
      reads += 1;
      return sources.map((source) => ({ source, value: 1, quality: 'Good' }));
    },
    close: async () => undefined,
  };
  vi.mocked(openReader).mockResolvedValue(reader);
  const stateDir = mkdtempSync(join(tmpdir(), 'edge-bounds-'));
  made.push(stateDir);
  const stored = loadOrCreateIdentity(stateDir);
  saveIdentity(stateDir, { ...stored, deviceId: options.register ? undefined : 'dev_test', ...(options.limits !== undefined ? { limits: options.limits as never } : {}) } as never);
  const config = parseEdgeConfig(JSON.stringify({ server: 'http://127.0.0.1:1', stateDir, flushIntervalMs: 1000 }), join(stateDir, 'edge.json'));
  const logs: string[] = [];
  const agent = new EdgeAgent({ config, credentials: new Map(), log: (line) => logs.push(line) });
  const sent: Batch[] = [];
  let gets = 0;
  vi.spyOn(agent.http, 'request').mockImplementation(async (_signer, method, target, body) => {
    if (method === 'GET') {
      gets += 1;
      return { status: 200, headers: {}, body: list };
    }
    if (target === '/edge/v1/register') return { status: 201, headers: {}, body: options.register };
    sent.push(body as Batch);
    return { status: 200, headers: {}, body: { accepted: (body as Batch).samples.length, rejected: [] } };
  });
  return { agent, logs, sent, stateDir, reads: () => reads, gets: () => gets };
}

const approved = (interfaces: unknown, extra: Record<string, unknown> = {}) => ({ revision: 'r1', state: 'approved', pollSeconds: 60, interfaces, ...extra });
const samples = (n: number): Sample[] =>
  Array.from({ length: n }, (_, i) => ({ tagId: 't', observedAt: new Date(START).toISOString(), receivedAt: new Date(START).toISOString(), value: i }));
const buffer = (agent: EdgeAgent): Sample[] => (agent as unknown as { buffer: Sample[] }).buffer;

describe('limits from the registration answer', () => {
  for (const bad of [0, -1, 'x']) {
    it(`a stored maxSamplesPerBatch of ${JSON.stringify(bad)} is replaced by 5000 — the batching round ends, no sample lost`, async () => {
      const { agent, logs, sent } = agentWith(approved([]), { limits: { maxBatchBytes: 1048576, maxSamplesPerBatch: bad, requestsPerMinute: 60 } });
      expect(agent.identity.limits?.maxSamplesPerBatch).toBe(5000);
      expect(logs.filter((line) => /maxSamplesPerBatch/.test(line))).toHaveLength(1);
      await agent.start();
      buffer(agent).push(...samples(12_000));
      await agent.tick();
      await agent.stop();
      expect(sent.map((batch) => batch.samples.length)).toEqual([5000, 5000, 2000]);
    });
  }

  it('a registration answer with maxSamplesPerBatch 0 is stored as 5000', async () => {
    const { agent, stateDir } = agentWith(approved([]), {
      register: { deviceId: 'dev_new', registeredAt: '2026-12-16T00:00:00.000Z', limits: { maxBatchBytes: 1048576, maxSamplesPerBatch: 0, requestsPerMinute: 60 }, server: { signatures: ['ed25519'] } },
    });
    await agent.register('CODE-0000');
    const stored = JSON.parse(readFileSync(join(stateDir, 'identity.json'), 'utf8')) as { deviceId: string; limits: { maxSamplesPerBatch: number } };
    expect(stored.deviceId).toBe('dev_new');
    expect(stored.limits.maxSamplesPerBatch).toBe(5000);
  });

  it('a registration answer whose deviceId cannot be a header value is refused', async () => {
    const { agent } = agentWith(approved([]), { register: { deviceId: 'dev\r\nx-other: 1', limits: { maxBatchBytes: 1, maxSamplesPerBatch: 1, requestsPerMinute: 1 } } });
    await expect(agent.register('CODE-0000')).rejects.toThrow(/registration/);
  });
});

describe('the read list', () => {
  it('pollSeconds 0 waits the default, not 0 s', async () => {
    const { agent, gets, logs } = agentWith(approved([], { pollSeconds: 0 }));
    await agent.start();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(gets()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gets()).toBe(2);
    expect(logs.some((line) => /pollSeconds 0 → 60/.test(line))).toBe(true);
    await agent.stop();
  });

  it('intervalMs 0 (interface and tag) is read at the lower bound, 100 ms', async () => {
    const { agent, reads, logs } = agentWith(approved([iface(0), iface(500, 0)]));
    await agent.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBeGreaterThanOrEqual(15);
    expect(reads()).toBeLessThanOrEqual(22);
    expect(logs.filter((line) => /intervalMs/.test(line))).toHaveLength(1);
    await agent.stop();
  });

  it('a list whose shape is wrong is refused, and the current one stays', async () => {
    vi.mocked(openReader).mockClear();
    for (const list of [approved('nope'), approved([{ ...iface(1000), tags: 'x' }]), approved(Array.from({ length: 1001 }, () => iface(1000))), { ...approved([]), state: 'open' }]) {
      const { agent, logs } = agentWith(list);
      await agent.start();
      expect(logs.some((line) => /read list refused/.test(line))).toBe(true);
      expect(logs.some((line) => /not reachable/.test(line))).toBe(false);
      expect(vi.mocked(openReader)).not.toHaveBeenCalled();
      await agent.stop();
      vi.mocked(openReader).mockClear();
    }
  });
  it('a refused list after a good one keeps the good one reading', async () => {
    vi.mocked(openReader).mockClear();
    const list: { body: unknown } = { body: approved([iface(1000)]) };
    const { agent, logs } = agentWith(undefined);
    vi.spyOn(agent.http, 'request').mockImplementation(async (_s, method) => (method === 'GET' ? { status: 200, headers: {}, body: list.body } : { status: 200, headers: {}, body: {} }));
    await agent.start();
    list.body = { ...approved('nope'), revision: 'r2' };
    await agent.poll();
    expect(logs.filter((line) => /read list refused/.test(line))).toHaveLength(1);
    expect(vi.mocked(openReader)).toHaveBeenCalledTimes(1);
    expect((agent.status()['interfaces'] as unknown[]).length).toBe(1);
    await agent.stop();
  });
});

describe('the batch answer', () => {
  it('counts only numbers it can read', async () => {
    const { agent } = agentWith(approved([]));
    vi.spyOn(agent.http, 'request').mockImplementation(async (_s, method) =>
      method === 'GET' ? { status: 200, headers: {}, body: approved([]) } : { status: 200, headers: {}, body: { accepted: 'lots', rejected: 'x', duplicate: 'yes', readListRevision: { a: 1 } } },
    );
    await agent.start();
    buffer(agent).push(...samples(3));
    await agent.tick();
    await agent.stop();
    expect(agent.sender.stats).toMatchObject({ sent: 1, accepted: 0, rejectedSamples: 0, duplicates: 0 });
  });
});
