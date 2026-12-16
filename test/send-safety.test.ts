/**
 * Sending keeps going (1.6.0):
 *  - a queue file that cannot be read as a batch is moved to refused/ and counted (`corruptBatches`), and the batches
 *    after it are sent — before, the oldest file being broken stopped all sending until it aged out (30 days);
 *  - Retry-After waits at most 15 minutes (before: any number of seconds), and an HTTP date is read;
 *  - one request ends within its deadline even when the answer trickles in, and an answer larger than 1 MiB is cut off.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';
import { DiskQueue, EdgeHttp, Sender, type Batch } from '../src/index.js';

const made: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-send-'));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse('2026-10-21T07:27:00.000Z');
const batch = (seq: number): Batch => ({
  schema: 'vexplor.edge.batch/1',
  bootId: '7f1d2c3e-0a4b-4c5d-8e6f-112233445566',
  seq,
  readListRevision: '1',
  createdAt: new Date(NOW - 60_000 + seq * 1000).toISOString(),
  samples: [],
});
const signer = () => ({ device: 'dev_x', key: undefined as never });

describe('a broken queue file', () => {
  it('is moved to refused/ and counted; the batches after it are sent in the same round', async () => {
    const stateDir = scratch();
    const queue = new DiskQueue(stateDir, 1000, 30, () => NOW);
    queue.add(batch(1));
    queue.add(batch(2));
    writeFileSync(join(stateDir, 'queue', '2000-01-01T00-00-00-000Z_x_0000000001.json'), '{"schema": "vexplor.edge.ba');
    writeFileSync(join(stateDir, 'queue', '2000-01-01T00-00-00-001Z_x_0000000002.json'), '{"not": "a batch"}');
    const sent: number[] = [];
    const http = { request: async (_s: unknown, _m: string, _t: string, body: Batch) => (sent.push(body.seq), { status: 200, headers: {}, body: { accepted: 0, rejected: [] } }) } as unknown as EdgeHttp;
    const result = await new Sender(http, queue, signer, () => 0.5, undefined, () => new Date(NOW)).flush();
    expect(result.state).toBe('idle');
    expect(sent).toEqual([1, 2]);
    expect(queue.corrupt).toBe(2);
    expect(readdirSync(join(stateDir, 'refused')).sort()).toEqual(['2000-01-01T00-00-00-000Z_x_0000000001.json', '2000-01-01T00-00-00-001Z_x_0000000002.json']);
    expect(queue.size).toBe(0);
  });
});

describe('Retry-After', () => {
  const after = async (value: string | undefined) => {
    const queue = new DiskQueue(scratch(), 100, 30, () => NOW);
    queue.add(batch(1));
    const http = { request: async () => ({ status: 429, headers: value === undefined ? {} : { 'retry-after': value }, body: { code: 'RateLimited' } }) } as unknown as EdgeHttp;
    const result = await new Sender(http, queue, signer, () => 0.5, undefined, () => new Date(NOW)).flush();
    return result.state === 'wait' ? result.waitMs : -1;
  };

  it('waits at most 15 minutes', async () => {
    expect(await after('999999999')).toBe(15 * 60_000);
    expect(await after('30')).toBe(30_000);
  });

  it('reads an HTTP date', async () => {
    expect(await after('Wed, 21 Oct 2026 07:28:00 GMT')).toBe(60_000);
    expect(await after('Wed, 21 Oct 2099 07:28:00 GMT')).toBe(15 * 60_000);
  });

  it('0, a negative number, a past date or text falls back to the backoff', async () => {
    for (const value of ['0', '-5', 'NaN', 'soon', 'Wed, 21 Oct 2026 07:00:00 GMT', undefined]) expect(await after(value), String(value)).toBe(1000);
  });
});

describe('one request has a deadline', () => {
  const key = generateKeyPairSync('ed25519').privateKey;
  const serve = async (handler: Parameters<typeof createServer>[1]): Promise<{ base: string; server: Server }> => {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    return { base: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`, server };
  };
  const close = (server: Server) => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())));

  it('an answer that trickles in fails at the deadline', async () => {
    const timers: ReturnType<typeof setInterval>[] = [];
    const { base, server } = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      timers.push(setInterval(() => response.write(' '), 100));
    });
    try {
      const http = new EdgeHttp({ server: base, timeoutMs: 1000, deadlineMs: 1500 });
      const started = Date.now();
      await expect(http.request({ device: 'd', key }, 'GET', '/edge/v1/read-list')).rejects.toThrow(/no complete answer in 1500 ms/);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      for (const timer of timers) clearInterval(timer);
      await close(server);
    }
  }, 10_000);

  it('an answer larger than 1 MiB is cut off at once', async () => {
    const { base, server } = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(Buffer.alloc(2 * 1024 * 1024, 0x20));
    });
    try {
      const http = new EdgeHttp({ server: base });
      await expect(http.request({ device: 'd', key }, 'GET', '/edge/v1/read-list')).rejects.toThrow(/larger than 1048576 bytes/);
    } finally {
      await close(server);
    }
  }, 10_000);

  it('a normal answer still arrives', async () => {
    const { base, server } = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });
    try {
      const answer = await new EdgeHttp({ server: base }).request({ device: 'd', key }, 'GET', '/x');
      expect(answer).toMatchObject({ status: 200, body: { ok: true } });
    } finally {
      await close(server);
    }
  });
});
